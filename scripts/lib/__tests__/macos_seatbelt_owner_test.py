"""Darwin qualification of the actual per-work native handle. Only synthetic, private files."""
import os
from pathlib import Path
import socket
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from macos_seatbelt_owner import OriginalSeatbeltRun, SeatbeltUnavailable


@unittest.skipUnless(sys.platform == "darwin" and os.uname().machine == "arm64"
                     and int(os.uname().release.split(".")[0]) >= 24, "requires ARM64 macOS 15+ Seatbelt")
class OriginalSeatbeltRunTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(dir="/private/tmp", prefix="crabot-owned-handle-")
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name).resolve()
        self.work = self.root / "work"
        self.private = self.root / "private"
        self.work.mkdir(mode=0o700)
        self.private.mkdir(mode=0o700)
        self.reader, self.core = socket.socketpair()
        self.addCleanup(self.reader.close)
        self.addCleanup(self.core.close)
        self.identity = (self.work.stat().st_dev, self.work.stat().st_ino)

    def start(self):
        return OriginalSeatbeltRun.shell(self.work, self.identity, self.private, self.reader, cpu_seconds=2,
                                        file_bytes=524288, file_descriptors=96, timeout_ms=7000)

    def test_original_core_eof_stops_only_this_handle_before_any_shell_input(self):
        with self.start() as first, self.start() as independent:
            self.assertGreater(first.pid, 1)
            self.assertNotEqual(first.pid, independent.pid)
            self.core.close()
            terminal = first.wait_for_owner_or_exit()
            self.assertTrue(terminal.core_disconnected)
            self.assertTrue(terminal.native_cleanup_ok)
            self.assertFalse(terminal.timed_out)
            self.assertIsNone(independent.try_exit())
            self.assertEqual(list(self.work.iterdir()), [])

    def test_original_wait_reports_real_failure_and_private_directory_stays_private(self):
        from unittest.mock import patch
        with self.start() as work:
            (self.private / "original").write_text("sibling")
            work.send_shell(b"printf result > human.txt; test ! -r '../private/original' || exit 93; exit 37")
            with patch.object(work, "stop", side_effect=AssertionError("normal exit was cancelled")):
                terminal = work.wait_for_owner_or_exit()
            self.assertEqual(terminal.exit_code, 37)
            self.assertTrue(terminal.native_cleanup_ok)
            self.assertFalse(terminal.core_disconnected or terminal.timed_out)
            self.assertEqual((self.work / "human.txt").read_text(), "result")
            self.assertEqual((self.private / "original").read_text(), "sibling")

    def test_eof_with_partial_input_never_executes_it(self):
        with self.start() as work:
            # Model a writer dying part way through a blocking pipe write.
            work._input.write(b"printf wrong > partial")
            work._input.close()
            terminal = work.wait_for_owner_or_exit()
            self.assertNotEqual(terminal.exit_code, 0)
            self.assertTrue(terminal.native_cleanup_ok)
            self.assertFalse((self.work / "partial").exists())

    def test_status_poll_runs_the_original_cleanup_wait_before_reading_warnings(self):
        import select
        import time
        from unittest.mock import patch
        with self.start() as work:
            events = []
            wait = work.lib.mxc_sandbox_wait_with_error
            warnings = work.lib.mxc_sandbox_warnings_json
            def wait_original(*args):
                result = wait(*args)
                events.append("wait")
                return result
            def actual_warnings(*args):
                events.append("warnings")
                return warnings(*args)
            with patch.object(work.lib, "mxc_sandbox_wait_with_error", wait_original), \
                 patch.object(work.lib, "mxc_sandbox_warnings_json", actual_warnings):
                work.send_shell(b"/bin/sleep 2 & exit 37")
                deadline = time.monotonic() + 2
                while (terminal := work.try_exit()) is None and time.monotonic() < deadline:
                    time.sleep(.01)
                self.assertIsNotNone(terminal)
                self.assertEqual(terminal.exit_code, 37)
                streams = [work.output, work.errors]
                ready = select.select(streams, [], [], .5)[0]
                drained = all(stream in ready and os.read(stream.fileno(), 1) == b"" for stream in streams)
                self.assertEqual((events, drained), (["wait", "warnings"], True))

    def test_wrong_original_workspace_rejected_before_native_launch(self):
        moved = self.root / "old"
        self.work.rename(moved)
        self.work.mkdir(mode=0o700)
        with self.assertRaises(SeatbeltUnavailable):
            self.start()
        self.work.rmdir()
        self.work.symlink_to(moved, target_is_directory=True)
        with self.assertRaises(SeatbeltUnavailable):
            self.start()

    def test_original_control_survives_descriptor_number_reuse(self):
        with self.start() as work:
            other_reader, other_peer = socket.socketpair()
            with other_reader, other_peer:
                os.dup2(other_reader.fileno(), self.reader.fileno())
                self.core.close()
                terminal = work.wait_for_owner_or_exit()
                self.assertTrue(terminal.core_disconnected)
                self.assertEqual(terminal, work.try_exit())

    def test_limits_read_back_in_work_and_source_can_only_be_sent_once(self):
        with self.start() as work:
            work.send_shell(b"ulimit -Ht; ulimit -Hn; ulimit -Hf; printf once >> count")
            with self.assertRaises(SeatbeltUnavailable):
                work.send_shell(b"printf duplicate >> count")
            self.assertEqual(work.wait_for_owner_or_exit().exit_code, 0)
            self.assertEqual(work.output.read(), b"2\n96\n512\n")
            self.assertEqual((self.work / "count").read_text(), "once")

    def test_workspace_replaced_after_prepare_is_refused_before_source(self):
        with self.start() as work:
            old = self.root / "moved"
            self.work.rename(old)
            self.work.mkdir(mode=0o700)
            with self.assertRaises(SeatbeltUnavailable):
                work.send_shell(b"touch marker")
            self.assertEqual(list(old.iterdir()), [])
            self.assertEqual(list(self.work.iterdir()), [])

    def test_replacement_during_a_partial_write_withholds_the_command_terminator(self):
        from unittest.mock import patch
        with self.start() as work:
            moved = self.root / "moved"
            write = os.write
            def swap(fd, part):
                if fd == work._input.fileno() and not moved.exists():
                    count = write(fd, part[:1])
                    self.work.rename(moved)
                    self.work.mkdir(mode=0o700)
                    return count
                return write(fd, part)
            with patch("os.write", side_effect=swap), self.assertRaises(SeatbeltUnavailable):
                work.send_shell(b"touch marker")
            work._input.close()
            self.assertNotEqual(work.wait_for_owner_or_exit().exit_code, 0)
            self.assertEqual(list(moved.iterdir()), [])
            self.assertEqual(list(self.work.iterdir()), [])


if __name__ == "__main__":
    unittest.main()
