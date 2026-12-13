import hashlib
import importlib.util
from pathlib import Path
import subprocess
import tempfile
import unittest

spec = importlib.util.spec_from_file_location('restore', Path(__file__).with_name('sandbox-x64-restore-source.py'))
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


class Restoration(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.original = self.root / 'original'
        subprocess.run(['git', 'init', '-q', str(self.original)], check=True)
        module.git(self.original, 'config', 'user.email', 'qualification@example.invalid')
        module.git(self.original, 'config', 'user.name', 'Qualification')
        (self.original / 'file').write_text('base')
        module.git(self.original, 'add', 'file')
        module.git(self.original, 'commit', '-qm', 'base')
        self.base = module.git(self.original, 'rev-parse', 'HEAD')
        self.target = self.root / 'target'
        subprocess.run(['git', 'clone', '-q', str(self.original), str(self.target)], check=True)
        module.git(self.original, 'switch', '-c', 'fixed-source')
        (self.original / 'file').write_text('qualified')
        module.git(self.original, 'commit', '-qam', 'source')
        self.bundle = self.root / 'source.bundle'
        module.git(self.original, 'bundle', 'create', str(self.bundle), 'fixed-source', '^' + self.base)
        self.pin = {'source': module.git(self.original, 'rev-parse', 'HEAD'),
                    'bundle_ref': 'refs/heads/fixed-source', 'bytes': self.bundle.stat().st_size,
                    'sha256': hashlib.sha256(self.bundle.read_bytes()).hexdigest()}

    def test_restores_exact_commit_with_real_git_history(self):
        module.restore(self.target, self.bundle, self.pin)
        self.assertEqual(module.git(self.target, 'rev-parse', 'HEAD'), self.pin['source'])
        self.assertEqual((self.target / 'file').read_text(), 'qualified')
        self.assertEqual(module.git(self.target, 'status', '--porcelain'), '')

    def test_rejects_changed_bytes_without_switching_source(self):
        self.bundle.write_bytes(self.bundle.read_bytes()[:-1] + b'!')
        with self.assertRaises(AssertionError):
            module.restore(self.target, self.bundle, self.pin)
        self.assertEqual(module.git(self.target, 'rev-parse', 'HEAD'), self.base)

    def test_rejects_dirty_source_without_overwriting_work(self):
        (self.target / 'file').write_text('human work')
        with self.assertRaises(AssertionError):
            module.restore(self.target, self.bundle, self.pin)
        self.assertEqual((self.target / 'file').read_text(), 'human work')

    def test_missing_prerequisite_cannot_change_head(self):
        empty = self.root / 'empty'
        subprocess.run(['git', 'init', '-q', str(empty)], check=True)
        with self.assertRaises(subprocess.CalledProcessError):
            module.restore(empty, self.bundle, self.pin)
        self.assertFalse((empty / 'file').exists())


if __name__ == '__main__':
    unittest.main()
