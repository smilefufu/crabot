#pragma once
#ifdef _WIN32
#include <windows.h>
#include <string>
#include <stdexcept>
#include <vector>

namespace windows_setting {
struct Handle {
  HANDLE value = nullptr;
  Handle() = default;
  Handle(const Handle&) = delete;
  Handle& operator=(const Handle&) = delete;
  void close() {
    if (value && value != INVALID_HANDLE_VALUE) CloseHandle(value);
    value = nullptr;
  }
  ~Handle() { close(); }
};

inline void require(bool ok) { if (!ok) throw std::runtime_error("Windows setting owner could not be verified"); }

// The console session number alone is reused. AuthenticationId identifies the original logon in this boot.
inline std::string localLogon(HANDLE process) {
  Handle token;
  require(OpenProcessToken(process, TOKEN_QUERY, &token.value));
  DWORD size = 0, session = 0;
  TOKEN_ELEVATION elevation{};
  TOKEN_STATISTICS stats{};
  require(GetTokenInformation(token.value, TokenSessionId, &session, sizeof(session), &size));
  require(session != 0 && session != 0xffffffff && session == WTSGetActiveConsoleSessionId());
  require(GetTokenInformation(token.value, TokenElevation, &elevation, sizeof(elevation), &size) && !elevation.TokenIsElevated);
  require(GetTokenInformation(token.value, TokenStatistics, &stats, sizeof(stats), &size));
  GetTokenInformation(token.value, TokenGroups, nullptr, 0, &size);
  require(size > 0 && size <= 65536);
  std::vector<BYTE> bytes(size);
  require(GetTokenInformation(token.value, TokenGroups, bytes.data(), size, &size));
  auto groups = reinterpret_cast<TOKEN_GROUPS*>(bytes.data());
  bool interactive = false;
  for (DWORD i = 0; i < groups->GroupCount; ++i) {
    const auto& group = groups->Groups[i];
    if ((group.Attributes & SE_GROUP_ENABLED) && IsWellKnownSid(group.Sid, WinInteractiveSid)) interactive = true;
  }
  require(interactive);
  return std::to_string(session) + ":" + std::to_string(stats.AuthenticationId.HighPart) + ":" + std::to_string(stats.AuthenticationId.LowPart);
}
}
#endif
