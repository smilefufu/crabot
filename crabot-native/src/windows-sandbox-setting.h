#pragma once
#ifdef _WIN32
#include "windows-setting-logon.h"

namespace windows_setting {
struct LocalMemory {
  HLOCAL p = nullptr;
  ~LocalMemory() { if (p) LocalFree(p); }
};
struct SettingsFiles {
  Handle lock, database, image;
  std::wstring imagePath;
  std::string sid, machine, fileId;
  void close() { image.close(); database.close(); lock.close(); }
};
static const napi_type_tag filesTag = { 0x637261626f747773ULL, 0x657474696e677331ULL };

static std::string machineIdentity() {
  wchar_t value[37]{};
  DWORD size = sizeof(value);
  require(RegGetValueW(HKEY_LOCAL_MACHINE, L"SOFTWARE\\Microsoft\\Cryptography", L"MachineGuid",
    RRF_RT_REG_SZ | RRF_SUBKEY_WOW6464KEY, nullptr, value, &size) == ERROR_SUCCESS && size == sizeof(value) && value[36] == 0);
  std::string result;
  for (size_t i = 0; i < 36; ++i) {
    auto ch = value[i];
    if (ch >= L'A' && ch <= L'F') ch = ch - L'A' + L'a';
    const bool dash = i == 8 || i == 13 || i == 18 || i == 23;
    require(dash ? ch == L'-' : (ch >= L'0' && ch <= L'9') || (ch >= L'a' && ch <= L'f'));
    result.push_back(static_cast<char>(ch));
  }
  return result;
}

// Inspect the object on the retained handle, including its protected owner-only DACL.
static void privateAcl(HANDLE file, const std::string& sid, bool directory) {
  PSID owner = nullptr;
  PACL acl = nullptr;
  LocalMemory descriptor, wanted;
  require(ConvertStringSidToSidA(sid.c_str(), reinterpret_cast<PSID*>(&wanted.p)));
  require(GetSecurityInfo(file, SE_FILE_OBJECT, OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION,
    &owner, nullptr, &acl, nullptr, reinterpret_cast<PSECURITY_DESCRIPTOR*>(&descriptor.p)) == ERROR_SUCCESS);
  SECURITY_DESCRIPTOR_CONTROL flags{}; DWORD revision = 0; void* raw = nullptr;
  require(owner && EqualSid(owner, wanted.p) && acl && IsValidAcl(acl) && acl->AceCount == 1
    && GetSecurityDescriptorControl(descriptor.p, &flags, &revision) && (flags & SE_DACL_PROTECTED) && GetAce(acl, 0, &raw));
  const auto ace = static_cast<ACCESS_ALLOWED_ACE*>(raw);
  require(ace->Header.AceType == ACCESS_ALLOWED_ACE_TYPE && !(ace->Header.AceFlags & INHERIT_ONLY_ACE)
    && ((ace->Mask & FILE_ALL_ACCESS) == FILE_ALL_ACCESS || (ace->Mask & GENERIC_ALL))
    && EqualSid(&ace->SidStart, wanted.p));
  if (directory) require((ace->Header.AceFlags & (OBJECT_INHERIT_ACE | CONTAINER_INHERIT_ACE)) == (OBJECT_INHERIT_ACE | CONTAINER_INHERIT_ACE));
}

static std::string regularId(HANDLE file, ULONGLONG maximum) {
  FILE_ATTRIBUTE_TAG_INFO attr{}; FILE_STANDARD_INFO standard{}; FILE_ID_INFO id{};
  require(file && file != INVALID_HANDLE_VALUE && GetFileType(file) == FILE_TYPE_DISK
    && GetFileInformationByHandleEx(file, FileAttributeTagInfo, &attr, sizeof(attr))
    && !(attr.FileAttributes & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT))
    && GetFileInformationByHandleEx(file, FileStandardInfo, &standard, sizeof(standard)) && !standard.Directory && !standard.DeletePending
    && standard.NumberOfLinks == 1 && standard.EndOfFile.QuadPart >= 0 && static_cast<ULONGLONG>(standard.EndOfFile.QuadPart) <= maximum
    && GetFileInformationByHandleEx(file, FileIdInfo, &id, sizeof(id)));
  bool nonzero = false; for (auto byte : id.FileId.Identifier) if (byte) nonzero = true;
  require(nonzero);
  return DirectoryIdText(id);
}

