"""Input-preflight regressions before any expensive CI build or guest boot."""
import hashlib
import importlib.util
import io
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('builder', Path(__file__).with_name('sandbox-x64-public-build.py'))
builder = importlib.util.module_from_spec(spec)
spec.loader.exec_module(builder)


class Response(io.BytesIO):
    def geturl(self):
        return 'https://example.invalid/fixed'


class DownloadPreflight(unittest.TestCase):
    def test_exact_pinned_bytes_are_required(self):
        for size in [5, None]:
            with self.subTest(size=size), tempfile.TemporaryDirectory() as root:
                file = Path(root) / 'fixed'
                with patch.object(builder.urllib.request, 'urlopen', return_value=Response(b'asset')):
                    builder.download('https://example.invalid/fixed', file, size, hashlib.sha256(b'asset').digest())
                self.assertEqual(file.read_bytes(), b'asset')

    def test_changed_short_or_oversize_asset_rejects(self):
        for data in [b'bad!!', b'shor', b'oversize']:
            with self.subTest(data=data), tempfile.TemporaryDirectory() as root:
                with patch.object(builder.urllib.request, 'urlopen', return_value=Response(data)):
                    with self.assertRaises(AssertionError):
                        builder.download('https://example.invalid/fixed', Path(root) / 'fixed', 5, hashlib.sha256(b'asset').digest())

    def test_no_cleartext_or_replacing_existing_material(self):
        with tempfile.TemporaryDirectory() as root:
            file = Path(root) / 'fixed'
            with patch.object(builder.urllib.request, 'urlopen') as network:
                with self.assertRaises(AssertionError):
                    builder.download('http://example.invalid/fixed', file, 5, hashlib.sha256(b'asset').digest())
                file.write_bytes(b'prior')
                with self.assertRaises(AssertionError):
                    builder.download('https://example.invalid/fixed', file, 5, hashlib.sha256(b'asset').digest())
            network.assert_not_called()
            self.assertEqual(file.read_bytes(), b'prior')

    def test_redirect_to_cleartext_is_rejected_before_bytes(self):
        response = Response(b'asset')
        response.geturl = lambda: 'http://example.invalid/fixed'
        with tempfile.TemporaryDirectory() as root:
            with patch.object(builder.urllib.request, 'urlopen', return_value=response):
                with self.assertRaises(AssertionError):
                    builder.download('https://example.invalid/fixed', Path(root) / 'fixed', 5, hashlib.sha256(b'asset').digest())
            self.assertFalse((Path(root) / 'fixed').exists())


if __name__ == '__main__':
    unittest.main()
