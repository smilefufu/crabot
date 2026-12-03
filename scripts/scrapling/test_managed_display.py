import os
from pathlib import Path
import stat
import struct
import subprocess
import tempfile
import unittest
from unittest.mock import Mock, patch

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


if __name__ == "__main__":
    unittest.main()
