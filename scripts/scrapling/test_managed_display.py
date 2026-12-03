import os
from pathlib import Path
import stat
import struct
import subprocess
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import MagicMock, Mock, patch

import managed_display as display


class ManagedDisplayTests(unittest.TestCase):
    def test_start_creates_private_authority_before_the_fixed_command(self):
        with tempfile.TemporaryDirectory() as root:
            child = Mock(pid=400)
            child.poll.return_value = None

            def launch(argv, **options):
                self.assertEqual(argv[:3], ["/usr/bin/Xvfb", ":99", "-screen"])
                self.assertEqual(argv[5:7], ["-nolisten", "tcp"])
                authority = Path(argv[-1])
                self.assertEqual(stat.S_IMODE(authority.stat().st_mode), 0o600)
                self.assertEqual(stat.S_IMODE(authority.parent.stat().st_mode), 0o700)
                self.assertIn(display.AUTH_NAME, authority.read_bytes())
                self.assertNotIn("DISPLAY", options["env"])
                self.assertNotIn("XAUTHORITY", options["env"])
                return child

            with (
                patch.object(display.sys, "platform", "linux"),
                patch.object(os, "geteuid", return_value=60001),
                patch.object(display, "PRIVATE_TMP", root),
                patch.object(subprocess, "Popen", side_effect=launch),
                patch.object(display.ManagedDisplay, "_accepted", side_effect=[True, False, False, True]) as authenticate,
            ):
                owned = display.ManagedDisplay.start()
                result = owned.client_environment()
                correct, empty, wrong, current = [call.args[0] for call in authenticate.call_args_list]
                self.assertEqual(len(correct), 16)
                self.assertEqual(current, correct)
                self.assertEqual(empty, b"")
                self.assertNotEqual(wrong, correct)
                owned.close()
            self.assertEqual(result["DISPLAY"], ":99")
            child.terminate.assert_called_once()
            self.assertFalse(Path(result["XAUTHORITY"]).parent.exists())

    def test_never_sends_authority_to_an_unverified_unix_peer(self):
        child = Mock(pid=400)
        child.poll.return_value = None
        original = display.ManagedDisplay(Path("/unused"), b"C" * 16, child)
        for pid, uid in ((401, 60001), (400, 60002)):
            control = Mock()
            control.getsockopt.return_value = struct.pack("3i", pid, uid, 60001)
            socket_factory = Mock()
            socket_factory.return_value.__enter__ = Mock(return_value=control)
            socket_factory.return_value.__exit__ = Mock(return_value=False)
            with (
                patch.object(display.socket, "socket", socket_factory),
                patch.object(display.socket, "SO_PEERCRED", 17, create=True),
                patch.object(os, "geteuid", return_value=60001),
            ):
                with self.assertRaisesRegex(display.ManagedDisplayError, "WRONG_PEER"):
                    original.client_environment()
            control.sendall.assert_not_called()

    def test_authentication_failure_retires_only_the_new_display(self):
        with tempfile.TemporaryDirectory() as root:
            child = Mock(pid=400)
            child.poll.return_value = None
            with (
                patch.object(display.sys, "platform", "linux"),
                patch.object(os, "geteuid", return_value=60001),
                patch.object(display, "PRIVATE_TMP", root),
                patch.object(subprocess, "Popen", return_value=child),
                patch.object(display.ManagedDisplay, "_accepted", side_effect=[True, True]),
            ):
                with self.assertRaisesRegex(display.ManagedDisplayError, "AUTH_REQUIRED"):
                    display.ManagedDisplay.start()
            child.terminate.assert_called_once()
            child.wait.assert_called_once_with(timeout=3)
            self.assertFalse(list(Path(root).iterdir()))

    def test_prepared_display_owns_one_viewer_and_stops_it_first(self):
        with tempfile.TemporaryDirectory() as root:
            directory = Path(root) / "display"
            directory.mkdir()
            events = []
            child = Mock()
            child.poll.return_value = None
            child.terminate.side_effect = lambda: events.append("display")
            owned = display.ManagedDisplay(directory, b"C" * 16, child)
            viewer = Mock()
            viewer.close.side_effect = lambda: events.append("viewer")
            environment = {"DISPLAY": ":99", "XAUTHORITY": str(directory / "Xauthority")}
            with (
                patch.object(owned, "client_environment", return_value=environment),
                patch.object(display.ManagedViewer, "start", return_value=viewer) as start,
            ):
                self.assertIs(owned.enable_viewer(), viewer)
                self.assertIs(owned.enable_viewer(), viewer)
                start.assert_called_once_with(environment)
                owned.close()
            self.assertEqual(events, ["viewer", "display"])
            self.assertFalse(directory.exists())

    def test_retires_confirmed_display_when_viewer_exit_is_unconfirmed(self):
        with tempfile.TemporaryDirectory() as root:
            directory = Path(root) / "display"
            directory.mkdir()
            child = Mock()
            child.poll.return_value = None
            owned = display.ManagedDisplay(directory, b"C" * 16, child)
            viewer = Mock()
            viewer.close.side_effect = display.ManagedDisplayError("MANAGED_RFB_STOP_UNVERIFIED")
            with (
                patch.object(owned, "client_environment", return_value={}),
                patch.object(display.ManagedViewer, "start", return_value=viewer),
            ):
                owned.enable_viewer()
                with self.assertRaisesRegex(display.ManagedDisplayError, "MANAGED_RFB_STOP_UNVERIFIED"):
                    owned.close()
            child.wait.assert_called_once_with(timeout=3)
            self.assertFalse(directory.exists())


