import hashlib
import importlib.util
from pathlib import Path
import tempfile
import unittest

spec = importlib.util.spec_from_file_location('reuse', Path(__file__).with_name('sandbox-x64-reuse-public-scrapling.py'))
reuse = importlib.util.module_from_spec(spec)
spec.loader.exec_module(reuse)


class ReuseIntegrity(unittest.TestCase):
    def test_original_file_bytes_and_declared_size_are_required(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder).resolve()
            (root / 'file').write_bytes(b'original')
            record = {'file': {'size': 8, 'sha256': hashlib.sha256(b'original').hexdigest()}}
            reuse.verify_files(root, record)
            (root / 'file').write_bytes(b'replaced')
            with self.assertRaises(AssertionError):
                reuse.verify_files(root, record)

    def test_parent_and_absolute_inventory_names_are_rejected(self):
        with tempfile.TemporaryDirectory() as folder:
            for name in ['../file', '/file', 'nested/../file']:
                with self.subTest(name=name), self.assertRaises(AssertionError):
                    reuse.verify_files(Path(folder), {name: {'size': 1, 'sha256': 'a' * 64}})

    def test_a_link_cannot_read_a_file_outside_the_runtime(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder).resolve()
            (root / 'runtime').mkdir()
            (root / 'outside').write_bytes(b'kept')
            (root / 'runtime/link').symlink_to(root / 'outside')
            with self.assertRaises(AssertionError):
                reuse.verify_files(root / 'runtime', {'link': {'size': 4, 'sha256': hashlib.sha256(b'kept').hexdigest()}})
            self.assertEqual((root / 'outside').read_bytes(), b'kept')


if __name__ == '__main__':
    unittest.main()
