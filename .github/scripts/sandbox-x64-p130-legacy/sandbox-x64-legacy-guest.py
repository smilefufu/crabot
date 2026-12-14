#!/usr/bin/python3
"""Disposable native KVM only. Real published preview -> protected system conversion."""
import concurrent.futures
import errno
import functools
import hashlib
import json
import os
import pty
import pwd
import re
import secrets
import select
import stat
import subprocess
import time
import traceback
from pathlib import Path

HERE = Path('/var/lib/crabot-x64-qualification')
STATE = Path('/var/lib/crabot-execution')
LAB = HERE / 'lab'
OLD = Path('/opt/crabot')
NEW = OLD / '.managed'
PUBLIC = Path('/usr/local/bin/crabot')
TARGET = NEW / 'bin/crabot'
JOBS = Path('/etc/crabot/system/jobs')
ACCOUNTS = {'cqp100-a': 62178, 'cqp100-b': 62179}
A, B = ACCOUNTS
TAG = 'v2026.12.4.1'
ASSET = 'crabot-' + TAG + '-linux-x64.tar.gz'
OLD_SHA = '83ab7af5d1fc3a69d1d015c4503b53df988fbb03086d4b64aad4454c1882bfe9'
OLD_SIZE = 394850412
OLD_INSTALLER = 'b3c589a892ab4e7e6c289a4b1d719a00699e8cbec24d9e7f21717e674d6f9315'
SOURCE = '6c2cea5028000d4f2ed288dadd1219d4516b230f'
SEAL = '93f4478ccc9e841f25f98bbd8aa6f5a3e7c98467826f499e9026704dad701948'
NEW_SHA = '9bded24eb533df7f292841ebd141d718e22848d6fefc6b823d49fae03e011b89'
ENV = {'PATH': '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
       'HOME': '/root', 'LANG': 'C.UTF-8', 'DEBIAN_FRONTEND': 'noninteractive'}
YES = '确认转换并维护重启原运行实例？[y/N] '.encode()
NO_DATA_WORK = ('snapshot_dispatched', 'snapshot', 'migration_dispatched', 'migrated', 'registration_dispatched', 'registered',
                'configure_dispatched', 'configured', 'provision_dispatched', 'provisioned', 'start_dispatched', 'started')
STEP = 'preflight'

def require(condition, label):
    if not condition:
        raise ValueError(label)

def read(file):
    return json.loads(Path(file).read_bytes())

def digest(file):
    with Path(file).open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()

def machine():
    return Path('/etc/machine-id').read_text().strip()

def boot():
    return Path('/proc/sys/kernel/random/boot_id').read_text().strip()

def emit(tag, fields):
    with open('/dev/ttyS0', 'w') as serial:
        serial.write(tag + ' ' + json.dumps(fields, sort_keys=True) + '\n')
        serial.flush()

def save(name, values):
    with (HERE / (name + '.json')).open('x') as f:
        json.dump(values, f, indent=2)
        f.flush()
        os.fsync(f.fileno())
    fd = os.open(HERE, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)
    emit('CRABOT_X64_PHASE', {'name': name, 'success': True, 'facts': values})

def run(*args, timeout=30):
    return subprocess.check_output(list(map(str, args)), env=ENV, cwd='/', stderr=subprocess.PIPE,
                                   text=True, timeout=timeout).strip()

def command(args, logfile, timeout=180):
    with (HERE / logfile).open('xb') as log:
        return subprocess.run(list(map(str, args)), env=ENV, cwd='/', stdin=subprocess.DEVNULL,
                              stdout=log, stderr=subprocess.STDOUT, timeout=timeout).returncode

def wait(check, label, seconds=90):
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        if value := check():
            return value
        time.sleep(.4)
    raise TimeoutError(label)

def guard(case):
    require(os.getuid() == os.geteuid() == 0 and os.uname().machine == 'x86_64', 'native x86_64 root required')
    require(os.cpu_count() == 4 and os.uname().nodename == 'crabot-x64-current', 'expected KVM fixture configuration')
    require(run('/usr/bin/systemd-detect-virt', '--vm') in ('kvm', 'qemu'), 'disposable KVM required')
    require(Path('/proc/1/comm').read_text().strip() == 'systemd' and
            Path('/sys/module/apparmor/parameters/enabled').read_text().strip() == 'Y' and
            Path('/sys/fs/cgroup/cgroup.controllers').is_file(), 'kernel preflight')
    require(HERE.resolve(strict=True) == HERE and HERE.stat().st_uid == 0, 'qualification directory authority')
    require((case['source'], case['seal'], case['sha256']) == (SOURCE, SEAL, NEW_SHA), 'candidate identity')
    vdc = Path('/dev/vdc')
    require(stat.S_ISBLK(vdc.stat().st_mode) and Path('/sys/class/block/vdc/ro').read_text().strip() == '1',
            'readonly candidate block device')
    require(digest(HERE / 'legacy-install.sh') == OLD_INSTALLER, 'old published installer digest')
    require(digest(HERE / 'business-library.py') == case['business_library_sha256'], 'business library digest')

