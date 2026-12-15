"""Resume only the verified private guest's own first installation."""

from contextlib import nullcontext
import hashlib
import json
from pathlib import Path
import stat
import subprocess

import macos_user_guest_account as account
from macos_user_guest_first_boot import present, read_original, require, require_installation_id, writer

CORE = Path('/opt/crabot-mac-guest/core')
NODE = CORE / '.product-runtime/node/bin/node'
PROFILE = CORE / 'execution-profile.json'
REGISTRATION = Path('/var/lib/crabot-user-sandbox') / str(account.UID) / 'installation.json'
PLATFORM = Path('/var/lib/crabot-execution-install.json')
ENV = {'PATH': '/usr/sbin:/usr/bin:/sbin:/bin', 'LANG': 'C.UTF-8'}


def _data():
    return Path(account.HOME) / '.crabot/data'


def _ordinary(core_id, create):
    entry = CORE / 'scripts/lib/macos-user-guest-installation.mjs'
    result = subprocess.run([NODE, entry, 'install' if create else 'verify'],
                            user=account.UID, group=account.GID, extra_groups=(), cwd=account.HOME,
                            env={**ENV, 'HOME': account.HOME}, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                            stderr=subprocess.DEVNULL, timeout=600, check=True)
    require(len(result.stdout) <= 256)
    result = json.loads(result.stdout)
    require(result == {'core_id': core_id, 'prepared': True} and result['prepared'] is True)


def _prepare_platform(core_id):
    request = json.dumps({'uid': account.UID, 'data_dir': str(_data())}).encode()
    result = subprocess.run([CORE / 'bin/crabot', '_execution-user-prepare'], input=request, cwd='/',
                            env=ENV, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=800, check=True)
    require(0 < len(result.stdout) <= 8192)
    answer = json.loads(result.stdout.splitlines()[-1])
    identifier = answer['installation_id']
    require_installation_id(identifier)
    require(answer == dict(installation_id=identifier, core_id=core_id, uid=account.UID, prepared=True))
    require(answer['prepared'] is True and type(answer['uid']) is int)
    return identifier


def _verify_platform(core_id):
    platform = read_original(PLATFORM, 32768, private=True)
    profile = hashlib.sha256(read_original(PROFILE, 32768)).hexdigest()
    result = subprocess.run([NODE, CORE / 'scripts/lib/macos-user-guest-platform.mjs'], input=platform, cwd='/',
                            env=ENV, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=10, check=True)
    require(result.stdout == f'{core_id} {profile}\n'.encode('ascii'))
    require(read_original(PLATFORM, 32768, private=True) == platform)


def _registration(record):
    data = json.loads(read_original(REGISTRATION, 16384, private=True))
    identifier = data['installation_id']
    require_installation_id(identifier)
    expected = dict(version=1, installation_id=identifier, machine_id=record['machine_id'], core_id=record['core_id'],
                    account=dict(uid=account.UID, gid=account.GID, user=account.USER, home=account.HOME),
                    data_dir=str(_data()), source_scope='user')
    require(data == expected and type(data['version']) is int
            and all(type(data['account'][key]) is int for key in ('uid', 'gid')))
    return identifier


def _directory(path):
    info = path.lstat()
    require(stat.S_ISDIR(info.st_mode) and info.st_uid == account.UID and info.st_gid == account.GID
            and not info.st_mode & 0o7022 and path.resolve(strict=True) == path)
    return info.st_ino


def _check_directories(record):
    data = _data()
    require(_directory(Path(account.HOME)) == record['home_inode']
            and _directory(data) == record['data_inode']
            and _directory(data / 'workspaces/default') == record['workspace_inode'])


def prepare_original(core_id, describe_step=nullcontext):
    with writer(core_id) as job:
        job.require_machine()
        record = job.record
        creating = record['phase'] == 'account'
        require(record['phase'] != 'machine')
        if creating or record['phase'] == 'install':
            require(not present(REGISTRATION) and not present(PLATFORM))
        account.ensure_account(record['account_tag'], creating)
        home = _directory(Path(account.HOME))
        if creating:
            job.advance(home_inode=home)
        require(home == job.record['home_inode'])
        job.require_machine()
        installing = job.record['phase'] == 'install'
        if not installing:
            _check_directories(job.record)
        with describe_step('普通安装未通过。请检查原安装包是否完整、默认工作区能否正常访问。'):
            _ordinary(core_id, installing)
        job.require_machine()
        if installing:
            job.advance(data_inode=_directory(_data()), workspace_inode=_directory(_data() / 'workspaces/default'))
        record = job.record
        _check_directories(record)
        account.ensure_account(record['account_tag'], False)
        original = _registration(record) if present(REGISTRATION) else None
        if record['phase'] == 'platform':
            # Only the fixed Linux owner may resume its protected registration and platform journal.
            require(original or not present(PLATFORM))
            with describe_step('平台准备未通过。请检查虚拟机的保护组件是否齐全、分配的资源是否足够。'):
                identifier = _prepare_platform(core_id)
            require(not original or identifier == original)
        else:
            require(record['phase'] == 'complete')
            identifier = record['installation_id']
        job.require_machine()
        _check_directories(record)
        with describe_step('平台核验未通过。请核对原安装登记与同一发行的保护准备记录。'):
            require(_registration(record) == identifier)
            _verify_platform(core_id)
        job.require_machine()
        if record['phase'] == 'platform':
            job.advance(installation_id=identifier)
