#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <userconsentverifierinterop.h>
#include <winrt/Windows.Foundation.h>
#include <winrt/Windows.Security.Credentials.UI.h>
#include <memory>
#include "windows-setting-logon.h"

using namespace winrt::Windows::Foundation;
using namespace winrt::Windows::Security::Credentials::UI;
using windows_setting::Handle;
using windows_setting::require;

struct Request {
  HANDLE input = nullptr;
  ULONGLONG deadline = 0;
  std::string logon;
  bool cancelled = false, requested = false;

  bool live() const {
    DWORD available = 0;
    return !cancelled && GetTickCount64() < deadline && GetFileType(input) == FILE_TYPE_PIPE
      && PeekNamedPipe(input, nullptr, 0, nullptr, &available, nullptr) && available == 0
      && windows_setting::localLogon(GetCurrentProcess()) == logon;
  }
  void wait(HANDLE done = nullptr) {
    require(live());
    const auto result = MsgWaitForMultipleObjectsEx(done ? 1 : 0, done ? &done : nullptr, 200, QS_ALLINPUT, MWMO_INPUTAVAILABLE);
    require(result != WAIT_FAILED);
    MSG message{};
    while (PeekMessageW(&message, nullptr, 0, 0, PM_REMOVE)) {
      if (message.message == WM_QUIT) cancelled = true;
      TranslateMessage(&message);
      DispatchMessageW(&message);
    }
    require(live());
  }
};

static LRESULT CALLBACK windowProc(HWND hwnd, UINT msg, WPARAM wp, LPARAM lp) {
  if (msg == WM_NCCREATE) {
    auto create = reinterpret_cast<CREATESTRUCTW*>(lp);
    SetWindowLongPtrW(hwnd, GWLP_USERDATA, reinterpret_cast<LONG_PTR>(create->lpCreateParams));
  }
  auto request = reinterpret_cast<Request*>(GetWindowLongPtrW(hwnd, GWLP_USERDATA));
  if (request && msg == WM_COMMAND && HIWORD(wp) == BN_CLICKED) {
    if (LOWORD(wp) == IDOK) {
      request->requested = true;
      EnableWindow(GetDlgItem(hwnd, IDOK), FALSE);
    }
    if (LOWORD(wp) == IDCANCEL) request->cancelled = true;
    return 0;
  }
  if (request && msg == WM_CLOSE) { request->cancelled = true; return 0; }
  return DefWindowProcW(hwnd, msg, wp, lp);
}

static HWND showWindow(Request& request) {
  const auto instance = GetModuleHandleW(nullptr);
  const wchar_t* name = L"CrabotSandboxOwnerConfirmation";
  WNDCLASSW wc{};
  wc.lpfnWndProc = windowProc; wc.hInstance = instance; wc.lpszClassName = name;
  wc.hCursor = LoadCursorW(nullptr, IDC_ARROW); wc.hbrBackground = reinterpret_cast<HBRUSH>(COLOR_WINDOW + 1);
  require(RegisterClassW(&wc) != 0);
  const auto hwnd = CreateWindowExW(0, name, L"Crabot 沙盒设置", WS_OVERLAPPED | WS_CAPTION | WS_SYSMENU,
    CW_USEDEFAULT, CW_USEDEFAULT, 500, 196, nullptr, nullptr, instance, &request);
  require(hwnd != nullptr);
  require(CreateWindowExW(0, L"STATIC", L"关闭沙盒后，Crabot 将按你的账户权限运行。只有你本人知晓并接受风险，才继续验证。\n下一次正常重启后生效。",
    WS_CHILD | WS_VISIBLE | SS_LEFT, 18, 17, 452, 62, hwnd, nullptr, instance, nullptr) != nullptr);
  require(CreateWindowExW(0, L"BUTTON", L"使用 Windows Hello 验证", WS_CHILD | WS_VISIBLE | WS_TABSTOP | BS_DEFPUSHBUTTON,
    18, 96, 218, 34, hwnd, reinterpret_cast<HMENU>(IDOK), instance, nullptr) != nullptr);
  require(CreateWindowExW(0, L"BUTTON", L"取消", WS_CHILD | WS_VISIBLE | WS_TABSTOP,
    258, 96, 108, 34, hwnd, reinterpret_cast<HMENU>(IDCANCEL), instance, nullptr) != nullptr);
  ShowWindow(hwnd, SW_SHOWNORMAL);
  // The ordinary child starts with STARTF_USESHOWWINDOW/SW_HIDE for its console.
  if (!IsWindowVisible(hwnd)) ShowWindow(hwnd, SW_SHOWNORMAL);
  require(IsWindowVisible(hwnd));
  UpdateWindow(hwnd);
  SetForegroundWindow(hwnd);
  return hwnd;
}

