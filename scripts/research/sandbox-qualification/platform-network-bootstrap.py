"""Frozen disposable-VM TAP handoff; untrusted packets enter unprivileged slirp only."""
from pathlib import Path
import hashlib
import array
import ctypes
import fcntl
import struct
import json
import os
import select
import signal
import socket
import subprocess
import sys
import time

ROOT = Path('/var/lib/crabot-qualification')
TARGET = ROOT / 'platform-runtime-20261126h'
PREFIX = 'cqplatform20261126h'
ENV = {'PATH': '/usr/sbin:/usr/bin:/sbin:/bin', 'LANG': 'C'}
DIGEST = '674e84649eeeac9603449c4f2b6e104531341dc2c720c70276029c62ace17a02'


def guard():
    assert os.geteuid() == 0 and Path(__file__).parent == TARGET
    assert (ROOT / '.guest-authorization').read_text() == 'crabot-sandbox-qualification-phase1\n7b3bb9e4d16b48a98c6980471dfea91f\n'


def run(args, timeout=6):
    result = subprocess.run(args, env=ENV, cwd='/', capture_output=True, text=True, timeout=timeout)
    assert len(result.stdout) + len(result.stderr) < 16384
    if result.returncode:
        raise RuntimeError('fixed_command_failed:' + args[0] + ':' + result.stderr[-2048:])
    return result.stdout.strip()


def bootstrap_uplink():
    guard()
    keeper_pid = int(sys.argv[2]); assert keeper_pid > 1
    keeper_path = Path('/proc') / str(keeper_pid)
    assert keeper_path.stat().st_uid == 0
    assert (keeper_path / 'cgroup').read_text().strip() == '0::/' + PREFIX + '.slice/' + PREFIX + '-keeper.service'
    original = (keeper_path / 'stat').read_text().rsplit(')', 1)[1].split()[19]
    namespace = os.open(str(keeper_path / 'ns/net'), os.O_RDONLY | os.O_CLOEXEC)
    namespace_inode = os.fstat(namespace).st_ino
    left, right = socket.socketpair(socket.AF_UNIX, socket.SOCK_SEQPACKET); left.settimeout(5)
    child = os.fork()
    if child == 0:
        try:
            left.close(); os.setns(namespace, os.CLONE_NEWNET)
            tap = os.open('/dev/net/tun', os.O_RDWR | os.O_CLOEXEC)
            fcntl.ioctl(tap, 0x400454ca, struct.pack('16sH22x', b'tap0', 0x1002))
            run(['/usr/sbin/ip', 'link', 'set', 'lo', 'up'])
            run(['/usr/sbin/ip', 'addr', 'add', '10.0.2.100/24', 'dev', 'tap0'])
            run(['/usr/sbin/ip', 'link', 'set', 'tap0', 'mtu', '1500', 'up'])
            run(['/usr/sbin/ip', 'route', 'add', 'default', 'via', '10.0.2.2', 'dev', 'tap0'])
            right.sendmsg([b't'], [(socket.SOL_SOCKET, socket.SCM_RIGHTS, array.array('i', [tap]))])
            os._exit(0)
        except Exception:
            os._exit(1)
    right.close()
    data, control, flags, _ = left.recvmsg(1, socket.CMSG_SPACE(array.array('i').itemsize))
    assert data == b't' and flags == 0 and len(control) == 1 and control[0][:2] == (socket.SOL_SOCKET, socket.SCM_RIGHTS)
    descriptors = array.array('i'); descriptors.frombytes(control[0][2]); assert len(descriptors) == 1
    tap = descriptors[0]; assert os.waitpid(child, 0) == (child, 0)
    assert (keeper_path / 'stat').read_text().rsplit(')', 1)[1].split()[19] == original
    assert os.stat(keeper_path / 'ns/net').st_ino == namespace_inode
    left.close(); os.close(namespace)
    binary = os.open(TARGET / 'slirp4netns', os.O_RDONLY | os.O_NOFOLLOW)
    os.set_inheritable(tap, True)
    libc = ctypes.CDLL(None, use_errno=True)
    maximum = int(Path('/proc/sys/kernel/cap_last_cap').read_text()); assert 0 < maximum < 128
    for capability in range(maximum + 1): assert libc.prctl(24, capability, 0, 0, 0) == 0
    assert libc.prctl(47, 4, 0, 0, 0) == 0
    assert libc.prctl(8, 0, 0, 0, 0) == 0
    assert libc.prctl(38, 1, 0, 0, 0) == 0
    os.setgroups([]); os.setgid(62003); os.setuid(62003)
    assert os.getuid() == os.geteuid() == 62003
    os.execve(binary, ['slirp4netns', '--netns-type=tapfd', '--disable-host-loopback', '--enable-seccomp', str(tap)], ENV)


if __name__ == '__main__':
    bootstrap_uplink()
