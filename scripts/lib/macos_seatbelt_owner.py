"""Original Microsoft handle owned by one unprivileged, work-lifetime macOS controller."""
import ctypes as C
from contextlib import closing, ExitStack
from dataclasses import dataclass, replace
import errno
import hashlib
import json
import os
from pathlib import Path
import select
import shlex
import socket
import stat
import sys
import time


class SeatbeltUnavailable(RuntimeError):
    pass


def unavailable():
    raise SeatbeltUnavailable("MAC_SEATBELT_UNVERIFIED")


class ErrorDetail(C.Structure):
    _fields_ = [(name, C.c_void_p) for name in ("message", "operation", "code", "remedy", "details")]


class NativeStdio(C.Structure):
    # intptr_t handles from the pinned SDK's MxcNativeStdio ABI.
    _fields_ = [(name, C.c_ssize_t) for name in ("stdin", "stdout", "stderr")]


@dataclass(frozen=True)
class NativeExit:
    exit_code: int
    timed_out: bool
    native_cleanup_ok: bool
    core_disconnected: bool = False


class OriginalDeliveryStopped(SeatbeltUnavailable):
    """A checked native stop interrupted a single delivery. The delivery itself must never be retried."""

    def __init__(self, terminal):
        super().__init__("MAC_SEATBELT_DELIVERY_STOPPED")
        self.terminal = terminal


def load_mxc():
    if sys.platform != "darwin" or os.uname().machine != "arm64" or int(os.uname().release.split(".")[0]) < 24:
        unavailable()
    if os.getuid() == 0 or os.getuid() != os.geteuid():
        unavailable()
    core = Path(__file__).resolve().parents[2]
    file = core / "crabot-native/vendor/mxc/1.2.0/darwin-arm64/libmxc_ffi.dylib"
    if file.resolve(strict=True) != file:
        unavailable()
    fd = os.open(file, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, "rb") as inp:
        item = os.fstat(fd)
        if (not stat.S_ISREG(item.st_mode) or item.st_nlink != 1 or item.st_size != 5884944
                or item.st_uid not in {0, os.getuid()} or item.st_mode & 0o7022):
            unavailable()
        if hashlib.file_digest(inp, "sha256").hexdigest() != "023649578b4ad08b60e76eccc84aa0c9c35e742540c67317b2c97deb94df6f12":
            unavailable()
        # The pathname may have changed. Load only from the descriptor whose bytes were checked.
        library = C.CDLL("/dev/fd/" + str(fd), mode=os.RTLD_LOCAL | os.RTLD_NOW)
        if os.fstat(fd).st_ctime_ns != item.st_ctime_ns or not os.path.samestat(item, os.lstat(file)):
            unavailable()
    ptr, out, integer = C.c_void_p, C.POINTER, C.c_int32
    signatures = {
        "spawn_json": ([C.c_char_p, integer, out(ptr), out(ErrorDetail)], integer),
        "error_detail_free": ([out(ErrorDetail)], None),
        "sandbox_id": ([ptr], C.c_uint32),
        "sandbox_take_native_stdio": ([ptr, out(NativeStdio)], integer),
        "sandbox_try_wait_with_error": ([ptr, out(integer), out(integer), out(integer), out(ErrorDetail)], integer),
        "sandbox_wait_with_error": ([ptr, out(integer), out(integer), out(ErrorDetail)], integer),
        "sandbox_kill": ([ptr], integer),
        "sandbox_kill_for_timeout": ([ptr], integer),
        "sandbox_warnings_json": ([ptr, out(ptr)], integer),
        "string_free": ([ptr], None),
        "sandbox_free": ([ptr], None),
    }
    for name, (args, result) in signatures.items():
        method = getattr(library, "mxc_" + name)
        method.argtypes, method.restype = args, result
    return library


def original_directory(directory, identity=None, private=False):
    if not isinstance(directory, Path) or directory.resolve(strict=True) != directory:
        unavailable()
    current = directory.lstat()
    if (not stat.S_ISDIR(current.st_mode) or current.st_uid != os.getuid() or current.st_mode & 0o7022
            or (private and stat.S_IMODE(current.st_mode) != 0o700)
            or (identity is not None and identity != (current.st_dev, current.st_ino))):
        unavailable()
    return (current.st_dev, current.st_ino)


