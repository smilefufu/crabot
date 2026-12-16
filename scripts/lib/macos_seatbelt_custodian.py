"""One original Core control socket and one already bound receipt for one Seatbelt work."""
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack
import ctypes as C
from dataclasses import replace
import errno
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import runpy
import select
import socket
import stat
import struct
import sys
import time

# Isolated product Python has no user imports. Load only this sealed sibling, without extending its search path.
_owner = runpy.run_path(str(Path(__file__).resolve().with_name("macos_seatbelt_owner.py")))
OriginalDeliveryStopped, OriginalSeatbeltRun = _owner["OriginalDeliveryStopped"], _owner["OriginalSeatbeltRun"]
SeatbeltUnavailable, unavailable = _owner["SeatbeltUnavailable"], _owner["unavailable"]
_resources = runpy.run_path(str(Path(__file__).resolve().with_name("macos_seatbelt_resources.py")))
kernel_process, pressure_permits_work = _resources["kernel_process"], _resources["pressure_permits_work"]


def receive_frame(sock, maximum, deadline=None):
    def read(count):
        data = bytearray()
        while len(data) < count:
            if deadline is not None:
                if not select.select([sock], [], [], max(0, deadline - time.monotonic()))[0]:
                    raise TimeoutError()
            part = sock.recv(count - len(data))
            if not part:
                raise EOFError()
            data.extend(part)
        return bytes(data)
    length, = struct.unpack(">I", read(4))
    if not 0 < length <= maximum:
        unavailable()
    return read(length)


def send_frame(sock, data):
    sock.sendall(struct.pack(">I", len(data)) + data)


def verify_parent(control):
    if control.family != socket.AF_UNIX or control.type != socket.SOCK_STREAM or os.getuid() == 0 or os.geteuid() != os.getuid():
        unavailable()
    peer = control.getsockopt(0, 2)  # SOL_LOCAL / LOCAL_PEERPID
    original = kernel_process(peer)
    if peer != os.getppid() or not original or original["uid"] != os.getuid():
        unavailable()
    return original


class Receipt:
    """Append only to the original private descriptor. A partial append stays unverified."""

    def __init__(self, fd, request):
        self.fd = fd
        self.identity = (request["receipt_device"], request["receipt_inode"])
        self.content = (request["binding"] + "\n").encode("ascii")
        self.path = Path(os.fsdecode(fcntl.fcntl(fd, 50, bytes(1024)).split(b"\0", 1)[0]))  # F_GETPATH
        if self.path.parent != Path(request["private"]) or (fcntl.fcntl(fd, fcntl.F_GETFL) & os.O_ACCMODE) != os.O_RDWR:
            unavailable()
        os.set_inheritable(fd, False)
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        self.check()

    def check(self):
        obj = os.fstat(self.fd)
        if (not stat.S_ISREG(obj.st_mode) or stat.S_IMODE(obj.st_mode) != 0o600 or obj.st_uid != os.getuid()
                or obj.st_nlink != 1 or self.identity != (str(obj.st_dev), str(obj.st_ino))
                or self.path.resolve(strict=True) != self.path or not os.path.samestat(obj, self.path.lstat())
                or obj.st_size != len(self.content) or os.pread(self.fd, len(self.content) + 1, 0) != self.content):
            unavailable()

    def append(self, event):
        self.check()
        line = json.dumps(event, separators=(",", ":"), allow_nan=False).encode() + b"\n"
        if len(self.content) + len(line) > 4096 or os.pwrite(self.fd, line, len(self.content)) != len(line):
            unavailable()
        os.fsync(self.fd)
        self.content += line
        self.check()