def prepare(case):
    require(not any(p.exists() or p.is_symlink() for p in (OLD, PUBLIC, STATE, Path('/etc/crabot'))), 'fresh isolated OS')
    require(all(name not in {p.pw_name for p in pwd.getpwall()} and uid not in {p.pw_uid for p in pwd.getpwall()}
                and not Path('/home', name).exists() for name, uid in ACCOUNTS.items()), 'lab identities already exist')
    run('/usr/bin/apt-get', 'update', '-qq', timeout=240)
    run('/usr/bin/apt-get', 'install', '-y', '--no-install-recommends', 'apparmor', 'iproute2', 'iptables',
        'logrotate', 'ca-certificates', 'curl', 'sudo', 'git', 'python3', timeout=240)
    count = case['bytes']
    require(int(Path('/sys/class/block/vdc/size').read_text()) * 512 == count + (-count) % 512, 'sealed length')
    whole = hashlib.sha256()
    with open('/dev/vdc', 'rb', buffering=0) as stream:
        remaining = count
        while remaining:
            block = stream.read(min(remaining, 8 * 1024**2))
            require(bool(block), 'short candidate')
            whole.update(block)
            remaining -= len(block)
        require(stream.read(513) == bytes((-count) % 512), 'unexpected candidate padding')
    require(whole.hexdigest() == NEW_SHA, 'candidate digest')
    candidate = HERE / 'candidate'
    candidate.mkdir(mode=0o700)
    run('/usr/bin/tar', '--extract', '--gzip', '--no-same-owner', '--file=/dev/vdc',
        '--directory=' + str(candidate), timeout=360)
    meta = read(candidate / 'core-release.json')
    require(meta['commit'] == SOURCE and meta['inventory_sha256'] == SEAL and meta['arch'] == 'x64'
            and meta['source_dirty'] is False, 'new core manifest')
    # The historical installer requires real system tools. Copy only the two pinned executables.
    runtime = read(candidate / 'product-runtime.json')['executables']
    versions = {}
    for tool in ('node', 'uv'):
        source = (candidate / runtime[tool]).resolve(strict=True)
        target = Path('/usr/local/bin', tool)
        require(source.is_relative_to(candidate / '.product-runtime') and source.is_file() and
                not target.exists() and not target.is_symlink(), 'preexisting or unverified fixture tool')
        run('/usr/bin/install', '-m', '0755', source, target)
        versions[tool] = run('/usr/bin/sudo', '-n', '-u', 'nobody', '--', tool, '--version')
    require(versions['node'].startswith('v22.') and versions['uv'].startswith('uv 0.13.0'), 'old runtime prerequisites')
    run('/usr/local/bin/uv', '--no-config', '--show-settings', 'python', 'list', '--only-downloads', '--output-format', 'json')
    LAB.mkdir(mode=0o700)
    save('fixed-inputs', {'legacy_archive_sha256': OLD_SHA, 'candidate_sha256': NEW_SHA, 'source': SOURCE,
                         'seal': SEAL, 'system_tools_for_legacy': versions})
    return candidate

def old_install():
    # Capture the original installer's own downloaded file descriptor before its normal cleanup.
    temp = HERE / 'old-tmp'
    temp.mkdir(mode=0o700)
    env = dict(ENV, TMPDIR=str(temp))
    with (HERE / 'published-install.log').open('xb') as log:
        proc = subprocess.Popen(['/usr/bin/bash', str(HERE / 'legacy-install.sh'), '--system', '--version=' + TAG],
                                env=env, cwd='/', stdin=subprocess.DEVNULL, stdout=log, stderr=subprocess.STDOUT,
                                umask=0o022)
        source = None
        try:
            until = time.monotonic() + 840
            while time.monotonic() < until and proc.poll() is None:
                if source is None:
                    for file in temp.glob('crabot-install.*/' + ASSET):
                        source = file.open('rb')
                        break
                time.sleep(.2)
            require(proc.poll() == 0, 'historical installer failed; private published-install.log')
            require(source is not None and os.fstat(source.fileno()).st_size == OLD_SIZE and
                    hashlib.file_digest(source, 'sha256').hexdigest() == OLD_SHA, 'legacy installer actually consumed unexpected archive')
        finally:
            if proc.poll() is None:
                proc.kill()
                proc.wait()
            if source is not None:
                source.close()
    require((OLD / 'VERSION').read_text().strip() == TAG and PUBLIC.resolve() == OLD / 'cli.mjs'
            and not (OLD / 'core-release.json').exists(), 'real public legacy installation')
    require(digest(OLD / 'cli.mjs') == '5f52740d46b974ed3f32129e307d5762cd8d642dacb4e368b7a938cab61ebb19', 'old CLI identity')
    save('published-legacy-installed', {'tag': TAG, 'actual_download_bytes': OLD_SIZE, 'actual_download_sha256': OLD_SHA,
                                       'normal_public_command': True, 'external_worker_exercised': False})

def owner(name, *args):
    require(name in ACCOUNTS and pwd.getpwnam(name).pw_uid == ACCOUNTS[name], 'original fixture owner')
    # Historical init creates its own manifest and directories with the caller's umask.
    # Apply the private mask after sudo/PAM establishes the original employee, before any file is created.
    return ['/usr/bin/sudo', '-n', '-H', '-u', name, '--', '/bin/sh', '-c',
            'umask 077; exec "$@"', 'original-fixture-owner', *map(str,args)]

