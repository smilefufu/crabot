"""The Root launch accepts only the original charged cgroup and registered ordinary identity."""
import os
import sys
import unittest
from unittest import mock
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import macos_user_guest_exec as guest


class ChargedGuestExecTests(unittest.TestCase):
    def test_ids_are_canonical_nonroot_linux_ids(self):
        self.assertEqual(guest.subject_ids(["65131", "65132"]), (65131, 65132))
        for args in ([], ["65131"], ["65131", "0"], ["00", "1"], ["01", "1"], ["-1", "1"],
                     ["1", "4294967295"], ["1", "2", "/usr/bin/false"], ["1", "２"]):
            with self.subTest(args=args), self.assertRaises(ValueError):
                guest.subject_ids(args)

    def test_gate_before_exec_joins_original_leaf_before_dropping_all_identities(self):
        events = []
        expected = "/crabot.slice/crabot-execution.slice/crabot-execution-u65131.slice/crabot-execution-u65131-control.slice/guest-work"
        with (mock.patch.object(guest, "_require_launch", side_effect=lambda *a: events.append(("initial", *a))),
              mock.patch.object(guest, "_join_original_leaf", side_effect=lambda *a: events.append(("join", *a))),
              mock.patch.object(os, "setgroups", side_effect=lambda *a: events.append(("groups", *a))),
              mock.patch.object(os, "setresgid", create=True, side_effect=lambda *a: events.append(("gid", *a))),
              mock.patch.object(os, "setresuid", create=True, side_effect=lambda *a: events.append(("uid", *a))),
              mock.patch.object(guest, "_require_ordinary", side_effect=lambda *a: events.append(("ordinary", *a))),
              mock.patch.object(os, "execve", side_effect=lambda *a: events.append(("exec", *a)))):
            guest.start(["65131", "65132"])
        self.assertEqual([e[0] for e in events], ["initial","join","groups","gid","uid","ordinary","exec"])
        self.assertEqual(events[1], ("join", expected))
        self.assertEqual(events[2:5], [("groups", []), ("gid",65132,65132,65132), ("uid",65131,65131,65131)])
        self.assertEqual(events[5], ("ordinary",65131,65132,expected))
        node, args, env = events[6][1:]
        self.assertTrue(node.endswith("/.product-runtime/node/bin/node"))
        self.assertEqual(args, [node, str(guest.ROOT / "crabot-core/dist/macos-user-guest-work-service.js")])
        self.assertEqual(env, {"PATH":"/usr/bin:/bin","LANG":"C","NODE_CHANNEL_FD":"3","NODE_CHANNEL_SERIALIZATION_MODE":"json"})

    def test_failed_attachment_or_identity_never_starts_node(self):
        with (mock.patch.object(guest, "_require_launch"),
              mock.patch.object(guest, "_join_original_leaf", side_effect=ValueError("changed")),
              mock.patch.object(os, "setgroups") as drop, mock.patch.object(os, "execve") as execute):
            with self.assertRaises(ValueError):
                guest.start(["65131", "65132"])
            drop.assert_not_called()
            execute.assert_not_called()


if __name__ == "__main__":
    unittest.main()
