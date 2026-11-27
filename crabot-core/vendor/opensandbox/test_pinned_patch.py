"""Exercise actual patched upstream image methods without Docker or networking."""
import argparse
import ast
from contextlib import nullcontext
import importlib.util
import hashlib
import json
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import types
import unittest

spec = importlib.util.spec_from_file_location('crabot_fixed_patch', Path(__file__).with_name('patch.py'))
patcher = importlib.util.module_from_spec(spec)
spec.loader.exec_module(patcher)


class DockerException(Exception):
    pass


class ImageNotFound(DockerException):
    pass


class HTTPException(Exception):
    def __init__(self, status_code, detail):
        super().__init__(detail['message'])
        self.detail = detail


class PinnedImageTests(unittest.TestCase):
    def setUp(self):
        upstream = SOURCE / 'server/opensandbox_server/services/docker/container_ops.py'
        text = patcher.patched_files(SOURCE)[upstream]
        methods = [node for node in ast.walk(ast.parse(text)) if isinstance(node, ast.FunctionDef)
                   and node.name in ('_pull_image', '_ensure_image_available')]
        self.assertEqual(len(methods), 2)
        selected = '\n'.join(ast.unparse(node) for node in methods)
        namespace = {'ImageNotFound': ImageNotFound, 'DockerException': DockerException, 'HTTPException': HTTPException,
                     'status': types.SimpleNamespace(HTTP_400_BAD_REQUEST=400, HTTP_500_INTERNAL_SERVER_ERROR=500),
                     'SandboxErrorCodes': types.SimpleNamespace(INVALID_PARAMETER='invalid_parameter', IMAGE_PULL_FAILED='image_pull_failed'),
                     'resolve_docker_platform': lambda _platform: 'linux/arm64', 'is_windows_platform': lambda _platform: False,
                     'logger': types.SimpleNamespace(debug=lambda *_a: None, info=lambda *_a: None)}
        exec(compile('from __future__ import annotations\n' + selected, str(upstream), 'exec'), namespace)
        self.gets, self.pulls = [], []
        self.image = types.SimpleNamespace(attrs={'Os': 'linux', 'Architecture': 'arm64'})

        def get(image):
            self.gets.append(image)
            if self.image is None:
                raise ImageNotFound('fixture missing')
            return self.image

        def pull(*args, **kwargs):
            self.pulls.append((args, kwargs))
            return types.SimpleNamespace()

        self.service = types.SimpleNamespace(
            docker_client=types.SimpleNamespace(images=types.SimpleNamespace(get=get, pull=pull)),
            _docker_operation=lambda *_a: nullcontext(), _get_daemon_platform=lambda: types.SimpleNamespace(os='linux', arch='arm64'),
            _normalize_os=lambda value: value, _normalize_arch=lambda value: value)
        for name in ('_pull_image', '_ensure_image_available'):
            setattr(self.service, name, types.MethodType(namespace[name], self.service))

    def test_cached_image_is_used_without_pull(self):
        self.service._ensure_image_available('sha256:' + '1' * 64, None, 'domain')
        self.assertEqual(len(self.gets), 1)
        self.assertEqual(self.pulls, [])

    def test_missing_image_fails_without_pull(self):
        self.image = None
        with self.assertRaisesRegex(HTTPException, 'bundled sandbox image'):
            self.service._ensure_image_available('sha256:' + '1' * 64, None, 'domain')
        self.assertEqual(self.pulls, [])

    def test_incompatible_image_fails_without_pull(self):
        for os, arch in [('windows', 'arm64'), ('linux', 'amd64')]:
            with self.subTest(os=os, arch=arch):
                self.image = types.SimpleNamespace(attrs={'Os': os, 'Architecture': arch})
                with self.assertRaisesRegex(HTTPException, 'bundled sandbox image'):
                    self.service._ensure_image_available('sha256:' + '1' * 64, None, 'domain')
        self.assertEqual(self.pulls, [])

    def test_direct_pull_path_is_also_denied(self):
        with self.assertRaisesRegex(HTTPException, 'bundled sandbox image'):
            self.service._pull_image('sha256:' + '1' * 64, None, 'domain')
        self.assertEqual(self.gets, [])
        self.assertEqual(self.pulls, [])


class PatchProvenanceTests(unittest.TestCase):
    def test_matching_adapter_is_idempotent_but_old_or_changed_markers_are_rejected(self):
        with tempfile.TemporaryDirectory(prefix='crabot-osb-patch-test-') as directory:
            source = Path(directory) / 'source'
            shutil.copytree(SOURCE, source)
            command = [sys.executable, str(Path(patcher.__file__)), '--source', str(source)]
            first = subprocess.run(command, capture_output=True, text=True, timeout=5)
            self.assertEqual(first.returncode, 0, first.stderr)
            self.assertEqual(subprocess.run(command + ['--check'], capture_output=True, timeout=5).returncode, 0)
            marker = source / '.crabot-execution-patch.json'
            valid = json.loads(marker.read_text())
            security = source / 'server/opensandbox_server/services/docker/security/seccomp-work-arm64.json'
            original = security.read_bytes()
            security.write_text('{}')
            changed = subprocess.run(command + ['--check'], capture_output=True, text=True, timeout=5)
            self.assertNotEqual(changed.returncode, 0)
            self.assertIn('previously patched source changed', changed.stderr)
            security.write_bytes(original)
            # Previously the marker proved only the policy and output bytes,
            # so it could silently accept an older patch program.
            old = {str(path.relative_to(source)): hashlib.sha256(path.read_bytes()).hexdigest()
                   for path in source.glob('server/opensandbox_server/services/docker/*.py')}
            for changed in [old, {**valid, 'adapter_sha256': '0' * 64}]:
                marker.write_text(json.dumps(changed))
                result = subprocess.run(command + ['--check'], capture_output=True, text=True, timeout=5)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn('different adapter', result.stderr)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--source', required=True, type=Path)
    arguments, remaining = parser.parse_known_args()
    SOURCE = arguments.source.resolve(strict=True)
    unittest.main(argv=[__file__, *remaining])