# Only the original employee reads this qualified file. The parent receives fixed labels.
OWNER_SNAPSHOT_READER = r"""
import json, os, re, stat, sys
from pathlib import Path
file,release=map(Path,sys.argv[1:3])
out={'log':'unavailable'}
try:
    if file.resolve()!=file:raise ValueError()
    fd=os.open(file,os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK)
    with os.fdopen(fd,'rb') as stream:
        s=os.fstat(fd)
        if not stat.S_ISREG(s.st_mode) or s.st_uid!=os.getuid() or s.st_nlink!=1 or stat.S_IMODE(s.st_mode)!=0o600:raise ValueError()
        stream.seek(max(0,s.st_size-65536))
        tail=stream.read(65536).decode(errors='replace')
        a,b=os.fstat(fd),file.lstat()
        if not all(getattr(s,k)==getattr(a,k)==getattr(b,k) for k in ('st_dev','st_ino','st_size','st_mtime_ns','st_ctime_ns')):raise ValueError()
    out={'log':'qualified'}
    clues={'old_module_receipts':'仍有未收口模块记录','backup_requires_stop':'必须持有操作锁并确认实例停止',
           'backup_scope':'迁移数据含无法由当前备份覆盖','legacy_python_check':'无法安全检查旧 Python 依赖',
           'legacy_python_rebuild':'旧 Python','candidate_integrity':'核心发行文件不完整或已改变',
           'path_denied':'EACCES','missing_file':'ENOENT','disk_full':'ENOSPC','sqlite_busy':'SQLITE_BUSY'}
    for key,phrase in clues.items():
        if phrase in tail:
            out['cause']=key
            break
    m=re.search(re.escape(str(release/'scripts/lib/system-legacy-data.mjs'))+r':(\d{1,3}):\d+',tail)
    if m and 62<=int(m[1])<=170:out['line']=int(m[1])
except FileNotFoundError:out={'log':'absent'}
except (OSError,ValueError):pass
print(json.dumps(out))
"""

def owner_snapshot_diagnostic(name, job_id):
    off=100 if name==A else 200
    file=Path('/home',name,'.crabot','data-'+str(off),'system-conversion',job_id,'maintenance.log')
    raw=run(*owner(name,'/usr/bin/python3','-I','-B','-c',OWNER_SNAPSHOT_READER,file,NEW/'releases'/SEAL),timeout=8)
    result=json.loads(raw)
    return result if isinstance(result,dict) else {}

def failed_snapshot(job):
    plan,phase=job['plan'],job['progress']
    err=phase.get('error') or {}
    rows=phase.get('results',[])
    if not (phase.get('stage')=='snapshot_dispatched' and phase.get('phase')=='interrupted' and
            plan.get('target',{}).get('id')==SEAL and re.fullmatch(r'[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}',plan.get('id','')) and
            phase.get('id')==plan['id'] and [r.get('uid') for r in rows]==list(ACCOUNTS.values()) and
            [r.get('user') for r in rows]==list(ACCOUNTS) and phase.get('current_uid') in ACCOUNTS.values()):
        return None
    name=next(r['user'] for r in rows if r['uid']==phase['current_uid'])
    messages={'authority':'旧共享转换委托与当前根作业阶段不符','root_lock':'转换动作必须持有当前根作业锁',
              'target_binding':'转换助手与固定目标核心不一致','target_integrity':'转换目标核心已改变',
              'unclassified_helper_error':'旧实例转换结果尚未核验，原数据和保护已保留'}
    cause=next((key for key,prefix in messages.items() if str(err.get('message','')).startswith(prefix)),'other')
    out={'owner':name,'cause':cause,'received':[isinstance(r.get('snapshot'),dict) for r in rows],
         'dispatched':[r.get('snapshot_dispatched') is True for r in rows]}
    try:diag=owner_snapshot_diagnostic(name,plan['id'])
    except (OSError,ValueError,subprocess.SubprocessError):diag={'log':'unavailable'}
    out['log']=diag.get('log')
    if 'line' in diag:out['line']=diag['line']
    if 'cause' in diag:out['owner_cause']=diag['cause']
    return out

class TerminalEnded(RuntimeError):
    def __init__(self, proc, ending):
        super().__init__('official command closed its terminal before confirmation')
        self.ending = ending
        try:
            self.exit = proc.wait(timeout=2)
        except subprocess.TimeoutExpired:
            self.exit = None

def read_terminal(master, size):
    try:
        data = os.read(master, size)
        return data, 'eof' if not data else None
    except OSError as exc:
        if exc.errno != errno.EIO: raise
        return b'', 'pty_eio'

def dialog(proc, master, expected, seconds, transcript=None):
    """Match prompts in order with fragmentation; secret inputs never enter serial evidence."""
    until = time.monotonic() + seconds
    size = 0
    pending = b''
    for prompt, reply in expected:
        while prompt not in pending:
            require(time.monotonic() < until, 'official interactive prompt expired')
            if not select.select([master], [], [], .5)[0]:
                if proc.poll() is not None:
                    raise TerminalEnded(proc, 'process_exit')
                continue
            block, ending = read_terminal(master, 16384)
            if ending:
                raise TerminalEnded(proc, ending)
            size += len(block)
            require(size <= 4 * 1024**2, 'unexpected terminal length')
            if transcript is not None:
                transcript.write(block)
            pending = (pending[-max(4096,len(prompt)):] + block)
        pending = pending.split(prompt, 1)[1]
        if reply is not None:
            os.write(master, reply + b'\r')

