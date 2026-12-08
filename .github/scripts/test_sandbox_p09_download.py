import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
import urllib.error

spec = importlib.util.spec_from_file_location("download", Path(__file__).with_name("sandbox-p09-download.py"))
download = importlib.util.module_from_spec(spec)
spec.loader.exec_module(download)


class Response(io.BytesIO):
    status = 200


class Opener:
    def __init__(self, *results):
        self.results = iter(results)
        self.requests = []

    def open(self, request, timeout):
        self.requests.append(request)
        result = next(self.results)
        if isinstance(result, Exception):
            raise result
        return result


def redirect(location):
    return urllib.error.HTTPError("https://api.github.com/asset", 302, "Found", {"Location": location}, io.BytesIO())


class TransferTests(unittest.TestCase):
    def test_connection_failure_can_retry_without_forwarding_credentials(self):
        opener = Opener(download.http.client.RemoteDisconnected(),
                        redirect("https://objects.githubusercontent.com/file"),
                        download.http.client.RemoteDisconnected(), Response())
        with patch.object(download.time, "sleep"), download.open_asset(opener, "test-secret", 12):
            pass
        self.assertEqual(len(opener.requests), 4)
        self.assertTrue(all(row.get_header("Authorization") is None for row in opener.requests[2:]))

    def test_connection_retries_are_bounded(self):
        opener = Opener(*[download.http.client.RemoteDisconnected("private details") for _ in range(3)])
        with patch.object(download.time, "sleep"), self.assertRaises(RuntimeError) as caught:
            download.open_asset(opener, "test-secret", 12)
        self.assertEqual(str(caught.exception), "Read-only asset connection failed after three attempts")
        self.assertEqual(len(opener.requests), 3)

    def test_http_errors_are_not_retried(self):
        opener = Opener(urllib.error.HTTPError("https://api.github.com/asset", 403, "Forbidden", {}, io.BytesIO()))
        with self.assertRaisesRegex(RuntimeError, "Asset API HTTP 403"):
            download.open_asset(opener, "test-secret", 12)
        self.assertEqual(len(opener.requests), 1)

    def test_authenticated_direct_response(self):
        response = Response(b"approved")
        opener = Opener(response)
        self.assertIs(download.open_asset(opener, "test-secret", 12), response)
        self.assertEqual(opener.requests[0].get_header("Authorization"), "Bearer test-secret")

    def test_redirect_does_not_forward_github_credential(self):
        opener = Opener(redirect("https://release-assets.githubusercontent.com/file?signature=private"), Response())
        with download.open_asset(opener, "test-secret", 12):
            pass
        self.assertEqual(len(opener.requests), 2)
        self.assertIsNone(opener.requests[1].get_header("Authorization"))
        self.assertEqual(opener.requests[1].full_url, "https://release-assets.githubusercontent.com/file?signature=private")

    def test_unapproved_redirect_is_rejected_before_request(self):
        for target in ("http://release-assets.githubusercontent.com/file", "https://example.com/file",
                       "https://test-secret@objects.githubusercontent.com/file", "https://objects.githubusercontent.com:444/file",
                       "https://objects.githubusercontent.com:invalid/file", "https://objects.githubusercontent.com/file#private",
                       "https://objects.githubusercontent.com/\nprivate"):
            with self.subTest(target=target):
                opener = Opener(redirect(target))
                with self.assertRaisesRegex(RuntimeError, "redirect destination rejected"):
                    download.open_asset(opener, "test-secret", 12)
                self.assertEqual(len(opener.requests), 1)

    def test_http_errors_hide_signed_urls(self):
        opener = Opener(redirect("https://objects.githubusercontent.com/file?signature=private"),
                        urllib.error.HTTPError("https://objects.githubusercontent.com/file?signature=private", 403,
                                               "secret-body", {}, io.BytesIO(b"secret-body")))
        with self.assertRaises(RuntimeError) as caught:
            download.open_asset(opener, "test-secret", 12)
        self.assertEqual(str(caught.exception), "Asset content HTTP 403")
        self.assertTrue(caught.exception.__suppress_context__)

    def test_size_and_hash_are_required(self):
        digest = hashlib.sha256(b"data").hexdigest()
        for payload, size, checksum in ((b"data", 3, digest), (b"data", 5, digest), (b"data", 4, "0" * 64)):
            with self.subTest(size=size, checksum=checksum), self.assertRaises(RuntimeError):
                download.copy_verified(Response(payload), io.BytesIO(), size, checksum)
        output, whole = io.BytesIO(), hashlib.sha256()
        download.copy_verified(Response(b"data"), output, 4, digest, whole)
        self.assertEqual(output.getvalue(), b"data")
        self.assertEqual(whole.hexdigest(), digest)

    def test_transfer_has_fixed_deadline(self):
        with patch.object(download.time, "monotonic", side_effect=[0, 180]), self.assertRaisesRegex(RuntimeError, "deadline"):
            download.copy_verified(Response(b"data"), io.BytesIO(), 4, hashlib.sha256(b"data").hexdigest())