def forward(source, target, owner, deadline):
    # Each original output pipe drains independently. The original Core closing its socket interrupts backpressure.
    os.set_blocking(target, False)
    while True:
        ready, _, _ = select.select([owner, source], [], [], max(0, deadline - time.monotonic()))
        if owner in ready or source not in ready:
            return False
        data = os.read(source.fileno(), 32768)
        if not data:
            return True
        remaining = memoryview(data)
        while remaining:
            stop, writable, _ = select.select([owner], [target], [], max(0, deadline - time.monotonic()))
            if stop or not writable:
                return False
            try:
                size = os.write(target, remaining)
            except BlockingIOError:
                continue
            except BrokenPipeError:
                return False
            if not size:
                return False
            remaining = remaining[size:]


def dispatch(run, control, parent, root, receipt, request, source, requires_stop):
    if (len(source) != request["stdin_bytes"] or b"\0" in source
            or hashlib.sha256(source).hexdigest() != request["source_sha256"]):
        unavailable()
    try:
        current = verify_parent(control)
    except OSError as error:
        if error.errno not in (errno.ENOTCONN, errno.ECONNRESET):
            raise
        # The complete frame arrived, but the original peer vanished before dispatch was recorded.
        return replace(run.stop(), core_disconnected=True), False
    if current != parent or kernel_process(run.pid) != root:
        unavailable()
    if not pressure_permits_work() or requires_stop():
        return run.stop(), False
    receipt.append({"stage": "dispatching"})
    try:
        run.send_shell(source)
    except OriginalDeliveryStopped as interrupted:
        return interrupted.terminal, False
    with ThreadPoolExecutor(max_workers=2) as outputs:
        out = outputs.submit(forward, run.output, 1, control, run.deadline)
        err = outputs.submit(forward, run.errors, 2, control, run.deadline)
        outcome = run.wait_for_owner_or_exit(requires_stop)
        return outcome, all((out.result(), err.result()))


def observe_original_root(root, handles):
    # Only the fixed waiting preamble could have run. Nothing can send business input until preparation is published.
    try:
        events = select.kqueue()
        handles.callback(events.close)
        if kernel_process(root["pid"]) != root:
            return None
        watch = select.kevent(root["pid"], filter=select.KQ_FILTER_PROC, flags=select.KQ_EV_ADD | select.KQ_EV_ENABLE,
                              fflags=select.KQ_NOTE_FORK | select.KQ_NOTE_EXIT)
        events.control([watch], 0, 0)
        return events if kernel_process(root["pid"]) == root else None
    except (OSError, ValueError, _resources["ResourceUnverified"]):
        return None


def childless_exit(events, pid):
    if events is None:
        return False
    try:
        # This is the only read of this private knote. Darwin retains NOTE_FORK through the final NOTE_EXIT.
        notes = events.control(None, 1, 0)
        return (len(notes) == 1 and notes[0].ident == pid and notes[0].filter == select.KQ_FILTER_PROC
                and notes[0].fflags == select.KQ_NOTE_EXIT and bool(notes[0].flags & select.KQ_EV_EOF)
                and not notes[0].flags & select.KQ_EV_ERROR)
    except (OSError, ValueError):
        return False


