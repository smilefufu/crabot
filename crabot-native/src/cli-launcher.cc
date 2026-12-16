// The management command locates a sealed payload without a host interpreter.
// A version selector lives outside payload inventories; Windows can change it
// while this launcher and the previous payload's node.exe are still open.
#include <filesystem>
#include <fstream>
#include <iostream>
#include <string>
#include <vector>
#include <stdexcept>
#include <cstdlib>
#include <regex>
#ifdef _WIN32
#include <windows.h>
#else
#include <unistd.h>
#ifdef __APPLE__
#include <mach-o/dyld.h>
#endif
#ifdef __linux__
#include <sys/stat.h>
#include <sys/syscall.h>
#endif
#endif
namespace fs = std::filesystem;

static fs::path Executable() {
#ifdef _WIN32
  std::vector<wchar_t> text(32768);
  DWORD count = GetModuleFileNameW(nullptr, text.data(), static_cast<DWORD>(text.size()));
  if (!count || count >= text.size()) throw std::runtime_error("Cannot locate Crabot command");
  return fs::canonical(fs::path(std::wstring(text.data(), count)));
#elif __APPLE__
  uint32_t size = 0; _NSGetExecutablePath(nullptr, &size);
  std::vector<char> text(size);
  if (_NSGetExecutablePath(text.data(), &size)) throw std::runtime_error("Cannot locate Crabot command");
  return fs::canonical(text.data());
#else
  return fs::canonical("/proc/self/exe");
#endif
}

static fs::path Payload() {
  auto root = Executable().parent_path().parent_path();
  auto selector = root / "current-core";
  auto desktop = root / "desktop-installation.json", pair = root / "current-release.json";
  if (fs::exists(fs::symlink_status(desktop)) || fs::exists(fs::symlink_status(pair))) {
    if (fs::exists(fs::symlink_status(root / ".desktop-removal.json"))) throw std::runtime_error("Crabot removal is pending; continue uninstall or repair with the offline installer. User data was preserved.");
    if (!fs::is_regular_file(fs::symlink_status(desktop)) || fs::file_size(desktop) > 65536
        || fs::exists(fs::symlink_status(selector))) throw std::runtime_error("Invalid Crabot desktop installation");
    std::ifstream metadata(desktop, std::ios::binary);
    std::string binding((std::istreambuf_iterator<char>(metadata)), std::istreambuf_iterator<char>());
    static const std::regex fixed(R"fixed("paths":\{"app":"program/gui","core":"program/core",)fixed");
    if (std::regex_search(binding, fixed)) {
      // Only a locator. The CLI validates the complete owner/data/GUI/Core binding.
      root /= fs::path("program") / "core";
    } else {
      if (!fs::is_regular_file(fs::symlink_status(pair)) || fs::file_size(pair) > 1024) throw std::runtime_error("Invalid Crabot desktop selection");
      std::ifstream input(pair, std::ios::binary);
      std::string text((std::istreambuf_iterator<char>(input)), std::istreambuf_iterator<char>());
      // The atomic writer and JS reader share this fixed ASCII serialization.
      // This bounded record is not a general JSON/configuration parser.
      static const std::regex format(R"pair(\{"schema_version":1,"version":"[0-9]+\.[0-9]+\.[0-9]+(?:-[A-Za-z0-9_.-]+)?","gui_id":"[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}","core_id":"([a-f0-9]{64})"\}\n)pair");
      std::smatch matched;
      if (!std::regex_match(text, matched, format)) throw std::runtime_error("Invalid Crabot desktop version pair");
      root /= fs::path("releases") / matched[1].str();
    }
  } else if (fs::exists(selector)) {
    if (!fs::is_regular_file(fs::symlink_status(selector)) || fs::file_size(selector) > 66) throw std::runtime_error("Invalid Crabot version selector");
    std::ifstream input(selector); std::string id;
    std::getline(input, id);
    if (!id.empty() && id.back() == '\r') id.pop_back();
    if (id.size() != 64 || id.find_first_not_of("0123456789abcdef") != std::string::npos || input.peek() != EOF) throw std::runtime_error("Invalid Crabot version selector");
    root /= fs::path("releases") / id;
  }
  if (!fs::is_regular_file(root / "core-release.json") || !fs::is_regular_file(root / "cli.mjs")) throw std::runtime_error("Crabot payload is missing");
  return root;
}