def start_pty(args):
    master, slave = pty.openpty()
    try:
        proc = subprocess.Popen(list(map(str, args)), cwd='/', env=ENV, stdin=slave, stdout=slave, stderr=slave,
                                close_fds=True, umask=0o022, preexec_fn=functools.partial(os.login_tty, 0))
        return proc, master
    finally:
        os.close(slave)

def finish_pty(proc, master, seconds, transcript=None):
    until = time.monotonic() + seconds
    while time.monotonic() < until:
        exited = proc.poll() is not None
        if select.select([master], [], [], 0 if exited else .25)[0]:
            block, ending = read_terminal(master, 65536)
            if ending: break
            if transcript is not None:
                require(transcript.tell() + len(block) <= 4 * 1024**2, 'unexpected conversion terminal length')
                transcript.write(block)
        elif exited: break
    return proc.wait(timeout=2)

def status_owner(name, off):
    command = owner(name, '/usr/bin/env', 'CRABOT_PORT_OFFSET=' + str(off), PUBLIC, 'status', '--json')
    raw = run(*command)
    return json.loads(raw[raw.index('{'):])

OWNER_FACTS = ('account_identity','directory_owner','directory_write_protected','manifest_owner','manifest_write_protected',
               'manifest_single_regular','manifest_bounded','manifest_binding')
OWNER_EVIDENCE = {}

def original_account_facts(name, off):
    account = pwd.getpwnam(name)
    # Exactly the fixture owner reads its own bounded manifest. Only fixed booleans leave this process.
    script = r'''
import json,os,pathlib,pwd,stat,sys
user,uid,gid,home,offset=sys.argv[1:]
uid,gid,offset=map(int,(uid,gid,offset))
a=pwd.getpwuid(os.getuid())
directory=pathlib.Path(home,'.crabot'); manifest=directory/'instance.json'
parent=directory.lstat(); f=manifest.lstat()
regular=stat.S_ISREG(f.st_mode) and f.st_nlink==1
bounded=regular and f.st_size<=65536
value={}
if bounded:
 fd=os.open(manifest,os.O_RDONLY|os.O_NOFOLLOW)
 try:
  opened=os.fstat(fd)
  if (opened.st_dev,opened.st_ino,opened.st_size,opened.st_ctime_ns)==(f.st_dev,f.st_ino,f.st_size,f.st_ctime_ns):
   value=json.loads(os.read(fd,65537))
 finally: os.close(fd)
print(json.dumps(dict(
 account_identity=os.getuid()==uid and os.getgid()==gid and a.pw_name==user and a.pw_dir==home,
 directory_owner=stat.S_ISDIR(parent.st_mode) and parent.st_uid==uid,
 directory_write_protected=parent.st_mode&0o022==0,
 manifest_owner=f.st_uid==uid,manifest_write_protected=f.st_mode&0o022==0,
 manifest_single_regular=regular,manifest_bounded=bounded,
 manifest_binding=value.get('mode')=='system' and value.get('port_offset')==offset and value.get('crabot_home')=='/opt/crabot')))
'''
    result = json.loads(run(*owner(name, '/usr/bin/python3', '-I', '-B', '-c', script, name, account.pw_uid,
                                   account.pw_gid, account.pw_dir, off)))
    require(set(result)==set(OWNER_FACTS) and all(type(value) is bool for value in result.values()), 'original account evidence')
    return result

def diagnose_original_account(bindings):
    # Use exactly the selected candidate, shared code and original UID. No stop, provision, approval or migration.
    core = NEW / 'releases' / SEAL
    node = core / '.product-runtime/node/bin/node'
    source = (core / 'scripts/lib/legacy-system-release.mjs').as_uri()
    account_mod = (core / 'scripts/lib/legacy-system-account.mjs').as_uri()
    runtime = (core / 'scripts/lib/legacy-system-runtime.mjs').as_uri()
    same = "const {discoverLegacySystemRelease}=await import(process.argv[1]);const release=await discoverLegacySystemRelease({root:'/opt/crabot'});"
    signature = run(node, '--input-type=module', '-e', same + 'console.log(release.code_fingerprint)', source, timeout=16)
    require(re.fullmatch('[0-9a-f]{64}',signature) is not None, 'shared code observation')
    observer = same + """
const [file, runtime, name, uid, gid, home, off, expected]=process.argv.slice(2);
const account={user:name,uid:Number(uid),gid:Number(gid),home},ctx={account,release,port_offset_hint:Number(off)};
let at='shared_fingerprint';
try {
 if(release.code_fingerprint!==expected)throw Error();
 const {readLegacySystemManifest,discoverLegacySystemAccount}=await import(file);
 at='manifest'; readLegacySystemManifest(account);
 at='account'; await discoverLegacySystemAccount(ctx);
 at='runtime'; const observed=await (await import(runtime)).discoverLegacySystemDeployment(ctx);
 console.log(observed.runtime_state==='running'?'observed_running':observed.runtime_state==='stopped'?'observed_stopped':'other_original_state');
} catch(e) { console.log(at); }
"""
    results={}
    for name in ACCOUNTS:
        a = pwd.getpwnam(name)
        try:
            value=run(*owner(name,node,'--input-type=module','-e',observer,source,account_mod,runtime,
                             name,a.pw_uid,a.pw_gid,a.pw_dir,bindings[name]['port_offset'],signature),timeout=16)
            results[name]=value if value in ('shared_fingerprint','manifest','account','runtime','observed_running',
                                             'observed_stopped','other_original_state') else 'unavailable'
        except (OSError,subprocess.SubprocessError,ValueError):
            results[name]='unavailable'
    return results

