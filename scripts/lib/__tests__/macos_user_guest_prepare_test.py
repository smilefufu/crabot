import hashlib
import io
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import macos_user_guest_boot as entry
import macos_user_guest_first_boot as boot
import macos_user_guest_prepare as prepare


class GuestPreparationTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.core = 'a' * 64
        self.home = self.root / 'home'
        self.data = self.home / '.crabot/data'
        self.workspace = self.data / 'workspaces/default'
        self.machine = self.root / 'machine-id'
        self.machine.touch(0o444)
        self.id = '6e13b2c2-62a4-488a-84ee-f1c03f0c8807'
        self.registration = self.root / 'registration.json'
        self.platform = self.root / 'install.json'
        self.profile = self.root / 'execution-profile.json'
        self.profile.write_bytes(b'{"arch":"arm64"}')
        self.enterContext(patch.object(prepare, 'CORE', Path(__file__).resolve().parents[3]))
        self.enterContext(patch.object(prepare, 'NODE', Path(shutil.which('node'))))
        self.enterContext(patch.object(prepare, 'PROFILE', self.profile))
        self.journal = self.root / 'first-boot.json'
        for owner, key, value in [
            (boot, 'STORE', self.root), (boot, 'MACHINE', self.machine), (boot, '_ROOT', os.getuid()),
            (prepare, 'REGISTRATION', self.registration), (prepare, 'PLATFORM', self.platform),
            (prepare.account, 'HOME', str(self.home)), (prepare.account, 'UID', os.getuid()),
            (prepare.account, 'GID', os.getgid())]:
            self.enterContext(patch.object(owner, key, value))
        self.enterContext(patch.object(boot, '_require_protected_parents'))
        self.enterContext(patch.object(boot, '_require_unused_template'))
        self.ensure = self.enterContext(patch.object(prepare.account, 'ensure_account', side_effect=self.create_home))
        self.ordinary = self.enterContext(patch.object(prepare, '_ordinary', side_effect=self.personal))
        self.root_prepare = self.enterContext(patch.object(prepare, '_prepare_platform', side_effect=self.register))
        boot.initialize_machine(self.core)

    def create_home(self, tag, create):
        self.assertEqual(tag, self.current()['account_tag'])
        if not self.home.exists():
            self.assertTrue(create)
            self.home.mkdir(mode=0o700)

    def personal(self, core, create):
        self.assertEqual(core, self.core)
        if not self.workspace.exists():
            self.assertTrue(create)
            for folder in [self.home / '.crabot', self.data, self.data / 'workspaces', self.workspace]:
                folder.mkdir(mode=0o700)

    def register(self, core):
        self.assertEqual(core, self.core)
        if not self.registration.exists():
            self.registration.write_text(json.dumps(dict(
                version=1, installation_id=self.id, machine_id=self.machine.read_text().strip(),
                account=dict(uid=os.getuid(), gid=os.getgid(), home=str(self.home), user=prepare.account.USER),
                core_id=core, source_scope='user', data_dir=str(self.data))))
            self.registration.chmod(0o600)
        steps = ('state account credentials configuration units platform_parent infrastructure_parent helpers_parent '
                 'object_capacity security_policy anchor engine images uplink server').split()
        binding = dict(core_id=core, profile_sha256=hashlib.sha256(self.profile.read_bytes()).hexdigest(), boot_id=self.id)
        self.platform.write_text(json.dumps(dict(version=1, phase='prepared', operation_id=self.id, binding=binding,
            steps=[dict(step=name, status='completed', facts={'count': 1}) for name in steps]), separators=(',', ':')) + '\n')
        self.platform.chmod(0o600)
        return self.id

    def current(self):
        return json.loads(self.journal.read_bytes())

    def run_prepare(self):
        prepare.prepare_original(self.core)

    def test_fixed_prepare_error_identifies_only_the_failing_step(self):
        self.enterContext(patch.object(entry, '_verify_role'))
        self.enterContext(patch('macos_user_guest_source.verify_source', return_value=self.core))
        code = 'CRABOT_MAC_GUEST_PREPARE_UNVERIFIED'
        retry = '请保留原盘，修复后重新启动原实例进行核验。'
        cases = [
            ('_ordinary', 'install', '普通安装未通过。请检查原安装包是否完整、默认工作区能否正常访问。'),
            ('_check_directories', 'platform', ''),
            ('_prepare_platform', 'platform', '平台准备未通过。请检查虚拟机的保护组件是否齐全、分配的资源是否足够。'),
            ('_verify_platform', 'platform', '平台核验未通过。请核对原安装登记与同一发行的保护准备记录。'),
        ]
        for helper, phase, hint in cases:
            with self.subTest(helper=helper):
                failure = subprocess.CalledProcessError(64, ['/private/test-secret'], stderr=b'private input')
                with (patch.object(prepare, helper, side_effect=failure) as operation,
                      patch.object(sys, 'stderr', io.StringIO()) as err):
                    self.assertEqual(entry.run(['prepare']), 1)
                    operation.assert_called_once()
                    self.assertEqual(err.getvalue(), code + (' ' + hint + retry if hint else '') + '\n')
                self.assertEqual(self.current()['phase'], phase)
        with patch.object(sys, 'stderr', io.StringIO()) as err:
            self.assertEqual(entry.run(['prepare']), 0)
            self.assertEqual(err.getvalue(), '')
        self.assertEqual(self.current()['phase'], 'complete')

    def test_complete_rechecks_without_reinstall_register_or_dispatch(self):
        self.run_prepare()
        prior = self.current()
        self.assertEqual((prior['phase'], prior['installation_id']), ('complete', self.id))
        original = self.journal.stat().st_ino
        self.run_prepare()
        self.assertEqual(self.current(), prior)
        self.assertEqual(original, self.journal.stat().st_ino)
        self.root_prepare.assert_called_once_with(self.core)
        self.assertFalse(self.ensure.call_args.args[1])
        self.assertFalse(self.ordinary.call_args.args[1])

    def test_lost_account_creation_reply_only_retries_with_original_tag(self):
        def lost(tag, create):
            self.create_home(tag, create)
            raise OSError()
        self.ensure.side_effect = lost
        with self.assertRaises(OSError):
            self.run_prepare()
        self.assertEqual(self.current()['phase'], 'account')
        self.ensure.side_effect = self.create_home
        self.run_prepare()
        self.assertEqual(self.current()['phase'], 'complete')
        self.assertEqual(self.ensure.call_args_list[0].args[0], self.ensure.call_args_list[1].args[0])

    def test_installer_interruption_does_not_recreate_account(self):
        self.ordinary.side_effect = OSError()
        with self.assertRaises(OSError):
            self.run_prepare()
        self.assertEqual(self.current()['phase'], 'install')
        self.assertFalse(self.root_prepare.called)
        self.ordinary.side_effect = self.personal
        self.run_prepare()
        self.assertFalse(self.ensure.call_args.args[1])
        self.assertEqual(self.current()['phase'], 'complete')

    def test_interrupted_registration_must_match_independent_root_result(self):
        def lost(core):
            self.register(core)
            raise OSError()
        self.root_prepare.side_effect = lost
        with self.assertRaises(OSError):
            self.run_prepare()
        self.assertEqual(self.current()['phase'], 'platform')
        previous = self.registration.stat().st_ino
        self.root_prepare.side_effect = self.register
        self.run_prepare()
        self.assertEqual(self.registration.stat().st_ino, previous)
        self.assertEqual(self.current()['installation_id'], self.id)

    def test_disagreeing_install_result_is_not_published(self):
        self.root_prepare.side_effect = None
        self.root_prepare.return_value = self.id
        with self.assertRaises((FileNotFoundError, boot.Unverified)):
            self.run_prepare()
        self.assertEqual(self.current()['phase'], 'platform')

    def test_zero_registration_cannot_be_resumed_by_root(self):
        self.root_prepare.side_effect = OSError()
        with self.assertRaises(OSError):
            self.run_prepare()
        self.id = '00000000-0000-0000-0000-000000000000'
        self.register(self.core)
        self.root_prepare.side_effect = self.register
        with self.assertRaises(boot.Unverified):
            self.run_prepare()
        self.root_prepare.assert_called_once()
        self.assertEqual(self.current()['phase'], 'platform')

    def test_foreign_registration_and_missing_original_platform_block_a_new_run(self):
        self.run_prepare()
        prior = self.journal.read_bytes()
        old = self.registration.read_bytes()
        self.registration.write_text(json.dumps({**json.loads(old), 'machine_id': 'b' * 32}))
        with self.assertRaises(boot.Unverified):
            self.run_prepare()
        self.registration.write_bytes(old)
        self.platform.unlink()
        with self.assertRaises((FileNotFoundError, boot.Unverified)):
            self.run_prepare()
        self.root_prepare.assert_called_once()
        self.assertEqual(prior, self.journal.read_bytes())

    def test_replacing_default_workspace_does_not_allow_platform_retry(self):
        self.root_prepare.side_effect = OSError()
        with self.assertRaises(OSError):
            self.run_prepare()
        self.workspace.rename(self.workspace.with_name('original'))
        self.workspace.mkdir(mode=0o700)
        with self.assertRaises(boot.Unverified):
            self.run_prepare()
        self.root_prepare.assert_called_once()
        self.assertEqual(self.current()['phase'], 'platform')

    def test_incomplete_platform_or_changed_profile_cannot_certify_reentry(self):
        self.run_prepare()
        original = self.platform.read_bytes()
        before = self.journal.read_bytes()
        broken = json.loads(original)
        broken['steps'].pop()
        self.platform.write_text(json.dumps(broken, separators=(',', ':')) + '\n')
        with self.assertRaises((boot.Unverified, subprocess.CalledProcessError)):
            self.run_prepare()
        self.platform.write_bytes(original)
        self.profile.write_bytes(b'{}')
        with self.assertRaises(boot.Unverified):
            self.run_prepare()
        self.assertEqual(self.journal.read_bytes(), before)
        self.root_prepare.assert_called_once()


