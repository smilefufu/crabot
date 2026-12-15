"""One root-private installation intent on the Mac VM's original Linux disk."""

from contextlib import contextmanager
import fcntl
import json
import os
from pathlib import Path
import re
import secrets
import stat

import macos_user_guest_account as account

_ROOT = 0
STORE = Path('/var/lib/crabot-mac-guest')
MACHINE = Path('/etc/machine-id')
PHASES = ('machine', 'account', 'install', 'platform', 'complete')
LIMIT = 4096


class Unverified(Exception):
    pass


def require(condition):
    if not condition:
        raise Unverified()


def _require_protected_parents(directory):
    for path in (directory, *directory.parents):
        info = path.lstat()
        require(stat.S_ISDIR(info.st_mode) and info.st_uid == _ROOT and not info.st_mode & 0o022)


def present(path):
    try:
        os.lstat(path)
        return True
    except FileNotFoundError:
        return False


def _require_unused_template():
    account.require_vacant()
    for name in ('/etc/crabot', '/var/lib/crabot-user-sandbox', '/var/lib/crabot-execution',
                 '/var/lib/crabot-execution-install.json', '/opt/crabot-user-sandbox', '/var/lib/dbus/machine-id'):
        require(not present(name))


def _sync_dir(path):
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def read_original(path, limit, *, private=False):
    _require_protected_parents(path.parent)
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    try:
        info = os.fstat(fd)
        require(stat.S_ISREG(info.st_mode) and info.st_uid == _ROOT and info.st_nlink == 1
                and not info.st_mode & 0o7022 and info.st_size <= limit)
        if private:
            require(stat.S_IMODE(info.st_mode) == 0o600)
        data = os.read(fd, limit + 1)
        current = path.lstat()
        require(len(data) == info.st_size and os.path.samestat(info, current) and current.st_ctime_ns == info.st_ctime_ns)
        return data
    finally:
        os.close(fd)


def _publish(path, content, mode, check):
    temp = path.with_name(path.name + '.tmp')
    check()
    fd = os.open(temp, os.O_WRONLY | os.O_NOFOLLOW | os.O_CREAT | os.O_EXCL, 0o600)
    try:
        os.fchmod(fd, mode)
        require(os.write(fd, content) == len(content))
        os.fsync(fd)
        check()
        require(os.path.samestat(os.fstat(fd), temp.lstat()))
        os.replace(temp, path)
        _sync_dir(path.parent)
    except BaseException:
        # Only our still-open, unpublished file can be removed on a known error.
        if present(temp) and os.path.samestat(os.fstat(fd), temp.lstat()):
            temp.unlink()
            _sync_dir(path.parent)
        raise
    finally:
        os.close(fd)


def encode(record):
    return (json.dumps(record, sort_keys=True, separators=(',', ':')) + '\n').encode('ascii')


def require_installation_id(identifier):
    require(isinstance(identifier, str) and re.fullmatch('[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}', identifier)
            and identifier != '00000000-0000-0000-0000-000000000000')


def _validate(record, core_id):
    require(type(record) is dict and set(record) == {
        'version', 'phase', 'core_id', 'machine_id', 'account_tag', 'uid', 'gid', 'user', 'home',
        'home_inode', 'data_inode', 'workspace_inode', 'installation_id',
    })
    require(type(record['version']) is int and record['version'] == 1 and record['core_id'] == core_id
            and record['phase'] in PHASES and record['user'] == account.USER and record['home'] == str(account.HOME)
            and type(record['uid']) is int and record['uid'] == account.UID
            and type(record['gid']) is int and record['gid'] == account.GID)
    for name in ('machine_id', 'account_tag'):
        value = record[name]
        require(isinstance(value, str) and re.fullmatch('[0-9a-f]{32}', value) and value != '0' * 32)
    phase = PHASES.index(record['phase'])
    for name, after in (('home_inode', 'account'), ('data_inode', 'install'), ('workspace_inode', 'install')):
        value = record[name]
        require(type(value) is int and value > 0 if phase > PHASES.index(after) else value is None)
    identifier = record['installation_id']
    if record['phase'] == 'complete':
        require_installation_id(identifier)
    else:
        require(identifier is None)


class FirstBoot:
    def __init__(self, fd, core_id):
        self.fd = fd
        self.core_id = core_id
        self.path = STORE / 'first-boot.json'
        self.record = None
        require(not present(self.path.with_name(self.path.name + '.tmp')))
        if present(self.path):
            raw = read_original(self.path, LIMIT, private=True)
            self.record = json.loads(raw)
            _validate(self.record, core_id)
            require(raw == encode(self.record))
            _sync_dir(STORE)

    def check(self):
        require(os.path.samestat(os.fstat(self.fd), STORE.lstat()))
        if self.record is None:
            require(not present(self.path))
        else:
            require(read_original(self.path, LIMIT, private=True) == encode(self.record))

    def _save(self, record):
        _validate(record, self.core_id)
        _publish(self.path, encode(record), 0o600, self.check)
        self.record = record
        self.check()

    def start(self):
        self.check()
        require(self.record is None and read_original(MACHINE, 64) == b'')
        _require_unused_template()
        self._save(dict(version=1, core_id=self.core_id, phase='machine', machine_id=secrets.token_hex(16),
                        account_tag=secrets.token_hex(16), uid=account.UID, gid=account.GID, user=account.USER,
                        home=str(account.HOME), home_inode=None, data_inode=None, workspace_inode=None, installation_id=None))

    def advance(self, **updates):
        phase = PHASES.index(self.record['phase'])
        self._save({**self.record, **updates, 'phase': PHASES[phase + 1]})

    def require_machine(self):
        self.check()
        require(self.record and read_original(MACHINE, 64) == (self.record['machine_id'] + '\n').encode('ascii'))


@contextmanager
def writer(core_id):
    require(os.getuid() == os.geteuid() == _ROOT and re.fullmatch('[0-9a-f]{64}', core_id))
    _require_protected_parents(STORE)
    fd = os.open(STORE, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        require(stat.S_IMODE(os.fstat(fd).st_mode) == 0o700)
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        journal = FirstBoot(fd, core_id)
        journal.check()
        yield journal
    finally:
        os.close(fd)


def initialize_machine(core_id):
    """The verified early boot runs this before systemd can initialize machine-id."""
    _require_protected_parents(STORE.parent)
    if not present(STORE):
        require(read_original(MACHINE, 64) == b'')
        _require_unused_template()
        STORE.mkdir(mode=0o700)
        _sync_dir(STORE.parent)
    with writer(core_id) as journal:
        if journal.record is None:
            journal.start()
        if journal.record['phase'] == 'machine':
            expected = (journal.record['machine_id'] + '\n').encode('ascii')
            def verify_blank():
                journal.check()
                require(read_original(MACHINE, 64) == b'')
            if read_original(MACHINE, 64) == b'':
                _publish(MACHINE, expected, 0o444, verify_blank)
            journal.require_machine()
            _sync_dir(MACHINE.parent)
            journal.advance()
        journal.require_machine()
