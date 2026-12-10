#define _GNU_SOURCE
#define NAPI_VERSION 8
#include <node_api.h>
#include <dlfcn.h>
#include <fcntl.h>
#include <limits.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>

typedef struct sd_bus Bus;
typedef struct sd_bus_message BusMessage;
typedef struct { const char *name, *message; int need_free; } BusError;
typedef int (*NewBus)(Bus **);
typedef int (*BusInt)(Bus *);
typedef int (*SetInt)(Bus *, int);
typedef int (*SetText)(Bus *, const char *);
typedef int (*SetTime)(Bus *, uint64_t);
typedef int (*ProcessBus)(Bus *, BusMessage **);
typedef int (*UniqueName)(Bus *, const char **);
typedef int (*CallMethod)(Bus *, const char *, const char *, const char *, const char *, BusError *, BusMessage **, const char *, ...);
typedef int (*ReadMessage)(BusMessage *, const char *, ...);
typedef BusMessage *(*UnrefMessage)(BusMessage *);
typedef Bus *(*CloseBus)(Bus *);
typedef struct {
  void *library;
  Bus *bus;
  pid_t pid;
  uid_t uid;
  char bus_id[33];
  int claimed;
  NewBus create;
  SetText address;
  SetInt client;
  SetTime timeout, wait;
  BusInt start, ready, fd;
  ProcessBus process;
  UniqueName unique;
  CallMethod call;
  ReadMessage read;
  UnrefMessage unref;
  CloseBus close;
} Subject;