def serve(control, terminal_fd):
    parent = verify_parent(control)
    os.set_inheritable(control.fileno(), False)
    if any(not (stat.S_ISSOCK(mode) or stat.S_ISFIFO(mode)) for mode in (os.fstat(1).st_mode, os.fstat(2).st_mode)):
        unavailable()
    request = json.loads(receive_frame(control, 8192, time.monotonic() + 45))  # Original managed shell open window.
    keys = {"binding", "workspace", "private", "workspace_device", "workspace_inode", "receipt_device", "receipt_inode",
            "source_sha256", "stdin_bytes", "cpu_seconds", "file_bytes", "file_descriptors", "timeout_ms", "pids", "memory_bytes", "nano_cpus"}
    if (type(request) is not dict or set(request) != keys
            or not all(isinstance(request[k], str) and re.fullmatch(r"[0-9a-f]{64}", request[k]) for k in ("binding", "source_sha256"))
            or any(not isinstance(request[k], str) or not re.fullmatch("[1-9][0-9]{0,19}", request[k])
                   for k in ("workspace_device", "workspace_inode", "receipt_device", "receipt_inode"))
            or type(request["stdin_bytes"]) is not int or not 1 <= request["stdin_bytes"] <= 65536
            or any(type(request[k]) is not int or not 0 < request[k] <= 2**53-1 for k in ("pids", "memory_bytes", "nano_cpus"))
            or not pressure_permits_work()):
        unavailable()
    receipt = Receipt(terminal_fd, request)
    with OriginalSeatbeltRun.shell(Path(request["workspace"]), (int(request["workspace_device"]), int(request["workspace_inode"])),
                                   Path(request["private"]), control, cpu_seconds=request["cpu_seconds"], file_bytes=request["file_bytes"],
                                   file_descriptors=request["file_descriptors"], timeout_ms=request["timeout_ms"]) as run, ExitStack() as handles:
        owner, root = kernel_process(os.getpid()), kernel_process(run.pid)
        if not owner or not root or root["uid"] != os.getuid() or root["parent"] != owner["pid"] or owner["parent"] != parent["pid"]:
            unavailable()
        events = observe_original_root(root, handles)
        prepared = {"stage": "prepared", "owner": owner, "root": root}
        receipt.append(prepared)
        try:
            resources = _resources["OriginalWorkResources"](_resources["DarwinWorkKernel"](), owner, root)
        except (OSError, _resources["ResourceUnverified"]):
            resources = None
        def requires_stop():
            return resources is None or resources.requires_stop(request["pids"], request["memory_bytes"], request["nano_cpus"])
        if requires_stop():
            # Record the actual original wait and root exit. No permission to hand off the source was sent.
            outcome, output_complete = run.stop(), False
        else:
            try:
                send_frame(control, json.dumps(prepared).encode())
                source = receive_frame(control, request["stdin_bytes"], run.deadline)
            except (EOFError, BrokenPipeError, ConnectionResetError):
                outcome, output_complete = replace(run.stop(), core_disconnected=True), False
            except TimeoutError:
                outcome, output_complete = run.stop(timed_out=True), False
            else:
                outcome, output_complete = dispatch(run, control, parent, root, receipt, request, source, requires_stop)
        current = kernel_process(run.pid)
        root_ended = current is None or current["started"] != root["started"]
        terminal = {"stage": "terminal", "exit_code": outcome.exit_code, "timed_out": outcome.timed_out,
                    "native_cleanup_ok": outcome.native_cleanup_ok, "core_disconnected": outcome.core_disconnected,
                    "original_root_ended": root_ended, "output_complete": output_complete}
        if outcome.native_cleanup_ok and root_ended and childless_exit(events, run.pid):
            terminal["root_never_forked"] = True
        receipt.append(terminal)


def main():
    if (sys.platform != "darwin" or sys.argv[1:] or not sys.flags.isolated or not sys.flags.no_site
            or not sys.flags.dont_write_bytecode or sys.version_info[:2] != (3, 12)):
        unavailable()
    here = Path(__file__).resolve()
    core = here.parents[2]
    runtime = json.loads((core / "product-runtime.json").read_bytes())
    def original_executable(name):
        relative = runtime["executables"][name]
        if (runtime.get("platform") != "darwin" or runtime.get("arch") != "arm64" or relative not in runtime["files"]
                or Path(relative).is_absolute() or ".." in Path(relative).parts):
            unavailable()
        path = (core / relative).resolve(strict=True)
        if not path.is_relative_to(core):
            unavailable()
        return path
    if original_executable("python") != Path(sys.executable).resolve():
        unavailable()
    child_path = C.create_string_buffer(4096)
    proc = C.CDLL("/usr/lib/libproc.dylib")
    if proc.proc_pidpath(os.getppid(), child_path, len(child_path)) <= 0 or os.fsencode(original_executable("node")) != child_path.value:
        unavailable()
    with socket.socket(fileno=3) as original:
        serve(original, 4)


if __name__ == "__main__":
    try:
        main()
    except Exception:
        # The Core retains the original reservation. Never mix private diagnostics into business stdio.
        sys.exit(70)
