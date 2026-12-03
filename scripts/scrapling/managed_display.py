"""An authenticated Linux X11 display inside an already admitted work domain."""

import os
from pathlib import Path
import secrets
import shutil
import socket
import stat
import struct
import string
import subprocess
import sys
import tempfile
import time


XVFB = "/usr/bin/Xvfb"
TIGERVNC = "/opt/crabot-runtime/tigervnc"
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


def verify_peer(connection, child, failure):
    peer = connection.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, struct.calcsize("3i"))
    pid, uid, _ = struct.unpack("3i", peer)
    if pid != child.pid or uid != os.geteuid() or child.poll() is not None:
        raise ManagedDisplayError(failure)


def stop_child(child):
    if child.poll() is None:
        child.terminate()
        try:
            child.wait(timeout=3)
        except subprocess.TimeoutExpired:
            child.kill()
            child.wait(timeout=3)


def require_rfb_bytes(connection, expected):
    while expected:
        chunk = connection.recv(len(expected))
        if not chunk or not expected.startswith(chunk):
            raise ManagedDisplayError("MANAGED_RFB_AUTH_REQUIRED")
        expected = expected[len(chunk):]


class ManagedViewer:
    """The fixed authenticated viewer for one admitted display."""

    def __init__(self, directory, password, child):
        self._directory = directory
        self.password = password
        self._child = child
        self._endpoint = directory / "view.sock"

    @classmethod
    def start(cls, display_environment):
        display, authority = display_environment["DISPLAY"], display_environment["XAUTHORITY"]
        alphabet = string.ascii_letters + string.digits
        password = "".join(secrets.choice(alphabet) for _ in range(8)).encode("ascii")
        directory = Path(tempfile.mkdtemp(prefix="crabot-viewer-", dir=PRIVATE_TMP))
        credential_file = directory / "password"
        environment = {
            "PATH": "/usr/bin:/bin", "LANG": "C.UTF-8", "HOME": str(directory),
            "DISPLAY": display, "XAUTHORITY": authority,
            "LD_LIBRARY_PATH": TIGERVNC + "/lib",
        }
        try:
            encoded = subprocess.run(
                [TIGERVNC + "/bin/tigervncpasswd", "-f"], input=password + b"\n",
                cwd=directory, env=environment, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                check=True, timeout=4,
            ).stdout
            if len(encoded) != 8:
                raise ManagedDisplayError("MANAGED_RFB_AUTH_UNVERIFIED")
            fd = os.open(credential_file, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
            with os.fdopen(fd, "wb") as stream:
                stream.write(encoded)
            child = subprocess.Popen(
                [TIGERVNC + "/bin/X0tigervnc", "-display", display,
                 "-rfbport", "-1", "-rfbunixpath", str(directory / "view.sock"), "-rfbunixmode", "0600",
                 "-SecurityTypes", "VncAuth", "-PasswordFile", str(credential_file),
                 "-AcceptCutText=0", "-SendCutText=0", "-AcceptSetDesktopSize=0"],
                cwd=directory, env=environment,
                stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            )
        except BaseException as error:
            shutil.rmtree(directory)
            if isinstance(error, (OSError, subprocess.SubprocessError)):
                raise ManagedDisplayError("MANAGED_RFB_START_FAILED") from None
            raise

        viewer = cls(directory, password, child)
        try:
            viewer._verify_listener()
            return viewer
        except BaseException:
            viewer.close()
            raise

    def connect(self):
        if self._child.poll() is not None:
            raise ManagedDisplayError("MANAGED_RFB_EXITED")
        info = self._endpoint.lstat()
        if not stat.S_ISSOCK(info.st_mode) or stat.S_IMODE(info.st_mode) != 0o600 or info.st_uid != os.geteuid():
            raise ManagedDisplayError("MANAGED_RFB_SOCKET_UNVERIFIED")
        connection = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        try:
            connection.settimeout(0.5)
            connection.connect(str(self._endpoint))
            verify_peer(connection, self._child, "MANAGED_RFB_WRONG_PEER")
            return connection
        except BaseException:
            connection.close()
            raise

    def _verify_listener(self):
        deadline = time.monotonic() + 8
        while True:
            try:
                connection = self.connect()
                break
            except (FileNotFoundError, ConnectionRefusedError):
                if time.monotonic() >= deadline:
                    raise ManagedDisplayError("MANAGED_RFB_START_TIMEOUT") from None
                time.sleep(0.05)
        with connection:
            try:
                version = b"RFB 003.008\n"
                require_rfb_bytes(connection, version)
                connection.sendall(version)
                require_rfb_bytes(connection, b"\x01\x02")
            except OSError:
                raise ManagedDisplayError("MANAGED_RFB_AUTH_UNVERIFIED") from None

    def close(self):
        try:
            stop_child(self._child)
        except (OSError, subprocess.TimeoutExpired):
            raise ManagedDisplayError("MANAGED_RFB_STOP_UNVERIFIED") from None
        self.password = b""
        if self._directory.is_dir():
            shutil.rmtree(self._directory)


class ManagedDisplay:
    def __init__(self, directory, cookie, child):
        self._directory = directory
        self._cookie = cookie
        self._child = child
        self._viewer = None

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
            verify_peer(control, self._child, "MANAGED_DISPLAY_WRONG_PEER")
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

    def enable_viewer(self):
        if self._viewer is None:
            self._viewer = ManagedViewer.start(self.client_environment())
        return self._viewer

    def close(self):
        try:
            if self._viewer is not None:
                self._viewer.close()
        finally:
            stop_child(self._child)
            if self._directory.is_dir():
                shutil.rmtree(self._directory)