template<class T> static T complete(Request& request, IAsyncOperation<T> operation) {
  auto done = std::make_shared<Handle>();
  done->value = CreateEventW(nullptr, TRUE, FALSE, nullptr);
  require(done->value != nullptr);
  operation.Completed([done](auto const&, auto) { SetEvent(done->value); });
  try {
    while (WaitForSingleObject(done->value, 0) == WAIT_TIMEOUT) request.wait(done->value);
    require(request.live() && operation.Status() == AsyncStatus::Completed);
    return operation.GetResults();
  } catch (...) {
    try { operation.Cancel(); } catch (...) {}
    throw;
  }
}

// The parent keeps the original pipe open. A closed pipe, extra byte or changed
// logon cancels the request. The wire carries only one random challenge.
static std::string readChallenge(HANDLE input, ULONGLONG deadline) {
  require(GetFileType(input) == FILE_TYPE_PIPE);
  std::string value;
  while (value.size() < 37 && GetTickCount64() < deadline) {
    DWORD available = 0;
    require(PeekNamedPipe(input, nullptr, 0, nullptr, &available, nullptr));
    if (!available) { Sleep(20); continue; }
    char bytes[37]; DWORD got = 0;
    require(available <= sizeof(bytes) - value.size() && ReadFile(input, bytes, available, &got, nullptr) && got > 0);
    value.append(bytes, got);
  }
  require(value.size() == 37 && value[36] == '\n');
  value.pop_back();
  for (size_t i = 0; i < value.size(); ++i) {
    const auto ch = value[i];
    require(i == 8 || i == 13 || i == 18 || i == 23 ? ch == '-' : (ch >= '0' && ch <= '9') || (ch >= 'a' && ch <= 'f'));
  }
  return value;
}

int wmain(int argc, wchar_t** argv) {
  try {
    require(argc == 2);
    const bool availability = wcscmp(argv[1], L"availability") == 0;
    require(availability || wcscmp(argv[1], L"verify") == 0);
    Request request{GetStdHandle(STD_INPUT_HANDLE), GetTickCount64() + 59000, windows_setting::localLogon(GetCurrentProcess())};
    const auto challenge = readChallenge(request.input, request.deadline);
    require(request.live() && GetFileType(GetStdHandle(STD_OUTPUT_HANDLE)) == FILE_TYPE_PIPE);
    winrt::init_apartment(winrt::apartment_type::single_threaded);
    auto interop = winrt::get_activation_factory<UserConsentVerifier, ::IUserConsentVerifierInterop>();
    require(complete(request, UserConsentVerifier::CheckAvailabilityAsync()) == UserConsentVerifierAvailability::Available);
    if (!availability) {
      const auto hwnd = showWindow(request);
      while (!request.requested) request.wait();
      require(GetForegroundWindow() == hwnd);
      IAsyncOperation<UserConsentVerificationResult> operation{nullptr};
      const winrt::hstring reason = L"确认在本机关闭 Crabot 沙盒";
      winrt::check_hresult(interop->RequestVerificationForWindowAsync(hwnd, reinterpret_cast<HSTRING>(winrt::get_abi(reason)),
        winrt::guid_of<decltype(operation)>(), winrt::put_abi(operation)));
      const auto result = complete(request, operation);
      DestroyWindow(hwnd);
      require(result == UserConsentVerificationResult::Verified);
    }
    require(request.live());
    const auto response = challenge + (availability ? " available\n" : " verified\n");
    DWORD sent = 0;
    require(WriteFile(GetStdHandle(STD_OUTPUT_HANDLE), response.data(), static_cast<DWORD>(response.size()), &sent, nullptr)
      && sent == response.size());
    return 0;
  } catch (...) { return 1; }
}
