// Darwin observations for pinned installation-owned files. No path lookup or process control.
#include <CommonCrypto/CommonDigest.h>
#include <gethostuuid.h>
#include <sys/attr.h>
#include <sys/mount.h>
#include <sys/stat.h>
#include <uuid/uuid.h>

static struct stat MacVmOriginalStat(int fd) {
  struct stat value{};
  const uid_t uid = getuid();
  if (fd < 3 || !uid || uid != geteuid() || fstat(fd, &value) || !value.st_dev || !value.st_ino
      || !value.st_nlink || (value.st_uid != uid && value.st_uid != 0)
      || !(S_ISDIR(value.st_mode) || (S_ISREG(value.st_mode) && value.st_nlink == 1
          && value.st_uid == uid && (value.st_mode & 07777) == 0600))) {
    throw std::runtime_error("Cannot verify original VM object");
  }
  return value;
}

// Darwin returns only requested, supported attributes, packed on 4-byte boundaries.
struct __attribute__((packed, aligned(4))) MacVmVolumeAttrs {
  uint32_t length; attribute_set_t returned; vol_capabilities_attr_t capabilities; uuid_t uuid;
};
struct __attribute__((packed, aligned(4))) MacVmFileAttrs {
  uint32_t length; attribute_set_t returned; uint64_t file_id; uint64_t link_id;
};
static napi_value MacVmPersistentId(napi_env env, int fd, const struct stat& stat) {
  napi_value missing; napi_get_null(env, &missing);
  struct statfs volume{};
  if (fstatfs(fd, &volume)) throw std::runtime_error("Cannot inspect original VM volume");
  if (strcmp(volume.f_fstypename, "apfs") || !(volume.f_flags & MNT_LOCAL)) return missing;
  struct attrlist list{}; list.bitmapcount = ATTR_BIT_MAP_COUNT;
  list.commonattr = ATTR_CMN_RETURNED_ATTRS;
  list.volattr = ATTR_VOL_INFO | ATTR_VOL_CAPABILITIES | ATTR_VOL_UUID;
  MacVmVolumeAttrs v{};
  if (fgetattrlist(fd, &list, &v, sizeof(v), 0) || v.length != sizeof(v)
      || (v.returned.volattr & (ATTR_VOL_UUID | ATTR_VOL_CAPABILITIES)) != (ATTR_VOL_UUID | ATTR_VOL_CAPABILITIES)
      || uuid_is_null(v.uuid)) return missing;
  const uint32_t capabilities = v.capabilities.valid[VOL_CAPABILITIES_FORMAT] & v.capabilities.capabilities[VOL_CAPABILITIES_FORMAT];
  if (!(capabilities & VOL_CAP_FMT_PERSISTENTOBJECTIDS) || !(capabilities & VOL_CAP_FMT_64BIT_OBJECT_IDS)) return missing;
  list.volattr = 0; list.commonattr = ATTR_CMN_RETURNED_ATTRS | ATTR_CMN_FILEID; list.forkattr = ATTR_CMNEXT_LINKID;
  MacVmFileAttrs file{};
  if (fgetattrlist(fd, &list, &file, sizeof(file), FSOPT_ATTR_CMN_EXTENDED) || file.length != sizeof(file)
      || !(file.returned.commonattr & ATTR_CMN_FILEID) || !(file.returned.forkattr & ATTR_CMNEXT_LINKID)
      || file.file_id != stat.st_ino || !file.link_id || stat.st_birthtimespec.tv_sec <= 0
      || stat.st_birthtimespec.tv_nsec < 0 || stat.st_birthtimespec.tv_nsec >= 1000000000) return missing;
  char volumeId[37]; uuid_unparse_lower(v.uuid, volumeId);
  napi_value result; napi_create_object(env, &result);
  Property(env, result, "volume_uuid", String(env, volumeId));
  Property(env, result, "link_id", String(env, std::to_string(file.link_id)));
  Property(env, result, "birth_seconds", String(env, std::to_string(stat.st_birthtimespec.tv_sec)));
  Property(env, result, "birth_nanoseconds", Number(env, static_cast<int>(stat.st_birthtimespec.tv_nsec)));
  return result;
}

static napi_value InspectMacOriginalFile(napi_env env, napi_callback_info info) {
  try {
    const int fd = Argument(env, info, true);
    const auto before = MacVmOriginalStat(fd);
    napi_value result; napi_create_object(env, &result);
    Property(env, result, "device", String(env, std::to_string(static_cast<uint32_t>(before.st_dev))));
    Property(env, result, "inode", String(env, std::to_string(before.st_ino)));
    Property(env, result, "persistent", MacVmPersistentId(env, fd, before));
    const auto after = MacVmOriginalStat(fd);
    if (after.st_dev != before.st_dev || after.st_ino != before.st_ino || after.st_uid != before.st_uid
        || after.st_mode != before.st_mode || after.st_nlink != before.st_nlink
        || after.st_birthtimespec.tv_sec != before.st_birthtimespec.tv_sec
        || after.st_birthtimespec.tv_nsec != before.st_birthtimespec.tv_nsec) throw std::runtime_error("Original VM object changed");
    return result;
  } catch (const std::exception& error) { napi_throw_error(env, "CRABOT_MAC_VM_OWNER", error.what()); return nullptr; }
}

static napi_value LockMacOriginalWriter(napi_env env, napi_callback_info info) {
  try {
    const int fd = Argument(env, info, true), flags = fcntl(fd, F_GETFL);
    if (!S_ISREG(MacVmOriginalStat(fd).st_mode) || flags < 0 || (flags & O_ACCMODE) != O_RDWR || (flags & O_APPEND))
      throw std::runtime_error("Expected private writable original VM lock");
    bool held = flock(fd, LOCK_EX | LOCK_NB) == 0;
    if (!held && errno != EWOULDBLOCK && errno != EAGAIN) throw std::runtime_error("Cannot verify original VM lock");
    napi_value result; napi_get_boolean(env, held, &result); return result;
  } catch (const std::exception& error) { napi_throw_error(env, "CRABOT_MAC_VM_OWNER", error.what()); return nullptr; }
}

static napi_value MacOriginalMachineBinding(napi_env env, napi_callback_info info) {
  try {
    size_t argc = 1; napi_value args[1]; napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
    if (argc != 1 || !getuid() || getuid() != geteuid()) throw std::runtime_error("Cannot verify VM installation owner");
    const auto installation = Text(env, args[0]);
    uuid_t salt{}, host{}; char canonical[37];
    if (installation.size() != 36 || uuid_parse(installation.c_str(), salt) || uuid_is_null(salt))
      throw std::runtime_error("Invalid VM installation identity");
    uuid_unparse_lower(salt, canonical);
    struct timespec deadline{1, 0};
    if (installation != canonical || gethostuuid(host, &deadline) || uuid_is_null(host))
      throw std::runtime_error("Cannot verify VM machine identity");
    unsigned char input[32], digest[CC_SHA256_DIGEST_LENGTH];
    memcpy(input, salt, 16); memcpy(input + 16, host, 16); CC_SHA256(input, sizeof(input), digest);
    const char* hex = "0123456789abcdef"; std::string output;
    for (auto byte : digest) { output += hex[byte >> 4]; output += hex[byte & 15]; }
    return String(env, output);
  } catch (const std::exception& error) { napi_throw_error(env, "CRABOT_MAC_VM_OWNER", error.what()); return nullptr; }
}