class OriginalSeatbeltRun:
    """Only the original handle may kill or observe native completion. Its result alone never returns a ledger slot."""

    @classmethod
    def shell(cls, workspace, identity, private_dir, original, *, cpu_seconds, file_bytes, file_descriptors, timeout_ms):
        if (not isinstance(original, socket.socket) or original.fileno() < 0
                or original.family != socket.AF_UNIX or original.type != socket.SOCK_STREAM):
            unavailable()
        if (not isinstance(identity, tuple) or len(identity) != 2
                or not all(type(n) is int and n > 0 for n in identity)):
            unavailable()
        original_directory(workspace, identity)
        private = original_directory(private_dir, private=True)
        if workspace.is_relative_to(private_dir) or private_dir.is_relative_to(workspace):
            unavailable()
        if any(type(n) is not int or n < 1 or n > 2147483647 for n in (cpu_seconds, file_descriptors, timeout_ms)):
            unavailable()
        if type(file_bytes) is not int or not 1024 <= file_bytes <= 2**53 - 1:
            unavailable()
        # Set hard and soft limits only in this work. Darwin Bash uses 1024-byte file limit blocks.
        # Never interpret a partial source when the original writer dies before its terminating NUL.
        script = (f"ulimit -SH -t {cpu_seconds} && ulimit -SH -n {file_descriptors} && "
                  f"ulimit -SH -f {file_bytes // 1024} || exit 125\n"
                  "IFS= read -r -d '' source || exit 125\n"
                  'exec /bin/bash --noprofile --norc -c "$source" </dev/null')
        command = "exec " + shlex.join(["/bin/bash", "--noprofile", "--norc", "-c", script])
        request = {"version": "1.0.0", "containment": "seatbelt",
                   "process": {"commandLine": command, "cwd": str(workspace), "timeout": timeout_ms,
                               "env": ["HOME=" + str(workspace), "PATH=/usr/bin:/bin", "LANG=C"]},
                   "filesystem": {"readwritePaths": [str(workspace)], "deniedPaths": [str(private_dir)]},
                   "ui": {"disable": True, "clipboard": "none", "injection": False},
                   "network": {"egress": {"default": "deny"}, "ingress": {"default": "deny", "hostLoopback": "deny"}}}
        with ExitStack() as pins:
            directories = [(workspace, identity, False), (private_dir, private, True)]
            for directory, expected, _ in directories:
                fd = os.open(directory, os.O_RDONLY | os.O_NOFOLLOW | os.O_DIRECTORY)
                pins.callback(os.close, fd)
                opened = os.fstat(fd)
                if (opened.st_dev, opened.st_ino) != expected:
                    unavailable()
            # Retaining our own kernel reference prevents descriptor-number reuse from changing ownership.
            endpoint = pins.enter_context(original.dup())
            run = cls._spawn(request, timeout_ms)
            run._pins = pins.pop_all()
            run._directories, run._control = directories, endpoint
            try:
                run._check_directories()
                return run
            except BaseException:
                run.close()
                raise

    @classmethod
    def _spawn(cls, request, timeout_ms):
        library = load_mxc()
        handle, error = C.c_void_p(), ErrorDetail()
        rc = library.mxc_spawn_json(json.dumps(request).encode(), 0, C.byref(handle), C.byref(error))
        library.mxc_error_detail_free(C.byref(error))
        if rc != 0 or not handle:
            unavailable()
        run = cls(library, handle, timeout_ms)
        try:
            if run.pid <= 1:
                unavailable()
            streams = NativeStdio(-1, -1, -1)
            if library.mxc_sandbox_take_native_stdio(handle, C.byref(streams)) != 0:
                unavailable()
            descriptors = (streams.stdin, streams.stdout, streams.stderr)
            if len(set(descriptors)) != 3 or min(descriptors) < 3:
                for fd in set(descriptors):
                    if fd >= 3:
                        os.close(fd)
                unavailable()
            pending = set(descriptors)
            try:
                for fd, mode, name in zip(descriptors, ("wb", "rb", "rb"), ("_input", "output", "errors")):
                    os.set_inheritable(fd, False)
                    setattr(run, name, os.fdopen(fd, mode, buffering=0))
                    pending.remove(fd)
            finally:
                for fd in pending:
                    os.close(fd)
            return run
        except BaseException:
            run.close()
            raise

    def __init__(self, library, handle, timeout_ms):
        self.lib, self.handle = library, handle
        self.pid = library.mxc_sandbox_id(handle)
        self.deadline = time.monotonic() + timeout_ms / 1000
        self._input = self.output = self.errors = None
        self._pins = ExitStack()
        self._submitted = False
        self.terminal = None

    def __enter__(self):
        return self

    def __exit__(self, *_):
        self.close()

    def _check_directories(self):
        for directory, identity, private in self._directories:
            original_directory(directory, identity, private=private)

    def send_shell(self, source):
        if self._submitted or not isinstance(source, bytes) or not 0 < len(source) <= 65536 or b"\0" in source:
            unavailable()
        self._check_directories()
        self._submitted = True
        out = self._input.fileno()
        os.set_blocking(out, False)
        # The final NUL authorizes the original shell to interpret the complete source.
        for part in (source, b"\0"):
            remaining = memoryview(part)
            while remaining:
                closed, writable, _ = select.select([self._control], [out], [], max(0, self.deadline - time.monotonic()))
                if closed:
                    raise OriginalDeliveryStopped(self._stop_on_control())
                if not writable:
                    raise OriginalDeliveryStopped(self.stop(timed_out=True))
                self._check_directories()
                try:
                    size = os.write(out, remaining)
                except BlockingIOError:
                    continue
                if size <= 0:
                    unavailable()
                remaining = remaining[size:]
        self._input.close()

    def _exit(self, blocking):
        if self.terminal is not None:
            return self.terminal
        if not self.handle:
            unavailable()
        code, running, timeout, error = C.c_int32(), C.c_int32(), C.c_int32(), ErrorDetail()
        if blocking:
            rc = self.lib.mxc_sandbox_wait_with_error(self.handle, C.byref(code), C.byref(timeout), C.byref(error))
        else:
            rc = self.lib.mxc_sandbox_try_wait_with_error(self.handle, C.byref(code), C.byref(running),
                                                         C.byref(timeout), C.byref(error))
        self.lib.mxc_error_detail_free(C.byref(error))
        if rc or running.value not in (0, 1) or timeout.value not in (0, 1):
            unavailable()
        if running.value:
            return None
        if not blocking:
            # MXC try_wait only reports the root exit. The original wait performs descendant cleanup.
            return self._exit(True)
        warnings = C.c_void_p()
        if self.lib.mxc_sandbox_warnings_json(self.handle, C.byref(warnings)):
            unavailable()
        # The v1.2.0 ABI returns a null pointer on success if there are no warnings.
        clean = True
        if warnings:
            try:
                clean = json.loads(C.string_at(warnings)) == []
            finally:
                self.lib.mxc_string_free(warnings)
        self.terminal = NativeExit(code.value, bool(timeout.value), clean)
        return self.terminal

    def try_exit(self):
        return self._exit(False)

    def stop(self, timed_out=False):
        if self.try_exit() is None:
            kill = self.lib.mxc_sandbox_kill_for_timeout if timed_out else self.lib.mxc_sandbox_kill
            if kill(self.handle) != 0 and self.try_exit() is None:
                unavailable()
        return self._exit(True)

    def _stop_on_control(self):
        try:
            command = self._control.recv(1)
        except ConnectionResetError:
            command = b""
        if command not in (b"", b"S"):
            unavailable()
        self.terminal = replace(self.stop(), core_disconnected=command == b"")
        return self.terminal

    def wait_for_owner_or_exit(self, requires_stop=None):
        original = self._control
        # The PID event only wakes the waiter. Exit code, cleanup and timeout always come from the handle.
        with closing(select.kqueue()) as queue:
            ev = select.kevent
            queue.control([ev(original.fileno(), filter=select.KQ_FILTER_READ, flags=select.KQ_EV_ADD)], 0, 0)
            try:
                queue.control([ev(self.pid, filter=select.KQ_FILTER_PROC, flags=select.KQ_EV_ADD | select.KQ_EV_ONESHOT,
                                  fflags=select.KQ_NOTE_EXIT)], 0, 0)
            except OSError as error:
                if error.errno != errno.ESRCH:
                    raise
                return self._exit(True)
            terminal = self.try_exit()
            if terminal:
                return terminal
            while True:
                if requires_stop is not None and requires_stop():
                    return self.stop(timed_out=time.monotonic() >= self.deadline)
                remaining = self.deadline - time.monotonic()
                if remaining <= 0:
                    return self.stop(timed_out=True)
                # Poll only the active original work. Kqueue still wakes immediately on exit or loss of the Core.
                events = queue.control(None, 2, min(remaining, 0.25) if requires_stop else remaining)
                if any(item.flags & select.KQ_EV_ERROR for item in events):
                    unavailable()
                if any(item.filter == select.KQ_FILTER_PROC for item in events):
                    return self._exit(True)
                if events:
                    return self._stop_on_control()

    def close(self):
        if not self.handle:
            return
        try:
            self.stop()
        finally:
            for stream in (self._input, self.output, self.errors):
                if stream is not None:
                    stream.close()
            self.lib.mxc_sandbox_free(self.handle)
            self.handle = None
            self._pins.close()
