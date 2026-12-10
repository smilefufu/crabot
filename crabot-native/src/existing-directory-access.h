#pragma once
#include <windows.h>
#include <sddl.h>
#include <algorithm>
#include <string>
#include <vector>

struct ExistingDataAccessDiagnosis {
  bool allowed = false;
  std::string reason;
  std::string detail;
};

struct WindowsVolumeDiagnosis {
  bool supported = false;
  std::string reason;
  std::string detail;
};

static std::string AccessTextToUtf8(const std::wstring& value, bool asciiOnly) {
  if (value.empty()) return "";
  if (asciiOnly) {
    std::string out;
    out.reserve(value.size());
    for (wchar_t ch : value) {
      if (ch < 0x20 || ch >= 0x7f) return "";
      out.push_back(static_cast<char>(ch));
    }
    return out;
  }
  const int count = WideCharToMultiByte(CP_UTF8, 0, value.data(), static_cast<int>(value.size()), nullptr, 0, nullptr, nullptr);
  if (count <= 0) return "";
  std::string out(static_cast<size_t>(count), '\0');
  WideCharToMultiByte(CP_UTF8, 0, value.data(), static_cast<int>(value.size()), out.data(), count, nullptr, nullptr);
  return out;
}

static std::string PrincipalLabel(PSID sid, bool asciiOnly = true) {
  if (!sid || !IsValidSid(sid)) return "unknown";
  std::string sidText;
  LPSTR rawSid = nullptr;
  if (ConvertSidToStringSidA(sid, &rawSid) && rawSid) {
    sidText = rawSid;
    LocalFree(rawSid);
  } else {
    sidText = "unknown";
  }
  const char* known = nullptr;
  if (IsWellKnownSid(sid, WinWorldSid)) known = "Everyone";
  else if (IsWellKnownSid(sid, WinAuthenticatedUserSid)) known = "Authenticated Users";
  else if (IsWellKnownSid(sid, WinBuiltinUsersSid)) known = "Users";
  else if (IsWellKnownSid(sid, WinCreatorOwnerSid)) known = "CREATOR OWNER";
  else if (IsWellKnownSid(sid, WinLocalSystemSid)) known = "SYSTEM";
  else if (IsWellKnownSid(sid, WinBuiltinAdministratorsSid)) known = "Administrators";
  else if (IsWellKnownSid(sid, WinInteractiveSid)) known = "INTERACTIVE";
  else if (IsWellKnownSid(sid, WinBuiltinPowerUsersSid)) known = "Power Users";
  if (known) return std::string(known) + " (" + sidText + ")";

  wchar_t name[256]{};
  wchar_t domain[256]{};
  DWORD nameLen = 256, domainLen = 256;
  SID_NAME_USE use = SidTypeUnknown;
  if (LookupAccountSidW(nullptr, sid, name, &nameLen, domain, &domainLen, &use)) {
    const std::string nameText = AccessTextToUtf8(std::wstring(name, nameLen), asciiOnly);
    const std::string domainText = AccessTextToUtf8(std::wstring(domain, domainLen), asciiOnly);
    if (!nameText.empty() && (domainLen == 0 || !domainText.empty())) {
      const std::string full = domainText.empty() ? nameText : (domainText + "\\" + nameText);
      return full + " (" + sidText + ")";
    }
  }
  return sidText;
}

static WindowsVolumeDiagnosis InspectWindowsVolumeSupport(const std::wstring& existingPath) {
  std::vector<wchar_t> volume(32768);
  if (!GetVolumePathNameW(existingPath.c_str(), volume.data(), static_cast<DWORD>(volume.size()))) {
    return {false, "volume_error", ""};
  }
  std::wstring root(volume.data());
  if (root.rfind(L"\\\\?\\", 0) == 0 && root.size() >= 7
    && ((root[4] >= L'A' && root[4] <= L'Z') || (root[4] >= L'a' && root[4] <= L'z'))
    && root[5] == L':' && root[6] == L'\\') {
    root = root.substr(4);
  }
  if (GetDriveTypeW(root.c_str()) != DRIVE_FIXED) {
    return {false, "unsupported_drive_type", ""};
  }
  wchar_t name[256]{};
  DWORD flags = 0;
  if (!GetVolumeInformationW(root.c_str(), nullptr, 0, nullptr, nullptr, &flags, name, 256)) {
    return {false, "volume_error", ""};
  }
  if (flags & FILE_READ_ONLY_VOLUME) {
    return {false, "readonly_volume", ""};
  }
  const std::wstring fsWide(name);
  const std::string fsName = AccessTextToUtf8(fsWide, true);
  if (!(flags & FILE_PERSISTENT_ACLS) || (fsWide != L"NTFS" && fsWide != L"ReFS")) {
    return {false, "unsupported_filesystem", fsName};
  }
  return {true, "ok", fsName};
}