#ifdef __linux__
static struct stat ExecutionPath(const fs::path& file, bool directory, bool readable = true) {
  struct stat info{};
  if (lstat(file.c_str(), &info) || info.st_uid != 0 || (info.st_mode & 07022)
      || (readable && !(info.st_mode & S_IROTH)) || (directory ? !S_ISDIR(info.st_mode) || !(info.st_mode & S_IXOTH)
        : !S_ISREG(info.st_mode) || ((info.st_mode & 0111) && !(info.st_mode & S_IXOTH)))) {
    throw std::runtime_error("Unsafe execution bootstrap path: administrator ownership, type and read-only permissions required");
  }
  return info;
}

static std::string ExecutionSelection(const fs::path& install) {
  auto file = install / "current-core";
  if (ExecutionPath(file, false).st_size != 65) throw std::runtime_error("Invalid execution bootstrap selection");
  std::ifstream input(file, std::ios::binary);
  char bytes[65]{}; input.read(bytes, sizeof(bytes));
  std::string text(bytes, sizeof(bytes));
  if (!input || input.peek() != EOF || text.back() != '\n'
      || text.substr(0, 64).find_first_not_of("0123456789abcdef") != std::string::npos) {
    throw std::runtime_error("Invalid execution bootstrap selection");
  }
  return text.substr(0, 64);
}

static bool IsExecutionBackendPath(const fs::path& relative) {
  return !relative.empty() && (*relative.begin() == ".execution-runtime" || *relative.begin() == ".execution-images");
}

static void VerifyExecutionTree(const fs::path& root, bool linuxUserBase = false) {
  ExecutionPath(root, true);
  for (auto iterator = fs::recursive_directory_iterator(root); iterator != fs::recursive_directory_iterator(); ++iterator) {
    const auto& entry = *iterator;
    const auto file = entry.path();
    if (linuxUserBase && IsExecutionBackendPath(file.lexically_relative(root))) {
      iterator.disable_recursion_pending();
      continue;
    }
    if (entry.is_symlink()) {
      struct stat info{};
      auto relative = fs::canonical(file).lexically_relative(root);
      if (lstat(file.c_str(), &info) || info.st_uid != 0 || relative.empty() || *relative.begin() == ".."
          || (linuxUserBase && IsExecutionBackendPath(relative))) {
        throw std::runtime_error("Execution payload link is untrusted or escapes the fixed Core");
      }
    } else ExecutionPath(file, entry.is_directory());
  }
  for (const auto& name : {"core-release.json", "core-files.json", ".product-runtime/node/bin/node", "scripts/execution-service.mjs"}) ExecutionPath(root / name, false);
  if (!(ExecutionPath(root / ".product-runtime/node/bin/node", false).st_mode & S_IXOTH)) throw std::runtime_error("Fixed execution service Node is not executable");
}

static fs::path ExecutionPayload(bool linuxUserBase = false) {
  if (getuid() != 0 || geteuid() != 0) throw std::runtime_error("Execution service requires Linux root");
  const auto executable = Executable(), root = executable.parent_path().parent_path();
  if (executable.filename() != "crabot" || executable.parent_path().filename() != "bin"
      || root.parent_path().filename() != "releases" || root.filename().string().size() != 64
      || root.filename().string().find_first_not_of("0123456789abcdef") != std::string::npos) {
    throw std::runtime_error("Execution service requires the fixed selected Core bootstrap");
  }
  for (auto parent = root;; parent = parent.parent_path()) {
    ExecutionPath(parent, true, false);
    if (parent == parent.parent_path()) break;
  }
  const auto install = root.parent_path().parent_path();
  ExecutionPath(install / "cli-installation.json", false);
  const auto id = ExecutionSelection(install);
  if (id != root.filename().string()) throw std::runtime_error("Execution bootstrap is no longer selected");
  VerifyExecutionTree(root, linuxUserBase);
  if (ExecutionSelection(install) != id) throw std::runtime_error("Execution bootstrap selection changed during verification");
  return root;
}