static bool present(const std::wstring& path) {
  if (GetFileAttributesW(path.c_str()) != INVALID_FILE_ATTRIBUTES) return true;
  require(GetLastError() == ERROR_FILE_NOT_FOUND);
  return false;
}
static void openFile(Handle& handle, const std::wstring& path, DWORD share, const std::string& sid, bool fresh) {
  LocalMemory acl;
  const auto sddl = "O:" + sid + "D:P(A;;GA;;;" + sid + ")";
  require(ConvertStringSecurityDescriptorToSecurityDescriptorA(sddl.c_str(), SDDL_REVISION_1,
    reinterpret_cast<PSECURITY_DESCRIPTOR*>(&acl.p), nullptr));
  SECURITY_ATTRIBUTES attributes{ sizeof(attributes), acl.p, FALSE };
  // Attribute-only opens do not participate in Windows read/write share exclusion.
  const DWORD access = READ_CONTROL | (share == 0 ? GENERIC_READ : FILE_READ_ATTRIBUTES);
  handle.value = CreateFileW(path.c_str(), access, share, &attributes, fresh ? CREATE_NEW : OPEN_EXISTING,
    FILE_ATTRIBUTE_NORMAL | FILE_FLAG_OPEN_REPARSE_POINT, nullptr);
  require(handle.value != INVALID_HANDLE_VALUE);
  privateAcl(handle.value, sid, false);
}
static SettingsFiles* files(napi_env env, napi_value value, bool closed = false) {
  bool tagged = false; void* data = nullptr;
  require(napi_check_object_type_tag(env, value, &filesTag, &tagged) == napi_ok && tagged
    && napi_unwrap(env, value, &data) == napi_ok && data);
  auto result = static_cast<SettingsFiles*>(data);
  if (!closed) require(result->lock.value && result->database.value);
  return result;
}
static void inspect(SettingsFiles& f) {
  require(PrivateFileCurrentOwner() == f.sid && machineIdentity() == f.machine);
  privateAcl(f.lock.value, f.sid, false);
  privateAcl(f.database.value, f.sid, false);
  regularId(f.lock.value, 0);
  require(regularId(f.database.value, 65536) == f.fileId);
}
static napi_value info(napi_env env, SettingsFiles& f) {
  napi_value out; napi_create_object(env, &out);
  wchar_t systemRoot[MAX_PATH + 1]{};
  const UINT length = GetSystemWindowsDirectoryW(systemRoot, MAX_PATH + 1);
  napi_value root;
  require(length && length <= MAX_PATH && napi_create_string_utf16(env,
    reinterpret_cast<const char16_t*>(systemRoot), length, &root) == napi_ok);
  Property(env, out, "system_root", root);
  Property(env, out, "owner", String(env, f.sid));
  Property(env, out, "machine_id", String(env, f.machine));
  Property(env, out, "file_id", String(env, f.fileId));
  return out;
}
static napi_value open(napi_env env, napi_value* argv) {
  const auto pin = OwnedDirectoryPin(env, argv[0]);
  require(pin->path.size() >= 17 && pin->path.substr(pin->path.find_last_of(L'\\') + 1) == L"sandbox-settings");
  auto own = std::make_unique<SettingsFiles>();
  own->sid = PrivateFileCurrentOwner(); own->machine = machineIdentity();
  privateAcl(pin->handles.back(), own->sid, true);
  const auto lock = pin->path + L"\\owner.lock", database = pin->path + L"\\settings.sqlite";
  const bool fresh = !present(lock);
  require(present(database) == !fresh);
  openFile(own->lock, lock, 0, own->sid, fresh);
  regularId(own->lock.value, 0);
  openFile(own->database, database, FILE_SHARE_READ | FILE_SHARE_WRITE, own->sid, fresh);
  own->fileId = regularId(own->database.value, 65536);
  napi_value out = info(env, *own), created;
  napi_get_boolean(env, fresh, &created); Property(env, out, "fresh", created);
  require(napi_type_tag_object(env, out, &filesTag) == napi_ok && napi_wrap(env, out, own.get(),
    [](napi_env, void* data, void*) { delete static_cast<SettingsFiles*>(data); }, nullptr, nullptr) == napi_ok);
  own.release(); return out;
}
static napi_value observe(napi_env env, napi_value* argv) {
  auto f = files(env, argv[0]); inspect(*f); return info(env, *f);
}
static napi_value pinImage(napi_env env, napi_value* argv) {
  auto f = files(env, argv[0]); inspect(*f);
  const auto pin = OwnedDirectoryPin(env, argv[1]);
  const auto image = pin->path + L"\\crabot-user-sandbox-owner.exe";
  if (!f->image.value) {
    f->image.value = CreateFileW(image.c_str(), GENERIC_READ, FILE_SHARE_READ, nullptr, OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT, nullptr);
    if (f->image.value == INVALID_HANDLE_VALUE) { f->image.value = nullptr; require(false); }
    f->imagePath = image;
  }
  require(f->imagePath == image);
  return String(env, regularId(f->image.value, 8 * 1024 * 1024));
}
static napi_value bindHelper(napi_env env, napi_value* argv) {
  auto f = files(env, argv[0]); inspect(*f);
  int32_t pid = 0;
  require(f->image.value && napi_get_value_int32(env, argv[1], &pid) == napi_ok && pid > 0);
  const auto born = Text(env, argv[2]), logon = Text(env, argv[3]);
  Handle process;
  process.value = OpenProcess(PROCESS_DUP_HANDLE | PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE, FALSE, static_cast<DWORD>(pid));
  require(process.value && WaitForSingleObject(process.value, 0) == WAIT_TIMEOUT);
  FILETIME ct{}, et{}, kt{}, ut{}; ULARGE_INTEGER ticks{};
  require(GetProcessTimes(process.value, &ct, &et, &kt, &ut));
  ticks.HighPart = ct.dwHighDateTime; ticks.LowPart = ct.dwLowDateTime;
  const auto identity = Inspect(pid);
  require(std::to_string(ticks.QuadPart) == born && identity.started == born && identity.parent == static_cast<int>(GetCurrentProcessId())
    && identity.owner == f->sid && CompareStringOrdinal(MoveWidePath(identity.executable).c_str(), -1, f->imagePath.c_str(), -1, TRUE) == CSTR_EQUAL
    && localLogon(process.value) == logon && localLogon(GetCurrentProcess()) == logon);
  // If Core dies first, the original lock survives until Windows observes this helper actually exit.
  HANDLE remote = nullptr;
  require(DuplicateHandle(GetCurrentProcess(), f->lock.value, process.value, &remote, 0, FALSE, DUPLICATE_SAME_ACCESS));
  napi_value out; napi_get_boolean(env, true, &out); return out;
}
static napi_value currentLogon(napi_env env, napi_value*) { return String(env, localLogon(GetCurrentProcess())); }
static napi_value close(napi_env env, napi_value* argv) {
  files(env, argv[0], true)->close();
  napi_value out; napi_get_undefined(env, &out); return out;
}
template<size_t count, napi_value (*operation)(napi_env, napi_value*)>
static napi_value call(napi_env env, napi_callback_info input) {
  try {
    size_t argc = count + 1; napi_value argv[count + 1]{};
    require(napi_get_cb_info(env, input, &argc, argv, nullptr, nullptr) == napi_ok && argc == count);
    return operation(env, argv);
  } catch (...) { napi_throw_error(env, "CRABOT_WINDOWS_SETTING", "Original Windows sandbox setting could not be verified"); return nullptr; }
}
static void Register(napi_env env, napi_value exports) {
  const struct { const char* name; napi_callback callback; } methods[] = {
    {"openWindowsSandboxSettings", call<1, open>}, {"inspectWindowsSandboxSettings", call<1, observe>},
    {"pinWindowsSandboxSettingHelper", call<2, pinImage>}, {"bindWindowsSandboxSettingHelper", call<4, bindHelper>},
    {"windowsSandboxSettingLogon", call<0, currentLogon>}, {"closeWindowsSandboxSettings", call<1, close>},
  };
  for (const auto& method : methods) {
    napi_value fn;
    if (napi_create_function(env, method.name, NAPI_AUTO_LENGTH, method.callback, nullptr, &fn) == napi_ok)
      napi_set_named_property(env, exports, method.name, fn);
  }
}
}
#endif