def original_ready(status):
    modules = status.get('modules')
    if status.get('running') is not True or not isinstance(modules, list): return False
    running = {module.get('module_id', module.get('id')) for module in modules
               if isinstance(module, dict) and module.get('status') == 'running'}
    return {'admin-web', 'crabot-agent', 'memory-default'} <= running

def old_pair():
    bindings = {}
    for name, uid in ACCOUNTS.items():
        run('/usr/sbin/useradd', '--uid', str(uid), '--user-group', '--groups', 'crabot', '--create-home', '--shell', '/bin/bash', name)
        run(*owner(name, PUBLIC, 'init'), timeout=60)
        manifest = read(Path('/home', name, '.crabot/instance.json'))
        off, data = manifest['port_offset'], Path(manifest['data_dir'])
        require(manifest['mode'] == 'system' and manifest['crabot_home'] == str(OLD)
                and data == Path('/home', name, '.crabot', 'data-' + str(off)) and data.stat().st_uid == uid,
                'old owner data binding')
        OWNER_EVIDENCE[name] = original_account_facts(name, off)
        require(all(OWNER_EVIDENCE[name].values()), 'original employee manifest is not eligible')
        login = LAB / name
        login.mkdir(mode=0o700)
        password = secrets.token_urlsafe(30).encode()
        (login / 'fresh-fixture-password').write_bytes(password+b'\n')
        args = owner(name, '/usr/bin/env', 'CRABOT_PORT_OFFSET=' + str(off), PUBLIC)
        proc, master = start_pty([*args, 'start'])
        try:
            dialog(proc, master, [(b'Set admin password: ', password), (b'Confirm password: ', password),
                                  (b'Password saved.', None)], 150)
            wait(lambda: original_ready(status_owner(name, off)), 'original admin, agent and memory startup', 180)
            run(*args, 'stop', timeout=75)
            require(finish_pty(proc, master, 35) == 0, 'old foreground did not retire normally')
        finally:
            os.close(master)
        require(status_owner(name, off)['running'] is False, 'old original stop')
        bindings[name] = {'uid': uid, 'data_dir': str(data), 'port_offset': off}
    require(len({v['port_offset'] for v in bindings.values()}) == 2, 'distinct legacy ports')
    run(*owner(A, '/usr/bin/env', 'CRABOT_PORT_OFFSET=' + str(bindings[A]['port_offset']), PUBLIC, 'start', '-d'), timeout=150)
    wait(lambda: original_ready(status_owner(A, bindings[A]['port_offset'])), 'old A original modules', 180)
    require(status_owner(B, bindings[B]['port_offset'])['running'] is False, 'old B remained stopped')
    for name, binding in bindings.items():
        OWNER_EVIDENCE[name] = original_account_facts(name, binding['port_offset'])
        require(all(OWNER_EVIDENCE[name].values()), 'original employee manifest changed before conversion')
    save('old-registered-pair', {'owner_checks': OWNER_EVIDENCE, 'bindings': bindings, 'running': [A], 'stopped': [B], 'external_worker_exercised': False})
    return bindings

def conversion_plan(job, bindings):
    plan = job['plan']
    require(re.fullmatch(r'[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}', plan['id']) is not None,
            'unexpected job ID')
    require(plan['kind'] == 'conversion' and plan['source']['version'] == TAG and
            plan['source']['installRoot'] == str(OLD) and plan['target']['id'] == SEAL and
            plan['install_root'] == str(NEW), 'incorrect conversion source or selected target')
    require(len(plan['instances']) == len(ACCOUNTS) and
            {x['entry']['user'] for x in plan['instances']} == set(ACCOUNTS), 'original conversion members')
    for item in plan['instances']:
        entry, observation = item['entry'], item['observation']
        name = entry['user']
        require(all(entry[key] == val and observation[key] == val for key, val in bindings[name].items())
                and entry['enabled'] and entry['autostart'] is False, 'converted owner or directory changed')
        require(observation['runtime_state'] == ('running' if name == A else 'stopped'), 'incorrect original selection')
        if name == A:
            mm, controller = observation['mm'], observation['controller']
            require(mm['pid'] != controller['pid'] and mm['parent'] == controller['pid']
                    and mm['owner'] == controller['owner'] == str(ACCOUNTS[A])
                    and observation['data_binding'] == 'observed_running', 'old IPC process identity')
    return plan

