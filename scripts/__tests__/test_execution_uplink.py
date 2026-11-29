import importlib.util
import stat
from pathlib import Path
from types import SimpleNamespace
import unittest
from unittest.mock import MagicMock, patch


spec = importlib.util.spec_from_file_location('execution_uplink', Path(__file__).parents[1] / 'execution-uplink.py')
uplink = importlib.util.module_from_spec(spec)
spec.loader.exec_module(uplink)


class OriginalAnchorTests(unittest.TestCase):
    def setUp(self):
        self.boot = '520793df-b400-4797-a920-c65f49d9545e\n'
        self.proc = MagicMock()
        self.proc.stat.return_value = SimpleNamespace(st_uid=0)
        # Linux comm may contain closing parentheses; birth is field 22.
        (self.proc / 'stat').read_text.return_value = '12 (anchor ) name) ' + ' '.join(['S', '1'] + ['0'] * 17 + ['237429'])
        proc_root = MagicMock()
        proc_root.__truediv__.return_value = self.proc
        boot_file = MagicMock()
        boot_file.read_text.return_value = self.boot
        self.paths = patch.object(uplink, 'Path', side_effect=lambda value: proc_root if value == '/proc' else boot_file)
        self.paths.start()
        self.addCleanup(self.paths.stop)

    def test_accepts_exact_native_birth_with_raw_boot_separator(self):
        self.assertIs(uplink.original(12, self.boot + ':237429'), self.proc)

    def test_does_not_accept_normalized_or_previous_boot_identity(self):
        for started in [self.boot.strip() + ':237429', 'other\n:237429']:
            with self.subTest(started=started), self.assertRaisesRegex(RuntimeError, 'anchor changed'):
                uplink.original(12, started)

    def test_pid_reuse_does_not_match_original_birth(self):
        with self.assertRaisesRegex(RuntimeError, 'anchor changed'):
            uplink.original(12, self.boot + ':237428')

    def test_nonroot_process_is_not_an_anchor(self):
        self.proc.stat.return_value = SimpleNamespace(st_uid=62001)
        with self.assertRaisesRegex(RuntimeError, 'anchor changed'):
            uplink.original(12, self.boot + ':237429')


class MountHandoffTests(unittest.TestCase):
    def setUp(self):
        self.libc = MagicMock()
        self.libc.unshare.return_value = 0
        self.libc.mount.return_value = 0
        self.patches = [patch.object(uplink.os, 'open', return_value=17), patch.object(uplink.os, 'close'),
                        patch.object(uplink.os, 'fstat', return_value=SimpleNamespace(st_uid=0, st_mode=stat.S_IFDIR | 0o755))]
        for p in self.patches:
            p.start()
            self.addCleanup(p.stop)

    def test_prepares_private_namespace_and_readonly_fd_pinned_sources(self):
        uplink.restrict_mounts(self.libc)
        self.libc.unshare.assert_called_once_with(0x00020000)
        self.assertEqual(self.libc.mount.call_args_list[0].args, (None, b'/', None, 0x4000 | 0x40000, None))
        self.assertEqual([call.args[1] for call in self.libc.mount.call_args_list[1:]], [b'/etc', b'/etc', b'/run', b'/run'])
        self.assertEqual(self.libc.mount.call_args_list[1].args[0], b'/proc/self/fd/17')
        self.assertEqual(self.libc.mount.call_args_list[2].args[3], 0x1000 | 0x20 | 1)
        self.assertEqual(uplink.os.close.call_count, 2)

    def test_no_mount_when_private_namespace_creation_fails(self):
        self.libc.unshare.return_value = -1
        with self.assertRaisesRegex(RuntimeError, 'namespace unavailable'):
            uplink.restrict_mounts(self.libc)
        self.libc.mount.assert_not_called()
        uplink.os.open.assert_not_called()

    def test_rejects_untrusted_source_before_bind_and_closes_fd(self):
        uplink.os.fstat.return_value = SimpleNamespace(st_uid=62001, st_mode=stat.S_IFDIR | 0o755)
        with self.assertRaisesRegex(RuntimeError, 'unprotected'):
            uplink.restrict_mounts(self.libc)
        self.assertEqual(self.libc.mount.call_count, 1)
        uplink.os.close.assert_called_once_with(17)

    def test_readonly_remount_failure_cannot_reach_the_packet_handler(self):
        self.libc.mount.side_effect = [0, 0, -1]
        with self.assertRaisesRegex(RuntimeError, 'readonly'):
            uplink.restrict_mounts(self.libc)
        uplink.os.close.assert_called_once_with(17)


if __name__ == '__main__':
    unittest.main()
