import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import macos_user_guest_first_boot as boot


class FirstBootTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.core = 'a' * 64
        self.machine = self.root / 'machine-id'
        self.machine.touch(0o444)
        self.record = self.root / 'first-boot.json'
        self.enterContext(patch.object(boot, 'STORE', self.root))
        self.enterContext(patch.object(boot, 'MACHINE', self.machine))
        self.enterContext(patch.object(boot, '_ROOT', os.getuid()))
        self.enterContext(patch.object(boot, '_require_protected_parents'))
        self.fresh = self.enterContext(patch.object(boot, '_require_unused_template'))

    def read(self):
        return json.loads(self.record.read_bytes())

    def test_two_clean_machines_differ_and_reentry_reuses_the_original(self):
        boot.initialize_machine(self.core)
        first = self.read()
        self.assertEqual(first['phase'], 'account')
        self.assertEqual(self.machine.read_text(), first['machine_id'] + '\n')
        self.assertEqual(self.record.stat().st_mode & 0o777, 0o600)
        saved = self.record.stat().st_ino
        boot.initialize_machine(self.core)
        self.assertEqual(self.record.stat().st_ino, saved)
        self.assertEqual(self.read(), first)
        self.fresh.assert_called_once()
        with tempfile.TemporaryDirectory() as second:
            machine = Path(second) / 'machine-id'
            machine.touch(0o444)
            with patch.object(boot, 'STORE', Path(second)), patch.object(boot, 'MACHINE', machine):
                boot.initialize_machine(self.core)
                other = json.loads((Path(second) / 'first-boot.json').read_bytes())
                for key in ['machine_id', 'account_tag']:
                    self.assertNotEqual(first[key], other[key])

    def test_machine_publication_interrupted_before_and_after_rename(self):
        rename = os.replace
        def fail(src, dst):
            if dst == self.machine:
                raise OSError('interrupted')
            rename(src, dst)
        with patch.object(os, 'replace', fail), self.assertRaises(OSError):
            boot.initialize_machine(self.core)
        pending = self.read()
        self.assertEqual(pending['phase'], 'machine')
        self.assertEqual(self.machine.read_bytes(), b'')
        # A known failed write removed only its own unpublished temporary.
        def published(src, dst):
            rename(src, dst)
            if dst == self.machine:
                raise OSError('lost response')
        with patch.object(os, 'replace', published), self.assertRaises(OSError):
            boot.initialize_machine(self.core)
        self.assertEqual(self.read(), pending)
        identity = self.machine.stat().st_ino
        boot.initialize_machine(self.core)
        self.assertEqual(self.read(), {**pending, 'phase': 'account'})
        self.assertEqual(self.machine.stat().st_ino, identity)

    def test_missing_or_foreign_evidence_does_not_reinitialize_an_old_disk(self):
        boot.initialize_machine(self.core)
        saved = self.record.read_bytes()
        with self.assertRaises(boot.Unverified):
            boot.initialize_machine('b' * 64)
        self.record.unlink()
        with self.assertRaises(boot.Unverified):
            boot.initialize_machine(self.core)
        self.record.write_bytes(saved)
        self.record.chmod(0o600)
        self.machine.unlink()
        self.machine.touch(0o444)
        with self.assertRaises(boot.Unverified):
            boot.initialize_machine(self.core)
        self.assertEqual(self.machine.read_bytes(), b'')
        self.assertEqual(self.record.read_bytes(), saved)

    def test_another_writer_or_a_replaced_record_cannot_advance(self):
        boot.initialize_machine(self.core)
        with boot.writer(self.core):
            with self.assertRaises(BlockingIOError):
                boot.initialize_machine(self.core)
        prior = self.record.read_bytes()
        self.record.chmod(0o644)
        with self.assertRaises(boot.Unverified):
            boot.initialize_machine(self.core)
        self.record.chmod(0o600)
        os.link(self.record, self.root / 'other')
        with self.assertRaises(boot.Unverified):
            boot.initialize_machine(self.core)
        self.assertEqual(self.record.read_bytes(), prior)

    def test_file_and_directory_sync_failures_do_not_authorize_preparation(self):
        with patch.object(os, 'fsync', side_effect=OSError('no space')), self.assertRaises(OSError):
            boot.initialize_machine(self.core)
        self.assertFalse(self.record.exists())
        self.assertFalse((self.root / 'first-boot.json.tmp').exists())
        self.assertEqual(self.machine.read_bytes(), b'')
        with patch.object(boot, '_sync_dir', side_effect=OSError('unconfirmed rename')), self.assertRaises(OSError):
            boot.initialize_machine(self.core)
        intent = self.read()
        self.assertEqual(intent['phase'], 'machine')
        self.assertEqual(self.machine.read_bytes(), b'')
        boot.initialize_machine(self.core)
        self.assertEqual(self.read(), {**intent, 'phase': 'account'})
        self.assertEqual(self.machine.read_text(), intent['machine_id'] + '\n')

    def test_unknown_machine_temp_and_indirect_machine_identity_stay_untouched(self):
        stale = self.root / 'machine-id.tmp'
        stale.write_text('original')
        with self.assertRaises(FileExistsError):
            boot.initialize_machine(self.core)
        self.assertEqual(stale.read_text(), 'original')
        self.assertEqual(self.machine.read_bytes(), b'')
        saved = self.record.read_bytes()
        self.machine.unlink()
        self.machine.symlink_to(stale)
        with self.assertRaises(OSError):
            boot.initialize_machine(self.core)
        self.assertEqual(stale.read_text(), 'original')
        self.assertEqual(self.record.read_bytes(), saved)

    def test_invalid_or_inconsistent_first_boot_record_stays_untouched(self):
        boot.initialize_machine(self.core)
        first = self.read()
        for changes in ({'version': True}, {'phase': 'complete'}, {'home_inode': 1}, {'account_tag': 'bad'},
                        {'unknown': True}, {'machine_id': '0'*32}, {'uid': 0}):
            with self.subTest(changes=changes):
                raw = boot.encode({**first, **changes})
                self.record.write_bytes(raw)
                with self.assertRaises(boot.Unverified):
                    boot.initialize_machine(self.core)
                self.assertEqual(self.record.read_bytes(), raw)

    def test_old_or_uncertain_installation_is_never_taken_over(self):
        self.fresh.side_effect = boot.Unverified()
        with self.assertRaises(boot.Unverified):
            boot.initialize_machine(self.core)
        self.assertFalse(self.record.exists())
        self.assertEqual(self.machine.read_bytes(), b'')

    def test_a_stale_temporary_is_preserved_and_a_replaced_directory_is_rejected(self):
        temp = self.root / 'first-boot.json.tmp'
        temp.write_text('old')
        with self.assertRaises(boot.Unverified):
            boot.initialize_machine(self.core)
        self.assertEqual(temp.read_text(), 'old')
        temp.unlink()
        with boot.writer(self.core) as journal:
            moved = self.root.with_suffix('.original')
            self.root.rename(moved)
            try:
                self.root.mkdir()
                with self.assertRaises(boot.Unverified):
                    journal.start()
                self.assertFalse(self.record.exists())
            finally:
                self.root.rmdir()
                moved.rename(self.root)


if __name__ == '__main__':
    unittest.main()
