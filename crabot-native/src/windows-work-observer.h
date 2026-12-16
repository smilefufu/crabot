#pragma once
#ifdef _WIN32
#include <utility>
#include "windows-work-observer-wire.h"
namespace windows_work_observer {
using windows_setting::Handle;
using windows_work_journal::Journal;
using windows_work_journal::need;
using windows_observation::Result;
using windows_observation::Binding;

static uint32_t slotNumber(napi_env env, napi_value arg) {
  double value = -1;
  need(napi_get_value_double(env, arg, &value) == napi_ok && value >= 0 && value <= 31 && std::floor(value) == value);
  return static_cast<uint32_t>(value);
}
static bool slotFile(Journal& journal, uint32_t slot, DWORD access, bool fresh, Handle& out, std::string& identity) {
  const std::wstring name = journal.directory + L"\\observer-" + (slot < 10 ? L"0" : L"") + std::to_wstring(slot) + L".bin";
  windows_setting::LocalMemory acl;
  const auto sddl = "O:" + journal.owner + "D:P(A;;GA;;;" + journal.owner + ")";
  need(ConvertStringSecurityDescriptorToSecurityDescriptorA(sddl.c_str(), SDDL_REVISION_1,
    reinterpret_cast<PSECURITY_DESCRIPTOR*>(&acl.p), nullptr));
  SECURITY_ATTRIBUTES sa{sizeof(sa), acl.p, FALSE};
  out.value = CreateFileW(name.c_str(), access | READ_CONTROL | FILE_READ_ATTRIBUTES, FILE_SHARE_READ | FILE_SHARE_WRITE,
    &sa, fresh ? CREATE_NEW : OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL | FILE_FLAG_OPEN_REPARSE_POINT, nullptr);
  if (out.value == INVALID_HANDLE_VALUE && !fresh && GetLastError() == ERROR_FILE_NOT_FOUND) return false;
  need(out.value != INVALID_HANDLE_VALUE);
  windows_setting::privateAcl(out.value, journal.owner, false);
  identity = windows_setting::regularId(out.value, sizeof(Result));
  return true;
}
static ULONGLONG birth(HANDLE p) {
  FILETIME c{}, e{}, k{}, u{}; ULARGE_INTEGER v{};
  need(GetProcessTimes(p, &c, &e, &k, &u)); v.HighPart = c.dwHighDateTime; v.LowPart = c.dwLowDateTime; return v.QuadPart;
}
static uint64_t copyTo(HANDLE process, HANDLE original, DWORD rights) {
  HANDLE duplicate = nullptr; need(DuplicateHandle(GetCurrentProcess(), original, process, &duplicate, rights, FALSE, 0));
  return reinterpret_cast<uint64_t>(duplicate);
}
static Journal& checkedJournal(napi_env env, napi_value arg) {
  auto journal = windows_work_journal::original(env, arg);
  windows_work_journal::facts(env, *journal);
  return *journal;
}
static void ids(windows_observation::Source& src, napi_env env, napi_value w, napi_value b) {
  const auto work = Text(env, w), boot = Text(env, b);
  need(work.size() == sizeof(src.work) && boot.size() == sizeof(src.boot));
  memcpy(src.work, work.data(), sizeof(src.work)); memcpy(src.boot, boot.data(), sizeof(src.boot));
  need(windows_observation::uuid(src.work) && windows_observation::uuid(src.boot));
}
static void observationJob(HANDLE h, SIZE_T memory, DWORD pids, DWORD rate) {
  // A surviving observer can finish the original receipt after the Core loses its handles.
  // No handle to the work's outer KILL_ON_JOB_CLOSE Job is given to the observer.
  JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits{};
  limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_ACTIVE_PROCESS | JOB_OBJECT_LIMIT_JOB_MEMORY;
  limits.BasicLimitInformation.ActiveProcessLimit = pids; limits.JobMemoryLimit = memory;
  JOBOBJECT_CPU_RATE_CONTROL_INFORMATION cpu{}; cpu.ControlFlags = windows_execution::requiredCpu; cpu.CpuRate = rate;
  need(SetInformationJobObject(h, JobObjectExtendedLimitInformation, &limits, sizeof(limits))
    && SetInformationJobObject(h, JobObjectCpuRateControlInformation, &cpu, sizeof(cpu)));
  JOBOBJECT_EXTENDED_LIMIT_INFORMATION actual{}; JOBOBJECT_CPU_RATE_CONTROL_INFORMATION actualCpu{};
  need(QueryInformationJobObject(h, JobObjectExtendedLimitInformation, &actual, sizeof(actual), nullptr)
    && QueryInformationJobObject(h, JobObjectCpuRateControlInformation, &actualCpu, sizeof(actualCpu), nullptr)
    && actual.BasicLimitInformation.LimitFlags == limits.BasicLimitInformation.LimitFlags && actual.JobMemoryLimit == memory
    && actual.BasicLimitInformation.ActiveProcessLimit == pids && actualCpu.ControlFlags == cpu.ControlFlags && actualCpu.CpuRate == rate);
}
static napi_value start(napi_env env, napi_value* args) {
  auto& journal = checkedJournal(env, args[0]);
  auto work = windows_execution::Original<windows_execution::Work>(env, args[1], windows_execution::workTag);
  const auto slot = slotNumber(env, args[2]); Binding packet{}; packet.magic = windows_observation::bindingMagic;
  ids(packet.source, env, args[3], args[4]);
  const auto mem = static_cast<SIZE_T>(windows_execution::Limit(env, args[5], 9007199254740991.0));
  const auto pids = static_cast<DWORD>(windows_execution::Limit(env, args[6], 2147483647));
  const auto cpu = static_cast<DWORD>(windows_execution::Limit(env, args[7], 10000));
  const auto key = Text(env, args[8]);
  need(key.size() == 64 && key.find_first_not_of("0123456789abcdef") == std::string::npos);
  need(work->launcher.value && work->job.value && work->root.value && !work->mxcGranted && !work->stopping
    && !windows_execution::RootExited(*work) && WaitForSingleObject(work->launcher.value, 0) == WAIT_TIMEOUT);
  windows_execution::CheckLimits(*work->parent);
  windows_execution::Membership(*work, work->root.value);
  windows_execution::Membership(*work, work->launcher.value);
  const auto launcher = Inspect(static_cast<int>(GetProcessId(work->launcher.value)));
  need(launcher.pid && launcher.parent == static_cast<int>(GetCurrentProcessId()) && launcher.owner == journal.owner
    && work->identity.pid && work->identity.parent == launcher.pid && work->identity.owner == journal.owner);
  const std::wstring exe = PrivateFilePath(launcher.executable);
  const std::wstring tail = L"\\bin\\crabot.exe";
  need(exe.size() > tail.size() && CompareStringOrdinal(exe.c_str() + exe.size() - tail.size(), -1, tail.c_str(), -1, TRUE) == CSTR_EQUAL);
  packet.source.core = GetCurrentProcessId(); packet.source.coreBorn = birth(GetCurrentProcess());
  packet.source.mxc = GetProcessId(work->root.value); packet.source.mxcBorn = birth(work->root.value);

  Handle side, file;
  side.value = CreateJobObjectW(nullptr, nullptr); need(side.value != nullptr);
  observationJob(side.value, mem, pids, cpu);
  std::string fileId;
  need(slotFile(journal, slot, GENERIC_READ | GENERIC_WRITE, true, file, fileId));
  windows_execution::JobAttributes attr; SIZE_T bytes = 0;
  InitializeProcThreadAttributeList(nullptr, 1, 0, &bytes); need(bytes && bytes <= 65536);
  attr.storage.resize(bytes); auto ptr = reinterpret_cast<LPPROC_THREAD_ATTRIBUTE_LIST>(attr.storage.data());
  need(InitializeProcThreadAttributeList(ptr, 1, 0, &bytes)); attr.list = ptr;
  need(UpdateProcThreadAttribute(ptr, 0, PROC_THREAD_ATTRIBUTE_JOB_LIST, &side.value, sizeof(HANDLE), nullptr, nullptr));
  STARTUPINFOEXW si{}; si.StartupInfo.cb = sizeof(si); si.lpAttributeList = ptr;
  std::wstring command = L"\"" + exe + L"\" _execution-user-work-observe " + std::wstring(key.begin(), key.end());
  const auto environment = windows_execution::Environment(journal.directory);
  PROCESS_INFORMATION child{};
  // The child starts bounded and waits briefly for our authenticated fixed packet. It
  // cannot be stranded suspended if the original Core exits during this narrow window.
  need(CreateProcessW(exe.c_str(), command.data(), nullptr, nullptr, FALSE, CREATE_NO_WINDOW | CREATE_UNICODE_ENVIRONMENT | EXTENDED_STARTUPINFO_PRESENT,
    const_cast<wchar_t*>(environment.c_str()), journal.directory.c_str(), &si.StartupInfo, &child));
  Handle process, thread; process.value = child.hProcess; thread.value = child.hThread;
  const auto observer = Inspect(static_cast<int>(child.dwProcessId));
  BOOL member = FALSE;
  need(observer.pid == static_cast<int>(child.dwProcessId) && observer.parent == static_cast<int>(GetCurrentProcessId()) && observer.owner == journal.owner
    && CompareStringOrdinal(PrivateFilePath(observer.executable).c_str(), -1, exe.c_str(), -1, TRUE) == CSTR_EQUAL
    && windows_setting::localLogon(process.value) == windows_setting::localLogon(GetCurrentProcess())
    && IsProcessInJob(process.value, side.value, &member) && member
    && IsProcessInJob(process.value, work->parent->job.value, &member) && !member);
  packet.source.observer = child.dwProcessId; packet.source.observerBorn = birth(process.value);
  need(windows_observation::valid(packet.source));
  packet.job = copyTo(process.value, work->job.value, JOB_OBJECT_QUERY);
  packet.process = copyTo(process.value, work->root.value, SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION);
  packet.output = copyTo(process.value, file.value, GENERIC_WRITE | FILE_READ_ATTRIBUTES);
  napi_value out, message; need(napi_create_object(env, &out) == napi_ok);
  need(napi_create_buffer_copy(env, sizeof(packet), &packet, nullptr, &message) == napi_ok);
  Property(env, out, "mxc", Object(env, work->identity)); Property(env, out, "process", Object(env, observer));
  Property(env, out, "result_id", String(env, fileId)); Property(env, out, "packet", message); return out;
}

static bool readResult(HANDLE file, Result& result) {
  LARGE_INTEGER size{}; need(GetFileSizeEx(file, &size));
  if (size.QuadPart != sizeof(result)) return false;
  LARGE_INTEGER start{}; DWORD n = 0;
  need(SetFilePointerEx(file, start, nullptr, FILE_BEGIN));
  need(ReadFile(file, &result, sizeof(result), &n, nullptr) && n == sizeof(result));
  return result.magic == windows_observation::resultMagic && result.completed == windows_observation::resultMagic
    && result.inverse == ~result.exitCode && windows_observation::valid(result.source);
}
static bool exited(DWORD pid, ULONGLONG started) {
  Handle process; process.value = OpenProcess(SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
  if (!process.value) return GetLastError() == ERROR_INVALID_PARAMETER;
  const auto when = birth(process.value);
  if (when != started) return when > started;
  return WaitForSingleObject(process.value, 0) == WAIT_OBJECT_0;
}
static std::string key(const char bytes[36]) { return std::string(bytes, 36); }

static napi_value field(napi_env env, napi_value object, const char* name) {
  napi_value value;
  need(napi_get_named_property(env, object, name, &value) == napi_ok);
  return value;
}
struct OriginalRow {
  windows_observation::Source source{};
  std::string fileId;
};
static OriginalRow expectedRow(napi_env env, napi_value row) {
  OriginalRow result;
  auto& source = result.source;
  ids(source, env, field(env, row, "work_id"), field(env, row, "boot_id"));
  auto process = [&](const char* name) {
    auto original = field(env, row, name);
    const auto pid = static_cast<DWORD>(windows_execution::Limit(env, field(env, original, "pid"), 0x7fffffff));
    const auto started = Text(env, field(env, original, "started"));
    need(!started.empty() && started.size() <= 20);
    const auto born = std::stoull(started);
    need(std::to_string(born) == started);
    return std::make_pair(pid, born);
  };
  const auto core = process("core"), mxc = process("mxc"), observer = process("observer");
  source.core = core.first; source.coreBorn = core.second;
  source.mxc = mxc.first; source.mxcBorn = mxc.second;
  source.observer = observer.first; source.observerBorn = observer.second;
  need(windows_observation::valid(source));
  result.fileId = Text(env, field(env, field(env, row, "observer"), "result_id"));
  return result;
}

static napi_value read(napi_env env, napi_value* args) {
  auto& journal = checkedJournal(env, args[0]);
  const auto slot = slotNumber(env, args[1]);
  napi_valuetype kind;
  need(napi_typeof(env, args[2], &kind) == napi_ok && (kind == napi_null || kind == napi_object));
  const bool metadata = kind == napi_null;
  Handle file; std::string fileId; napi_value out;
  if (!slotFile(journal, slot, metadata ? FILE_READ_ATTRIBUTES : GENERIC_READ | GENERIC_WRITE, false, file, fileId)) {
    napi_get_null(env, &out); return out;
  }
  need(napi_create_object(env, &out) == napi_ok);
  Property(env, out, "file_id", String(env, fileId));
  if (metadata) return out;
  const auto original = expectedRow(env, args[2]);
  Result result{};
  if (!windows_observation::originalObserverExited(result, original.source, fileId == original.fileId,
        [&](Result& out) { return readResult(file.value, out); }, exited)) return out;
  need(FlushFileBuffers(file.value));
  Result again{};
  need(readResult(file.value, again) && memcmp(&result, &again, sizeof(result)) == 0);
  const auto& r = original.source;
  Property(env,out,"work_id",String(env,key(r.work))); Property(env,out,"boot_id",String(env,key(r.boot)));
  Property(env,out,"core_pid",windows_execution::Numeric(env,r.core)); Property(env,out,"core_started",String(env,std::to_string(r.coreBorn)));
  napi_value gone; napi_get_boolean(env,exited(r.core,r.coreBorn),&gone); Property(env,out,"core_exited",gone);
  Property(env,out,"mxc_pid",windows_execution::Numeric(env,r.mxc)); Property(env,out,"mxc_started",String(env,std::to_string(r.mxcBorn)));
  Property(env,out,"observer_pid",windows_execution::Numeric(env,r.observer)); Property(env,out,"observer_started",String(env,std::to_string(r.observerBorn)));
  Property(env,out,"active_processes",windows_execution::Numeric(env,0)); Property(env,out,"exit_code",windows_execution::Numeric(env,result.exitCode));
  napi_value yes; napi_get_boolean(env,true,&yes); Property(env,out,"observer_exited",yes); return out;
}
static napi_value retire(napi_env env, napi_value* args) {
  auto& journal = checkedJournal(env, args[0]);
  const auto slot = slotNumber(env, args[1]);
  const auto row = args[2];
  need(Text(env, field(env, row, "phase")) == "settled");
  const auto original = expectedRow(env, row);
  double proof = -1;
  need(napi_get_value_double(env, field(env, row, "proof"), &proof) == napi_ok);
  Handle file; std::string fileId; Result result{};
  need(slotFile(journal, slot, GENERIC_READ | DELETE, false, file, fileId)
    && windows_observation::originalObserverExited(result, original.source, fileId == original.fileId,
         [&](Result& out) { return readResult(file.value, out) && out.exitCode == proof; }, exited));
  FILE_DISPOSITION_INFO dispose{}; dispose.DeleteFile=TRUE;
  need(SetFileInformationByHandle(file.value,FileDispositionInfo,&dispose,sizeof(dispose)));
  file.close(); napi_value yes; napi_get_boolean(env,true,&yes); return yes;
}
static void Register(napi_env env, napi_value exports) {
  using windows_work_journal::call;
  const struct {const char* name; napi_callback fn;} methods[] = {
    {"startWindowsWorkObserver",call<9,start>},{"readWindowsWorkObservation",call<3,read>},{"retireWindowsWorkObservation",call<3,retire>}
  };
  for (const auto& m : methods) {
    napi_value fn; if (napi_create_function(env,m.name,NAPI_AUTO_LENGTH,m.fn,nullptr,&fn)==napi_ok) napi_set_named_property(env,exports,m.name,fn);
  }
}
}
#endif