static int claimed;
static const napi_type_tag tag = { UINT64_C(0x48ddfaeb5108420c), UINT64_C(0xabc4f867185bdf9a) };
static napi_value fail(napi_env env, const char *reason) {
  napi_throw_error(env, "CRABOT_OWNER_SUBJECT", reason);return NULL;
}
static uint64_t now(void) {
  struct timespec value;
  if (clock_gettime(CLOCK_MONOTONIC, &value)) return 0;
  return (uint64_t)value.tv_sec * 1000000 + (uint64_t)value.tv_nsec / 1000;
}
static void close_subject(Subject *s) {
  if (s->bus) { s->close(s->bus);s->bus = NULL; }
  if (s->library) { dlclose(s->library);s->library = NULL; }
  if (s->claimed) { s->claimed = 0;__atomic_store_n(&claimed, 0, __ATOMIC_SEQ_CST); }
}
static void finalize(napi_env env, void *data, void *hint) {
  (void)env;(void)hint;Subject *s = data;close_subject(s);free(s);
}
static int protected_path(const char *path, int directory) {
  char actual[PATH_MAX];struct stat info;
  if (!realpath(path, actual)) return 0;
  for (;;) {
    if (lstat(actual, &info) || info.st_uid != 0 || info.st_mode & 0022
      || (directory ? !S_ISDIR(info.st_mode) : !S_ISREG(info.st_mode))) return 0;
    if (!strcmp(actual, "/")) return 1;
    char *slash = strrchr(actual, '/');if (!slash) return 0;
    if (slash == actual) slash[1] = 0;else *slash = 0;
    directory = 1;
  }
}
static int valid_name(const char *name) {
  if (!name || strnlen(name, 256) >= 256 || *name++ != ':') return 0;
  const char *start = name;while (*name >= '0' && *name <= '9') name++;
  if (name == start || *name++ != '.') return 0;
  start = name;while (*name >= '0' && *name <= '9') name++;
  return name != start && !*name;
}
static int valid_id(const char *id) {
  if (!id || strnlen(id, 33) != 32) return 0;
  for (int i = 0; i < 32; i++) if (!((id[i] >= '0' && id[i] <= '9') || (id[i] >= 'a' && id[i] <= 'f'))) return 0;
  return 1;
}
static Subject *argument(napi_env env, napi_callback_info info) {
  napi_value args[2];size_t count = 2;bool matches = false;void *data = NULL;
  if (napi_get_cb_info(env, info, &count, args, NULL, NULL) != napi_ok || count != 1
    || napi_check_object_type_tag(env, args[0], &tag, &matches) != napi_ok || !matches
    || napi_unwrap(env, args[0], &data) != napi_ok || !data || ((Subject *)data)->pid != getpid()) return NULL;
  return data;
}
#define LOAD(field, type, symbol) do { s->field = (type)dlsym(s->library, symbol);if (!s->field) goto unavailable; } while (0)
static napi_value open_subject(napi_env env, napi_callback_info info) {
  napi_value result, args[1];size_t count = 1;int expected = 0;
  if (napi_get_cb_info(env, info, &count, args, NULL, NULL) != napi_ok || count) return fail(env, "Expected no arguments");
  if (!getuid() || getuid() != geteuid()) return fail(env, "Original non-root user required");
  if (!__atomic_compare_exchange_n(&claimed, &expected, 1, 0, __ATOMIC_SEQ_CST, __ATOMIC_SEQ_CST)) return fail(env, "Owner subject already held");
  Subject *s = calloc(1, sizeof(*s));
  if (!s) { __atomic_store_n(&claimed, 0, __ATOMIC_SEQ_CST);return fail(env, "Owner subject unavailable"); }
  s->pid = getpid();s->uid = getuid();s->claimed = 1;
  uint64_t started = now();if (!started) goto unavailable;
  struct stat socket;
  if (!protected_path("/run/dbus", 1) || lstat("/run/dbus/system_bus_socket", &socket) || !S_ISSOCK(socket.st_mode)) goto unavailable;
  s->library = dlopen("libsystemd.so.0", RTLD_NOW | RTLD_LOCAL);
  if (!s->library) goto unavailable;
  LOAD(create, NewBus, "sd_bus_new");LOAD(address, SetText, "sd_bus_set_address");
  LOAD(client, SetInt, "sd_bus_set_bus_client");LOAD(timeout, SetTime, "sd_bus_set_method_call_timeout");
  LOAD(start, BusInt, "sd_bus_start");LOAD(ready, BusInt, "sd_bus_is_ready");
  LOAD(process, ProcessBus, "sd_bus_process");LOAD(wait, SetTime, "sd_bus_wait");
  LOAD(unique, UniqueName, "sd_bus_get_unique_name");LOAD(call, CallMethod, "sd_bus_call_method");
  LOAD(read, ReadMessage, "sd_bus_message_read");LOAD(unref, UnrefMessage, "sd_bus_message_unref");
  LOAD(fd, BusInt, "sd_bus_get_fd");LOAD(close, CloseBus, "sd_bus_close_unref");
  Dl_info library;
  if (!dladdr((void *)s->create, &library) || !library.dli_fname || !protected_path(library.dli_fname, 0)) goto unavailable;
  if (s->create(&s->bus) < 0 || s->address(s->bus, "unix:path=/run/dbus/system_bus_socket") < 0
    || s->client(s->bus, 1) < 0 || s->timeout(s->bus, 5000000) < 0 || s->start(s->bus) < 0) goto unavailable;
  while (s->ready(s->bus) != 1) {
    uint64_t current = now();if (!current || current - started >= 5000000) goto unavailable;
    int progress = s->process(s->bus, NULL);if (progress < 0) goto unavailable;
    if (!progress && s->wait(s->bus, 50000) < 0) goto unavailable;
  }
  uint64_t current = now();if (!current || current - started >= 5000000) goto unavailable;
  if (s->timeout(s->bus, 5000000 - (current - started)) < 0) goto unavailable;
  BusMessage *reply = NULL;const char *id = NULL;
  int status = s->call(s->bus, "org.freedesktop.DBus", "/org/freedesktop/DBus", "org.freedesktop.DBus", "GetId", NULL, &reply, "");
  if (status >= 0) status = s->read(reply, "s", &id);
  if (status >= 0 && valid_id(id)) memcpy(s->bus_id, id, 33);else status = -1;
  if (reply) s->unref(reply);
  if (status < 0) goto unavailable;
  int fd = s->fd(s->bus), flags = fd < 0 ? -1 : fcntl(fd, F_GETFD);
  const char *name = NULL;
  if (flags < 0 || !(flags & FD_CLOEXEC) || s->unique(s->bus, &name) < 0 || !valid_name(name)) goto unavailable;
  if (napi_create_object(env, &result) != napi_ok || napi_type_tag_object(env, result, &tag) != napi_ok
    || napi_wrap(env, result, s, finalize, NULL, NULL) != napi_ok) goto unavailable;
  return result;
unavailable:
  close_subject(s);free(s);return fail(env, "Native system bus subject unavailable");
}
#undef LOAD
static napi_value describe_subject(napi_env env, napi_callback_info info) {
  Subject *s = argument(env, info);if (!s) return fail(env, "Invalid original subject handle");
  if (!s->bus || getuid() != s->uid || geteuid() != s->uid) return fail(env, "Original owner subject unavailable");
  uint64_t started = now();int quiet = 0;
  for (int i = 0; i < 64; i++) {
    uint64_t current = now();if (!started || !current || current - started >= 50000) break;
    int progress = s->process(s->bus, NULL);if (progress < 0) return fail(env, "Original system bus connection lost");
    if (!progress) { quiet = 1;break; }
  }
  const char *name = NULL;
  if (!quiet || s->ready(s->bus) != 1 || s->unique(s->bus, &name) < 0 || !valid_name(name)) return fail(env, "Original system bus connection unavailable");
  napi_value result, value;
  if (napi_create_object(env, &result) != napi_ok || napi_create_string_utf8(env, name, strlen(name), &value) != napi_ok
    || napi_set_named_property(env, result, "bus_name", value) != napi_ok
    || napi_create_string_utf8(env, s->bus_id, 32, &value) != napi_ok || napi_set_named_property(env, result, "bus_id", value) != napi_ok) return fail(env, "Owner subject description unavailable");
  return result;
}
static napi_value release_subject(napi_env env, napi_callback_info info) {
  Subject *s = argument(env, info);if (!s) return fail(env, "Invalid original subject handle");
  close_subject(s);napi_value result;napi_get_undefined(env, &result);return result;
}
static napi_value initialize(napi_env env, napi_value exports) {
  napi_property_descriptor methods[] = {
    { "open", NULL, open_subject, NULL, NULL, NULL, napi_default, NULL },
    { "describe", NULL, describe_subject, NULL, NULL, NULL, napi_default, NULL },
    { "close", NULL, release_subject, NULL, NULL, NULL, napi_default, NULL },
  };
  if (napi_define_properties(env, exports, 3, methods) != napi_ok) return fail(env, "Native owner subject API unavailable");
  return exports;
}
NAPI_MODULE(NODE_GYP_MODULE_NAME, initialize)