def refused(job, bindings, identity, current_boot):
    plan = conversion_plan(job, bindings)
    p = job['progress']
    require(job['phase'] == p['phase'] == 'interrupted' and p['id'] == plan['id'] and p['exit_code'] == 1
            and p['error']['code'] == 'CRABOT_SYSTEM_LEGACY_REBOOT_REQUIRED', 'missing same-boot refusal')
    require(p['legacy_exit_machine_id'] == identity and p['legacy_exit_boot_id'] == current_boot and
            p.get('source_fence_id') and p.get('target_platform') is None, 'missing source/boot fence')
    by_name = {r['user']:r for r in p['results']}
    require(set(by_name) == set(ACCOUNTS) and by_name[A]['originally_running'] and by_name[A]['stop_dispatched']
            and by_name[A]['resume_required'] and by_name[A]['stopped'] and by_name[B]['stopped']
            and not by_name[B]['originally_running'] and not by_name[B].get('stop_dispatched'), 'unknown old stop')
    require(not any(row.get(key) for row in by_name.values() for key in NO_DATA_WORK), 'data work before new boot')
    return {'job_id': plan['id'], 'plan_digest': hashlib.sha256(json.dumps(plan, sort_keys=True).encode()).hexdigest(),
            'source_fence_id': p['source_fence_id'], 'code': p['error']['code']}

def completed(job, before, bindings, identity, new_boot):
    plan = conversion_plan(job, bindings)
    p = job['progress']
    require(before['machine_id'] == identity and before['boot_id'] != new_boot
            and p['legacy_exit_machine_id'] == identity and p['legacy_exit_boot_id'] == before['boot_id'],
            'same machine and different real boot required')
    require(plan['id'] == before['job_id'] == p['id'] and
            hashlib.sha256(json.dumps(plan, sort_keys=True).encode()).hexdigest() == before['plan_digest']
            and p['source_fence_id'] == before['source_fence_id'], 'prior plan or fence replaced')
    require(job['phase'] == p['phase'] == 'completed' and p['exit_code'] == 0 and p['target_platform'] == 'ready',
            'target protection or completion missing')
    require(job['recovery']['mode'] == p['recovery_mode'] == 'continue'
            and job['recovery']['previous_attempt_id'] == before['same_boot_attempt']
            and job['recovery']['id'] != before['same_boot_attempt'] and job['boot_id'] == new_boot,
            'new-boot coordinator did not continue the same original job')
    results = {r['user']:r for r in p['results']}
    require(set(results) == set(ACCOUNTS) and all(r.get('snapshot') and r.get('migrated') and r.get('registered')
            and r.get('provisioned') for r in results.values()), 'original accounts not fully converted')
    require(results[A].get('started') and results[A]['state'] == 'healthy' and not results[B].get('start_dispatched')
            and results[B]['state'] in ('kept_stopped', 'observed_stopped'), 'original selection not preserved')
    return {'original_job_completed': True, 'running': [A], 'stopped': [B], 'original_bindings': bindings}

def first(case):
    global STEP
    STEP = 'prepare_qualified_candidate'
    candidate = prepare(case)
    STEP = 'install_exact_published_old_release'
    old_install()
    STEP = 'old_instances_and_local_passwords'
    bindings = old_pair()
    STEP = 'official_conversion_installer_prompt'
    proc, master = start_pty(['/usr/bin/bash', candidate / 'install.sh', '--system', '--install-dir=' + str(OLD)])
    try:
        # The administrator transcript contains the conversion command only, never the employees' password dialogs.
        with (HERE / 'administrator-conversion.log').open('xb') as transcript:
            dialog(proc, master, [(YES, b'y')], 420, transcript)
            STEP = 'official_conversion_after_confirmation'
            result = finish_pty(proc, master, 420, transcript)
    finally:
        os.close(master)
    require(result != 0, 'old conversion unexpectedly completed on original boot')
    maintenance = read(JOBS.parent / 'maintenance.json')
    require(maintenance['operation'] == 'conversion' and maintenance['phase'] == 'interrupted', 'initial maintenance state')
    key = maintenance['id']
    require(re.fullmatch(r'[0-9a-f-]{36}', key) is not None, 'invalid original job ID')
    path = JOBS / (key + '.json')
    evidence = refused(read(path), bindings, machine(), boot())
    require(evidence['job_id'] == key, 'original job and maintenance mismatch')
    require(TARGET.exists() and (NEW / 'current-core').read_text().strip() == SEAL, 'prepared management command')
    STEP = 'explicit_original_boot_continue_denied'
    require(command([TARGET, 'system', 'recover', key, '--continue', '--yes'], 'same-boot-continue.log', 210) != 0,
            'same-boot continue unexpectedly accepted')
    retry = read(path)
    require(retry['recovery']['mode'] == retry['progress']['recovery_mode'] == 'continue'
            and retry['recovery']['previous_attempt_id'] is None and retry['boot_id'] == boot()
            and re.fullmatch(r'[0-9a-f-]{36}', retry['recovery']['id']), 'same-boot recovery never reached its coordinator')
    require(refused(retry, bindings, machine(), boot()) == evidence and PUBLIC.resolve() != TARGET.resolve(),
            'refusal must retain original plan and command selection')
    save('before-reboot', {**evidence, 'boot_id': boot(), 'machine_id': machine(), 'bindings': bindings,
                           'same_boot_attempt': retry['recovery']['id'], 'original_old_stops_verified': True, 'same_boot_no_data_changes': True})

