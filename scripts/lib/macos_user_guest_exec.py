"""Enter the original private VM control budget before executing its fixed ordinary Node service."""
import os
import re
import socket
import stat
import struct
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
ROOT_GROUP = "/crabot.slice/crabot-execution.slice/crabot-execution-infrastructure.slice/crabot-execution.service"
NODE = str(ROOT / ".product-runtime/node/bin/node")
SERVICE = str(ROOT / "crabot-core/dist/macos-user-guest-work-service.js")


def _require(condition):
    if not condition:
        raise ValueError("Original private guest service unavailable")


def subject_ids(args):
    _require(len(args) == 2 and all(re.fullmatch(r"[1-9][0-9]{0,9}", item) for item in args))
    uid, gid = map(int, args)
    _require(max(uid, gid) < 0xffffffff)
    return uid, gid


def _status():
    with open("/proc/self/status", encoding="ascii") as source:
        text = source.read(16385)
    _require(len(text) <= 16384)
    return dict(line.split(":\t", 1) for line in text.splitlines() if ":\t" in line)


def _group(pid):
    with open(f"/proc/{pid}/cgroup", encoding="ascii") as source:
        text = source.read(1025)
    _require(len(text) <= 1024 and text.startswith("0::/") and text.count("\n") == 1)
    return text[3:-1]


def _require_launch():
    _require(sys.platform == "linux" and os.getresuid() == os.getresgid() == (0, 0, 0))
    parent = os.getppid()
    with socket.socket(fileno=os.dup(3)) as root:
        peer = struct.unpack("3i", root.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, struct.calcsize("3i")))
        _require(root.getsockopt(socket.SOL_SOCKET, socket.SO_DOMAIN) == socket.AF_UNIX
                 and peer == (parent, 0, 0) and parent > 1)
    _require(os.readlink(f"/proc/{parent}/exe") == NODE and _group(parent) == _group("self") == ROOT_GROUP
             and _status().get("NoNewPrivs") == "1" and os.getppid() == parent)


def _join_original_leaf(group):
    name = "/sys/fs/cgroup" + group + "/cgroup.procs"
    try:
        pinned = os.fstat(4)
        linked = os.stat(name, follow_symlinks=False)
        _require(os.readlink("/proc/self/fd/4") == name and os.path.realpath(name) == name
                 and stat.S_ISREG(pinned.st_mode) and pinned.st_uid == 0 and not pinned.st_mode & 0o022
                 and (pinned.st_dev, pinned.st_ino) == (linked.st_dev, linked.st_ino))
        _require(os.write(4, b"0") == 1 and _group("self") == group)
    finally:
        os.close(4)


def _require_ordinary(uid, gid, group):
    status = _status()
    _require(os.getresuid() == (uid,) * 3 and os.getresgid() == (gid,) * 3 and not os.getgroups()
             and status.get("Uid", "").split() == [str(uid)] * 4 and status.get("Gid", "").split() == [str(gid)] * 4
             and status.get("NoNewPrivs") == "1" and _group("self") == group
             and all(re.fullmatch(r"0+", status.get(key, "")) for key in ("CapInh", "CapPrm", "CapEff", "CapAmb")))


def start(args):
    uid, gid = subject_ids(args)
    base = f"crabot-execution-u{uid}"
    group = f"/crabot.slice/crabot-execution.slice/{base}.slice/{base}-control.slice/guest-work"
    _require_launch()
    _join_original_leaf(group)
    os.setgroups([])
    os.setresgid(gid, gid, gid)
    os.setresuid(uid, uid, uid)
    _require_ordinary(uid, gid, group)
    os.execve(NODE, [NODE, SERVICE], {"PATH": "/usr/bin:/bin", "LANG": "C", "NODE_CHANNEL_FD": "3",
                                     "NODE_CHANNEL_SERIALIZATION_MODE": "json"})


if __name__ == "__main__":
    try:
        start(sys.argv[1:])
    except (OSError, ValueError):
        sys.exit("The private guest could not verify the fixed program, original parent or charged cgroup.")
