"""Closed guest handoff regressions. Use true process FDs without exposing the host."""
import array
import os
import socket
import sys
import unittest
from pathlib import Path
from unittest import mock

library = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(library))
import macos_user_guest_handoff as handoff


class Packet:
    def __init__(self, item=b"F", rights=(), flags=0, extra=False):
        self.item = item
        self.rights = list(rights)
        self.flags = flags
        self.extra = extra
        self.closed = False

    def recvmsg(self, *unused):
        fields = bytes(array.array("i", self.rights))
        messages = [(socket.SOL_SOCKET, socket.SCM_RIGHTS, fields)]
        if self.extra:
            messages.append((socket.SOL_SOCKET, 0, b""))
        return self.item, messages, self.flags, None

    def __enter__(self): return self
    def __exit__(self, *unused): self.closed = True
    def settimeout(self, timeout): self.timeout = timeout


class HandoffTests(unittest.TestCase):
    def setUp(self):
        self.first, self.second = socket.socketpair()
        self.addCleanup(self.first.close)
        self.addCleanup(self.second.close)
        self.claims = 0
        self.checks = 0

    def check(self, *unused):
        self.checks += 1
        return True

    def claim(self):
        self.claims += 1
        if self.claims != 1:
            raise ValueError("prior accepted connection")

    def invoke(self, transport, endpoint=True, check=None):
        with (mock.patch.object(handoff, "_fixed_peer", check or self.check),
              mock.patch.object(handoff, "_host_endpoint", return_value=endpoint),
              mock.patch.object(handoff, "_claim_current_boot", self.claim),
              mock.patch.object(socket, "MSG_CMSG_CLOEXEC", 0x40000000, create=True)):
            return handoff.receive_activated_host(transport, lambda *_: True)

    def dead(self, fd):
        with self.assertRaises(OSError): os.fstat(fd)

    def test_wrong_payload_extra_fds_control_and_truncation_close_all_rights(self):
        for byte, count, flags, extra in [(b"X",1,0,False),(b"F",2,0,False),(b"F",1,socket.MSG_CTRUNC,False),
                (b"",1,socket.MSG_TRUNC,False),(b"F",1,0,True)]:
            with self.subTest(byte=byte,count=count,flags=flags,extra=extra):
                duplicated=[os.dup(self.first.fileno()) for _ in range(count)]
                packet=Packet(byte,duplicated,flags,extra)
                with self.assertRaises((OSError, ValueError)): self.invoke(packet)
                for fd in duplicated: self.dead(fd)
                self.assertTrue(packet.closed)
                self.assertEqual(self.claims,0)

    def test_valid_kernel_socket_stays_owned_until_close_and_boot_claim_blocks_a_second_transfer(self):
        first=os.dup(self.first.fileno())
        original=self.invoke(Packet(rights=[first]))
        self.assertEqual(os.fstat(original.fileno()).st_ino,os.fstat(self.first.fileno()).st_ino)
        second=os.dup(self.first.fileno())
        with self.assertRaises(ValueError): self.invoke(Packet(rights=[second]))
        self.dead(second)
        original.close()
        self.dead(first)

    def test_ordinary_local_socket_and_regular_file_are_rejected_without_a_claim_or_leak(self):
        for fd in [os.dup(self.first.fileno()), os.open(os.devnull,os.O_RDONLY)]:
            with self.assertRaises((OSError, ValueError)): self.invoke(Packet(rights=[fd]),endpoint=False)
            self.dead(fd)
        self.assertEqual(self.claims,0)

    def test_peer_change_after_receive_closes_fd_and_post_claim_failure_retains_occupancy(self):
        for when,claims in [(2,0),(3,1)]:
            self.checks=self.claims=0
            def check(*unused):
                self.checks+=1
                if self.checks==when: raise ValueError("original changed")
                return True
            fd=os.dup(self.first.fileno())
            with self.assertRaises(ValueError): self.invoke(Packet(rights=[fd]),check=check)
            self.dead(fd)
            self.assertEqual(self.claims,claims)

    def test_sender_owns_and_closes_accepted_socket_on_rejected_receiver(self):
        original,other=socket.socketpair()
        with other, mock.patch.object(handoff,"_fixed_peer",side_effect=ValueError("not original")):
            packet=Packet()
            with self.assertRaises(ValueError): handoff.transfer_activated_host(original,packet,lambda *_: True)
            self.assertEqual(original.fileno(),-1)
            self.assertTrue(packet.closed)

if __name__ == "__main__": unittest.main()
