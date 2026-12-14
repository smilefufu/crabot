"""The private VM's fixed systemd receiver transfers its original host connection once per guest boot."""

import array
import os
import socket
import stat
import struct
import time

from macos_user_guest_session import _host_endpoint, _require


def _fixed_peer(channel, require_current):
    _require(os.getuid() == os.geteuid() == 0
             and channel.getsockopt(socket.SOL_SOCKET, socket.SO_DOMAIN) == socket.AF_UNIX
             and channel.getsockopt(socket.SOL_SOCKET, socket.SO_TYPE) == socket.SOCK_SEQPACKET)
    size = struct.calcsize("3i")
    peer = struct.unpack("3i", channel.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, size))
    _require(peer[0] > 1 and peer[1:] == (0, 0) and require_current(peer[0]) is True)
    return peer


def _claim_current_boot():
    """All fixed receivers share this tmpfs claim. A failed handoff after creation keeps it occupied."""
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_CLOEXEC | os.O_NOFOLLOW
    run = os.open("/run", flags)
    try:
        original = os.fstat(run)
        device = f"{os.major(original.st_dev)}:{os.minor(original.st_dev)}"
        with open("/proc/self/mountinfo", encoding="ascii") as mounts:
            _require(any(left.split()[2:5] == [device, "/", "/run"] and right.split()[0] == "tmpfs"
                         for left, right in (line.rstrip().split(" - ", 1) for line in mounts)))
        _require(original.st_uid == 0 and not original.st_mode & 0o022)
        guest = os.open("crabot-mac-guest", flags, dir_fd=run)
        try:
            parent = os.fstat(guest)
            _require(parent.st_dev == original.st_dev and parent.st_uid == 0 and not parent.st_mode & 0o022)
            ingress = os.open("ingress", flags, dir_fd=guest)
            try:
                private = os.fstat(ingress)
                _require(private.st_dev == original.st_dev and private.st_uid == 0 and stat.S_IMODE(private.st_mode) == 0o700)
                claim = os.open("host-accepted", os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_CLOEXEC | os.O_NOFOLLOW,
                                0o600, dir_fd=ingress)
                try: os.fsync(claim)
                finally: os.close(claim)
                os.fsync(ingress)
            finally: os.close(ingress)
        finally: os.close(guest)
    finally: os.close(run)


def _receive_socket(channel):
    rights = array.array("i")
    try:
        data, messages, flags, _ = channel.recvmsg(2, socket.CMSG_SPACE(2 * rights.itemsize), socket.MSG_CMSG_CLOEXEC)
        aligned = True
        for level, kind, contents in messages:
            if (level, kind) == (socket.SOL_SOCKET, socket.SCM_RIGHTS):
                remainder = len(contents) % rights.itemsize
                aligned = aligned and remainder == 0
                rights.frombytes(contents[:len(contents) - remainder])
        _require(data == b"F" and aligned and len(messages) == len(rights) == 1
                 and not flags & (socket.MSG_TRUNC | socket.MSG_CTRUNC))
        fd = rights[0]
        _require(not os.get_inheritable(fd) and stat.S_ISSOCK(os.fstat(fd).st_mode))
        physical = socket.socket(fileno=fd)
        rights.pop()
        return physical
    finally:
        for fd in rights: os.close(fd)


def receive_activated_host(channel, require_current_sender):
    """Consumes the private link. The registered Root's ingress owns the returned FD."""
    with channel:
        deadline = time.monotonic() + 5
        sender = _fixed_peer(channel, require_current_sender)
        remaining = deadline - time.monotonic()
        _require(remaining > 0)
        channel.settimeout(remaining)
        physical = _receive_socket(channel)
        try:
            _require(_host_endpoint(physical) and _fixed_peer(channel, require_current_sender) == sender and time.monotonic() < deadline)
            _claim_current_boot()
            _require(_fixed_peer(channel, require_current_sender) == sender and _host_endpoint(physical) and time.monotonic() < deadline)
            return physical
        except BaseException:
            physical.close()
            raise


def transfer_activated_host(physical, channel, require_current_ingress):
    """Consumes both handles. EOF keeps the original receiver alive for the checks and grants no business authority."""
    with physical, channel:
        deadline = time.monotonic() + 5
        _fixed_peer(channel, require_current_ingress)
        _require(_host_endpoint(physical))
        remaining = deadline - time.monotonic()
        _require(remaining > 0)
        channel.settimeout(remaining)
        _require(channel.sendmsg([b"F"], [(socket.SOL_SOCKET, socket.SCM_RIGHTS, array.array("i", [physical.fileno()]))]) == 1)
        remaining = deadline - time.monotonic()
        _require(remaining > 0)
        channel.settimeout(remaining)
        _require(channel.recv(1) == b"")