static fs::path UserPreparationPayload() {
  if (getuid() != 0 || geteuid() != 0) throw std::runtime_error("Execution preparation requires Linux root");
  const auto executable = Executable(), root = executable.parent_path().parent_path();
  if (executable.filename() != "crabot" || executable.parent_path().filename() != "bin")
    throw std::runtime_error("Execution preparation requires its fixed Core bootstrap");
  for (auto parent = root;; parent = parent.parent_path()) {
    ExecutionPath(parent, true, false);
    if (parent == parent.parent_path()) break;
  }
  VerifyExecutionTree(root);
  return root;
}

[[noreturn]] static void RunExecutionService(const std::string& role) {
  const auto root = role == "user-prepare" ? UserPreparationPayload() : ExecutionPayload(role == "user-service");
  std::string node = root / ".product-runtime/node/bin/node", entry = root / (role == "control" || role == "user-service" ? "scripts/execution-service.mjs"
    : role == "install" ? "scripts/execution-install.mjs" : role == "boot" ? "scripts/execution-boot.mjs"
      : role == "user-prepare" ? "scripts/execution-user-prepare.mjs" : "scripts/execution-platform-bootstrap.mjs");
  ExecutionPath(entry, false);
  if (chdir("/")) throw std::runtime_error("Cannot enter execution service working directory");
  umask(0077);
  if (syscall(SYS_close_range, 3u, ~0u, 0u)) throw std::runtime_error("Execution service requires kernel close_range support");
  char home[] = "HOME=/var/lib/crabot-execution", environmentPath[] = "PATH=/usr/sbin:/usr/bin:/sbin:/bin";
  char language[] = "LANG=C.UTF-8", required[] = "CRABOT_PRODUCT_REQUIRED=1";
  char* environment[]{home, environmentPath, language, required, nullptr};
  std::vector<char*> arguments{node.data(), entry.data()};
  if (role == "user-service") arguments.push_back(const_cast<char*>("user-base"));
  if (role == "server" || role == "uplink") arguments.push_back(const_cast<char*>(role.c_str()));
  arguments.push_back(nullptr);
  execve(node.c_str(), arguments.data(), environment);
  throw std::runtime_error("Cannot execute the fixed execution service Node");
}
#endif

