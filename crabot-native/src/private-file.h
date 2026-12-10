#ifdef _WIN32
#include <aclapi.h>

// ACL ownership needs the current primary token, not a process-table snapshot.
// Read it afresh: this is not a cached user or process-identity receipt.
static std::string PrivateFileCurrentOwner() {
  HANDLE token = nullptr; LPSTR sid = nullptr;
  try {
    if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &token)) throw std::runtime_error("Cannot inspect current file owner");
    DWORD size = 0; GetTokenInformation(token, TokenUser, nullptr, 0, &size);
    if (!size || size > 65536) throw std::runtime_error("Current file owner is unavailable");
    std::vector<unsigned char> data(size);
    if (!GetTokenInformation(token, TokenUser, data.data(), size, &size)
      || !ConvertSidToStringSidA(reinterpret_cast<TOKEN_USER*>(data.data())->User.Sid, &sid)) throw std::runtime_error("Cannot inspect current file owner");
    std::string result(sid);
    LocalFree(sid); sid = nullptr; CloseHandle(token); token = nullptr;
    return result;
  } catch (...) {
    if (sid) LocalFree(sid); if (token) CloseHandle(token);
    throw;
  }
}

static std::wstring PrivateFilePath(const std::string& path) {
  if (path.empty() || path.find('\0') != std::string::npos) throw std::runtime_error("Invalid private file path");
  int count = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, path.c_str(), -1, nullptr, 0);
  std::vector<wchar_t> wide(count);
  if (!count || !MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, path.c_str(), -1, wide.data(), count)) throw std::runtime_error("Invalid private file path");
  return std::wstring(wide.data());
}
static napi_value WritePrivateFile(napi_env env, napi_callback_info info) {
  HANDLE file = INVALID_HANDLE_VALUE; PSECURITY_DESCRIPTOR descriptor = nullptr;
  std::wstring path; bool created = false;
  try {
    size_t argc = 2; napi_value args[2]; napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
    if (argc != 2) throw std::runtime_error("Expected private file path and text");
    path = PrivateFilePath(Text(env, args[0])); auto text = Text(env, args[1]);
    if (text.size() > 65536) throw std::runtime_error("Private file is too large");
    auto owner = PrivateFileCurrentOwner();
    auto acl = "O:" + owner + "D:P(A;;GA;;;" + owner + ")";
    if (!ConvertStringSecurityDescriptorToSecurityDescriptorA(acl.c_str(), SDDL_REVISION_1, &descriptor, nullptr)) throw std::runtime_error("Cannot create private file ACL");
    SECURITY_ATTRIBUTES attributes{ sizeof(attributes), descriptor, FALSE };
    file = CreateFileW(path.c_str(), GENERIC_WRITE | DELETE, 0, &attributes, CREATE_NEW, FILE_ATTRIBUTE_NORMAL | FILE_FLAG_OPEN_REPARSE_POINT, nullptr);
    LocalFree(descriptor); descriptor = nullptr;
    if (file == INVALID_HANDLE_VALUE) throw std::runtime_error("Cannot create private file; existing files are never overwritten");
    created = true; DWORD written;
    if (!WriteFile(file, text.data(), static_cast<DWORD>(text.size()), &written, nullptr) || written != text.size() || !FlushFileBuffers(file)) throw std::runtime_error("Cannot write private file");
    CloseHandle(file); file = INVALID_HANDLE_VALUE;
    napi_value value; napi_get_undefined(env, &value); return value;
  } catch (const std::exception& error) {
    if (descriptor) LocalFree(descriptor);
    if (file != INVALID_HANDLE_VALUE) {
      if (created) { FILE_DISPOSITION_INFO remove{ TRUE }; SetFileInformationByHandle(file, FileDispositionInfo, &remove, sizeof(remove)); }
      CloseHandle(file);
    }
    napi_throw_error(env, "CRABOT_PRIVATE_FILE", error.what()); return nullptr;
  }
}
#include "existing-directory-access.h"

