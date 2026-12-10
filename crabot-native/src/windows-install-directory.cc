// Installer-only mkdir & target directory validator: establish the same new
// private root as the existing desktop preparer. Existing nonempty installations
// retain their valid ACLs; invalid or unknown targets fail before unpacking.
#define NOMINMAX
#include <windows.h>
#include <sddl.h>
#include <aclapi.h>
#include "existing-directory-access.h"
#include <string>
#include <vector>
#include <cstdio>
#include <filesystem>
#include "windows-program-overlay.h"

namespace {
constexpr int kExitInvalidPath = 10;
constexpr int kExitUnsupportedVolume = 11;
constexpr int kExitNotDirectory = 12;
constexpr int kExitUnknownNonempty = 13;
constexpr int kExitAccessDenied = 14;
constexpr int kExitEmptyInUse = 15;

bool IsKnownCrabotDirectory(const std::wstring& root) {
  static const wchar_t* const kFileMarkers[] = {
    L"desktop-installation.json",
    L"current-release.json",
    L".desktop-removal.json",
    L".desktop-installing.json",
    L"program\\desktop-payload.json",
    L"program\\core\\core-release.json",
    L"program\\gui\\Crabot.exe",
    L"bin\\crabot.exe",
  };
  for (const wchar_t* marker : kFileMarkers) {
    const DWORD attrs = GetFileAttributesW((root + L"\\" + marker).c_str());
    if (attrs != INVALID_FILE_ATTRIBUTES && !(attrs & FILE_ATTRIBUTE_DIRECTORY) && !(attrs & FILE_ATTRIBUTE_REPARSE_POINT)) {
      return true;
    }
  }
  static const wchar_t* const kDirMarkers[] = { L"data", L"releases", L"app" };
  for (const wchar_t* marker : kDirMarkers) {
    const DWORD attrs = GetFileAttributesW((root + L"\\" + marker).c_str());
    if (attrs != INVALID_FILE_ATTRIBUTES && (attrs & FILE_ATTRIBUTE_DIRECTORY) && !(attrs & FILE_ATTRIBUTE_REPARSE_POINT)) {
      return true;
    }
  }
  return false;
}

bool VerifyPrivateDirectoryAcl(const std::wstring& root, PSID owner) {
  HANDLE file = CreateFileW(root.c_str(), READ_CONTROL | FILE_READ_ATTRIBUTES,
    FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, nullptr, OPEN_EXISTING,
    FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS, nullptr);
  if (file == INVALID_HANDLE_VALUE) return false;
  BY_HANDLE_FILE_INFORMATION info{};
  PSECURITY_DESCRIPTOR descriptor = nullptr;
  PSID actualOwner = nullptr;
  PACL acl = nullptr;
  SECURITY_DESCRIPTOR_CONTROL control = 0;
  DWORD revision = 0;
  void* raw = nullptr;
  bool valid = GetFileInformationByHandle(file, &info)
    && !(info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT)
    && (info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY)
    && GetSecurityInfo(file, SE_FILE_OBJECT, OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION,
      &actualOwner, nullptr, &acl, nullptr, &descriptor) == ERROR_SUCCESS
    && actualOwner && EqualSid(actualOwner, owner)
    && acl && IsValidAcl(acl)
    && GetSecurityDescriptorControl(descriptor, &control, &revision)
    && (control & SE_DACL_PROTECTED)
    && acl->AceCount == 1
    && GetAce(acl, 0, &raw);
  if (valid) {
    const auto ace = static_cast<ACCESS_ALLOWED_ACE*>(raw);
    valid = ace->Header.AceType == ACCESS_ALLOWED_ACE_TYPE
      && EqualSid(&ace->SidStart, owner)
      && ((ace->Mask & FILE_ALL_ACCESS) == FILE_ALL_ACCESS || (ace->Mask & GENERIC_ALL))
      && (ace->Header.AceFlags & (OBJECT_INHERIT_ACE | CONTAINER_INHERIT_ACE)) == (OBJECT_INHERIT_ACE | CONTAINER_INHERIT_ACE);
  }
  if (descriptor) LocalFree(descriptor);
  CloseHandle(file);
  return valid;
}

int ReportDiagnostic(int code, const char* stage, const char* reason = nullptr, const std::string& detail = "") {
  if (reason && !detail.empty()) {
    std::fprintf(stderr, "CRABOT_INSTALL_DIRECTORY stage=%s reason=%s detail=%s\n", stage, reason, detail.c_str());
  } else if (reason) {
    std::fprintf(stderr, "CRABOT_INSTALL_DIRECTORY stage=%s reason=%s\n", stage, reason);
  } else {
    std::fprintf(stderr, "CRABOT_INSTALL_DIRECTORY stage=%s\n", stage);
  }
  return code;
}
}  // namespace

