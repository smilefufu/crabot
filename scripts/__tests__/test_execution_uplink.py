import importlib.util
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


if __name__ == '__main__':
    unittest.main()
