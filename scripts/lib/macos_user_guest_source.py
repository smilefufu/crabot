"""Verify the guest Core from the trusted initrd without executing disk programs."""
import hashlib
import json
import os
import re
import stat
import sys
from os import fstat, lstat
from pathlib import Path
from platform import machine

CORE = Path("/opt/crabot-mac-guest/core")
PIN = Path("/run/crabot-mac-guest/init/core-release.sha256")
_NODE = ".product-runtime/node/bin/node"
_JSON_LIMIT = 64 * 1024 * 1024


def _require(condition):
    if not condition:
        raise ValueError("Guest Core source verification failed")


def _directory(path, required_mode=0):
    info = lstat(path)
    _require(stat.S_ISDIR(info.st_mode) and info.st_uid == 0 and not info.st_mode & 0o7022)
    _require(info.st_mode & required_mode == required_mode)


def _identity(info):
    return (info.st_dev, info.st_ino, info.st_mode, info.st_uid, info.st_nlink,
            info.st_size, info.st_mtime_ns, info.st_ctime_ns)


def _read(path, *, limit=None, entry=None, public=True):
    """Read bounded metadata or stream a payload hash through the checked descriptor."""
    info = lstat(path)
    mode = info.st_mode
    _require(stat.S_ISREG(mode) and info.st_uid == 0 and not mode & 0o7022)
    _require(not public or (mode & 0o004 and (not mode & 0o111 or mode & 0o001)))
    if entry is None:
        _require(info.st_nlink == 1)
    else:
        _require(set(entry) == {"type", "size", "sha256", "mode"} and entry["type"] == "file")
        _require(type(entry["size"]) is int and entry["size"] == info.st_size)
        _require(type(entry["mode"]) is int and entry["mode"] == stat.S_IMODE(mode))
    _require(limit is None or info.st_size <= limit)
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC)
    with os.fdopen(fd, "rb") as stream:
        original = _identity(info)
        _require(_identity(fstat(fd)) == original)
        if limit is None:
            data = None
            _require(hashlib.file_digest(stream, "sha256").hexdigest() == entry["sha256"])
        else:
            data = stream.read(info.st_size + 1)
            _require(len(data) == info.st_size)
            _require(entry is None or hashlib.sha256(data).hexdigest() == entry["sha256"])
        _require(_identity(fstat(fd)) == original and _identity(lstat(path)) == original)
    return data


def _verify_tree(files, version, arch):
    for name in ("package.json", "product-runtime.json", "cli.mjs", _NODE):
        _require(files[name]["type"] == "file")
    _require(files[_NODE]["mode"] & 0o001)
    pending = [CORE]
    while pending:
        folder = pending.pop()
        _directory(folder, 0o005)
        for path in folder.iterdir():
            name = path.relative_to(CORE).as_posix()
            if name in ("core-release.json", "core-files.json"):
                continue
            _require(name != "desktop-host.json")
            mode = lstat(path).st_mode
            if stat.S_ISDIR(mode):
                pending.append(path)
                continue
            entry = files.pop(name)
            _require(isinstance(entry, dict))
            if stat.S_ISLNK(mode):
                target = os.readlink(path)
                _require(lstat(path).st_uid == 0 and entry == {"type": "link", "target": target})
                _require(not os.path.isabs(target))
                # Check each hop, including '..' that leaves and later re-enters the tree.
                resolved = path.parent
                for part in Path(target).parts:
                    resolved = (resolved / part).resolve(strict=True)
                    _require(resolved.is_relative_to(CORE))
                path.stat()  # The kernel must also resolve the unmodified target, including a trailing slash.
            elif name in ("package.json", "product-runtime.json"):
                manifest = json.loads(_read(path, limit=_JSON_LIMIT, entry=entry).decode("utf-8"))
                _require(manifest["version"] == version)
                if name == "product-runtime.json":
                    _require(manifest["platform"] == "linux" and manifest["arch"] == arch
                             and manifest["executables"]["node"] == _NODE)
            else:
                _read(path, entry=entry)
    _require(not files)


def verify_source() -> str:
    """Return the authenticated inventory hash or fail before guest installation."""
    try:
        arch = {"aarch64": "arm64", "x86_64": "x64"}[machine()]
        _require(sys.platform == "linux")
        for path, required_mode in ((PIN, 0), (CORE, 0o001)):
            for parent in reversed(path.parents):
                _directory(parent, required_mode)
        _directory(CORE, 0o005)
        pin = _read(PIN, limit=65, public=False)
        raw = _read(CORE / "core-release.json", limit=65_536)
        _require(pin == hashlib.sha256(raw).hexdigest().encode("ascii") + b"\n")
        release = json.loads(raw.decode("utf-8"))
        _require(type(release["schema_version"]) is int and release["schema_version"] == 1)
        _require(release["source_dirty"] is False and release["platform"] == "linux" and release["arch"] == arch)
        _require(re.fullmatch(r"\d+\.\d+\.\d+(?:-[\w.-]+)?", release["version"], re.ASCII))
        _require(re.fullmatch(r"[a-f0-9]{40}", release["commit"]))
        inventory = _read(CORE / "core-files.json", limit=_JSON_LIMIT)
        digest = hashlib.sha256(inventory).hexdigest()
        _require(digest == release["inventory_sha256"])
        index = json.loads(inventory.decode("utf-8"))
        del inventory
        _require(set(index) == {"schema_version", "files"} and type(index["schema_version"]) is int
                 and index["schema_version"] == 1 and isinstance(index["files"], dict))
        _verify_tree(index["files"], release["version"], arch)
        return digest
    except (OSError, ValueError, KeyError, TypeError, RuntimeError):
        raise ValueError("Guest Core source verification failed") from None