static napi_value IsPrivatePath(napi_env env, napi_callback_info info, bool directory, bool requirePrivate = true, bool requireProtected = true, bool existingData = false) {
  HANDLE file = INVALID_HANDLE_VALUE; PSECURITY_DESCRIPTOR descriptor = nullptr; PSID current = nullptr;
  try {
    size_t argc = 1; napi_value args[1]; napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
    if (argc != 1) throw std::runtime_error("Expected private file path");
    auto path = PrivateFilePath(Text(env, args[0]));
    file = CreateFileW(path.c_str(), READ_CONTROL | FILE_READ_ATTRIBUTES, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
      nullptr, OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT | (directory ? FILE_FLAG_BACKUP_SEMANTICS : 0), nullptr);
    if (file == INVALID_HANDLE_VALUE) throw std::runtime_error("Cannot inspect private file");
    BY_HANDLE_FILE_INFORMATION fileInfo{};
    PSID owner = nullptr, group = nullptr; PACL acl = nullptr;
    if (!GetFileInformationByHandle(file, &fileInfo) || (fileInfo.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT)
      || !!(fileInfo.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) != directory
      || GetSecurityInfo(file, SE_FILE_OBJECT, OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION
        | ((!requirePrivate || existingData) ? GROUP_SECURITY_INFORMATION : 0), &owner, &group, &acl, nullptr, &descriptor) != ERROR_SUCCESS) throw std::runtime_error("Cannot inspect private file ACL");
    auto sid = PrivateFileCurrentOwner();
    if (!ConvertStringSidToSidA(sid.c_str(), &current)) throw std::runtime_error("Cannot inspect current user SID");
    SECURITY_DESCRIPTOR_CONTROL control; DWORD revision; void* raw = nullptr;
    bool valid = owner && EqualSid(owner, current);
    // Elevated Windows may give ordinary user paths Administrators ownership.
    // Existing-path observation accepts that only with full current access and no ordinary other writers.
    if (!valid && !requirePrivate && owner && IsWellKnownSid(owner, WinBuiltinAdministratorsSid))
      valid = ExistingDataAccess(descriptor, acl, current);
    else if (valid && existingData) valid = ExistingDataAccess(descriptor, acl, current);
    if (valid && requirePrivate) valid = acl && GetSecurityDescriptorControl(descriptor, &control, &revision)
      && (!requireProtected || (control & SE_DACL_PROTECTED)) && acl->AceCount == 1 && GetAce(acl, 0, &raw);
    if (valid && requirePrivate) {
      auto ace = static_cast<ACCESS_ALLOWED_ACE*>(raw);
      valid = ace->Header.AceType == ACCESS_ALLOWED_ACE_TYPE && EqualSid(&ace->SidStart, current)
        && ((ace->Mask & FILE_ALL_ACCESS) == FILE_ALL_ACCESS || (ace->Mask & GENERIC_ALL));
      if (directory) valid = valid && (ace->Header.AceFlags & (OBJECT_INHERIT_ACE | CONTAINER_INHERIT_ACE)) == (OBJECT_INHERIT_ACE | CONTAINER_INHERIT_ACE);
    }
    LocalFree(current); LocalFree(descriptor); CloseHandle(file);
    napi_value value; napi_get_boolean(env, valid, &value); return value;
  } catch (const std::exception& error) {
    if (current) LocalFree(current); if (descriptor) LocalFree(descriptor); if (file != INVALID_HANDLE_VALUE) CloseHandle(file);
    napi_throw_error(env, "CRABOT_PRIVATE_FILE", error.what()); return nullptr;
  }
}
static napi_value IsPrivateFile(napi_env env, napi_callback_info info) { return IsPrivatePath(env, info, false); }
static napi_value IsPrivateDirectory(napi_env env, napi_callback_info info) { return IsPrivatePath(env, info, true); }
static napi_value IsOwnerOnlyFile(napi_env env, napi_callback_info info) { return IsPrivatePath(env, info, false, true, false); }
static napi_value IsOwnerOnlyDirectory(napi_env env, napi_callback_info info) { return IsPrivatePath(env, info, true, true, false); }
static napi_value IsOwnedDirectory(napi_env env, napi_callback_info info) { return IsPrivatePath(env, info, true, false); }
static napi_value IsOwnedFile(napi_env env, napi_callback_info info) { return IsPrivatePath(env, info, false, false); }
static napi_value IsExistingDataDirectory(napi_env env, napi_callback_info info) { return IsPrivatePath(env, info, true, false, false, true); }
static std::string CollectOtherAclPrincipals(PACL acl, PSID current) {
  if (!acl || !IsValidAcl(acl)) return "";
  std::vector<std::string> principals;
  for (DWORD index = 0; index < acl->AceCount; index++) {
    void* raw = nullptr;
    if (!GetAce(acl, index, &raw)) break;
    const auto header = static_cast<ACE_HEADER*>(raw);
    PSID sid = nullptr;
    if (header->AceType == ACCESS_ALLOWED_ACE_TYPE) sid = reinterpret_cast<PSID>(&static_cast<ACCESS_ALLOWED_ACE*>(raw)->SidStart);
    else if (header->AceType == ACCESS_DENIED_ACE_TYPE) sid = reinterpret_cast<PSID>(&static_cast<ACCESS_DENIED_ACE*>(raw)->SidStart);
    if (!sid || !IsValidSid(sid) || EqualSid(sid, current)) continue;
    const std::string label = PrincipalLabel(sid, false);
    if (std::find(principals.begin(), principals.end(), label) == principals.end() && principals.size() < 4) {
      principals.push_back(label);
    }
  }
  std::string out;
  for (size_t i = 0; i < principals.size(); i++) {
    if (i > 0) out += ", ";
    out += principals[i];
  }
  return out;
}
static napi_value InspectDirectoryAccessResult(napi_env env, bool allowed, const std::string& reason, const std::string& detail) {
  napi_value result, allowedValue, reasonValue, detailValue;
  napi_create_object(env, &result);
  napi_get_boolean(env, allowed, &allowedValue);
  napi_create_string_utf8(env, reason.c_str(), reason.size(), &reasonValue);
  napi_create_string_utf8(env, detail.c_str(), detail.size(), &detailValue);
  napi_set_named_property(env, result, "allowed", allowedValue);
  napi_set_named_property(env, result, "reason", reasonValue);
  napi_set_named_property(env, result, "detail", detailValue);
  return result;
}
static napi_value InspectDirectoryAccess(napi_env env, napi_callback_info info) {
  HANDLE file = INVALID_HANDLE_VALUE; PSECURITY_DESCRIPTOR descriptor = nullptr; PSID current = nullptr;
  try {
    size_t argc = 2; napi_value args[2]; napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
    if (argc != 2) throw std::runtime_error("Expected directory path and privateOnly boolean");
    auto path = PrivateFilePath(Text(env, args[0]));
    bool privateOnly = false;
    if (napi_get_value_bool(env, args[1], &privateOnly) != napi_ok) throw std::runtime_error("Expected privateOnly boolean");
    file = CreateFileW(path.c_str(), READ_CONTROL | FILE_READ_ATTRIBUTES, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
      nullptr, OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS, nullptr);
    if (file == INVALID_HANDLE_VALUE) {
      if (GetLastError() == ERROR_ACCESS_DENIED) return InspectDirectoryAccessResult(env, false, "access_denied", "");
      throw std::runtime_error("Cannot inspect directory");
    }
    BY_HANDLE_FILE_INFORMATION fileInfo{};
    if (!GetFileInformationByHandle(file, &fileInfo)) throw std::runtime_error("Cannot inspect directory attributes");
    if (fileInfo.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) {
      CloseHandle(file); file = INVALID_HANDLE_VALUE;
      return InspectDirectoryAccessResult(env, false, "symlink", "");
    }
    if (!(fileInfo.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY)) {
      CloseHandle(file); file = INVALID_HANDLE_VALUE;
      return InspectDirectoryAccessResult(env, false, "not_directory", "");
    }
    PSID owner = nullptr, group = nullptr; PACL acl = nullptr;
    if (GetSecurityInfo(file, SE_FILE_OBJECT, OWNER_SECURITY_INFORMATION | GROUP_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION,
      &owner, &group, &acl, nullptr, &descriptor) != ERROR_SUCCESS) {
      const auto volume = InspectWindowsVolumeSupport(path);
      if (!volume.supported && volume.reason != "volume_error") {
        CloseHandle(file); file = INVALID_HANDLE_VALUE;
        return InspectDirectoryAccessResult(env, false, volume.reason, volume.detail);
      }
      throw std::runtime_error("Cannot inspect directory ACL");
    }
    auto sid = PrivateFileCurrentOwner();
    if (!ConvertStringSidToSidA(sid.c_str(), &current)) throw std::runtime_error("Cannot inspect current user SID");
    bool allowed = false; std::string reason = "ok", detail;
    if (privateOnly) {
      SECURITY_DESCRIPTOR_CONTROL control = 0; DWORD revision = 0; void* raw = nullptr;
      if (!owner || !EqualSid(owner, current)) {
        reason = "owner_mismatch"; detail = owner ? PrincipalLabel(owner, false) : "";
      } else if (!acl || !IsValidAcl(acl) || !GetSecurityDescriptorControl(descriptor, &control, &revision)) {
        reason = "invalid_acl";
      } else if (!(control & SE_DACL_PROTECTED)) {
        reason = "not_protected_acl"; detail = CollectOtherAclPrincipals(acl, current);
      } else if (acl->AceCount != 1) {
        reason = "extra_acl_entries"; detail = CollectOtherAclPrincipals(acl, current);
      } else if (!GetAce(acl, 0, &raw)) {
        reason = "invalid_acl";
      } else {
        auto ace = static_cast<ACCESS_ALLOWED_ACE*>(raw);
        if (ace->Header.AceType == ACCESS_ALLOWED_ACE_TYPE && EqualSid(&ace->SidStart, current)
          && ((ace->Mask & FILE_ALL_ACCESS) == FILE_ALL_ACCESS || (ace->Mask & GENERIC_ALL))
          && (ace->Header.AceFlags & (OBJECT_INHERIT_ACE | CONTAINER_INHERIT_ACE)) == (OBJECT_INHERIT_ACE | CONTAINER_INHERIT_ACE)) {
          allowed = true;
        } else {
          reason = "invalid_private_ace";
          detail = CollectOtherAclPrincipals(acl, current);
        }
      }
    } else {
      const bool ownerOk = owner && (EqualSid(owner, current) || IsWellKnownSid(owner, WinBuiltinAdministratorsSid));
      if (!ownerOk) {
        reason = "owner_mismatch"; detail = owner ? PrincipalLabel(owner, false) : "";
      } else {
        auto diag = DiagnoseExistingDataAccess(descriptor, acl, current, false);
        allowed = diag.allowed; reason = diag.reason; detail = diag.detail;
      }
    }
    if (!allowed) {
      const auto volume = InspectWindowsVolumeSupport(path);
      if (!volume.supported && volume.reason != "volume_error") {
        reason = volume.reason;
        detail = volume.detail;
      }
    }
    LocalFree(current); LocalFree(descriptor); CloseHandle(file);
    return InspectDirectoryAccessResult(env, allowed, reason, detail);
  } catch (const std::exception& error) {
    if (current) LocalFree(current); if (descriptor) LocalFree(descriptor); if (file != INVALID_HANDLE_VALUE) CloseHandle(file);
    napi_throw_error(env, "CRABOT_PRIVATE_FILE", error.what()); return nullptr;
  }
}
static napi_value CreatePrivateDirectory(napi_env env, napi_callback_info info) {
  PSECURITY_DESCRIPTOR descriptor = nullptr;
  try {
    size_t argc = 1; napi_value args[1]; napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
    if (argc != 1) throw std::runtime_error("Expected private directory path");
    auto path = PrivateFilePath(Text(env, args[0]));
    auto owner = PrivateFileCurrentOwner();
    auto acl = "O:" + owner + "D:P(A;OICI;GA;;;" + owner + ")";
    if (!ConvertStringSecurityDescriptorToSecurityDescriptorA(acl.c_str(), SDDL_REVISION_1, &descriptor, nullptr)) throw std::runtime_error("Cannot create private directory ACL");
    SECURITY_ATTRIBUTES attributes{ sizeof(attributes), descriptor, FALSE };
    bool created = CreateDirectoryW(path.c_str(), &attributes);
    LocalFree(descriptor); descriptor = nullptr;
    if (!created) throw std::runtime_error("Cannot create private directory; existing directories are never changed");
    napi_value result; napi_get_undefined(env, &result); return result;
  } catch (const std::exception& error) {
    if (descriptor) LocalFree(descriptor);
    napi_throw_error(env, "CRABOT_PRIVATE_DIRECTORY", error.what()); return nullptr;
  }
}
static void RegisterPrivateFile(napi_env env, napi_value exports) {
  napi_property_descriptor methods[] = {
    {"writePrivateFile", nullptr, WritePrivateFile, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"isPrivateFile", nullptr, IsPrivateFile, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"createPrivateDirectory", nullptr, CreatePrivateDirectory, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"isPrivateDirectory", nullptr, IsPrivateDirectory, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"isOwnerOnlyFile", nullptr, IsOwnerOnlyFile, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"isOwnerOnlyDirectory", nullptr, IsOwnerOnlyDirectory, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"isOwnedDirectory", nullptr, IsOwnedDirectory, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"isExistingDataDirectory", nullptr, IsExistingDataDirectory, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"inspectDirectoryAccess", nullptr, InspectDirectoryAccess, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"isOwnedFile", nullptr, IsOwnedFile, nullptr, nullptr, nullptr, napi_default, nullptr},
  };
  napi_define_properties(env, exports, sizeof(methods) / sizeof(methods[0]), methods);
}
#endif
