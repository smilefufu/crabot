"""Fixed TAP handoff. Untrusted network packets enter only the unprivileged slirp process."""
from pathlib import Path
import array
import ctypes
import fcntl
import os
import socket
import stat
import struct
import subprocess
import sys

ROOT = Path(__file__).resolve().parent.parent
STATE = Path('/var/lib/crabot-execution')
ENV = {'PATH': '/usr/sbin:/usr/bin:/sbin:/bin', 'LANG': 'C'}


def original(pid, started):
    path = Path('/proc') / str(pid)
    boot = Path('/proc/sys/kernel/random/boot_id').read_text()
    birth = boot + ':' + (path / 'stat').read_text().rsplit(')', 1)[1].split()[19]
    if path.stat().st_uid != 0 or birth != started:
        raise RuntimeError('anchor changed')
    return path


def restrict_mounts(libc):
    # Trusted native/Node bootstrap needs the real manager and fixed unit files.
    # Hide them only before the packet-handling process loses all privileges.
    if libc.unshare(0x00020000) != 0 or libc.mount(None, b'/', None, 0x4000 | 0x40000, None) != 0:
        raise RuntimeError('private mount namespace unavailable')
    for name, target in [('uplink-etc', b'/etc'), ('uplink-run', b'/run')]:
        fd = os.open(STATE / name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            info = os.fstat(fd)
            if not stat.S_ISDIR(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o022:
                raise RuntimeError('unprotected uplink mount source')
            source = os.fsencode('/proc/self/fd/' + str(fd))
            if libc.mount(source, target, None, 0x1000, None) != 0 or libc.mount(None, target, None, 0x1000 | 0x20 | 1, None) != 0:
                raise RuntimeError('readonly uplink mount unavailable')
        finally:
            os.close(fd)


def main():
    if sys.platform != 'linux' or os.getuid() != 0 or os.geteuid() != 0 or len(sys.argv) != 5:
        raise RuntimeError('unverified invocation')
    if any(not s.isdecimal() for s in [sys.argv[1], sys.argv[3], sys.argv[4]]):
        raise RuntimeError('invalid identity')
    pid, uid, gid = int(sys.argv[1]), int(sys.argv[3]), int(sys.argv[4])
    if not 1 < pid <= 2147483647 or not 0 < uid <= 0xfffffffe or not 0 < gid <= 0xfffffffe:
        raise RuntimeError('invalid identity')
    anchor = original(pid, sys.argv[2])
    namespace = os.open(anchor / 'ns/net', os.O_RDONLY | os.O_CLOEXEC)
    inode = os.fstat(namespace).st_ino
    left, right = socket.socketpair(socket.AF_UNIX, socket.SOCK_SEQPACKET)
    left.settimeout(5)
    child = os.fork()
    if child == 0:
        try:
            left.close()
            os.setns(namespace, os.CLONE_NEWNET)
            tap = os.open('/dev/net/tun', os.O_RDWR | os.O_CLOEXEC)
            fcntl.ioctl(tap, 0x400454ca, struct.pack('16sH22x', b'tap0', 0x1002))
            for args in [['link', 'set', 'lo', 'up'], ['addr', 'add', '10.0.2.100/24', 'dev', 'tap0'],
                         ['link', 'set', 'tap0', 'mtu', '1500', 'up'], ['route', 'add', 'default', 'via', '10.0.2.2', 'dev', 'tap0']]:
                subprocess.run(['/usr/sbin/ip', *args], env=ENV, cwd='/', stdin=subprocess.DEVNULL,
                               stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=True, timeout=5)
            right.sendmsg([b't'], [(socket.SOL_SOCKET, socket.SCM_RIGHTS, array.array('i', [tap]))])
            os._exit(0)
        except Exception:
            os._exit(1)
    right.close()
    data, control, flags, _ = left.recvmsg(1, socket.CMSG_SPACE(array.array('i').itemsize))
    if data != b't' or flags != 0 or len(control) != 1 or control[0][:2] != (socket.SOL_SOCKET, socket.SCM_RIGHTS):
        raise RuntimeError('TAP unavailable')
    descriptors = array.array('i')
    descriptors.frombytes(control[0][2])
    if len(descriptors) != 1 or os.waitpid(child, 0) != (child, 0):
        raise RuntimeError('TAP producer unsettled')
    tap = descriptors[0]
    original(pid, sys.argv[2])
    if os.stat(anchor / 'ns/net').st_ino != inode:
        raise RuntimeError('anchor changed')
    left.close()
    os.close(namespace)
    binary = os.open(ROOT / '.execution-runtime/bin/slirp4netns', os.O_RDONLY | os.O_NOFOLLOW)
    os.set_inheritable(tap, True)
    libc = ctypes.CDLL(None, use_errno=True)
    restrict_mounts(libc)
    maximum = int(Path('/proc/sys/kernel/cap_last_cap').read_text())
    if not 0 < maximum < 128:
        raise RuntimeError('capability bound unknown')
    for capability in range(maximum + 1):
        if libc.prctl(24, capability, 0, 0, 0) != 0:
            raise RuntimeError('capability drop failed')
    for call, value in [(47, 4), (8, 0), (38, 1)]:
        if libc.prctl(call, value, 0, 0, 0) != 0:
            raise RuntimeError('privilege drop failed')
    os.setgroups([])
    os.setgid(gid)
    os.setuid(uid)
    if os.getuid() != uid or os.geteuid() != uid:
        raise RuntimeError('identity drop failed')
    os.execve(binary, ['slirp4netns', '--netns-type=tapfd', '--disable-host-loopback', '--enable-seccomp', str(tap)], ENV)


if __name__ == '__main__':
    try:
        main()
    except Exception:
        sys.stderr.write('[crabot-execution] uplink_start_failed；请检查原网络 anchor、TUN/TAP、固定 slirp4netns 及专用非 root 账号；未知准备不自动重发。\n')
        sys.exit(1)