def converted_business(case, before):
    # Reuse the original two-account Git MCP, cgroup and independent trace/delivery validator.
    source = (HERE / 'business-library.py').read_bytes()
    require(hashlib.sha256(source).hexdigest() == case['business_library_sha256'], 'business script changed')
    settings = dict(globals())
    exec(compile(source, 'business-library.py', 'exec'), settings)
    core = NEW / 'releases' / SEAL
    settings.update(INSTALL=NEW, RELEASE=core, RELEASE_ID=SEAL, SOURCE=SOURCE, LAB=LAB, CASE={**case, 'machine_id': machine()},
                    CLI=str(TARGET), TAG='x64-old-conversion', DOCKER=[str(core/'.execution-runtime/bin/docker'),
                    '--host', 'unix:///run/crabot-execution-engine/engine.sock'])
    def originals():
        records = {r['user']: r for r in settings['registry']()}
        require(set(records) == set(ACCOUNTS) and all(
            r['enabled'] and r['autostart'] is False and
            all(r[key] == value for key, value in before['bindings'][name].items())
            for name, r in records.items()), 'converted registry changed')
        return records
    settings['registered_pair'] = originals
    originals()
    (LAB/'new-platform-ready').touch(mode=0o600, exist_ok=False)
    settings['guard']()
    wait(lambda: settings['operational_instances'](settings['status'](), {A}), 'A recovered, B stopped', 120)
    save('converted-selection', {'running': [A], 'stopped': [B], 'imported_autostart_values': [False, False]})
    result = settings['batch']('start', 'start-imported-test-users')
    require(result['exit_code'] == 0 and result['phase'] == 'completed', 'admin batch on original UIDs')
    wait(lambda: settings['operational_instances'](settings['status'](), set(ACCOUNTS)), 'both imported instances ready', 160)
    pair = []
    try:
        for name in ACCOUNTS:
            fixture = settings['CataloguedFixture'](name)
            pair.append(fixture)
            fixture.configure(True)
            def protected():
                try:
                    return fixture.api('GET','/execution-protection/status')['state'] == 'ready'
                except RuntimeError as error:
                    if 'HTTP 503' not in str(error): raise
                    return False
            wait(protected, 'protected converted account')
        first_work, one = settings['git_round'](pair, 1)
        save('converted-real-git', one)
        next_work, two = settings['git_round'](pair, 2)
        settings['verify_reused_slots'](first_work, next_work)
        save('converted-work-reuse', {**two, 'same_slot_new_lease': True})
    finally:
        for fixture in pair:
            fixture.close()
    result = settings['batch']('stop', 'stop-imported-test-users')
    require(result['exit_code'] == 0 and result['phase'] == 'completed', 'admin stop')
    settings['wait_returned']()
    records = settings['rows']()
    require({v['uid'] for k,v in records if k == 'core' and v['phase'] == 'idle'} == set(ACCOUNTS.values()) and
            not any(k == 'pool_lease' for k,v in records), 'final protected resource return')

def second(case):
    global STEP
    before = read(HERE/'before-reboot.json')
    STEP = 'new_boot_original_job_continue'
    require(machine() == before['machine_id'] and boot() != before['boot_id'], 'expected actual reboot on original machine')
    key = before['job_id']
    jobfile = JOBS / (key + '.json')
    require(refused(read(jobfile), before['bindings'], machine(), before['boot_id'])['job_id'] == key,
            'original conversion state changed while off')
    rc = command([TARGET, 'system', 'recover', key, '--continue', '--yes'], 'new-boot-continue.log', 720)
    require(rc == 0, 'official new-boot continue failed')
    job = read(jobfile)
    result = completed(job, before, before['bindings'], machine(), boot())
    require(PUBLIC.resolve() == TARGET.resolve(), 'shared command not switched to prepared installation')
    install = read('/var/lib/crabot-execution-install.json')
    require(install['phase'] == 'prepared' and install['binding']['core_id'] == SEAL and
            install['binding']['boot_id'] == boot() and all(s['status'] == 'completed' for s in install['steps']),
            'protected platform on current boot')
    save('original-conversion-resumed', {**result, 'job_id': key, 'original_boot': before['boot_id'], 'new_boot': boot(),
         'machine_id': machine(), 'plan_digest': hashlib.sha256(json.dumps(job['plan'], sort_keys=True).encode()).hexdigest(),
         'source_fence_id': job['progress']['source_fence_id'], 'same_boot_attempt': job['recovery']['previous_attempt_id'],
         'new_boot_attempt': job['recovery']['id']})
    STEP = 'two_imported_owners_real_git_and_reuse'
    converted_business(case, before)
    save('complete', {'source': SOURCE, 'seal': SEAL, 'old_tag': TAG, 'same_machine_new_boot': True,
                      'dual_instance_git_rounds': 2, 'independent_terminal_deliveries': 4, 'final_original_leases_returned': True,
                      'model_is_local_fixture': True, 'real_managed_old_external_worker': 'not_exercised'})

