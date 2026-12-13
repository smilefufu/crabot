"""Actual fresh-install, two-UID Git/reuse and reboot witness; KVM guest only."""
import concurrent.futures
import errno
import hashlib
import json
import os
from pathlib import Path
import secrets
import sqlite3
import stat
import subprocess
import time
import traceback

HERE = Path('/var/lib/crabot-x64-qualification')
STATE = Path('/var/lib/crabot-execution')
CASE = json.loads((HERE / 'input.json').read_bytes())
SEAL, EXPECTED_COMMIT = CASE['seal'], CASE['source']
TAG = 'native-x64-r9'
ENV = {'PATH': '/usr/sbin:/usr/bin:/sbin:/bin', 'LANG': 'C.UTF-8', 'DEBIAN_FRONTEND': 'noninteractive'}
os.umask(0o077)


def emit(label, value):
    with open('/dev/ttyS0', 'w') as out:
        out.write(label + ' ' + json.dumps(value, sort_keys=True) + '\n')
        out.flush()


def run(*args, timeout=30):
    return subprocess.check_output(list(map(str, args)), cwd='/', env=ENV, text=True, timeout=timeout).strip()


def save(name, value):
    file = HERE / (name + '.json')
    with file.open('x') as out:
        json.dump(value, out, indent=2)
        out.flush()
        os.fsync(out.fileno())
    directory = os.open(HERE, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(directory)
    finally:
        os.close(directory)
    emit('CRABOT_X64_PHASE', {'name': name, 'success': True, 'facts': value})


def load_fixture():
    data = (HERE / 'business-library.py').read_bytes()
    assert hashlib.sha256(data).hexdigest() == CASE['business_library_sha256']
    exec(compile(data, str(HERE / 'business-library.py'), 'exec'), globals())
    globals().update(RELEASE_ID=SEAL, RELEASE=Path('/opt/crabot/releases') / SEAL, SOURCE=EXPECTED_COMMIT,
                     LAB=HERE / 'lab', DOCKER=[str(Path('/opt/crabot/releases') / SEAL / '.execution-runtime/bin/docker'),
                         '--host', 'unix:///run/crabot-execution-engine/engine.sock'])
    guard()


def install():
    assert not any(Path(p).exists() for p in ['/opt/crabot', '/etc/crabot', '/var/lib/crabot-execution'])
    run('/usr/bin/apt-get', 'update', '-qq', timeout=180)
    run('/usr/bin/apt-get', 'install', '-y', '--no-install-recommends', 'apparmor', 'iproute2',
        'iptables', 'logrotate', 'ca-certificates', 'sudo', 'git', timeout=180)
    device = Path('/dev/vdc')
    assert stat.S_ISBLK(device.stat().st_mode) and Path('/sys/class/block/vdc/ro').read_text().strip() == '1'
    assert int(Path('/sys/class/block/vdc/size').read_text()) * 512 == CASE['bytes'] + (-CASE['bytes']) % 512
    whole = hashlib.sha256()
    with device.open('rb', buffering=0) as source:
        remaining = CASE['bytes']
        while remaining:
            part = source.read(min(remaining, 8 * 1024**2))
            assert part
            remaining -= len(part)
            whole.update(part)
        assert source.read() == bytes((-CASE['bytes']) % 512)
    assert whole.hexdigest() == CASE['sha256']
    candidate = HERE / 'candidate'
    candidate.mkdir(mode=0o700)
    run('/usr/bin/tar', '--extract', '--gzip', '--no-same-owner', '--file=' + str(device),
        '--directory=' + str(candidate), timeout=180)
    with (HERE / 'install.log').open('xb') as output:
        result = subprocess.run(['/usr/bin/bash', str(candidate / 'install.sh'), '--system'],
                                cwd='/', env=ENV, stdin=subprocess.DEVNULL, stdout=output, stderr=subprocess.STDOUT, timeout=900)
    assert result.returncode == 0
    assert Path('/opt/crabot/current-core').read_text().strip() == SEAL
    core = Path('/opt/crabot/releases') / SEAL
    release = json.loads((core / 'core-release.json').read_bytes())
    assert release['commit'] == EXPECTED_COMMIT and release['arch'] == 'x64' and not release['source_dirty']
    record = json.loads(Path('/var/lib/crabot-execution-install.json').read_bytes())
    assert record['phase'] == 'prepared' and record['binding']['core_id'] == SEAL
    assert len(record['steps']) == 15 and all(item['status'] == 'completed' for item in record['steps'])
    owner = json.loads((HERE / 'input.json').read_bytes())
    owner['machine_id'] = Path('/etc/machine-id').read_text().strip()
    (HERE / 'input.json').write_text(json.dumps(owner))
    CASE.update(owner)
    lab = HERE / 'lab'
    lab.mkdir(mode=0o700)
    (lab / 'new-platform-ready').touch(mode=0o600)
    save('formal-install', {'source': EXPECTED_COMMIT, 'seal': SEAL, 'architecture': os.uname().machine,
                           'boot_id': Path('/proc/sys/kernel/random/boot_id').read_text().strip(), 'prepared_steps': 15})
    load_fixture()
    for account, uid in ACCOUNTS.items():
        enroll(account, uid)


def pair(first):
    fixtures = []
    try:
        for account in ACCOUNTS:
            fixture = CataloguedFixture(account)
            fixtures.append(fixture)
            if first:
                fixture.configure(True)
            else:
                fixture.token = fixture.api('POST', '/auth/login', {
                    'password': (LAB / account / 'fixture-password-rotated').read_text().strip()})['token']
                fixture.git_id, = [item['id'] for item in fixture.api('GET', '/mcp-servers') if item['name'] == 'git' and item['enabled']]
                fixture.ready()
            def protection_ready():
                try:return fixture.api('GET','/execution-protection/status')['state']=='ready'
                except RuntimeError as error:
                    if 'HTTP 503' not in str(error):raise
                    return False
            wait_for(protection_ready,'actual authenticated execution protection readiness',60,.5)
        return fixtures
    except BaseException:
        for fixture in fixtures:
            fixture.close()
        raise


step = 'guest_preflight'
reboot = False
try:
    assert os.getuid() == os.geteuid() == 0 and os.uname().machine == 'x86_64'
    assert Path('/proc/1/comm').read_text().strip() == 'systemd'
    assert os.readlink('/proc/self/ns/mnt') == os.readlink('/proc/1/ns/mnt')
    assert os.cpu_count() == 4 and Path('/sys/fs/cgroup/cgroup.controllers').is_file()
    assert Path('/sys/module/apparmor/parameters/enabled').read_text().strip() == 'Y'
    first = not (HERE / 'before-reboot.json').exists()
    if first:
        step = 'formal_install'
        install()
    else:
        step = 'cold_recovery'
        assert Path('/etc/machine-id').read_text().strip() == CASE['machine_id']
        previous = json.loads((HERE / 'before-reboot.json').read_bytes())
        assert previous['boot_id'] != Path('/proc/sys/kernel/random/boot_id').read_text().strip()
        load_fixture()
        def recovered():
            file = STATE / 'boot-recovery.json'
            if not file.exists():
                return False
            current = json.loads(file.read_bytes())['current']
            return current['phase'] == 'prepared' and current['binding']['boot_id'] == Path('/proc/sys/kernel/random/boot_id').read_text().strip()
        wait_for(recovered, 'current boot recovery prepared', 240, 1)
        wait_for(lambda: operational_instances(status(), {'cqp100-a'}), 'original autostart selection', 120, 1)
        save('cold-recovery', {'original_boot': previous['boot_id'], 'new_boot': Path('/proc/sys/kernel/random/boot_id').read_text().strip(),
                               'original_autostart_selection_restored': True, 'source': EXPECTED_COMMIT, 'seal': SEAL})
    step = 'administrator_batch_start'
    result = batch('start', 'start-first' if first else 'start-after-reboot')
    assert result['exit_code'] == 0 and result['phase'] == 'completed'
    save('initial-management-status' if first else 'reboot-management-status', {'observed': status()})
    wait_for(lambda: operational_instances(status(), set(ACCOUNTS)), 'both Core instances operational', 100, 1)
    controls = {v['uid']:v for k,v in rows() if k=='core' and v['phase']=='running'}
    assert set(controls) == set(ACCOUNTS.values())
    save('controls-first' if first else 'controls-reboot', {'limits': [core_limits(controls[uid]) for uid in ACCOUNTS.values()],
         'administrator_batch': result})
    step = 'real_git_and_resource_reuse'
    actual = pair(first)
    try:
        before, one = git_round(actual, 1 if first else 3)
        save('git-round-one' if first else 'git-after-reboot', one)
        if first:
            after, two = git_round(actual, 2)
            for old, new in zip(before, after):
                assert old[2]['baseline_id'] == new[2]['baseline_id'] and old[0]['domain_id'] != new[0]['domain_id']
                assert old[1]['resources'] == new[1]['resources'] and old[2]['lease']['lease_id'] != new[2]['lease']['lease_id']
            save('git-round-two-reused', {**two, 'same_slots_new_domains': True, 'same_resources_new_leases': True})
    finally:
        for fixture in actual:
            fixture.close()
    wait_returned()
    if first:
        save('before-reboot', {'boot_id': Path('/proc/sys/kernel/random/boot_id').read_text().strip(), 'original_work_zero': True})
        reboot = True
    else:
        step = 'final_stop'
        stopped = batch('stop', 'stop-final')
        assert stopped['exit_code'] == 0 and stopped['phase'] == 'completed'
        wait_returned()
        assert all(v['phase']=='idle' for k,v in rows() if k=='core')
        assert not any(k=='pool_lease' for k,v in rows())
        save('complete', {'source': EXPECTED_COMMIT, 'seal': SEAL, 'real_git_rounds': 3, 'dual_instance': True,
                          'resource_return_and_reuse': True, 'whole_machine_reboot': True, 'final_core_idle': True,
                          'model_is_local_fixture': True, 'real_external_worker_human_approval': False})
except BaseException as error:
    emit('CRABOT_X64_FAILED', {'step': step, 'type': type(error).__name__, 'message': str(error)[:500],
         'frames': [{'function': frame.name, 'line': frame.lineno} for frame in traceback.extract_tb(error.__traceback__)]})
    diagnostics = [('system-status', ['/opt/crabot/bin/crabot', 'system', 'status'])]
    for account in globals().get('ACCOUNTS', {}):
        diagnostics.append((account + '-status', ['/usr/bin/sudo', '-n', '-H', '-u', account, '--',
                                                 '/opt/crabot/bin/crabot', 'status', '--json']))
    for name, command in diagnostics:
        try:
            observed = subprocess.run(command, env=ENV, text=True, capture_output=True, timeout=15)
            emit('CRABOT_X64_DIAGNOSTIC', {'name': name, 'exit': observed.returncode,
                 'stdout_tail': observed.stdout[-4500:], 'stderr_tail': observed.stderr[-1500:]})
        except (OSError, subprocess.TimeoutExpired) as diagnostic:
            emit('CRABOT_X64_DIAGNOSTIC', {'name': name, 'error': type(diagnostic).__name__})
    for name in ['install.log', 'lab/start-first.log', 'lab/start-after-reboot.log']:
        file = HERE / name
        if file.is_file():
            emit('CRABOT_X64_DIAGNOSTIC', {'name': name, 'tail': file.read_text(errors='replace')[-2500:]})
    raise
finally:
    subprocess.run(['/usr/bin/systemctl', '--no-block', 'reboot' if reboot else 'poweroff'], check=False, timeout=10)
