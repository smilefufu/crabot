"""Local Linux account step of the verified Mac guest's first-boot operation."""
import grp
import os
import pwd
import re
import stat
import subprocess
import sys

USER = 'crabotwork'
UID = GID = 31001
HOME = '/home/crabotwork'
_SHELL = '/usr/sbin/nologin'
_USERADD = '/usr/sbin/useradd'


def _require(condition):
    if not condition:
        raise ValueError('Original guest work account could not be verified')


def _protected(name, directory):
    s = os.lstat(name)
    _require(s.st_uid == 0 and not s.st_mode & 0o022
             and (stat.S_ISDIR(s.st_mode) if directory else
                  stat.S_ISREG(s.st_mode) and s.st_nlink == 1 and s.st_mode & 0o111))


def _local():
    _require(sys.platform == 'linux' and os.getuid() == os.geteuid() == 0)
    for name in ('/', '/etc', '/home', '/usr', '/usr/sbin'):
        _protected(name, True)
    _protected(_SHELL, False)


def _rows(name, width):
    path = '/etc/' + name
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except FileNotFoundError:
        if name in ('subuid', 'subgid'):
            return []
        raise
    with os.fdopen(fd, 'rb') as source:
        before = os.fstat(fd)
        _require(stat.S_ISREG(before.st_mode) and before.st_nlink == 1 and before.st_uid == 0
                 and not before.st_mode & (0o037 if name in ('shadow', 'gshadow') else 0o022)
                 and before.st_size <= 1024 * 1024)
        data = source.read(before.st_size + 1)
        after = os.lstat(path)
        _require(len(data) == before.st_size and (before.st_dev, before.st_ino, before.st_ctime_ns)
                 == (after.st_dev, after.st_ino, after.st_ctime_ns))
    rows = [line.split(':') for line in data.decode('utf-8').splitlines() if line and not line.startswith('#')]
    _require(all(len(row) == width for row in rows))
    return rows


def _lookup(method, key):
    try:
        return method(key)
    except KeyError:
        return None


def _home_stat():
    try:
        return os.lstat(HOME)
    except FileNotFoundError:
        return None


def _check(tag):
    # Name and numeric lookups also cover identities supplied by Linux NSS.
    users = [_lookup(pwd.getpwnam, USER), _lookup(pwd.getpwuid, UID)]
    groups = [_lookup(grp.getgrnam, USER), _lookup(grp.getgrgid, GID)]
    user_entries = [p for p in pwd.getpwall() if p.pw_name == USER or p.pw_uid == UID or p.pw_gid == GID or p.pw_dir == HOME]
    group_entries = [g for g in grp.getgrall() if g.gr_name == USER or g.gr_gid == GID or USER in g.gr_mem]
    passwd = [r for r in _rows('passwd', 7) if r[0] == USER or int(r[2]) == UID or int(r[3]) == GID or r[5] == HOME]
    group = [r for r in _rows('group', 4) if r[0] == USER or int(r[2]) == GID or USER in r[3].split(',')]
    shadow = [r for r in _rows('shadow', 9) if r[0] == USER]
    gshadow = [r for r in _rows('gshadow', 4) if r[0] == USER or USER in r[2].split(',') or USER in r[3].split(',')]
    for name in ('subuid', 'subgid'):
        for owner, start, count in _rows(name, 3):
            _require(owner != USER and not (owner.isdecimal() and int(owner) == UID)
                     and not int(start) <= UID < int(start) + int(count))
    home = _home_stat()
    if tag is None:
        _require(not any((*users, *groups, user_entries, group_entries, passwd, group, shadow, gshadow, home)))
        return

    _require(len(passwd) == len(group) == len(shadow) == len(gshadow) == 1)
    _require(len(user_entries) == len(group_entries) == 1)
    p = passwd[0]
    _require(p[:4] == [USER, 'x', str(UID), str(GID)] and p[5:] == [HOME, _SHELL])
    _require(group[0] == [USER, 'x', str(GID), ''] and gshadow[0][0] == USER
             and gshadow[0][1] in ('!', '*', '!!') and gshadow[0][2:] == ['', ''])
    # The lock is written by useradd in the root-protected shadow entry itself.
    # An account holder's mutable display name cannot establish this origin.
    _require(shadow[0][1] == '!crabot-' + tag)
    _require(all(p and (p.pw_name, p.pw_passwd, p.pw_uid, p.pw_gid, p.pw_dir, p.pw_shell)
                 == (USER, 'x', UID, GID, HOME, _SHELL) for p in (*users, *user_entries)))
    _require(all(g and (g.gr_name, g.gr_gid, g.gr_mem) == (USER, GID, []) for g in (*groups, *group_entries))
             and set(os.getgrouplist(USER, GID)) == {GID})
    _require(home and home.st_mode == stat.S_IFDIR | 0o700 and home.st_uid == UID and home.st_gid == GID)


def require_vacant() -> None:
    """Check the fixed identities before the original writer persists creation intent."""
    _local()
    _check(None)


def ensure_account(tag: str, create: bool) -> None:
    """Verify the existing account, or create it under the caller's persisted intent."""
    _local()
    _require(type(create) is bool and isinstance(tag, str) and re.fullmatch('[0-9a-f]{32}', tag))
    if create and _lookup(pwd.getpwnam, USER) is None:
        _check(None)
        _protected(_USERADD, False)
        args = [_USERADD, '--uid', str(UID), '--user-group', '-K', 'GID_MIN=' + str(GID), '-K', 'GID_MAX=' + str(GID),
                '--home-dir', HOME, '--create-home', '-K', 'HOME_MODE=0700', '--shell', _SHELL,
                '-K', 'SUB_UID_COUNT=0', '-K', 'SUB_GID_COUNT=0', '--password', '!crabot-' + tag, USER]
        try:
            subprocess.run(args, cwd='/', env={'PATH': '/usr/sbin:/usr/bin:/sbin:/bin', 'LC_ALL': 'C'},
                           stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=30, check=True)
        except (OSError, subprocess.SubprocessError):
            # The utility may have committed part of its operation. A later original
            # invocation must recheck the actual records. Never report its argv.
            raise ValueError('Guest work account creation outcome could not be verified') from None
    _check(tag)