int wmain(int argc, wchar_t** argv) {
  HANDLE token = nullptr;
  LPWSTR sid = nullptr;
  PSECURITY_DESCRIPTOR descriptor = nullptr, existing = nullptr;
  int result = 1;
  const char* stage = "arguments";
  try {
    const bool checkTarget = argc == 3 && std::wstring(argv[2]) == L"--check-target";
    const bool checkPrograms = argc == 3 && std::wstring(argv[2]) == L"--check-programs";
    const bool overlay = argc >= 5 && argc <= 7 && std::wstring(argv[2]) == L"--prepare-overlay";
    if (argc != 2 && !checkTarget && !checkPrograms && !overlay) throw 1;
    stage = "resolve-path";
    const std::wstring rawArg(argv[1]);
    if (rawArg.size() == 2 && rawArg[1] == L':') {
      return ReportDiagnostic(kExitInvalidPath, "drive-root", "drive_root");
    }
    std::vector<wchar_t> full(32768);
    DWORD length = GetFullPathNameW(argv[1], static_cast<DWORD>(full.size()), full.data(), nullptr);
    if (!length || length >= full.size()) throw 1;
    std::wstring root(full.data());
    while (root.size() > 3 && root.back() == L'\\') root.pop_back();
    if (root.rfind(L"\\\\", 0) == 0) {
      return ReportDiagnostic(kExitUnsupportedVolume, "resolve-path", "unsupported_drive_type");
    }
    if (root.size() <= 3 || root[1] != L':' || root[2] != L'\\') {
      return ReportDiagnostic(kExitInvalidPath, "drive-root", "drive_root");
    }
    root = L"\\\\?\\" + root;
    if (overlay) {
      bool silent = false; HWND parent = nullptr;
      for (int index = 5; index < argc; index++) {
        const std::wstring option(argv[index]);
        if (option == L"--silent") silent = true;
        else if (option.rfind(L"--parent=", 0) == 0) {
          size_t used = 0; const auto value = std::stoull(option.substr(9), &used);
          if (used != option.size() - 9) throw 1;
          parent = reinterpret_cast<HWND>(static_cast<uintptr_t>(value));
          if (parent && !IsWindow(parent)) throw 1;
        } else throw 1;
      }
      return WindowsOverlay::Run(root, argv[3], argv[4], silent, parent);
    }
    if (checkPrograms) {
      // Observe this installation's GUI/CLI entries. Runtime executable
      // occupancy is handled separately, only when its component changes. A real sharing
      // violation is actionable; no global process/handle enumeration is needed.
      stage = "program-files";
      for (const auto& part : {L"program", L"program\\gui", L"program\\core"}) {
        const auto directory = std::filesystem::path(root) / part;
        const DWORD attributes = GetFileAttributesW(directory.c_str());
        if (attributes != INVALID_FILE_ATTRIBUTES && (!(attributes & FILE_ATTRIBUTE_DIRECTORY) || attributes & FILE_ATTRIBUTE_REPARSE_POINT)) {
          SetLastError(ERROR_REPARSE_TAG_INVALID); throw 1;
        }
      }
      std::vector<std::filesystem::path> programs{std::filesystem::path(root) / L"program\\gui\\Crabot.exe",
        std::filesystem::path(root) / L"bin\\crabot.exe"};
      for (const auto& directory : {std::filesystem::path(root) / L"app\\releases"}) {
        std::error_code error;
        if (!std::filesystem::exists(directory, error)) { if (error) throw 1; continue; }
        for (const auto& item : std::filesystem::directory_iterator(directory)) {
          if (item.is_symlink() || !item.is_directory()) continue;
          programs.push_back(item.path() / L"Crabot.exe");
        }
      }
      for (const auto& file : programs) {
        HANDLE handle = CreateFileW(file.c_str(), GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
          nullptr, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr);
        if (handle != INVALID_HANDLE_VALUE) { CloseHandle(handle); continue; }
        const DWORD error = GetLastError();
        if (error == ERROR_FILE_NOT_FOUND || error == ERROR_PATH_NOT_FOUND) continue;
        std::fwprintf(stderr, L"%ls (win32=%lu)\n", file.c_str(), error);
        return error == ERROR_SHARING_VIOLATION || error == ERROR_LOCK_VIOLATION ? 2 : 1;
      }
      return 0;
    }
    stage = "current-user";
    if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &token)) throw 1;
    DWORD size = 0;
    GetTokenInformation(token, TokenUser, nullptr, 0, &size);
    if (!size || size > 65536) throw 1;
    std::vector<unsigned char> user(size);
    if (!GetTokenInformation(token, TokenUser, user.data(), size, &size)) throw 1;
    PSID owner = reinterpret_cast<TOKEN_USER*>(user.data())->User.Sid;
    if (!ConvertSidToStringSidW(owner, &sid)) throw 1;
    stage = "inspect-directory";
    DWORD attributes = GetFileAttributesW(root.c_str());
    bool needCreate = false;
    if (attributes != INVALID_FILE_ATTRIBUTES) {
      if (!(attributes & FILE_ATTRIBUTE_DIRECTORY) || (attributes & FILE_ATTRIBUTE_REPARSE_POINT)) {
        result = ReportDiagnostic(kExitNotDirectory, "inspect-directory",
          (attributes & FILE_ATTRIBUTE_REPARSE_POINT) ? "symlink" : "not_directory");
      } else {
        stage = "volume";
        const auto volume = InspectWindowsVolumeSupport(root);
        if (!volume.supported) {
          result = ReportDiagnostic(kExitUnsupportedVolume, "volume", volume.reason.c_str(), volume.detail);
        } else {
          stage = "list-existing";
          WIN32_FIND_DATAW entry{};
          HANDLE search = FindFirstFileW((root + L"\\*").c_str(), &entry);
          if (search == INVALID_HANDLE_VALUE) {
            const DWORD err = GetLastError();
            if (err == ERROR_ACCESS_DENIED) {
              result = ReportDiagnostic(kExitAccessDenied, "list-existing", "access_denied");
            } else { SetLastError(err); throw 1; }
          } else {
            bool empty = true;
            do { if (std::wstring(entry.cFileName) != L"." && std::wstring(entry.cFileName) != L"..") { empty = false; break; } }
            while (FindNextFileW(search, &entry));
            const DWORD ended = empty ? GetLastError() : ERROR_SUCCESS;
            FindClose(search);
            if (empty && ended != ERROR_NO_MORE_FILES) { SetLastError(ended); throw 1; }
            if (empty) {
              // Empty directories may still carry Administrators ownership and inherited
              // disk-root rights; validate owner only and replace them privately.
              stage = "existing-owner";
              PSID before = nullptr;
              DWORD error = GetNamedSecurityInfoW(root.data(), SE_FILE_OBJECT, OWNER_SECURITY_INFORMATION,
                &before, nullptr, nullptr, nullptr, &existing);
              if (error != ERROR_SUCCESS) {
                if (error == ERROR_ACCESS_DENIED) result = ReportDiagnostic(kExitAccessDenied, "existing-owner", "access_denied");
                else { SetLastError(error); throw 1; }
              } else if (!before || (!EqualSid(owner, before) && !IsWellKnownSid(before, WinBuiltinAdministratorsSid))) {
                result = ReportDiagnostic(kExitAccessDenied, "existing-owner", "owner_mismatch",
                  before ? PrincipalLabel(before, true) : "");
              } else if (checkTarget) {
                stage = "empty-delete-access";
                HANDLE probe = CreateFileW(root.c_str(), DELETE, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                  nullptr, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, nullptr);
                if (probe != INVALID_HANDLE_VALUE) {
                  CloseHandle(probe);
                  result = 0;
                } else {
                  const DWORD err = GetLastError();
                  if (err == ERROR_SHARING_VIOLATION || err == ERROR_LOCK_VIOLATION) {
                    result = ReportDiagnostic(kExitEmptyInUse, "empty-delete-access", "in_use");
                  } else if (err == ERROR_ACCESS_DENIED) {
                    result = ReportDiagnostic(kExitAccessDenied, "empty-delete-access", "access_denied");
                  } else { SetLastError(err); throw 1; }
                }
              } else {
                stage = "replace-empty";
                if (!RemoveDirectoryW(root.c_str())) {
                  const DWORD err = GetLastError();
                  if (err == ERROR_SHARING_VIOLATION || err == ERROR_LOCK_VIOLATION) {
                    result = ReportDiagnostic(kExitEmptyInUse, "replace-empty", "in_use");
                  } else if (err == ERROR_DIR_NOT_EMPTY) {
                    result = ReportDiagnostic(kExitUnknownNonempty, "replace-empty", "unknown_nonempty");
                  } else if (err == ERROR_ACCESS_DENIED) {
                    result = ReportDiagnostic(kExitAccessDenied, "replace-empty", "access_denied");
                  } else { SetLastError(err); throw 1; }
                } else {
                  needCreate = true;
                }
              }
            } else {
              // Non-empty targets must both look like Crabot and pass full ACL checks.
              if (!IsKnownCrabotDirectory(root)) {
                result = ReportDiagnostic(kExitUnknownNonempty, "unknown-nonempty", "unknown_nonempty");
              } else {
                stage = "existing-acl";
                PSID before = nullptr; PACL acl = nullptr;
                DWORD error = GetNamedSecurityInfoW(root.data(), SE_FILE_OBJECT,
                  OWNER_SECURITY_INFORMATION | GROUP_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION,
                  &before, nullptr, &acl, nullptr, &existing);
                if (error != ERROR_SUCCESS) {
                  if (error == ERROR_ACCESS_DENIED) result = ReportDiagnostic(kExitAccessDenied, "existing-acl", "access_denied");
                  else { SetLastError(error); throw 1; }
                } else if (!before || (!EqualSid(owner, before) && !IsWellKnownSid(before, WinBuiltinAdministratorsSid))) {
                  result = ReportDiagnostic(kExitAccessDenied, "existing-acl", "owner_mismatch",
                    before ? PrincipalLabel(before, true) : "");
                } else {
                  const auto diag = DiagnoseExistingDataAccess(existing, acl, owner, true);
                  if (!diag.allowed) {
                    result = ReportDiagnostic(kExitAccessDenied, "existing-acl", diag.reason.c_str(), diag.detail);
                  } else {
                    result = 0;
                  }
                }
              }
            }
          }
        }
      }
    } else {
      const DWORD err = GetLastError();
      if (err == ERROR_ACCESS_DENIED) {
        result = ReportDiagnostic(kExitAccessDenied, "inspect-directory", "access_denied");
      } else if (err != ERROR_FILE_NOT_FOUND && err != ERROR_PATH_NOT_FOUND) {
        SetLastError(err); throw 1;
      } else {
        stage = "inspect-ancestor";
        std::wstring ancestor = root;
        DWORD ancestorAttrs = INVALID_FILE_ATTRIBUTES;
        while (ancestor.size() > 7) {
          const size_t slash = ancestor.rfind(L'\\');
          if (slash == std::wstring::npos || slash <= 6) { ancestor = root.substr(0, 7); break; }
          ancestor = ancestor.substr(0, slash);
          ancestorAttrs = GetFileAttributesW(ancestor.c_str());
          if (ancestorAttrs != INVALID_FILE_ATTRIBUTES) break;
          const DWORD aerr = GetLastError();
          if (aerr != ERROR_FILE_NOT_FOUND && aerr != ERROR_PATH_NOT_FOUND) { SetLastError(aerr); throw 1; }
          if (ancestor.size() <= 7) break;
        }
        if (ancestor.size() <= 7 && ancestorAttrs == INVALID_FILE_ATTRIBUTES) {
          ancestor = root.substr(0, 7);
          ancestorAttrs = GetFileAttributesW(ancestor.c_str());
          if (ancestorAttrs == INVALID_FILE_ATTRIBUTES) throw 1;
        }
        if (!(ancestorAttrs & FILE_ATTRIBUTE_DIRECTORY) || (ancestorAttrs & FILE_ATTRIBUTE_REPARSE_POINT)) {
          result = ReportDiagnostic(kExitNotDirectory, "inspect-ancestor",
            (ancestorAttrs & FILE_ATTRIBUTE_REPARSE_POINT) ? "symlink" : "not_directory");
        } else {
          stage = "volume";
          const auto volume = InspectWindowsVolumeSupport(ancestor);
          if (!volume.supported) {
            result = ReportDiagnostic(kExitUnsupportedVolume, "volume", volume.reason.c_str(), volume.detail);
          } else if (checkTarget) {
            result = 0;
          } else {
            needCreate = true;
          }
        }
      }
    }
    if (needCreate) {
      stage = "create-parents";
      // Never attempt to create the existing drive root: Windows can return
      // ACCESS_DENIED for mkdir("D:\\") even when creating children is allowed.
      for (size_t end = root.find(L'\\', 7); end != std::wstring::npos; end = root.find(L'\\', end + 1)) {
        const std::wstring parent = root.substr(0, end);
        const DWORD before = GetFileAttributesW(parent.c_str());
        if (before != INVALID_FILE_ATTRIBUTES && (before & FILE_ATTRIBUTE_DIRECTORY) && !(before & FILE_ATTRIBUTE_REPARSE_POINT)) continue;
        if (before != INVALID_FILE_ATTRIBUTES) {
          result = ReportDiagnostic(kExitNotDirectory, "create-parents",
            (before & FILE_ATTRIBUTE_REPARSE_POINT) ? "symlink" : "not_directory");
          needCreate = false;
          break;
        }
        if (!CreateDirectoryW(parent.c_str(), nullptr)) {
          const DWORD error = GetLastError(), parentAttrs = GetFileAttributesW(parent.c_str());
          if (error != ERROR_ALREADY_EXISTS || parentAttrs == INVALID_FILE_ATTRIBUTES
            || !(parentAttrs & FILE_ATTRIBUTE_DIRECTORY) || (parentAttrs & FILE_ATTRIBUTE_REPARSE_POINT)) {
            SetLastError(error); throw 1;
          }
        }
      }
      if (needCreate) {
        stage = "prepare-private-access";
        std::wstring acl = L"O:" + std::wstring(sid) + L"D:P(A;OICI;GA;;;" + sid + L")";
        if (!ConvertStringSecurityDescriptorToSecurityDescriptorW(acl.c_str(), SDDL_REVISION_1, &descriptor, nullptr)) throw 1;
        SECURITY_ATTRIBUTES access{sizeof(access), descriptor, FALSE};
        stage = "create-directory";
        if (!CreateDirectoryW(root.c_str(), &access)) throw 1;
        stage = "verify-private-acl";
        if (!VerifyPrivateDirectoryAcl(root, owner)) {
          RemoveDirectoryW(root.c_str());
          result = ReportDiagnostic(kExitUnsupportedVolume, "verify-private-acl", "acl_not_persisted");
        } else {
          result = 0;
        }
      }
    }
  } catch (...) {
    std::fprintf(stderr, "CRABOT_INSTALL_DIRECTORY stage=%s win32=%lu\n", stage, GetLastError());
    result = 1;
  }
  if (existing) LocalFree(existing);
  if (descriptor) LocalFree(descriptor);
  if (sid) LocalFree(sid);
  if (token) CloseHandle(token);
  return result;
}
