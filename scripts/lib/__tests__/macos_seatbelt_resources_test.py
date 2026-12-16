"""Only a kernel-confirmed parent and birth can add a work member."""
import ctypes
import errno
import os
from pathlib import Path
import sys
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from macos_seatbelt_resources import OriginalWorkResources, ResourceUnverified, kernel_process, pressure_permits_work


class Kernel:
    def __init__(self):
        self.rows, self.measured = {}, []

    def identify(self, pid):
        return self.rows.get(pid)

    def children(self, pid):
        return tuple(k for k,v in self.rows.items() if v["parent"] == pid)

    def usage(self, pid):
        self.measured.append(pid)
        return (4096 * pid, 10 * pid)


class ResourceTest(unittest.TestCase):
    def setUp(self):
        self.k = Kernel()
        def row(pid, parent, born):
            return dict(pid=pid, parent=parent, uid=os.getuid(), started=born)
        self.k.rows = {3: row(3, 2, "101:1"), 4: row(4, 3, "101:2"), 5: row(5, 4, "101:3"),
                       6: row(6, 2, "101:4"), 7: row(7, 2, "100:1")}
        self.observer = OriginalWorkResources(self.k, self.k.rows[3], self.k.rows[4])

    def test_observed_members_include_the_original_controller_and_real_descendants(self):
        self.assertEqual(self.observer.sample_known(), (3, 4096 * 12, 10 * 12))
        self.assertEqual(set(self.k.measured), {3,4,5})
        self.k.rows[5] = dict(self.k.rows[5], parent=1)
        del self.k.rows[4]
        self.assertEqual(self.observer.sample_known(), (2, 4096 * 8, 10 * 8))
        del self.k.rows[5]
        self.assertEqual(self.observer.sample_known().processes, 1)
        self.assertNotIn(6, self.k.measured)

    def test_unseen_parentless_or_reused_pids_are_not_claimed(self):
        self.observer.sample_known()
        self.k.rows[5] = dict(self.k.rows[5], parent=1, started="103:10")
        self.k.rows[9] = dict(self.k.rows[5], pid=9, started="104:1")
        self.k.measured.clear()
        self.assertEqual(self.observer.sample_known().processes, 2)
        self.assertEqual(set(self.k.measured), {3,4})

    def test_wrong_parent_during_discovery_cannot_be_charged(self):
        self.k.children = lambda pid: [6] if pid == 4 else []
        with self.assertRaises(ResourceUnverified):
            self.observer.sample_known()
        self.assertNotIn(6, self.k.measured)

    def test_reuse_during_observation_and_replaced_controller_remain_unknown(self):
        first = self.k.usage
        def reused(pid):
            usage = first(pid)
            if pid == 5:
                self.k.rows[pid] = dict(self.k.rows[pid], started="105:20", parent=1)
            return usage
        self.k.usage = reused
        with self.assertRaises(ResourceUnverified):
            self.observer.sample_known()
        self.k.rows[3] = dict(self.k.rows[3], started="106:1")
        with self.assertRaises(ResourceUnverified):
            self.observer.sample_known()

    def test_only_normal_kernel_pressure_permits_new_work(self):
        for level, expected in [(1,True), (2,False), (4,False), (0,False), (3,False)]:
            with patch("macos_seatbelt_resources.kernel_integer", return_value=level):
                self.assertEqual(pressure_permits_work(), expected)
        with patch("macos_seatbelt_resources.kernel_integer", side_effect=ResourceUnverified()):
            self.assertFalse(pressure_permits_work())

    def test_only_a_missing_process_is_an_exit_observation(self):
        with patch("macos_seatbelt_resources.libproc") as lib:
            def missing(value):
                def read(*_):
                    ctypes.set_errno(value)
                    return 0
                return read
            lib.return_value.proc_pidinfo.side_effect = missing(errno.ESRCH)
            self.assertIsNone(kernel_process(7))
            for value in (errno.ENOENT, errno.EACCES):
                lib.return_value.proc_pidinfo.side_effect = missing(value)
                with self.assertRaises(ResourceUnverified):
                    kernel_process(7)

    def test_confirmation_is_never_inferred_from_the_observed_total(self):
        usage = self.observer.sample_known()
        self.assertTrue(usage.exceeds(3, 4096*12-1))
        self.assertTrue(usage.exceeds(2, 4096*12))
        self.assertFalse(usage.exceeds(3, 4096*12))
        # A work may have forked and reparented between samples. There is no whole-tree or exit claim.
        self.assertEqual(usage._fields, ("processes", "physical_bytes", "cpu_time"))


if __name__ == "__main__":
    unittest.main()
