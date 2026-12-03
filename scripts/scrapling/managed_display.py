"""An authenticated Linux X11 display inside an already admitted work domain."""

import os
from pathlib import Path
import secrets
import shutil
import socket
import struct
import subprocess
import sys
import tempfile
import time


XVFB = "/usr/bin/Xvfb"
DISPLAY_NUMBER = "99"
DISPLAY = ":" + DISPLAY_NUMBER
SOCKET = "\0/tmp/.X11-unix/X" + DISPLAY_NUMBER
AUTH_NAME = b"MIT-MAGIC-COOKIE-1"
PRIVATE_TMP = "/tmp"


class ManagedDisplayError(RuntimeError):
    """A stable failure from the current work domain's display."""


def write_authority(file, cookie):
    record = struct.pack("!H", 65535)  # FamilyWild, within this private authority file only.
    for field in (b"", DISPLAY_NUMBER.encode("ascii"), AUTH_NAME, cookie):
        record += struct.pack("!H", len(field)) + field
    fd = os.open(file, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, "wb") as stream:
        stream.write(record)


class ManagedDisplay:
    def __init__(self, directory, cookie, child):
        self._directory = directory
        self._cookie = cookie
        self._child = child

    @classmethod
    def start(cls):
        if sys.platform != "linux" or os.geteuid() == 0:
            raise ManagedDisplayError("MANAGED_DISPLAY_UNQUALIFIED_PLATFORM")
        directory = Path(tempfile.mkdtemp(prefix="crabot-display-", dir=PRIVATE_TMP))
        authority = directory / "Xauthority"
        cookie = secrets.token_bytes(16)
        try:
            write_authority(authority, cookie)
            child = subprocess.Popen(
                [XVFB, DISPLAY, "-screen", "0", "1280x800x24", "-nolisten", "tcp",
                 "-noreset", "-auth", str(authority)],
                cwd=directory, env={"PATH": "/usr/bin:/bin", "LANG": "C.UTF-8", "HOME": str(directory)},
                stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            )
        except BaseException:
            shutil.rmtree(directory)
            raise
        display = cls(directory, cookie, child)
        try:
            deadline = time.monotonic() + 8
            while True:
                try:
                    if not display._accepted(cookie):
                        raise ManagedDisplayError("MANAGED_DISPLAY_AUTH_REJECTED")
                    break
                except (FileNotFoundError, ConnectionRefusedError):
                    if time.monotonic() >= deadline:
                        raise ManagedDisplayError("MANAGED_DISPLAY_START_TIMEOUT") from None
                    time.sleep(0.05)
            wrong_cookie = bytes([cookie[0] ^ 1]) + cookie[1:]
            if display._accepted(b"") or display._accepted(wrong_cookie):
                raise ManagedDisplayError("MANAGED_DISPLAY_AUTH_REQUIRED")
            return display
        except BaseException:
            display.close()
            raise

    def _accepted(self, cookie):
        if self._child.poll() is not None:
            raise ManagedDisplayError("MANAGED_DISPLAY_EXITED")
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as control:
            control.settimeout(0.5)
            control.connect(SOCKET)
            peer = control.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, struct.calcsize("3i"))
            pid, uid, _ = struct.unpack("3i", peer)
            if pid != self._child.pid or uid != os.geteuid() or self._child.poll() is not None:
                raise ManagedDisplayError("MANAGED_DISPLAY_WRONG_PEER")
            name = AUTH_NAME if cookie else b""
            header = struct.pack("<BBHHHHH", ord("l"), 0, 11, 0, len(name), len(cookie), 0)
            control.sendall(header + name + b"\0" * (-len(name) % 4) + cookie + b"\0" * (-len(cookie) % 4))
            status = control.recv(1)
            if status not in (b"\0", b"\1"):
                raise ManagedDisplayError("MANAGED_DISPLAY_AUTH_UNVERIFIED")
            return status == b"\1"

    def client_environment(self):
        if not self._accepted(self._cookie):
            raise ManagedDisplayError("MANAGED_DISPLAY_AUTH_REJECTED")
        return {"DISPLAY": DISPLAY, "XAUTHORITY": str(self._directory / "Xauthority")}

    def close(self):
        if self._child.poll() is None:
            self._child.terminate()
            try:
                self._child.wait(timeout=3)
            except subprocess.TimeoutExpired:
                self._child.kill()
                self._child.wait(timeout=3)
        if self._directory.is_dir():
            shutil.rmtree(self._directory)