class FixedCommandTests(unittest.TestCase):
    def setUp(self):
        self.run_process = self.enterContext(patch.object(subprocess, 'run'))
        self.core = 'b' * 64

    def test_personal_installation_and_verification_are_never_run_as_root(self):
        self.run_process.return_value.stdout = json.dumps(dict(core_id=self.core, prepared=True)).encode()
        for creating, operation in [(True, 'install'), (False, 'verify')]:
            prepare._ordinary(self.core, creating)
            args, kwargs = self.run_process.call_args
            self.assertEqual(args[0], [prepare.CORE / '.product-runtime/node/bin/node',
                prepare.CORE / 'scripts/lib/macos-user-guest-installation.mjs', operation])
            self.assertEqual((kwargs['user'], kwargs['group'], kwargs['extra_groups']), (31001, 31001, ()))
            self.assertEqual(kwargs['env'], {**prepare.ENV, 'HOME': '/home/crabotwork'})
            self.assertEqual(kwargs['cwd'], '/home/crabotwork')
            self.assertEqual(kwargs['stdin'], subprocess.DEVNULL)
            self.assertTrue(kwargs['check'])
        self.run_process.return_value.stdout = json.dumps(dict(core_id=self.core, prepared=1)).encode()
        with self.assertRaises(boot.Unverified):
            prepare._ordinary(self.core, True)

    def test_root_only_receives_the_original_account_and_its_data_directory(self):
        identifier = '40f3dac1-dcd1-4f98-bd4d-f2f86f4ae126'
        result = dict(installation_id=identifier, core_id=self.core, uid=31001, prepared=True)
        self.run_process.return_value.stdout = b'notice\n' + json.dumps(result).encode() + b'\n'
        self.assertEqual(prepare._prepare_platform(self.core), identifier)
        args, kwargs = self.run_process.call_args
        self.assertEqual(args[0], [prepare.CORE / 'bin/crabot', '_execution-user-prepare'])
        self.assertEqual(json.loads(kwargs['input']), {'uid': 31001, 'data_dir': '/home/crabotwork/.crabot/data'})
        self.assertEqual(kwargs['env'], prepare.ENV)
        self.assertEqual(kwargs['cwd'], '/')
        self.assertTrue(kwargs['check'])
        for change in ({'uid': 31002}, {'prepared': 1}, {'core_id': 'a' * 64}, {'extra': 1}):
            self.run_process.return_value.stdout = json.dumps({**result, **change}).encode()
            with self.assertRaises(boot.Unverified):
                prepare._prepare_platform(self.core)
