"""One dedicated product custodian per isolated shell, with bounded duplex output."""
import hashlib
import json
import os
from pathlib import Path
import socket
import struct
import subprocess
import sys
import tempfile
import time
import traceback
import unittest
from contextlib import ExitStack
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from macos_seatbelt_custodian import serve, receive_frame, send_frame, SeatbeltUnavailable


@unittest.skipUnless(sys.platform == "darwin" and os.uname().machine == "arm64"
                     and int(os.uname().release.split(".")[0]) >= 24, "requires ARM64 macOS 15+")
class CustodianTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(dir="/private/tmp", prefix="crabot-original-custodian-")
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name).resolve()
        self.private, self.work = self.root / "private", self.root / "work"
        self.private.mkdir(mode=0o700)
        self.work.mkdir(mode=0o700)
        self.receipt = self.private / "terminal"
        self.binding = os.urandom(32).hex()
        fd = os.open(self.receipt, os.O_CREAT | os.O_EXCL | os.O_RDWR, 0o600)
        self.addCleanup(os.close, fd)
        os.write(fd, (self.binding + "\n").encode())
        os.fsync(fd)
        self.fd = fd
        self.core, child = socket.socketpair()
        self.addCleanup(self.core.close)
        self.core.settimeout(6)
        with child:
            self.process = subprocess.Popen([sys.executable, "-I", "-S", "-B", __file__, "child",
                                             str(child.fileno()), str(fd)], pass_fds=(child.fileno(), fd),
                                            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                            env={"LANG": "C", "PATH": "/usr/bin:/bin"})
        self.addCleanup(self.cleanup_original)

    def cleanup_original(self):
        self.core.close()
        self.process.communicate(timeout=8)

    def request(self, source, timeout_ms=6000, pids=8, memory_bytes=128 * 1024 * 1024, nano_cpus=1_000_000_000):
        work = self.work.stat()
        record = os.fstat(self.fd)
        request = {"binding": self.binding, "workspace": str(self.work), "private": str(self.private),
                   "workspace_device": str(work.st_dev), "workspace_inode": str(work.st_ino),
                   "receipt_device": str(record.st_dev), "receipt_inode": str(record.st_ino),
                   "source_sha256": hashlib.sha256(source).hexdigest(), "stdin_bytes": len(source),
                   "cpu_seconds": 3, "file_bytes": 524288, "file_descriptors": 96, "timeout_ms": timeout_ms,
                   "pids": pids, "memory_bytes": memory_bytes, "nano_cpus": nano_cpus}
        return json.dumps(request).encode()

    def prepare(self, source):
        send_frame(self.core, self.request(source))
        ready = json.loads(receive_frame(self.core, 4096))
        self.assertEqual(ready["stage"], "prepared")
        self.assertEqual(ready["owner"]["pid"], self.process.pid)
        self.assertGreater(ready["root"]["pid"], 1)
        return ready

    def phases(self):
        header, *lines = self.receipt.read_bytes().splitlines()
        self.assertEqual(header, self.binding.encode())
        return [json.loads(s) for s in lines]

    def test_refuses_if_the_original_holder_and_shell_already_exceed_the_work_budget(self):
        source = b"printf wrong > wrong"
        send_frame(self.core, self.request(source, pids=1))
        with self.assertRaises((EOFError, ConnectionResetError)):
            receive_frame(self.core, 4096)
        self.process.communicate(timeout=4)
        phases = self.phases()
        self.assertEqual([row["stage"] for row in phases], ["prepared", "terminal"])
        self.assertTrue(phases[1]["native_cleanup_ok"] and phases[1]["original_root_ended"])
        self.assertFalse((self.work / "wrong").exists())

    def test_stops_an_over_budget_original_without_waiting_for_its_shell_timeout(self):
        source = b"printf running > began; /bin/sleep 3 & /bin/sleep 3 & wait; printf wrong > late"
        send_frame(self.core, self.request(source, pids=2))
        self.assertEqual(json.loads(receive_frame(self.core, 4096))["stage"], "prepared")
        send_frame(self.core, source)
        self.process.communicate(timeout=2.5)
        result = self.phases()[-1]
        self.assertEqual(result["stage"], "terminal")
        self.assertTrue(result["native_cleanup_ok"] and result["original_root_ended"])
        self.assertNotIn("root_never_forked", result)
        self.assertFalse(result["timed_out"])
        self.assertNotEqual(result["exit_code"], 0)
        self.assertFalse((self.work / "late").exists())

    def test_duplex_output_and_native_exit_match_original_bound_receipt(self):
        part = b"x" * 128
        source = (b"for ((n=0; n<1100; n++)); do printf " + part + b"; printf " + part +
                  b" >&2; done; printf done > human-result; exit 37")
        prepared = self.prepare(source)
        self.assertEqual([x["stage"] for x in self.phases()], ["prepared"])
        self.assertEqual(list(self.work.iterdir()), [])
        send_frame(self.core, source)
        out, err = self.process.communicate(timeout=8)
        self.assertEqual(self.process.returncode, 0)
        self.assertEqual(out, part * 1100)
        self.assertEqual(err, out)
        self.assertEqual((self.work / "human-result").read_text(), "done")
        records = self.phases()
        self.assertEqual([x["stage"] for x in records], ["prepared", "dispatching", "terminal"])
        self.assertEqual(records[0], prepared)
        self.assertEqual(records[-1]["exit_code"], 37)
        self.assertTrue(records[-1]["native_cleanup_ok"] and records[-1]["original_root_ended"])
        self.assertIs(records[-1].get("root_never_forked"), True)
        self.assertNotIn(part, self.receipt.read_bytes())

    def test_in_place_exec_then_short_child_keeps_work_without_a_childless_exit(self):
        source = b"exec /bin/bash --noprofile --norc -c '/usr/bin/true & wait; exit 37'"
        self.prepare(source)
        send_frame(self.core, source)
        self.process.communicate(timeout=5)
        result = self.phases()[-1]
        self.assertEqual(result["exit_code"], 37)
        self.assertTrue(result["original_root_ended"] and result["native_cleanup_ok"])
        self.assertNotIn("root_never_forked", result)

    def test_eof_before_full_source_records_only_verified_pre_dispatch_exit(self):
        command = b"touch partial"
        self.prepare(command)
        self.core.sendall(struct.pack(">I", len(command)) + command[:3])
        self.core.close()
        self.assertEqual(self.process.communicate(timeout=5), (b"", b""))
        self.assertEqual(self.process.returncode, 0)
        self.assertEqual(list(self.work.iterdir()), [])
        records = self.phases()
        self.assertEqual([r["stage"] for r in records], ["prepared", "terminal"])
        self.assertTrue(records[-1]["core_disconnected"] and records[-1]["original_root_ended"])

    def test_core_stops_reading_before_ready_preserves_undispatched_exit(self):
        self.core.shutdown(socket.SHUT_RD)
        send_frame(self.core, self.request(b"printf wrong > wrong", timeout_ms=700))
        out, err = self.process.communicate(timeout=4)
        self.assertEqual((out, err, self.process.returncode), (b"", b"", 0))
        records = self.phases()
        self.assertEqual([r["stage"] for r in records], ["prepared", "terminal"])
        self.assertTrue(records[-1]["core_disconnected"] or records[-1]["timed_out"])
        self.assertTrue(records[-1]["original_root_ended"] and records[-1]["native_cleanup_ok"])
        self.assertEqual(list(self.work.iterdir()), [])

    def test_receipt_swap_after_prepare_keeps_both_files_and_never_releases_work(self):
        source = b"printf wrong > wrong"
        self.prepare(source)
        saved = self.private / "original"
        before = self.receipt.read_bytes()
        self.receipt.rename(saved)
        self.receipt.write_bytes(before)
        self.receipt.chmod(0o600)
        send_frame(self.core, source)
        self.process.communicate(timeout=5)
        self.assertNotEqual(self.process.returncode, 0)
        self.assertEqual(saved.read_bytes(), before)
        self.assertEqual(self.receipt.read_bytes(), before)
        self.assertFalse((self.work / "wrong").exists())

    def test_original_core_disconnect_during_running_shell_writes_native_terminal(self):
        source = b"printf one > began; /bin/sleep 4; printf wrong > late"
        self.prepare(source)
        send_frame(self.core, source)
        until = time.monotonic() + 2
        while not (self.work / "began").exists() and time.monotonic() < until:
            time.sleep(.01)
        self.assertEqual((self.work / "began").read_text(), "one")
        self.core.close()
        self.process.communicate(timeout=4)
        self.assertEqual(self.process.returncode, 0)
        terminal = self.phases()[-1]
        self.assertTrue(terminal["core_disconnected"] and terminal["native_cleanup_ok"] and terminal["original_root_ended"])
        self.assertFalse((self.work / "late").exists())

    def test_original_core_disconnect_at_dispatch_keeps_checked_native_terminal(self):
        source = b"printf one > maybe"
        self.prepare(source)
        send_frame(self.core, source)
        self.core.close()
        _, diagnostic = self.process.communicate(timeout=4)
        self.assertEqual(self.process.returncode, 0, diagnostic)
        records = self.phases()
        phases = [r["stage"] for r in records]
        self.assertIn(phases, (["prepared", "terminal"], ["prepared", "dispatching", "terminal"]))
        if "dispatching" not in phases:
            self.assertFalse((self.work / "maybe").exists())
        self.assertTrue(records[-1]["core_disconnected"] and records[-1]["native_cleanup_ok"])


