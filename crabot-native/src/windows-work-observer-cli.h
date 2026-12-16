#pragma once
#ifdef _WIN32
#include "windows-work-observer-wire.h"
namespace windows_observer_cli {
using windows_mxc_launcher::Handle;
using windows_mxc_launcher::Need;
using windows_mxc_launcher::Birth;

static int Run(int argc, wchar_t** argv) {
  Need(argc == 3);
  const std::wstring key(argv[2]);
  Need(key.size() == 64 && key.find_first_not_of(L"0123456789abcdef") == std::wstring::npos);
  const DWORD creator = windows_mxc_launcher::Creator();
  Handle parent, channel;
  parent.value = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE, FALSE, creator);
  Need(parent.value != nullptr);
  windows_mxc_launcher::MatchParent(parent.value, Payload());
  const auto pipe = L"\\\\.\\pipe\\crabot-desktop-" + key;
  channel.value = CreateFileW(pipe.c_str(), GENERIC_READ | GENERIC_WRITE | FILE_READ_ATTRIBUTES,
    0, nullptr, OPEN_EXISTING, SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION, nullptr);
  Need(channel.value != INVALID_HANDLE_VALUE);
  ULONG server = 0;
  Need(GetNamedPipeServerProcessId(channel.value, &server) && server == creator);
  const auto deadline = GetTickCount64() + 5000;
  windows_observation::Binding binding{};
  DWORD available = 0, bytes = 0;
  do {
    Need(GetTickCount64() < deadline && WaitForSingleObject(parent.value, 0) == WAIT_TIMEOUT
      && PeekNamedPipe(channel.value, nullptr, 0, nullptr, &available, nullptr) && available <= sizeof(binding));
    if (available < sizeof(binding)) Sleep(5);
  } while (available < sizeof(binding));
  Need(ReadFile(channel.value, &binding, sizeof(binding), &bytes, nullptr) && bytes == sizeof(binding));
  Need(binding.magic == windows_observation::bindingMagic && windows_observation::valid(binding.source)
    && binding.source.core == creator && binding.source.coreBorn == Birth(parent.value)
    && binding.source.observer == GetCurrentProcessId() && binding.source.observerBorn == Birth(GetCurrentProcess()));
  Handle job, process, output;
  job.value = reinterpret_cast<HANDLE>(binding.job);
  process.value = reinterpret_cast<HANDLE>(binding.process);
  output.value = reinterpret_cast<HANDLE>(binding.output);
  BOOL member = FALSE;
  Need(GetProcessId(process.value) == binding.source.mxc && Birth(process.value) == binding.source.mxcBorn
    && IsProcessInJob(process.value, job.value, &member) && member);
  Need(IsProcessInJob(GetCurrentProcess(), job.value, &member) && !member && GetFileType(output.value) == FILE_TYPE_DISK);
  Need(WriteFile(channel.value, "CQWR", 4, &bytes, nullptr) && bytes == 4);
  CloseHandle(channel.value); channel.value = nullptr;
  CloseHandle(parent.value); parent.value = nullptr;

  Need(WaitForSingleObject(process.value, INFINITE) == WAIT_OBJECT_0);
  windows_observation::Result result{windows_observation::resultMagic, binding.source, 0, 0, 0};
  Need(GetExitCodeProcess(process.value, &result.exitCode));
  JOBOBJECT_BASIC_ACCOUNTING_INFORMATION accounting{};
  do {
    Need(QueryInformationJobObject(job.value, JobObjectBasicAccountingInformation, &accounting, sizeof(accounting), nullptr));
    if (accounting.ActiveProcesses) Sleep(25);
  } while (accounting.ActiveProcesses);
  Need(CloseHandle(process.value)); process.value = nullptr;
  Need(CloseHandle(job.value)); job.value = nullptr;
  // The record appears only after both original query handles have closed.
  LARGE_INTEGER size{};
  Need(GetFileSizeEx(output.value, &size) && size.QuadPart == 0);
  result.inverse = ~result.exitCode;
  constexpr DWORD sizeBeforeCommit = sizeof(result) - sizeof(result.completed);
  Need(WriteFile(output.value, &result, sizeBeforeCommit, &bytes, nullptr) && bytes == sizeBeforeCommit && FlushFileBuffers(output.value));
  result.completed = windows_observation::resultMagic;
  Need(WriteFile(output.value, &result.completed, sizeof(result.completed), &bytes, nullptr) && bytes == sizeof(result.completed) && FlushFileBuffers(output.value));
  return 0;
}
}
#endif
