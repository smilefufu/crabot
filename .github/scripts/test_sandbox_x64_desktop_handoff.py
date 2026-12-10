"""Actual Root-to-uploader handoff before building or starting a native guest."""
import importlib.util
import os
from pathlib import Path
import subprocess
import tempfile
import unittest

spec = importlib.util.spec_from_file_location('host', Path(__file__).with_name('sandbox-x64-desktop-host.py'))
host = importlib.util.module_from_spec(spec)
spec.loader.exec_module(host)


@unittest.skipUnless(os.geteuid() == 0 and int(os.environ.get('SUDO_UID', '0')) > 0, 'Root and original nonroot uploader required')
class EvidenceHandoff(unittest.TestCase):
    def setUp(self):
        self.uid, self.gid = int(os.environ['SUDO_UID']), int(os.environ['SUDO_GID'])
        self.folder = tempfile.TemporaryDirectory(dir=os.environ['RUNNER_TEMP'], prefix='x64-artifact-preflight-')
        self.temporary = Path(self.folder.name).resolve()
        os.chown(self.temporary, self.uid, self.gid)
        self.stage = self.temporary / 'crabot-x64-current-kvm'
        self.stage.mkdir(mode=0o700)

    def tearDown(self):
        self.folder.cleanup()

    def uploader_read(self, name):
        return subprocess.check_output(['/usr/bin/python3', '-I', '-B', '-c',
            'from pathlib import Path; import sys; print(Path(sys.argv[1]).read_text())', str(self.stage / name)],
            user=self.uid, group=self.gid, extra_groups=[], stderr=subprocess.PIPE, text=True, timeout=5)

    def test_original_nonroot_uploader_can_read_exact_evidence_only(self):
        (self.stage / 'boot-1.log').write_text('failed phase retained')
        (self.stage / 'guest.qcow2').write_bytes(b'fixed failed disk')
        (self.stage / 'base.qcow2').write_bytes(b'original readonly base')
        (self.stage / 'server-host-key').write_text('private ephemeral QA key')
        (self.stage / 'server-host-key').chmod(0o600)
        (self.stage / 'viewer.log').write_text('actual UI outcome')
        (self.stage / 'browser-ui.json').write_text('{}')
        (self.stage / 'base.qcow2').chmod(0o400)
        with self.assertRaises(subprocess.CalledProcessError):
            self.uploader_read('boot-1.log')
        host.handoff_evidence(self.temporary)
        self.assertEqual(self.uploader_read('boot-1.log').strip(), 'failed phase retained')
        self.assertEqual(self.uploader_read('guest.qcow2').strip(), 'fixed failed disk')
        with self.assertRaises(subprocess.CalledProcessError):
            self.uploader_read('base.qcow2')
        self.assertEqual(self.uploader_read('viewer.log').strip(), 'actual UI outcome')
        self.assertEqual(self.uploader_read('browser-ui.json').strip(), '{}')
        with self.assertRaises(subprocess.CalledProcessError):
            self.uploader_read('server-host-key')
        self.assertEqual((self.stage / 'guest.qcow2').stat().st_mode & 0o777, 0o600)
        self.assertEqual(self.stage.stat().st_mode & 0o777, 0o700)

    def test_a_link_cannot_transfer_an_unrelated_file(self):
        outside = self.temporary / 'outside'
        outside.write_bytes(b'preserved')
        (self.stage / 'guest.qcow2').symlink_to(outside)
        with self.assertRaises(AssertionError):
            host.handoff_evidence(self.temporary)
        self.assertEqual(outside.stat().st_uid, 0)
        self.assertEqual(outside.read_bytes(), b'preserved')
        self.assertEqual(self.stage.stat().st_uid, 0)


if __name__ == '__main__':
    unittest.main()