@unittest.skipUnless(sys.platform == "darwin", "requires Darwin process events")
class RootObservationTest(unittest.TestCase):
    def test_posix_spawn_sticks_even_after_the_short_lived_child_was_joined(self):
        from macos_seatbelt_custodian import childless_exit, kernel_process, observe_original_root
        program = ("import os,sys;sys.stdin.buffer.read(1);"
                   "p=os.posix_spawn('/usr/bin/true',['/usr/bin/true'],{});os.waitpid(p,0)")
        with subprocess.Popen([sys.executable, "-I", "-S", "-B", "-c", program], stdin=subprocess.PIPE,
                              stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL) as child, ExitStack() as handles:
            root = kernel_process(child.pid)
            real = observe_original_root(root, handles)
            self.assertIsNotNone(real)
            with patch('select.kqueue', side_effect=OSError('unavailable')):
                self.assertIsNone(observe_original_root(root, handles))
            child.communicate(b'x', timeout=4)
            self.assertEqual(child.returncode, 0)
            self.assertFalse(childless_exit(real, child.pid))
            self.assertFalse(childless_exit(None, child.pid))
            real.close()
            self.assertFalse(childless_exit(real, child.pid))


if __name__ == "__main__":
    if sys.argv[1:2] == ["child"]:
        try:
            with socket.socket(fileno=int(sys.argv[2])) as original:
                serve(original, int(sys.argv[3]))
        except (SeatbeltUnavailable, OSError, ValueError) as error:
            # Fixture failures retain only type, errno and the failing source location.
            frame = traceback.extract_tb(error.__traceback__)[-1]
            print(type(error).__name__, getattr(error, "errno", None), Path(frame.filename).name,
                  frame.lineno, file=sys.stderr)
            sys.exit(70)
    else:
        unittest.main()
