from configparser import ConfigParser
import sys
from pathlib import Path
import unittest
from unittest import mock
sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
import macos_user_guest_activation as activation


class GuestActivationTests(unittest.TestCase):
    def test_system_service_passes_the_vsock_to_its_original_root_receiver(self):
        unit = ConfigParser()
        unit.read(Path(activation.__file__).with_name(activation.TEMPLATE))
        service = unit['Service']
        self.assertEqual(service['StandardInput'], 'socket')
        self.assertNotIn('User', service)
        self.assertEqual(service['Group'], 'root')
        self.assertEqual(service['NoNewPrivileges'], 'yes')
        self.assertEqual(service['ExecStart'], '/usr/bin/python3 -I -B /run/crabot-mac-guest/init/macos_user_guest_activation.py accept')

    def test_only_original_socket_template_can_supply_a_host_connection(self):
        for name in ('crabot-mac-guest-vsock@0-2:109-4294967295:43871.service',
                     'crabot-mac-guest-vsock@1-37:43871-2:9955.service'):
            self.assertTrue(activation.acceptor_name(name))
        for name in ('crabot-execution.service','crabot-mac-guest-vsock.service','arbitrary@0.service',
                     'crabot-mac-guest-vsock@foo/bar.service','crabot-mac-guest-vsock@'+'a'*151+'.service'):
            self.assertFalse(activation.acceptor_name(name))

    def test_root_program_is_bound_to_an_exact_selected_personal_guest_release(self):
        root='/opt/crabot-user-sandbox/releases/'+'e'*64
        self.assertEqual(activation.installed_root(root+'/.product-runtime/node/bin/node'), Path(root))
        for executable in ('/usr/bin/node',root+'/node',root+'/x/../.product-runtime/node/bin/node',
                           '/opt/crabot/releases/'+'e'*64+'/.product-runtime/node/bin/node',
                           '/opt/crabot-user-sandbox/releases/current/.product-runtime/node/bin/node'):
            with self.assertRaises(ValueError):
                activation.installed_root(executable)

    def test_root_parent_requires_the_personal_entry_of_this_release(self):
        root='/opt/crabot-user-sandbox/releases/'+'e'*64
        node=root+'/.product-runtime/node/bin/node'
        command=(node,root+'/scripts/execution-service.mjs')
        unit={'MainPID':'42','ControlGroup':activation.CONTROL_GROUP,'InvocationID':'original',
              'FragmentPath':'/etc/systemd/system/'+activation.CONTROL}
        with mock.patch.object(activation, '_attributes') as proc, mock.patch.object(activation, '_unit', return_value=unit), \
             mock.patch.object(activation, '_secure_file'):
            def attributes(argv):
                return (42,1,b'123',node,argv,activation.CONTROL_GROUP)
            proc.return_value=attributes(command+('user-base',))
            self.assertEqual(activation._control_parent(42), (proc.return_value,'original'))
            for extra in ((),('system',),('user-base','extra')):
                proc.return_value=attributes(command+extra)
                with self.assertRaises(ValueError):
                    activation._control_parent(42)

    def test_bridging_closes_the_original_stream_when_its_owner_is_lost(self):
        with mock.patch.object(activation, '_same_parent', return_value=False), self.assertRaises(ValueError):
            activation.bridge(mock.Mock(),object())


if __name__ == '__main__':
    unittest.main()
