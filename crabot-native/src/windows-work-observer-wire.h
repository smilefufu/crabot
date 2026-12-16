#pragma once
#ifdef _WIN32
#include <windows.h>
#include <cstdint>
#include <cstring>
namespace windows_observation {
constexpr uint32_t bindingMagic = 0x314f5743;  // CWO1
constexpr uint32_t resultMagic = 0x31525743;   // CWR1
// Both the 64-bit Windows architectures use the same fixed private packet. It is consumed once.
#pragma pack(push, 1)
struct Source {
  char work[36], boot[36];
  DWORD core, mxc, observer;
  ULONGLONG coreBorn, mxcBorn, observerBorn;
};
struct Binding {
  uint32_t magic;
  Source source;
  uint64_t job, process, output;
};
struct Result {
  uint32_t magic;
  Source source;
  DWORD exitCode, inverse, completed;
};
#pragma pack(pop)
static_assert(sizeof(Source) == 108 && sizeof(Binding) == 136 && sizeof(Result) == 124);
inline bool uuid(const char* bytes) {
  bool nonzero = false;
  for (size_t i = 0; i < 36; ++i) {
    const char ch = bytes[i];
    if (i == 8 || i == 13 || i == 18 || i == 23) { if (ch != '-') return false; }
    else {
      if (!((ch >= '0' && ch <= '9') || (ch >= 'a' && ch <= 'f'))) return false;
      nonzero = nonzero || ch != '0';
    }
  }
  return nonzero;
}
inline bool valid(const Source& source) {
  return uuid(source.work) && uuid(source.boot) && source.mxc && source.observer
    && source.core && source.core != source.mxc && source.core != source.observer && source.mxc != source.observer
    && source.coreBorn && source.mxcBorn && source.observerBorn;
}
// Only read the charged file and query the exact process recorded by the ledger.
template<typename ReadResult, typename QueryExit>
inline bool originalObserverExited(Result& result, const Source& expected, bool sameFile, ReadResult read, QueryExit query) {
  return sameFile && valid(expected) && read(result) && std::memcmp(&result.source, &expected, sizeof(Source)) == 0
    && query(expected.observer, expected.observerBorn);
}

}
#endif
