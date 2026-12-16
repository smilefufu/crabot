// Included only by the Windows CLI. One short-lived process owns the three
// inheritable handles; the long-lived Core never marks its own ends inheritable.
#include <tlhelp32.h>
namespace windows_mxc_launcher {
struct Handle {
  HANDLE value = nullptr;
  ~Handle() { if (value && value != INVALID_HANDLE_VALUE) CloseHandle(value); }
  Handle() = default;
  Handle(const Handle&) = delete;
  Handle& operator=(const Handle&) = delete;
};
static void Need(bool ok) { if (!ok) throw std::runtime_error("Windows protected work handoff could not be verified"); }

static DWORD Creator() {
  Handle snapshot; snapshot.value = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
  Need(snapshot.value != INVALID_HANDLE_VALUE);
  PROCESSENTRY32W item{}; item.dwSize = sizeof(item);
  if (Process32FirstW(snapshot.value, &item)) do {
    if (item.th32ProcessID == GetCurrentProcessId()) return item.th32ParentProcessID;
  } while (Process32NextW(snapshot.value, &item));
  throw std::runtime_error("Windows protected work parent is unavailable");
}
static ULONGLONG Birth(HANDLE process) {
  FILETIME born, exit, kernel, user;
  Need(GetProcessTimes(process, &born, &exit, &kernel, &user));
  ULARGE_INTEGER n{}; n.LowPart = born.dwLowDateTime; n.HighPart = born.dwHighDateTime; return n.QuadPart;
}
static std::vector<BYTE> TokenUserData(HANDLE process, DWORD& session) {
  Handle token; Need(OpenProcessToken(process, TOKEN_QUERY, &token.value));
  DWORD size = 0;
  Need(GetTokenInformation(token.value, TokenSessionId, &session, sizeof(session), &size) && session != 0);
  GetTokenInformation(token.value, TokenUser, nullptr, 0, &size);
  Need(size >= sizeof(TOKEN_USER) && size <= 65536);
  std::vector<BYTE> data(size); Need(GetTokenInformation(token.value, TokenUser, data.data(), size, &size)); return data;
}
static void MatchParent(HANDLE parent, const fs::path& root) {
  wchar_t name[32768]; DWORD length = 32768, parentSession, selfSession;
  Need(WaitForSingleObject(parent, 0) == WAIT_TIMEOUT && Birth(parent) <= Birth(GetCurrentProcess()));
  Need(QueryFullProcessImageNameW(parent, 0, name, &length));
  Need(CompareStringOrdinal(name, length, (root / L".product-runtime" / L"node" / L"node.exe").c_str(), -1, TRUE) == CSTR_EQUAL);
  auto theirs = TokenUserData(parent, parentSession), own = TokenUserData(GetCurrentProcess(), selfSession);
  Need(parentSession == selfSession && EqualSid(reinterpret_cast<TOKEN_USER*>(theirs.data())->User.Sid,
    reinterpret_cast<TOKEN_USER*>(own.data())->User.Sid));
  BOOL inJob = FALSE; Need(IsProcessInJob(GetCurrentProcess(), nullptr, &inJob) && inJob);
}
struct Attributes {
  std::vector<unsigned char> bytes;
  LPPROC_THREAD_ATTRIBUTE_LIST value = nullptr;
  ~Attributes() { if (value) DeleteProcThreadAttributeList(value); }
  void Set(HANDLE (&handles)[3]) {
    SIZE_T need = 0; InitializeProcThreadAttributeList(nullptr, 1, 0, &need);
    Need(need && need <= 65536); bytes.resize(need);
    auto ptr = reinterpret_cast<LPPROC_THREAD_ATTRIBUTE_LIST>(bytes.data());
    Need(InitializeProcThreadAttributeList(ptr, 1, 0, &need)); value = ptr;
    Need(UpdateProcThreadAttribute(value, 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST, handles, sizeof(handles), nullptr, nullptr));
  }
};
struct Suspended {
  Handle process, thread;
  bool released = false;
  ~Suspended() { if (process.value && !released) TerminateProcess(process.value, ERROR_CANCELLED); }
};
static int Run(int argc, wchar_t** argv) {
  Need(argc == 5);
  std::wstring names[3];
  for (unsigned i = 0; i < 3; i++) {
    const std::wstring id(argv[i+2]);
    Need(id.size() == 64 && id.find_first_not_of(L"0123456789abcdef") == std::wstring::npos);
    names[i] = L"\\\\.\\pipe\\crabot-desktop-" + id;
  }
  Need(names[0] != names[1] && names[0] != names[2] && names[1] != names[2]);
  const auto root = Payload();
  const auto image = root / L"crabot-native" / L"vendor" / L"mxc" / L"1.1.0" / L"win32-x64" / L"wxc-exec.exe";
  const auto directory = fs::current_path(), policy = directory / L"policy.json";
  Need(fs::is_regular_file(fs::symlink_status(image)) && fs::is_regular_file(fs::symlink_status(policy)));
  const DWORD creator = Creator(); Handle parent;
  parent.value = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE, FALSE, creator); Need(parent.value != nullptr);
  MatchParent(parent.value, root);
  Handle pipes[3]; HANDLE selected[3];
  for (unsigned i = 0; i < 3; ++i) {
    pipes[i].value = CreateFileW(names[i].c_str(), (i == 0 ? GENERIC_READ : GENERIC_WRITE) | FILE_READ_ATTRIBUTES,
      0, nullptr, OPEN_EXISTING, SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION, nullptr);
    Need(pipes[i].value != INVALID_HANDLE_VALUE);
    ULONG server = 0; Need(GetNamedPipeServerProcessId(pipes[i].value, &server) && server == creator);
    Need(SetHandleInformation(pipes[i].value, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT)); selected[i] = pipes[i].value;
  }
  Need(WaitForSingleObject(parent.value, 0) == WAIT_TIMEOUT);
  Attributes attrs; attrs.Set(selected);
  STARTUPINFOEXW startup{}; startup.StartupInfo.cb = sizeof(startup); startup.lpAttributeList = attrs.value;
  startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
  startup.StartupInfo.hStdInput = selected[0]; startup.StartupInfo.hStdOutput = selected[1]; startup.StartupInfo.hStdError = selected[2];
  std::wstring command = Quote(image.wstring()) + L" --config " + Quote(policy.wstring());
  PROCESS_INFORMATION child{}; Suspended original;
  Need(CreateProcessW(image.c_str(), command.data(), nullptr, nullptr, TRUE,
    CREATE_SUSPENDED | CREATE_NO_WINDOW | EXTENDED_STARTUPINFO_PRESENT, nullptr, directory.c_str(), &startup.StartupInfo, &child));
  original.process.value = child.hProcess; original.thread.value = child.hThread;
  for (const auto handle : selected) Need(SetHandleInformation(handle, HANDLE_FLAG_INHERIT, 0));
  BYTE message[16] = {'C','Q','H','1'}; ULONGLONG birth = Birth(child.hProcess);
  memcpy(message+4, &child.dwProcessId, sizeof(DWORD)); memcpy(message+8, &birth, sizeof(birth));
  DWORD bytes = 0;
  Need(WriteFile(selected[1], message, sizeof(message), &bytes, nullptr) && bytes == sizeof(message));
  const ULONGLONG deadline = GetTickCount64() + 5000;
  for (;;) {
    Need(WaitForSingleObject(parent.value, 0) == WAIT_TIMEOUT && GetTickCount64() < deadline);
    DWORD available = 0; Need(PeekNamedPipe(selected[0], nullptr, 0, nullptr, &available, nullptr));
    if (available) { Need(available == 1); break; }
    Sleep(10);
  }
  BYTE grant = 0; Need(ReadFile(selected[0], &grant, 1, &bytes, nullptr) && bytes == 1 && grant == 'A');
  Need(WaitForSingleObject(parent.value, 0) == WAIT_TIMEOUT && ResumeThread(original.thread.value) == 1);
  original.released = true; return 0;
}
} // namespace windows_mxc_launcher