class ManagedViewerTests(unittest.TestCase):
    def test_starts_native_viewer_with_private_password_and_only_vnc_auth(self):
        with tempfile.TemporaryDirectory() as root:
            child = Mock(pid=401)
            child.poll.return_value = None
            connection = MagicMock()
            connection.__enter__.return_value = connection
            connection.recv.side_effect = [b"RFB ", b"003.008\n", b"\x01", b"\x02"]
            environment = {"DISPLAY": ":99", "XAUTHORITY": "/tmp/owned/Xauthority"}

            def launch(argv, **options):
                self.assertEqual(argv[0], "/opt/crabot-runtime/tigervnc/bin/X0tigervnc")
                self.assertEqual(argv[argv.index("-rfbport") + 1], "-1")
                self.assertEqual(argv[argv.index("-rfbunixmode") + 1], "0600")
                self.assertEqual(argv[argv.index("-SecurityTypes") + 1], "VncAuth")
                password = Path(argv[argv.index("-PasswordFile") + 1])
                self.assertEqual(password.read_bytes(), b"PASSWORD")
                self.assertEqual(stat.S_IMODE(password.stat().st_mode), 0o600)
                self.assertEqual(stat.S_IMODE(password.parent.stat().st_mode), 0o700)
                self.assertEqual(Path(argv[argv.index("-rfbunixpath") + 1]).parent, password.parent)
                self.assertEqual(options["env"]["XAUTHORITY"], environment["XAUTHORITY"])
                self.assertEqual(options["env"]["LD_LIBRARY_PATH"], "/opt/crabot-runtime/tigervnc/lib")
                self.assertNotIn("LD_PRELOAD", options["env"])
                return child

            with (
                patch.object(display, "PRIVATE_TMP", root),
                patch.dict(os.environ, {"LD_PRELOAD": "/untrusted"}),
                patch.object(subprocess, "run", return_value=SimpleNamespace(stdout=b"PASSWORD")) as encode,
                patch.object(subprocess, "Popen", side_effect=launch) as viewer_process,
                patch.object(display.ManagedViewer, "connect", return_value=connection),
            ):
                viewer = display.ManagedViewer.start(environment)
                encoded = encode.call_args
                self.assertEqual(encoded.args[0], ["/opt/crabot-runtime/tigervnc/bin/tigervncpasswd", "-f"])
                self.assertEqual(encoded.kwargs["input"], viewer.password + b"\n")
                self.assertEqual(len(viewer.password), 8)
                self.assertNotIn(viewer.password.decode(), repr(viewer_process.call_args))
                connection.sendall.assert_called_once_with(b"RFB 003.008\n")
                viewer.close()
            child.terminate.assert_called_once()
            self.assertFalse(list(Path(root).iterdir()))

    def test_retires_viewer_if_actual_listener_offers_unauthenticated_access(self):
        with tempfile.TemporaryDirectory() as root:
            child = Mock(pid=401)
            child.poll.return_value = None
            connection = MagicMock()
            connection.__enter__.return_value = connection
            connection.recv.side_effect = [b"RFB 003.008\n", b"\x01\x01"]
            with (
                patch.object(display, "PRIVATE_TMP", root),
                patch.object(subprocess, "run", return_value=SimpleNamespace(stdout=b"PASSWORD")),
                patch.object(subprocess, "Popen", return_value=child),
                patch.object(display.ManagedViewer, "connect", return_value=connection),
            ):
                with self.assertRaisesRegex(display.ManagedDisplayError, "MANAGED_RFB_AUTH_REQUIRED"):
                    display.ManagedViewer.start({"DISPLAY": ":99", "XAUTHORITY": "/tmp/owned/Xauthority"})
            child.terminate.assert_called_once()
            child.wait.assert_called_once_with(timeout=3)
            self.assertFalse(list(Path(root).iterdir()))

    def test_viewer_socket_must_belong_to_the_original_child_and_owner(self):
        child = Mock(pid=401)
        child.poll.return_value = None
        viewer = display.ManagedViewer(Path("/viewer"), b"87654321", child)
        mode = stat.S_IFSOCK | 0o600
        for pid, uid in ((402, 60001), (401, 60002)):
            connection = Mock()
            connection.getsockopt.return_value = struct.pack("3i", pid, uid, 60001)
            with (
                patch.object(Path, "lstat", return_value=SimpleNamespace(st_mode=mode, st_uid=60001)),
                patch.object(display.socket, "SO_PEERCRED", 17, create=True),
                patch.object(display.socket, "socket", return_value=connection),
                patch.object(os, "geteuid", return_value=60001),
            ):
                with self.assertRaisesRegex(display.ManagedDisplayError, "MANAGED_RFB_WRONG_PEER"):
                    viewer.connect()
            connection.sendall.assert_not_called()
            connection.close.assert_called_once()

    def test_rejects_a_public_or_replaced_socket_before_connecting(self):
        child = Mock(pid=401)
        child.poll.return_value = None
        viewer = display.ManagedViewer(Path("/viewer"), b"87654321", child)
        for mode, owner in ((stat.S_IFSOCK | 0o666, 60001), (stat.S_IFSOCK | 0o600, 60002),
                            (stat.S_IFLNK | 0o777, 60001)):
            with (
                patch.object(Path, "lstat", return_value=SimpleNamespace(st_mode=mode, st_uid=owner)),
                patch.object(os, "geteuid", return_value=60001),
                patch.object(display.socket, "socket") as connect,
            ):
                with self.assertRaisesRegex(display.ManagedDisplayError, "MANAGED_RFB_SOCKET_UNVERIFIED"):
                    viewer.connect()
            connect.assert_not_called()

    def test_keeps_auth_files_when_viewer_exit_is_unconfirmed(self):
        with tempfile.TemporaryDirectory() as root:
            directory = Path(root) / "viewer"
            directory.mkdir()
            (directory / "password").write_bytes(b"PASSWORD")
            child = Mock(pid=401)
            child.poll.return_value = None
            child.wait.side_effect = subprocess.TimeoutExpired("viewer", 3)
            viewer = display.ManagedViewer(directory, b"87654321", child)
            with self.assertRaisesRegex(display.ManagedDisplayError, "MANAGED_RFB_STOP_UNVERIFIED"):
                viewer.close()
            child.terminate.assert_called_once()
            child.kill.assert_called_once()
            self.assertTrue((directory / "password").is_file())


if __name__ == "__main__":
    unittest.main()
