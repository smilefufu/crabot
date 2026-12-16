#pragma once
#ifdef _WIN32
namespace windows_work_journal {
using windows_setting::Handle;
using windows_setting::LocalMemory;
using windows_setting::privateAcl;
using windows_setting::regularId;

constexpr ULONGLONG maxBytes = 262144;
constexpr napi_type_tag tag{0x637261626f74776aULL, 0x6f726967696e3031ULL};

struct Journal {
  Handle file;
  std::vector<std::unique_ptr<Handle>> ancestors;
  std::string owner, machine, fileId, parentId, directoryId;
  std::wstring directory;
};

static void need(bool value) {
  if (!value) throw std::runtime_error("Original Windows work quota file unavailable");
}

static Journal* original(napi_env env, napi_value input) {
  bool tagged = false;
  void* data = nullptr;
  need(napi_check_object_type_tag(env, input, &tag, &tagged) == napi_ok && tagged);
  need(napi_unwrap(env, input, &data) == napi_ok && data);
  return static_cast<Journal*>(data);
}

static napi_value facts(napi_env env, Journal& journal) {
  need(journal.file.value && journal.ancestors.size() >= 2);
  need(journal.owner == PrivateFileCurrentOwner() && journal.machine == windows_setting::machineIdentity());
  const auto directory = journal.ancestors.back()->value;
  const auto parent = journal.ancestors[journal.ancestors.size() - 2]->value;
  privateAcl(directory, journal.owner, true);
  need(DirectoryIdText(PinnedDirectoryId(directory)) == journal.directoryId);
  need(DirectoryIdText(PinnedDirectoryId(parent)) == journal.parentId);
  privateAcl(journal.file.value, journal.owner, false);
  need(regularId(journal.file.value, maxBytes) == journal.fileId);

  LARGE_INTEGER size{};
  need(GetFileSizeEx(journal.file.value, &size));
  napi_value out, bytes;
  need(napi_create_object(env, &out) == napi_ok);
  need(napi_create_double(env, static_cast<double>(size.QuadPart), &bytes) == napi_ok);
  Property(env, out, "owner", String(env, journal.owner));
  Property(env, out, "machine_id", String(env, journal.machine));
  Property(env, out, "file_id", String(env, journal.fileId));
  Property(env, out, "parent_id", String(env, journal.parentId));
  Property(env, out, "directory_id", String(env, journal.directoryId));
  Property(env, out, "bytes", bytes);
  return out;
}

static napi_value open(napi_env env, napi_value* args) {
  const auto pin = OwnedDirectoryPin(env, args[0]);
  const auto expected = Text(env, args[1]);
  const bool create = expected == "create";
  need(pin->handles.size() >= 2 && pin->path.substr(pin->path.find_last_of(L'\\') + 1) == L"work-quotas");
  auto journal = std::make_unique<Journal>();
  journal->directory = pin->path;
  journal->owner = PrivateFileCurrentOwner();
  journal->machine = windows_setting::machineIdentity();
  privateAcl(pin->handles.back(), journal->owner, true);
  journal->parentId = DirectoryIdText(PinnedDirectoryId(pin->handles[pin->handles.size() - 2]));
  journal->directoryId = DirectoryIdText(PinnedDirectoryId(pin->handles.back()));
  for (auto handle : pin->handles) {
    auto copy = std::make_unique<Handle>();
    need(DuplicateHandle(GetCurrentProcess(), handle, GetCurrentProcess(), &copy->value, 0, FALSE, DUPLICATE_SAME_ACCESS));
    journal->ancestors.push_back(std::move(copy));
  }

  LocalMemory acl;
  const auto sddl = "O:" + journal->owner + "D:P(A;;GA;;;" + journal->owner + ")";
  need(ConvertStringSecurityDescriptorToSecurityDescriptorA(sddl.c_str(), SDDL_REVISION_1,
    reinterpret_cast<PSECURITY_DESCRIPTOR*>(&acl.p), nullptr));
  SECURITY_ATTRIBUTES attributes{sizeof(attributes), acl.p, FALSE};
  const auto name = pin->path + L"\\work.sqlite";
  // SQLite opens separate descriptors. The original file and its ancestors cannot be
  // renamed while this writer is alive, and the writer lock is outside SQLite's range.
  journal->file.value = CreateFileW(name.c_str(), GENERIC_READ | READ_CONTROL, FILE_SHARE_READ | FILE_SHARE_WRITE,
    &attributes, create ? CREATE_NEW : OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL | FILE_FLAG_OPEN_REPARSE_POINT, nullptr);
  need(journal->file.value != INVALID_HANDLE_VALUE);
  privateAcl(journal->file.value, journal->owner, false);
  journal->fileId = regularId(journal->file.value, maxBytes);
  need(create || journal->fileId == expected);
  OVERLAPPED lock{};
  lock.OffsetHigh = 2;
  need(LockFileEx(journal->file.value, LOCKFILE_EXCLUSIVE_LOCK | LOCKFILE_FAIL_IMMEDIATELY, 0, 1, 0, &lock));

  napi_value out = facts(env, *journal);
  need(napi_type_tag_object(env, out, &tag) == napi_ok);
  need(napi_wrap(env, out, journal.get(), [](napi_env, void* data, void*) {
    delete static_cast<Journal*>(data);
  }, nullptr, nullptr) == napi_ok);
  journal.release();
  return out;
}

static napi_value inspect(napi_env env, napi_value* args) {
  return facts(env, *original(env, args[0]));
}

static napi_value close(napi_env env, napi_value* args) {
  auto journal = original(env, args[0]);
  journal->file.close();
  journal->ancestors.clear();
  napi_value out;
  need(napi_get_undefined(env, &out) == napi_ok);
  return out;
}

template<size_t n, napi_value (*operation)(napi_env, napi_value*)>
static napi_value call(napi_env env, napi_callback_info input) {
  try {
    size_t count = n + 1;
    napi_value args[n + 1]{};
    need(napi_get_cb_info(env, input, &count, args, nullptr, nullptr) == napi_ok && count == n);
    return operation(env, args);
  } catch (...) {
    napi_throw_error(env, "CRABOT_WINDOWS_WORK_JOURNAL", "Original Windows work quota file unavailable");
    return nullptr;
  }
}

static void Register(napi_env env, napi_value exports) {
  const struct { const char* name; napi_callback callback; } methods[] = {
    {"openWindowsWorkJournal", call<2, open>},
    {"inspectWindowsWorkJournal", call<1, inspect>},
    {"closeWindowsWorkJournal", call<1, close>}
  };
  for (const auto& method : methods) {
    napi_value fn;
    if (napi_create_function(env, method.name, NAPI_AUTO_LENGTH, method.callback, nullptr, &fn) == napi_ok)
      napi_set_named_property(env, exports, method.name, fn);
  }
}
}
#endif