class AssemblyTests(unittest.TestCase):
    def run_fixture(self, parent, *, corrupt=False, existing=False, published=False):
        payloads = [str(index).zfill(3).encode() for index in range(27)]
        archive = b"".join(payloads)
        parts = [{"name": f"crabot-p09-linux-x64.tar.gz.part-{index:03}", "size": len(payload),
                  "sha256": hashlib.sha256(payload).hexdigest()} for index, payload in enumerate(payloads)]
        manifest = {"repository": download.REPOSITORY, "draft_release_id": download.RELEASE_ID,
            "draft_tag": download.TAG, "archive_bytes": len(archive), "archive_sha256": hashlib.sha256(archive).hexdigest(),
            "part_bytes": 64 * 1024**2, "parts": parts}
        raw = json.dumps(manifest).encode()
        manifest_digest = hashlib.sha256(raw).hexdigest()
        assets = [{"name": "crabot-p09-linux-x64.parts.json", "id": download.MANIFEST_ID,
                   "size": len(raw), "digest": "sha256:" + manifest_digest}]
        assets += [{**part, "id": index, "state": "uploaded", "digest": "sha256:" + part["sha256"]}
                   for index, part in enumerate(parts)]
        metadata = {"id": download.RELEASE_ID, "draft": not published, "tag_name": download.TAG, "assets": assets}
        opener = Opener(Response(json.dumps(metadata).encode()), Response(raw),
                        *[Response(payload if not corrupt or index != 1 else b"bad") for index, payload in enumerate(payloads)])
        original_mkdir = Path.mkdir

        def mkdir(path, *args, **kwargs):
            original_mkdir(path, *args, **kwargs)
            if existing and path.name == "crabot-p09-input":
                (path / "crabot-p09.tar.gz").write_bytes(b"preserve")

        with patch.dict(os.environ, {"RUNNER_TEMP": str(parent), "GH_TOKEN": "test-secret"}), \
                patch.object(download.urllib.request, "build_opener", return_value=opener), \
                patch.object(download, "ARCHIVE_BYTES", len(archive)), \
                patch.object(download, "ARCHIVE_SHA256", manifest["archive_sha256"]), \
                patch.object(download, "MANIFEST_BYTES", len(raw)), \
                patch.object(download, "MANIFEST_SHA256", manifest_digest), \
                patch.object(Path, "mkdir", mkdir), patch("builtins.print"):
            download.main()
        return archive

    def test_exact_archive_and_receipt(self):
        with tempfile.TemporaryDirectory() as directory:
            parent = Path(directory)
            expected = self.run_fixture(parent)
            stage = parent / "crabot-p09-input"
            self.assertEqual((stage / "crabot-p09.tar.gz").read_bytes(), expected)
            receipt = json.loads((stage / "download-receipt.json").read_text())
            self.assertEqual(receipt["verified_parts"], 27)
            self.assertFalse(receipt["github_credential_in_guest"])

    def test_tampered_part_removes_only_new_partial_output(self):
        with tempfile.TemporaryDirectory() as directory:
            parent = Path(directory)
            with self.assertRaisesRegex(RuntimeError, "size or digest"):
                self.run_fixture(parent, corrupt=True)
            self.assertFalse((parent / "crabot-p09-input/crabot-p09.tar.gz").exists())
            self.assertFalse((parent / "crabot-p09-input/download-receipt.json").exists())

    def test_existing_archive_is_preserved(self):
        with tempfile.TemporaryDirectory() as directory:
            parent = Path(directory)
            with self.assertRaises(FileExistsError):
                self.run_fixture(parent, existing=True)
            self.assertEqual((parent / "crabot-p09-input/crabot-p09.tar.gz").read_bytes(), b"preserve")

    def test_published_release_is_rejected(self):
        with tempfile.TemporaryDirectory() as directory, self.assertRaisesRegex(RuntimeError, "draft release"):
            self.run_fixture(Path(directory), published=True)


if __name__ == "__main__":
    unittest.main()