// Existing application roots keep their ACLs. SYSTEM/Administrators already
// control the OS; ordinary other principals may read but may not mutate data.
static ExistingDataAccessDiagnosis DiagnoseExistingDataAcl(PACL acl, PSID owner, bool asciiLabels = true) {
  if (!acl || !IsValidAcl(acl)) return {false, "invalid_acl", ""};
  const DWORD writes = GENERIC_ALL | GENERIC_WRITE | WRITE_DAC | WRITE_OWNER | DELETE
    | FILE_DELETE_CHILD | FILE_WRITE_DATA | FILE_APPEND_DATA | FILE_WRITE_EA | FILE_WRITE_ATTRIBUTES;
  std::vector<std::string> writers;
  for (DWORD index = 0; index < acl->AceCount; index++) {
    void* raw = nullptr;
    if (!GetAce(acl, index, &raw)) return {false, "invalid_acl", ""};
    const auto header = static_cast<ACE_HEADER*>(raw);
    if (header->AceType == ACCESS_DENIED_ACE_TYPE) continue;
    if (header->AceType != ACCESS_ALLOWED_ACE_TYPE) return {false, "unsupported_ace", ""};
    const auto ace = static_cast<ACCESS_ALLOWED_ACE*>(raw);
    const auto sid = reinterpret_cast<PSID>(&ace->SidStart);
    if (!IsValidSid(sid)) return {false, "invalid_acl", ""};
    // Windows standard inherit-only CREATOR OWNER entries grant no rights on the directory itself.
    if (IsWellKnownSid(sid, WinCreatorOwnerSid) && (header->AceFlags & INHERIT_ONLY_ACE)) continue;
    if (!EqualSid(sid, owner) && !IsWellKnownSid(sid, WinLocalSystemSid)
      && !IsWellKnownSid(sid, WinBuiltinAdministratorsSid) && (ace->Mask & writes)) {
      const std::string label = PrincipalLabel(sid, asciiLabels);
      if (std::find(writers.begin(), writers.end(), label) == writers.end() && writers.size() < 4) {
        writers.push_back(label);
      }
    }
  }
  if (!writers.empty()) {
    std::string detail;
    for (size_t i = 0; i < writers.size(); i++) {
      if (i > 0) detail += ", ";
      detail += writers[i];
    }
    return {false, "other_writer", detail};
  }
  return {true, "ok", ""};
}

static bool ExistingDataAcl(PACL acl, PSID owner) {
  return DiagnoseExistingDataAcl(acl, owner).allowed;
}

static ExistingDataAccessDiagnosis DiagnoseExistingDataAccess(PSECURITY_DESCRIPTOR descriptor, PACL acl, PSID owner, bool asciiLabels = true) {
  auto aclResult = DiagnoseExistingDataAcl(acl, owner, asciiLabels);
  if (!aclResult.allowed) return aclResult;
  HANDLE primary = nullptr, token = nullptr;
  if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY | TOKEN_DUPLICATE, &primary)) return {false, "token_error", ""};
  const BOOL duplicated = DuplicateToken(primary, SecurityImpersonation, &token);
  CloseHandle(primary);
  if (!duplicated) return {false, "token_error", ""};
  GENERIC_MAPPING mapping{ FILE_GENERIC_READ, FILE_GENERIC_WRITE, FILE_GENERIC_EXECUTE, FILE_ALL_ACCESS };
  PRIVILEGE_SET privileges{}; DWORD size = sizeof(privileges), granted = 0; BOOL allowed = FALSE;
  const BOOL checked = AccessCheck(descriptor, token, FILE_ALL_ACCESS, &mapping, &privileges, &size, &granted, &allowed);
  CloseHandle(token);
  if (!checked || !allowed || (granted & FILE_ALL_ACCESS) != FILE_ALL_ACCESS) {
    return {false, "no_full_access", ""};
  }
  return {true, "ok", ""};
}

static bool ExistingDataAccess(PSECURITY_DESCRIPTOR descriptor, PACL acl, PSID owner) {
  return DiagnoseExistingDataAccess(descriptor, acl, owner).allowed;
}
