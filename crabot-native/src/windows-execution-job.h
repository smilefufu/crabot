#ifdef _WIN32
#include <memory>

// These handles belong to the trusted Windows execution owner. The instance job
// bounds every workload together. A nested, private job allows cancellation of
// one original tree without terminating another workload in the instance.
namespace windows_execution {
struct Budget {
  SIZE_T memory;
  DWORD processes, cpu;
};
struct JobHandle {
  HANDLE value = nullptr;
  ~JobHandle() { if (value) CloseHandle(value); }
  JobHandle() = default;
  JobHandle(const JobHandle&) = delete;
  JobHandle& operator=(const JobHandle&) = delete;
};
struct Scope {
  JobHandle job;
  Budget limit{};
};
struct Work {
  std::shared_ptr<Scope> parent;
  JobHandle root, thread, job, launcher;
  std::wstring mxcImage;
  bool mxcGranted = false;
  std::vector<std::unique_ptr<JobHandle>> materials;
  Identity identity;
  bool attempted = false, prepared = false, resumed = false, stopping = false;
};
static const napi_type_tag scopeTag = {0x437261626f745769ULL, 0x6e4a6f6253636f70ULL};
static const napi_type_tag workTag = {0x437261626f745769ULL, 0x6e4a6f62576f726bULL};

static void Check(BOOL ok, const char* action) {
  if (!ok) throw ProcessJobError(action, GetLastError());
}
static double Limit(napi_env env, napi_value value, double maximum) {
  double n = 0;
  if (napi_get_value_double(env, value, &n) != napi_ok || !std::isfinite(n) || floor(n) != n || n < 1 || n > maximum)
    throw std::runtime_error("Invalid Windows execution limit");
  return n;
}
static napi_value Numeric(napi_env env, double number) {
  napi_value value; napi_create_double(env, number, &value); return value;
}
template<typename T> static napi_value Own(napi_env env, std::unique_ptr<T> object, const napi_type_tag& tag) {
  napi_value result;
  if (napi_create_object(env, &result) != napi_ok || napi_type_tag_object(env, result, &tag) != napi_ok
    || napi_wrap(env, result, object.get(), [](napi_env, void* p, void*) { delete static_cast<T*>(p); }, nullptr, nullptr) != napi_ok)
    throw std::runtime_error("Cannot retain Windows execution owner");
  object.release(); return result;
}
template<typename T> static T* Original(napi_env env, napi_value value, const napi_type_tag& tag) {
  bool tagged = false; void* result = nullptr;
  if (napi_check_object_type_tag(env, value, &tag, &tagged) != napi_ok || !tagged
    || napi_unwrap(env, value, &result) != napi_ok || !result) throw std::runtime_error("Expected original Windows execution owner");
  return static_cast<T*>(result);
}
constexpr DWORD requiredLimits = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_ACTIVE_PROCESS | JOB_OBJECT_LIMIT_JOB_MEMORY;
constexpr DWORD requiredCpu = JOB_OBJECT_CPU_RATE_CONTROL_ENABLE | JOB_OBJECT_CPU_RATE_CONTROL_HARD_CAP;
static void CheckLimits(const Scope& scope) {
  JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits{};
  JOBOBJECT_CPU_RATE_CONTROL_INFORMATION cpu{};
  Check(QueryInformationJobObject(scope.job.value, JobObjectExtendedLimitInformation, &limits, sizeof(limits), nullptr), "Read Windows instance limits");
  Check(QueryInformationJobObject(scope.job.value, JobObjectCpuRateControlInformation, &cpu, sizeof(cpu), nullptr), "Read Windows instance CPU limit");
  if (limits.BasicLimitInformation.LimitFlags != requiredLimits || limits.JobMemoryLimit != scope.limit.memory
    || limits.BasicLimitInformation.ActiveProcessLimit != scope.limit.processes || cpu.ControlFlags != requiredCpu || cpu.CpuRate != scope.limit.cpu)
    throw std::runtime_error("Windows instance limits differ from the original budget");
}
static DWORD Active(HANDLE job) {
  JOBOBJECT_BASIC_ACCOUNTING_INFORMATION count{};
  Check(QueryInformationJobObject(job, JobObjectBasicAccountingInformation, &count, sizeof(count), nullptr), "Read original Windows job accounting");
  return count.ActiveProcesses;
}
static bool HasProcessCapacity(napi_env env, const Scope& scope, unsigned additional) {
  if (static_cast<uint64_t>(Active(scope.job.value)) + additional <= scope.limit.processes) return true;
  napi_throw_error(env, "CAPACITY_WAIT", "Windows work capacity is unavailable");
  return false;
}
static napi_value StandardUser(napi_env env, napi_value*) {
  JobHandle primary, membership;
  Check(OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY | TOKEN_DUPLICATE, &primary.value), "Inspect original Windows execution token");
  Check(DuplicateToken(primary.value, SecurityIdentification, &membership.value), "Inspect original Windows group membership");
  BYTE admin[SECURITY_MAX_SID_SIZE]; DWORD bytes = sizeof(admin);
  Check(CreateWellKnownSid(WinBuiltinAdministratorsSid, nullptr, admin, &bytes), "Identify Windows administrators");
  BOOL elevatedGroup = FALSE;
  Check(CheckTokenMembership(membership.value, admin, &elevatedGroup), "Inspect original Windows administrative membership");
  DWORD session = 0, size = 0;
  Check(GetTokenInformation(primary.value, TokenSessionId, &session, sizeof(session), &size), "Inspect original Windows session");
  TOKEN_ELEVATION elevation{};
  Check(GetTokenInformation(primary.value, TokenElevation, &elevation, sizeof(elevation), &size), "Inspect original Windows token elevation");
  DWORD groupBytes = 0;
  GetTokenInformation(primary.value, TokenGroups, nullptr, 0, &groupBytes);
  Check(GetLastError() == ERROR_INSUFFICIENT_BUFFER && groupBytes >= offsetof(TOKEN_GROUPS, Groups), "Measure original Windows logon groups");
  std::vector<BYTE> groupData(groupBytes);
  Check(GetTokenInformation(primary.value, TokenGroups, groupData.data(), groupBytes, &groupBytes), "Inspect original Windows logon groups");
  const auto* groups = reinterpret_cast<const TOKEN_GROUPS*>(groupData.data());
  bool interactive = false;
  for (DWORD i = 0; i < groups->GroupCount; ++i) {
    const auto& group = groups->Groups[i];
    if ((group.Attributes & SE_GROUP_ENABLED) && !(group.Attributes & SE_GROUP_USE_FOR_DENY_ONLY) && IsWellKnownSid(group.Sid, WinInteractiveSid)) {
      interactive = true;
      break;
    }
  }
  napi_value result;
  napi_get_boolean(env, interactive && session != 0 && !elevatedGroup && !elevation.TokenIsElevated && PrivateFileCurrentOwner() != "S-1-5-18", &result);
  return result;
}
static void Membership(const Work& w, HANDLE process) {
  BOOL parent = FALSE, local = FALSE;
  Check(IsProcessInJob(process, w.parent->job.value, &parent), "Check Windows instance membership");
  Check(IsProcessInJob(process, w.job.value, &local), "Check original Windows work membership");
  if (!parent || !local) throw std::runtime_error("Windows process is outside its original jobs");
}
static napi_value Create(napi_env env, napi_value* args) {
  auto scope = std::make_shared<Scope>();
  scope->limit = {static_cast<SIZE_T>(Limit(env, args[0], 9007199254740991.0)), static_cast<DWORD>(Limit(env, args[1], 2147483647)),
                  static_cast<DWORD>(Limit(env, args[2], 10000))};
  scope->job.value = CreateJobObjectW(nullptr, nullptr);
  Check(scope->job.value != nullptr, "Create Windows instance job");
  JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits{};
  limits.BasicLimitInformation.LimitFlags = requiredLimits;
  limits.BasicLimitInformation.ActiveProcessLimit = scope->limit.processes;
  limits.JobMemoryLimit = scope->limit.memory;
  JOBOBJECT_CPU_RATE_CONTROL_INFORMATION cpu{}; cpu.ControlFlags = requiredCpu; cpu.CpuRate = scope->limit.cpu;
  Check(SetInformationJobObject(scope->job.value, JobObjectExtendedLimitInformation, &limits, sizeof(limits)), "Set aggregate memory and process limits");
  Check(SetInformationJobObject(scope->job.value, JobObjectCpuRateControlInformation, &cpu, sizeof(cpu)), "Set aggregate CPU hard limit");
  CheckLimits(*scope);
  return Own(env, std::make_unique<std::shared_ptr<Scope>>(scope), scopeTag);
}
static std::wstring FullLocalPath(napi_env env, napi_value arg) {
  const auto value = WindowsProcessArgument(env, arg);
  if (value.size() < 3 || !(value[1] == L':' && value[2] == L'\\') || value.find_first_of(L"\"\r\n") != std::wstring::npos)
    throw std::runtime_error("Expected an absolute local Windows execution path");
  std::vector<wchar_t> full(32768);
  const auto n = GetFullPathNameW(value.c_str(), static_cast<DWORD>(full.size()), full.data(), nullptr);
  if (!n || n >= full.size() || value != std::wstring(full.data(), n)) throw std::runtime_error("Windows execution path is not canonical");
  return value;
}
static std::wstring Environment(const std::wstring& privateDir) {
  wchar_t win[32768], sys[32768];
  const auto w = GetWindowsDirectoryW(win, 32768), s = GetSystemDirectoryW(sys, 32768);
  if (!w || w >= 32768 || !s || s >= 32768) throw std::runtime_error("Cannot resolve fixed Windows environment");
  std::wstring block;
  for (const std::wstring& item : {L"LOCALAPPDATA=" + privateDir, L"Path=" + std::wstring(sys), L"SystemRoot=" + std::wstring(win),
                                   L"TEMP=" + privateDir, L"TMP=" + privateDir, L"WINDIR=" + std::wstring(win)}) {
    block.append(item); block.push_back(0);
  }
  return block; // c_str() provides the second terminal NUL.
}
static void PinMaterial(Work& work, const std::wstring& file) {
  auto pin = std::make_unique<JobHandle>();
  pin->value = CreateFileW(file.c_str(), GENERIC_READ, FILE_SHARE_READ, nullptr, OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT, nullptr);
  if (pin->value == INVALID_HANDLE_VALUE) { pin->value = nullptr; throw ProcessJobError("Pin original Windows workload material", GetLastError()); }
  BY_HANDLE_FILE_INFORMATION info{};
  Check(GetFileInformationByHandle(pin->value, &info), "Identify original Windows workload material");
  if ((info.dwFileAttributes & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT)) || GetFileType(pin->value) != FILE_TYPE_DISK)
    throw std::runtime_error("Windows workload material must be an ordinary file");
  work.materials.push_back(std::move(pin));
}
struct JobAttributes {
  LPPROC_THREAD_ATTRIBUTE_LIST list = nullptr;
  std::vector<unsigned char> storage;
  ~JobAttributes() { if (list) DeleteProcThreadAttributeList(list); }
};
static napi_value Reserve(napi_env env, napi_value* args) {
  auto scope = *Original<std::shared_ptr<Scope>>(env, args[0], scopeTag);
  if (!scope) throw std::runtime_error("Windows instance job is closed");
  CheckLimits(*scope);
  if (!HasProcessCapacity(env, *scope, 1)) return nullptr;
  auto w = std::make_unique<Work>();
  w->parent = scope;
  w->job.value = CreateJobObjectW(nullptr, nullptr); Check(w->job.value != nullptr, "Create original Windows work job");
  JOBOBJECT_EXTENDED_LIMIT_INFORMATION task{}; task.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
  Check(SetInformationJobObject(w->job.value, JobObjectExtendedLimitInformation, &task, sizeof(task)), "Bind Windows work lifetime");
  JOBOBJECT_EXTENDED_LIMIT_INFORMATION actual{};
  Check(QueryInformationJobObject(w->job.value, JobObjectExtendedLimitInformation, &actual, sizeof(actual), nullptr), "Read Windows work lifetime");
  if (actual.BasicLimitInformation.LimitFlags != JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE) throw std::runtime_error("Unexpected Windows work job limits");
  return Own(env, std::move(w), workTag);
}
static napi_value PrepareProcess(napi_env env, napi_value* args, unsigned slots) {
  auto w = Original<Work>(env, args[0], workTag);
  if (!w->job.value || w->attempted || w->stopping) throw std::runtime_error("Windows work cannot be prepared again");
  w->attempted = true;
  CheckLimits(*w->parent);
  const auto image = FullLocalPath(env, args[1]), cwd = FullLocalPath(env, args[3]);
  std::wstring command = WindowsQuoteProcessArgument(image);
  uint32_t length = 0;
  if (napi_get_array_length(env, args[2], &length) != napi_ok || length > 128) throw std::runtime_error("Invalid Windows workload arguments");
  for (uint32_t i = 0; i < length; i++) {
    napi_value arg; napi_get_element(env, args[2], i, &arg);
    command += L" " + WindowsQuoteProcessArgument(WindowsProcessArgument(env, arg));
    if (command.size() >= 32767) throw std::runtime_error("Windows workload arguments exceed the OS limit");
  }
  PinMaterial(*w, image);
  uint32_t count = 0;
  if (napi_get_array_length(env, args[4], &count) != napi_ok || count > 8) throw std::runtime_error("Invalid Windows work materials");
  for (uint32_t i = 0; i < count; i++) {
    napi_value material; napi_get_element(env, args[4], i, &material);
    PinMaterial(*w, FullLocalPath(env, material));
  }
  HANDLE jobs[] = {w->parent->job.value, w->job.value};
  JobAttributes attr; SIZE_T size = 0;
  InitializeProcThreadAttributeList(nullptr, 1, 0, &size);
  if (!size || size > 65536) throw std::runtime_error("Cannot size Windows job-list attribute");
  attr.storage.resize(size);
  auto entry = reinterpret_cast<LPPROC_THREAD_ATTRIBUTE_LIST>(attr.storage.data());
  Check(InitializeProcThreadAttributeList(entry, 1, 0, &size), "Initialize Windows job-list attribute");
  attr.list = entry;
  Check(UpdateProcThreadAttribute(entry, 0, PROC_THREAD_ATTRIBUTE_JOB_LIST, jobs, sizeof(jobs), nullptr, nullptr), "Bind both original Windows jobs before launch");
  STARTUPINFOEXW startup{}; startup.StartupInfo.cb = sizeof(startup); startup.lpAttributeList = entry;
  PROCESS_INFORMATION child{}; auto environment = Environment(cwd);
  if (!HasProcessCapacity(env, *w->parent, slots)) return nullptr;
  Check(CreateProcessW(image.c_str(), command.data(), nullptr, nullptr, FALSE,
    CREATE_SUSPENDED | CREATE_NO_WINDOW | CREATE_UNICODE_ENVIRONMENT | EXTENDED_STARTUPINFO_PRESENT,
    environment.data(), cwd.c_str(), &startup.StartupInfo, &child), "Prepare suspended Windows work");
  w->root.value = child.hProcess; w->thread.value = child.hThread;
  Membership(*w, w->root.value);
  w->identity = Inspect(static_cast<int>(child.dwProcessId));
  if (!w->identity.pid || w->identity.parent != static_cast<int>(GetCurrentProcessId()) || w->identity.owner != PrivateFileCurrentOwner())
    throw std::runtime_error("Original Windows workload identity is unavailable");
  const auto actualImage = PrivateFilePath(w->identity.executable);
  if (CompareStringOrdinal(actualImage.c_str(), -1, image.c_str(), -1, TRUE) != CSTR_EQUAL)
    throw std::runtime_error("Original Windows workload image changed");
  if (!HasProcessCapacity(env, *w->parent, slots - 1)) return nullptr;
  w->prepared = true;
  napi_value result; napi_get_undefined(env, &result); return result;
}
static napi_value Prepare(napi_env env, napi_value* args) { return PrepareProcess(env, args, 1); }
static bool RootExited(const Work& work) {
  if (!work.root.value) return true; // CreateProcess did not return a process handle.
  DWORD state = WaitForSingleObject(work.root.value, 0);
  if (state != WAIT_OBJECT_0 && state != WAIT_TIMEOUT) throw ProcessJobError("Observe original Windows process", GetLastError());
  return state == WAIT_OBJECT_0;
}
static napi_value Resume(napi_env env, napi_value* args) {
  auto w = Original<Work>(env, args[0], workTag);
  if (!w->job.value || !w->prepared || w->resumed || w->stopping || RootExited(*w)) throw std::runtime_error("Windows work cannot be resumed");
  CheckLimits(*w->parent); Membership(*w, w->root.value);
  if (!HasProcessCapacity(env, *w->parent, w->mxcImage.empty() ? 0 : 1)) return nullptr;
  w->resumed = true;
  if (ResumeThread(w->thread.value) != 1) {
    w->stopping = true;
    Check(TerminateJobObject(w->job.value, 1), "Stop Windows work after uncertain resume");
    throw std::runtime_error("Windows work resume remains unverified");
  }
  napi_value result; napi_get_undefined(env, &result); return result;
}
#include "windows-mxc-job.h"
#include "windows-mxc-pipe-io.h"
static napi_value Observe(napi_env env, napi_value* args) {
  auto w = Original<Work>(env, args[0], workTag);
  if (!w->job.value) throw std::runtime_error("Windows work is closed");
  CheckLimits(*w->parent);
  const bool exited = RootExited(*w);
  const auto active = Active(w->job.value);
  if (w->prepared && !exited) Membership(*w, w->root.value);
  const bool stopped = (w->stopping || w->prepared) && exited && !active;
  napi_value result, code; napi_create_object(env, &result); napi_get_null(env, &code);
  if (exited && w->root.value && (w->mxcImage.empty() || w->launcher.value)) { DWORD value; Check(GetExitCodeProcess(w->root.value, &value), "Read original Windows exit"); code = Numeric(env, value); }
  Property(env, result, "process", Object(env, w->identity)); Property(env, result, "exit_code", code);
  const char* state = stopped ? "stopped" : w->stopping ? "stopping" : w->resumed ? "running"
    : w->prepared ? "prepared" : w->attempted ? "unconfirmed" : "reserved";
  Property(env, result, "state", String(env, state));
  Property(env, result, "active_processes", Numeric(env, active));
  Property(env, result, "instance_active_processes", Numeric(env, Active(w->parent->job.value)));
  Property(env, result, "memory_bytes", Numeric(env, static_cast<double>(w->parent->limit.memory)));
  Property(env, result, "pids", Numeric(env, w->parent->limit.processes));
  Property(env, result, "cpu_rate", Numeric(env, w->parent->limit.cpu));
  return result;
}
static napi_value Terminate(napi_env env, napi_value* args) {
  auto w = Original<Work>(env, args[0], workTag);
  if (!w->job.value) throw std::runtime_error("Windows work is closed");
  w->stopping = true;
  if (!RootExited(*w) || Active(w->job.value)) Check(TerminateJobObject(w->job.value, 1), "Cancel original Windows work job");
  napi_value result; napi_get_undefined(env, &result); return result;
}
static napi_value CloseWork(napi_env env, napi_value* args) {
  auto w = Original<Work>(env, args[0], workTag);
  if (w->job.value) {
    if ((!w->stopping && !w->prepared) || !RootExited(*w) || Active(w->job.value)) throw std::runtime_error("Original Windows work tree has not exited");
    CloseHandle(w->job.value); w->job.value = nullptr;
    if (w->root.value) { CloseHandle(w->root.value); w->root.value = nullptr; }
    if (w->thread.value) { CloseHandle(w->thread.value); w->thread.value = nullptr; }
    if (w->launcher.value) { CloseHandle(w->launcher.value); w->launcher.value = nullptr; }
    w->materials.clear();
    w->parent.reset();
  }
  napi_value result; napi_get_undefined(env, &result); return result;
}
static napi_value CloseScope(napi_env env, napi_value* args) {
  auto owner = Original<std::shared_ptr<Scope>>(env, args[0], scopeTag);
  if (*owner && (owner->use_count() != 1 || Active((*owner)->job.value))) throw std::runtime_error("Windows instance has retained work");
  owner->reset(); napi_value result; napi_get_undefined(env, &result); return result;
}
template<size_t count, napi_value (*fn)(napi_env,napi_value*)> static napi_value Call(napi_env env, napi_callback_info info) {
  try {
    size_t n = count + 1; napi_value args[count + 1];
    if (napi_get_cb_info(env, info, &n, args, nullptr, nullptr) != napi_ok || n != count) throw std::runtime_error("Invalid Windows execution arguments");
    return fn(env, args);
  } catch (const std::exception& e) { napi_throw_error(env, "CRABOT_WINDOWS_EXECUTION_JOB", e.what()); return nullptr; }
}
static void Register(napi_env env, napi_value exports) {
  napi_property_descriptor methods[] = {
    {"isWindowsExecutionStandardUser", nullptr, Call<0,StandardUser>, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"createWindowsExecutionScope", nullptr, Call<3,Create>, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"reserveWindowsExecutionWork", nullptr, Call<1,Reserve>, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"prepareWindowsExecutionWork", nullptr, Call<5,Prepare>, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"prepareWindowsMxcHandoff", nullptr, Call<5,PrepareMxc>, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"bindWindowsMxcHandoff", nullptr, Call<2,BindMxc>, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"verifyWindowsMxcHandoff", nullptr, Call<1,VerifyMxc>, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"readWindowsMxcPipe", nullptr, Call<1,ReadMxcPipe>, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"writeWindowsMxcPipe", nullptr, Call<2,WriteMxcPipe>, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"closeWindowsMxcPipe", nullptr, Call<1,CloseMxcPipe>, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"windowsMxcLauncherExited", nullptr, Call<1,LauncherExited>, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"observeWindowsExecutionWork", nullptr, Call<1,Observe>, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"resumeWindowsExecutionWork", nullptr, Call<1,Resume>, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"terminateWindowsExecutionWork", nullptr, Call<1,Terminate>, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"closeWindowsExecutionWork", nullptr, Call<1,CloseWork>, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"closeWindowsExecutionScope", nullptr, Call<1,CloseScope>, nullptr, nullptr, nullptr, napi_default, nullptr},
  };
  napi_define_properties(env, exports, sizeof(methods)/sizeof(methods[0]), methods);
}
}
#endif