#ifdef _WIN32
// Inverse of the Windows argv parser, including empty arguments and backslashes
// immediately before quotes/the closing quote. Never invoke cmd.exe or a shell.
static std::wstring Quote(const std::wstring& text) {
  std::wstring result = L"\""; size_t slashes = 0;
  for (auto character : text) {
    if (character == L'\\') { slashes++; continue; }
    if (character == L'"') result.append(slashes * 2 + 1, L'\\');
    else result.append(slashes, L'\\');
    slashes = 0; result += character;
  }
  result.append(slashes * 2, L'\\'); return result + L'"';
}
#include "windows-mxc-launcher.h"
#include "windows-work-observer-cli.h"
static BOOL WINAPI ConsoleSignal(DWORD signal) { return signal == CTRL_C_EVENT || signal == CTRL_BREAK_EVENT; }
int wmain(int argc, wchar_t** argv) {
  try {
    if (argc > 1 && std::wstring(argv[1]) == L"_execution-user-work-observe") return windows_observer_cli::Run(argc, argv);
    if (argc > 1 && std::wstring(argv[1]) == L"_execution-user-mxc-stdio") return windows_mxc_launcher::Run(argc, argv);
    if (argc > 1 && (std::wstring(argv[1]) == L"_execution-service" || std::wstring(argv[1]) == L"_execution-server"
      || std::wstring(argv[1]) == L"_execution-uplink" || std::wstring(argv[1]) == L"_execution-install"
      || std::wstring(argv[1]) == L"_execution-boot" || std::wstring(argv[1]) == L"_execution-user-prepare"
      || std::wstring(argv[1]) == L"_execution-user-service")) throw std::runtime_error("Execution service requires Linux root");
    auto root = Payload(), node = root / L".product-runtime/node/node.exe";
    if (!SetEnvironmentVariableW(L"CRABOT_PRODUCT_REQUIRED", L"1")) throw std::runtime_error("Cannot select bundled runtime");
    if (!fs::is_regular_file(node)) throw std::runtime_error("Bundled Node is missing");
    std::wstring command = Quote(node.wstring()) + L" " + Quote((root / L"cli.mjs").wstring());
    for (int i = 1; i < argc; i++) command += L" " + Quote(argv[i]);
    STARTUPINFOW startup{}; startup.cb = sizeof(startup);
    startup.dwFlags = STARTF_USESTDHANDLES;
    startup.hStdInput = GetStdHandle(STD_INPUT_HANDLE); startup.hStdOutput = GetStdHandle(STD_OUTPUT_HANDLE); startup.hStdError = GetStdHandle(STD_ERROR_HANDLE);
    PROCESS_INFORMATION process{};
    if (GetConsoleCP() && !SetConsoleCtrlHandler(ConsoleSignal, TRUE)) throw std::runtime_error("Cannot preserve console signals");
    if (!CreateProcessW(node.c_str(), command.data(), nullptr, nullptr, TRUE, GetConsoleCP() ? 0 : CREATE_NO_WINDOW, nullptr, nullptr, &startup, &process)) throw std::runtime_error("Cannot start bundled Node");
    CloseHandle(process.hThread);
    DWORD code = 1; bool waited = WaitForSingleObject(process.hProcess, INFINITE) == WAIT_OBJECT_0;
    bool exited = waited && GetExitCodeProcess(process.hProcess, &code);
    CloseHandle(process.hProcess);
    if (!exited) throw std::runtime_error("Cannot observe Crabot command exit");
    return static_cast<int>(code);
  } catch (const std::exception& error) {
    std::cerr << "[crabot] " << error.what() << ". Repair the installation; user data is preserved.\n"; return 127;
  }
}
#else
int main(int argc, char** argv) {
  try {
    if (argc > 1 && (std::string(argv[1]) == "_execution-service" || std::string(argv[1]) == "_execution-server"
      || std::string(argv[1]) == "_execution-uplink" || std::string(argv[1]) == "_execution-install" || std::string(argv[1]) == "_execution-boot"
      || std::string(argv[1]) == "_execution-user-prepare" || std::string(argv[1]) == "_execution-user-service")) {
      if (argc != 2) throw std::runtime_error("Execution service does not accept caller arguments");
#ifdef __linux__
      RunExecutionService(std::string(argv[1]) == "_execution-service" ? "control" : std::string(argv[1]) == "_execution-server" ? "server"
        : std::string(argv[1]) == "_execution-uplink" ? "uplink" : std::string(argv[1]) == "_execution-boot" ? "boot"
          : std::string(argv[1]) == "_execution-user-prepare" ? "user-prepare"
            : std::string(argv[1]) == "_execution-user-service" ? "user-service" : "install");
#else
      throw std::runtime_error("Execution service requires Linux root");
#endif
    }
    auto root = Payload();
    if (setenv("CRABOT_PRODUCT_REQUIRED", "1", 1)) throw std::runtime_error("Cannot select bundled runtime");
    std::string node = root / ".product-runtime/node/bin/node", entry = root / "cli.mjs";
    if (!fs::is_regular_file(node)) throw std::runtime_error("Bundled Node is missing");
    std::vector<char*> args{node.data(), entry.data()};
    for (int i = 1; i < argc; i++) args.push_back(argv[i]);
    args.push_back(nullptr);
    execv(node.c_str(), args.data());
    throw std::runtime_error("Cannot execute bundled Node");
  } catch (const std::exception& error) {
    std::cerr << "[crabot] " << error.what() << ". Repair the installation; user data is preserved.\n"; return 127;
  }
}
#endif
