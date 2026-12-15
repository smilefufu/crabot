from configparser import ConfigParser
import io
from pathlib import Path
import sys
import unittest
from unittest.mock import ANY, Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import macos_user_guest_boot as boot


class FixedGuestBootTests(unittest.TestCase):
    def setUp(self):
        self.err = self.enterContext(patch.object(sys, 'stderr', io.StringIO()))
        self.role = self.enterContext(patch.object(boot, '_verify_role'))
        self.machine = self.enterContext(patch('macos_user_guest_first_boot.initialize_machine'))
        self.prepare = self.enterContext(patch('macos_user_guest_prepare.prepare_original'))
        self.source = Mock(return_value='e' * 64)
        self.enterContext(patch.dict(sys.modules, macos_user_guest_source=Mock(verify_source=self.source)))

    def test_stage_requires_a_verified_origin_each_time(self):
        self.assertEqual(boot.run(['machine']), 0)
        self.role.assert_called_once_with('machine')
        self.machine.assert_called_once_with('e' * 64)
        self.prepare.assert_not_called()
        self.assertEqual(boot.run(['prepare']), 0)
        self.role.assert_called_with('prepare')
        self.prepare.assert_called_once_with('e' * 64, ANY)
        self.machine.assert_called_once()
        self.assertEqual(self.source.call_count, 2)

    def test_no_account_command_or_directory_input(self):
        for args in [[], ['prepare','/elsewhere'], ['machine','someone'], ['install'], ['exec']]:
            self.assertNotEqual(boot.run(args), 0)
        self.source.assert_not_called()
        self.machine.assert_not_called()
        self.prepare.assert_not_called()

    def test_an_untrusted_role_or_guest_release_never_reaches_the_writers(self):
        self.role.side_effect = ValueError('private input')
        self.assertNotEqual(boot.run(['machine']), 0)
        self.source.assert_not_called()
        self.role.side_effect = None
        self.source.side_effect = OSError('private input')
        self.assertNotEqual(boot.run(['prepare']), 0)
        self.machine.assert_not_called()
        self.prepare.assert_not_called()
        self.assertNotIn('private input', self.err.getvalue())
        self.assertIn('SOURCE', self.err.getvalue())

    def test_failed_preparation_has_no_fallback_or_unfiltered_output(self):
        self.prepare.side_effect = ValueError('private input')
        self.assertNotEqual(boot.run(['prepare']), 0)
        self.prepare.assert_called_once()
        self.machine.assert_not_called()
        self.assertNotIn('private input', self.err.getvalue())


class GuestOriginTests(unittest.TestCase):
    def test_receiver_requires_original_local_preparation_and_cannot_restart_it(self):
        path = Path(boot.__file__).parent
        unit = ConfigParser(interpolation=None)
        unit.read(path / 'crabot-mac-guest-vsock@.service')
        self.assertEqual(unit['Unit'].get('Requisite'), boot.SERVICE)
        self.assertEqual(unit['Unit'].get('After'), boot.SERVICE)
        self.assertNotIn('Requires', unit['Unit'])
        prepare = ConfigParser(interpolation=None)
        prepare.read(path / boot.SERVICE)
        service = prepare['Service']
        self.assertEqual(service['Type'], 'oneshot')
        self.assertEqual(service['RemainAfterExit'], 'yes')
        self.assertNotIn('Restart', service)
        self.assertEqual(service['ExecStart'], f'/usr/bin/python3 -I -S -B {boot.PROGRAM} prepare')
        self.assertEqual(service['StandardInput'], 'null')
        self.assertEqual(service['NoNewPrivileges'], 'yes')
        for limit in ('CPUQuota', 'MemoryMax', 'TasksMax'):
            self.assertNotIn(service.get(limit), (None, 'infinity'))

    def test_no_invocation_from_a_source_checkout(self):
        for role in ('prepare', 'machine'):
            with self.assertRaises(ValueError):
                boot._verify_role(role)
