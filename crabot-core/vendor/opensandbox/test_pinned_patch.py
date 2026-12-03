"""Exercise actual patched upstream methods without Docker or networking."""
import argparse
import ast
import asyncio
from contextlib import nullcontext
import importlib.util
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import threading
import types
import unittest
from unittest.mock import Mock, patch
import crabot_policy as policy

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
    def test_tracks_all_three_fixed_workload_create_sites(self):
        files = patcher.patched_files(SOURCE)
        for name, expected in (("container_ops.py", 1), ("networking.py", 2)):
            tree = ast.parse(files[SOURCE / "server/opensandbox_server/services/docker" / name])
            calls = [node.func for node in ast.walk(tree) if isinstance(node, ast.Call)]
            self.assertEqual(sum(isinstance(call, ast.Name) and call.id == "crabot_create_container" for call in calls), expected)
            self.assertFalse(any(isinstance(call, ast.Attribute) and call.attr == "create_container" for call in calls))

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
            for arch in ('arm64', 'amd64'):
                security = source / f'server/opensandbox_server/services/docker/security/seccomp-work-{arch}.json'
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


class CreationReceiptTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        source = SOURCE / 'server/opensandbox_server/services/docker/docker_service.py'
        method, = [node for node in ast.walk(ast.parse(patcher.patched_files(SOURCE)[source]))
                   if isinstance(node, ast.AsyncFunctionDef) and node.name == 'create_sandbox']
        directory = tempfile.TemporaryDirectory(prefix='crabot-create-receipt-')
        self.addCleanup(directory.cleanup)
        self.directory = Path(directory.name)
        self.sandbox = '80000000-0000-4000-8000-000000000001'
        domain = '70000000-0000-4000-8000-000000000001'
        self.receipt = self.directory / ('create-receipt-' + domain + '.json')
        self.stage = self.directory / ('creation-' + domain + '.json')
        plan = {'domain_id': domain, 'owner': {'instance_id': 'test', 'runtime_id': 'a'},
                'execution_id': 'work', 'commitment_id': 'commit'}
        self.backend = {'boot_id': 'b0000000-0000-4000-8000-000000000001', 'core_id': 'a' * 64,
                        'server_pid': 1402, 'server_start_ticks': '40120'}
        self.identity = dict(plan, plan_sha256='b' * 64, backend=self.backend)
        self.write_stage('dispatching')
        self.bind_policy = policy.bind

        def local_snapshot(file, maximum):
            data = file.read_bytes()
            self.assertLessEqual(len(data), maximum)
            return json.loads(data), hashlib.sha256(data).hexdigest()

        for name, value in {'platform': lambda: {'plans_directory': str(self.directory)},
                            'validate_request': lambda _request: (plan, self.identity['plan_sha256']),
                            '_creation_peer': lambda: self.backend, '_private_json': local_snapshot,
                            'bind': lambda *_: None}.items():
            fixture = patch.object(policy, name, value)
            fixture.start()
            self.addCleanup(fixture.stop)
        self.request = types.SimpleNamespace(lifecycle=None, extensions=None, entrypoint=['fixture'],
                                             metadata={'crabot.domain_id': domain}, platform='linux', timeout=None, env={})
        self.started, self.release, self.finished = threading.Event(), threading.Event(), threading.Event()
        self.effects = []
        self.fail_preflight = False
        self.fail_after_effect = False
        self.threads = []

        def worker(*args, **kwargs):
            thread = threading.Thread(*args, **kwargs)
            self.threads.append(thread)
            return thread

        async def resolve(request):
            if self.fail_preflight:
                raise RuntimeError('fixture validation failed')
            return request

        self.service = types.SimpleNamespace(
            app_config=types.SimpleNamespace(server=types.SimpleNamespace(max_sandbox_timeout_seconds=600)),
            _ensure_secure_access_support=lambda *_: None, _ensure_network_policy_support=lambda *_: None,
            _prepare_resource_limits=lambda *_: (), _validate_volume_definitions=lambda *_: None,
            _validate_network_exists=lambda: None, _prepare_creation_context=lambda *_: (self.sandbox, None, None),
            _validate_volumes=lambda *_: ({}, []), _provision_sandbox=self.provision,
            _cleanup_managed_volumes=lambda _sandbox, volumes: self.effects.extend(volumes),
            docker_client=types.SimpleNamespace(api=object()),
        )
        namespace = {'asyncio': asyncio, 'Thread': worker, 'HTTPException': HTTPException, 'DockerNotFound': FileNotFoundError,
                     'resolve_sandbox_image_from_request': resolve, 'split_egress_env': lambda *_: ({}, {}),
                     'crabot_bind': policy.bind, 'crabot_clear': self.finished.set}
        for name in ('ensure_entrypoint', 'ensure_metadata_labels', 'ensure_platform_valid', 'ensure_timeout_within_limit'):
            namespace[name] = lambda *_: None
        for name in ('accept_create', 'require_accepted_create', 'reject_create', 'created', 'record_failed_create'):
            namespace['crabot_' + name] = getattr(policy, name)
        exec(compile('from __future__ import annotations\n' + ast.unparse(method), str(source), 'exec'), namespace)
        self.create = namespace['create_sandbox']

    def write_stage(self, phase, **changes):
        self.stage.write_text(json.dumps({**self.identity, 'version': 2, 'phase': phase, **changes}))

    def provision(self, *_args, **_kwargs):
        self.effects.append('fixture-original-create')
        self.started.set()
        if not self.release.wait(3) or self.fail_after_effect:
            raise RuntimeError('fixture original backend failed')
        return types.SimpleNamespace(id=self.sandbox)

    async def asyncTearDown(self):
        self.release.set()
        for thread in self.threads:
            await asyncio.to_thread(thread.join, 3)
            self.assertFalse(thread.is_alive())

    async def test_lost_http_waiter_preserves_original_creation_and_excludes_second_writer(self):
        caller = asyncio.create_task(self.create(self.service, self.request))
        self.assertTrue(await asyncio.to_thread(self.started.wait, 2))
        with self.assertRaises(FileExistsError):
            policy._create_receipt_file(self.receipt, {'state': 'closed_before_acceptance'})
        self.assertEqual(json.loads(self.receipt.read_bytes())['state'], 'accepted')
        caller.cancel()
        with self.assertRaises(asyncio.CancelledError):
            await caller
        self.release.set()
        self.assertTrue(await asyncio.to_thread(self.finished.wait, 2))
        self.assertEqual(json.loads(self.receipt.read_bytes()),
                         dict(self.identity, version=1, state='created', sandbox_id=self.sandbox, reason_code=None))
        with self.assertRaises(FileExistsError):
            await self.create(self.service, self.request)
        self.assertEqual(self.effects, ['fixture-original-create'])

    async def test_original_close_and_legacy_or_foreign_stage_prevent_all_effects(self):
        self.write_stage('dispatching', version=1)
        with self.assertRaisesRegex(RuntimeError, 'stage is not verified'):
            await self.create(self.service, self.request)
        self.assertFalse(self.receipt.exists())
        self.write_stage('dispatching', backend=dict(self.backend, server_start_ticks='71'))
        with self.assertRaisesRegex(RuntimeError, 'stage is not verified'):
            await self.create(self.service, self.request)
        self.write_stage('dispatching')
        policy._create_receipt_file(self.receipt, dict(self.identity, version=1, state='closed_before_acceptance',
                                                      sandbox_id=None, reason_code=None))
        with self.assertRaises(FileExistsError):
            await self.create(self.service, self.request)
        self.assertEqual(self.threads, [])
        self.assertEqual(self.effects, [])

    async def test_preflight_and_post_dispatch_failures_have_distinct_outcomes(self):
        self.fail_preflight = True
        with self.assertRaisesRegex(RuntimeError, 'validation failed'):
            await self.create(self.service, self.request)
        self.assertEqual(json.loads(self.receipt.read_bytes())['state'], 'rejected_before_effect')
        self.assertFalse(self.effects)
        self.receipt.unlink()
        self.fail_preflight = False
        self.fail_after_effect = True
        self.release.set()
        with self.assertRaisesRegex(RuntimeError, 'original backend failed'):
            await self.create(self.service, self.request)
        self.assertEqual(json.loads(self.receipt.read_bytes()), dict(self.identity, version=1, state='accepted',
                         sandbox_id=self.sandbox, reason_code='backend_outcome_unknown'))

    async def test_failed_creator_publishes_verified_rollback_after_both_acknowledged_creates_are_absent(self):
        api = Mock()
        api.create_container.side_effect = [{'Id': 'e' * 64}, {'Id': 'f' * 64}]
        api.inspect_container.side_effect = FileNotFoundError()
        self.service.docker_client.api = api
        self.create.__globals__['crabot_bind'] = self.bind_policy
        plan = {'domain_id': self.identity['domain_id'], 'request_json': json.dumps({
            'volumes': [{'name': 'workspace', 'host': {'path': '/fixed/workspace'}, 'mountPath': '/workspace'}],
        })}

        def fail_after_reclaim(*_args, **_kwargs):
            policy.create_tracked_container(api, name='fixture-egress')
            policy.create_tracked_container(api, name='fixture-work')
            raise RuntimeError('fixture post-create failure')

        self.service._provision_sandbox = fail_after_reclaim
        with patch.object(policy, 'plan', return_value=(plan, self.identity['plan_sha256'])):
            with self.assertRaisesRegex(RuntimeError, 'fixture post-create failure'):
                await self.create(self.service, self.request)
        self.assertEqual(json.loads(self.receipt.read_bytes()), dict(self.identity, version=1, state='rolled_back',
                         sandbox_id=self.sandbox, reason_code='backend_create_rolled_back'))

    async def test_failed_durable_publication_keeps_accepted_and_never_repeats_the_work(self):
        self.release.set()
        with patch.object(os, 'replace', side_effect=OSError('fixture publication stopped')):
            with self.assertRaisesRegex(OSError, 'publication stopped'):
                await self.create(self.service, self.request)
        self.assertEqual(json.loads(self.receipt.read_bytes())['state'], 'accepted')
        self.assertEqual(len(list(self.directory.glob('.*.tmp'))), 1)
        self.assertEqual(self.effects, ['fixture-original-create'])

    async def test_late_claim_after_retirement_never_starts_creation(self):
        write = policy._create_receipt_file

        def interleave(file, value):
            self.write_stage('retired')
            write(file, value)

        with patch.object(policy, '_create_receipt_file', interleave):
            with self.assertRaisesRegex(RuntimeError, 'creation is retired'):
                await self.create(self.service, self.request)
        self.assertFalse(self.receipt.exists())
        self.assertEqual(self.effects, [])


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--source', required=True, type=Path)
    arguments, remaining = parser.parse_known_args()
    SOURCE = arguments.source.resolve(strict=True)
    unittest.main(argv=[__file__, *remaining])
