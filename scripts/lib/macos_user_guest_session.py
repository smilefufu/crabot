"""Original Linux guest endpoint for the macOS VM. The fixed init retains its listening socket."""

import json
import os
import re
import socket
import struct
import time

_original_listener = None
_accepted = False
_binding_attempted = False


def _require(condition):
    if not condition:
        raise ValueError("Original VM guest session unavailable")


def _uuid(value):
    return (isinstance(value, str) and value != "00000000-0000-0000-0000-000000000000"
            and re.fullmatch(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}", value))


def open_original_listener():
    """Called in the measured init before any workload. PID 1 holds this FD until exit."""
    global _original_listener
    _require(_original_listener is None and os.getpid() == 1 and os.getuid() == 0 and os.geteuid() == 0)
    listener = socket.socket(socket.AF_VSOCK, socket.SOCK_STREAM)
    try:
        listener.bind((socket.VMADDR_CID_ANY, 43871))
        listener.listen(1)
        _original_listener = listener
        return listener
    except BaseException:
        listener.close()
        raise


def _host_endpoint(connection):
    return (connection.getsockopt(socket.SOL_SOCKET, socket.SO_DOMAIN) == socket.AF_VSOCK
            and connection.getsockopt(socket.SOL_SOCKET, socket.SO_TYPE) == socket.SOCK_STREAM
            and connection.getsockname()[1] == 43871 and connection.getpeername()[0] == socket.VMADDR_CID_HOST)


def accept_original_host(listener):
    """The original init hands this accepted FD only to the selected fixed guest service."""
    global _accepted
    _require(not _accepted and listener is _original_listener and os.getpid() == 1 and listener.getsockopt(socket.SOL_SOCKET, socket.SO_DOMAIN) == socket.AF_VSOCK
             and listener.getsockopt(socket.SOL_SOCKET, socket.SO_ACCEPTCONN) == 1 and listener.getsockname()[1] == 43871)
    _accepted = True
    connection, _ = listener.accept()
    try:
        _require(_host_endpoint(connection))
        return connection
    except BaseException:
        connection.close()
        raise


def bind_original_guest(connection, require_current_service):
    """The caller independently qualifies the original local service and its Root peer before sending bound."""
    global _binding_attempted
    if _binding_attempted:
        connection.close()
        raise ValueError("The original guest service has already used its session")
    _binding_attempted = True
    deadline = time.monotonic() + 5

    def remaining():
        seconds = deadline - time.monotonic()
        _require(seconds > 0)
        connection.settimeout(seconds)

    def read(length):
        received = bytearray()
        while len(received) < length:
            remaining()
            part = connection.recv(length - len(received))
            _require(part)
            received.extend(part)
        return received

    def current():
        _require(_host_endpoint(connection) and require_current_service() is True)
        fd = os.open("/proc/sys/kernel/random/boot_id", os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC)
        try:
            boot = os.read(fd, 38).decode("ascii")
        finally:
            os.close(fd)
        _require(len(boot) == 37 and boot[-1] == "\n" and _uuid(boot[:-1]))
        return boot[:-1]

    try:
        boot = current()
        size, = struct.unpack(">I", read(4))
        _require(0 < size <= 4096)
        frame = json.loads(read(size).decode("utf-8", errors="strict"))
        _require(type(frame) is dict and set(frame) == {"version", "event", "installation_id", "instance_id", "core_generation", "vm_id", "nonce"}
                 and type(frame["version"]) is int and frame["version"] == 1 and frame["event"] == "bind"
                 and all(_uuid(frame[name]) for name in ("installation_id", "core_generation", "vm_id"))
                 and all(isinstance(frame[name], str) and re.fullmatch("[0-9a-f]{64}", frame[name]) for name in ("instance_id", "nonce")))
        connection.setblocking(False)
        try:
            connection.recv(1, socket.MSG_PEEK)
        except BlockingIOError:
            pass
        else:
            raise ValueError("Unexpected data before the guest was bound")
        _require(current() == boot)
        body = json.dumps({"version": 1, "event": "bound", "nonce": frame["nonce"], "guest_boot_id": boot}, separators=(",", ":")).encode()
        remaining()
        connection.sendall(struct.pack(">I", len(body)) + body)
        _require(current() == boot and time.monotonic() < deadline)
        connection.setblocking(True)
        return ({key: frame[key] for key in ("installation_id", "instance_id", "core_generation", "vm_id")}, boot)
    except BaseException:
        connection.close()
        raise