def main():
    case = read(HERE / 'input.json')
    guard(case)  # A host or unexpected environment must never reach the power action below.
    os.umask(0o077)
    reboot = False
    try:
        wait(lambda: run('/usr/bin/systemctl', 'show', '--property=SystemState', '--value', timeout=8)
             in ('running', 'degraded'), 'OS boot before administrator conversion', 180)
        if (HERE / 'before-reboot.json').exists():
            second(case)
        else:
            first(case)
            reboot = True
    except BaseException as exc:
        summary = {'step': STEP, 'type': type(exc).__name__,
                   'frames': [{'function':f.name,'line':f.lineno} for f in traceback.extract_tb(exc.__traceback__)[-8:]]}
        if type(exc) in (ValueError, TimeoutError) and len(str(exc)) <= 110:
            summary['condition'] = str(exc)
        path = JOBS.parent / 'maintenance.json'
        if path.is_file():
            try:
                maint = read(path)
                if re.fullmatch(r'[0-9a-f-]{36}', maint.get('id', '')):
                    job = read(JOBS / (maint['id'] + '.json'))
                    phase = job['progress'] or {}
                    if STEP=='new_boot_original_job_continue' and (snap:=failed_snapshot(job)):
                        summary['snapshot_diagnostic']=snap
                    for public, value in [('job_phase', phase.get('phase')), ('job_stage', phase.get('stage')),
                                          ('code', (phase.get('error') or {}).get('code'))]:
                        if isinstance(value,str) and re.fullmatch(r'[A-Za-z0-9_]{1,90}',value):
                            summary[public] = value
            except (OSError, KeyError, TypeError, ValueError, subprocess.SubprocessError):
                pass
        if STEP in ('official_conversion_installer_prompt','official_conversion_after_confirmation'):
            summary['installed_candidate_selected'] = (NEW / 'current-core').is_file() and (NEW / 'current-core').read_text().strip() == SEAL
            summary['maintenance_record_present'] = path.is_file()
        if OWNER_EVIDENCE:
            summary['owner_checks'] = OWNER_EVIDENCE
        if isinstance(exc, TerminalEnded):
            summary['terminal_ending'] = exc.ending
            if exc.exit is not None: summary['exit'] = exc.exit
        known = {'missing_shared_node': 'system-level Node not found', 'missing_shared_uv':'system-level uv not found',
                 'old_python_dependencies': 'Preparing Python', 'tls': 'SSL certificate', 'network_dns':'Could not resolve host',
                 'network_timeout':'timed out', 'network_http_403':'returned error: 403', 'network_http_404':'returned error: 404', 'disk_full':'No space left',
                 'uv_versions':'System uv cannot prepare', 'integrity':'checksum mismatch', 'released_asset_check':'Verifying checksum',
                 'applying_old_payload':'Installing verified package', 'legacy_memory_setup':'Setting up Python environment',
                 'legacy_registration':'Creating /etc/crabot/ skeleton',
                 'candidate_install_entered':'正在校验和安装内置环境', 'legacy_code_verified':'正在准备完整新版',
                 'old_pair_observed':'按本人备份实际迁移的配置', 'confirmation_offered':'确认转换并维护重启原运行实例',
                 'interactive_terminal_required':'请在交互终端重新运行安装器', 'legacy_code_unsupported':'共享代码',
                 'candidate_identity':'完整性校验', 'legacy_command':'共享命令', 'unknown_owner_effect':'该用户操作失败或结果未知',
                 'legacy_ipc':'预览版原', 'legacy_directory':'旧实例目录身份', 'legacy_runtime':'实际目录、端口或来源',
                 'legacy_hints':'旧端口注册表', 'legacy_plan':'旧共享预检', 'legacy_owner':'旧实例清单或账号来源',
                 'platform_preflight':'阶段=preflight', 'platform_namespace':'宿主挂载 namespace',
                 'platform_reserve':'资源预留', 'path_denied':'EACCES', 'missing_input':'ENOENT'}
        clues = set()
        # The local disk may contain a password; only fixed classifier keys cross the serial boundary.
        relevant_logs = {'install_exact_published_old_release':'published-install.log',
                         'official_conversion_installer_prompt':'administrator-conversion.log',
                         'official_conversion_after_confirmation':'administrator-conversion.log',
                         'explicit_original_boot_continue_denied':'same-boot-continue.log',
                         'new_boot_original_job_continue':'new-boot-continue.log'}
        for filename in [relevant_logs[STEP]] if STEP in relevant_logs else []:
            file = HERE / filename
            if file.is_file() and not file.is_symlink():
                with file.open('rb') as log:
                    log.seek(max(0, file.stat().st_size - 131072))
                    part = log.read(131072).decode(errors='replace').lower()
                clues.update(key for key,text in known.items() if text.lower() in part)
        if isinstance(exc, subprocess.CalledProcessError):
            err = exc.stderr or ''
            if isinstance(err, bytes): err = err.decode(errors='replace')
            clues.update(key for key,text in known.items() if text.lower() in err.lower())
        if (STEP == 'official_conversion_installer_prompt' and 'legacy_owner' in clues and
                summary.get('installed_candidate_selected') and not summary.get('maintenance_record_present')):
            try:
                summary['owner_probe']=diagnose_original_account(read(HERE / 'old-registered-pair.json')['bindings'])
            except (OSError,ValueError,KeyError,subprocess.SubprocessError):
                summary['owner_probe']={}
        if clues: summary['clues'] = sorted(clues)
        if isinstance(exc, subprocess.CalledProcessError):
            summary['exit'] = exc.returncode
        emit('CRABOT_X64_FAILED', summary)
        raise
    finally:
        subprocess.run(['/usr/bin/systemctl','--no-block','reboot' if reboot else 'poweroff'], timeout=10, check=False)

if __name__ == '__main__':
    main()
