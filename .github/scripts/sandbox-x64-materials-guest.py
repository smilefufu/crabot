"""Exact-byte material refusal and documented explicit repair in a disposable guest."""
from pathlib import Path
import hashlib
import json
import os
import subprocess
import traceback

HERE = Path('/var/lib/crabot-x64-qualification')
actual = []
step = 'material_preflight'


def checksum(file):
    return hashlib.sha256(file.read_bytes()).hexdigest()


def unit(name):
    output = subprocess.check_output(['/usr/bin/systemctl', 'show', name,
        '--property=ActiveState,SubState,Result,MainPID,ExecMainStatus'], text=True, timeout=8)
    return dict(row.split('=', 1) for row in output.splitlines())


def zero_work():
    state = rows()
    assert all(row['phase'] == 'idle' for row in current_cores(state).values())
    assert not any(kind == 'commitment' or kind == 'work_slot' and row['lease'] is not None
                   or kind == 'domain' and row['state'] != 'stopped' for kind, row in state)


def checkpoint(value):
    handle = os.open(HERE / 'material-state.json', os.O_WRONLY | os.O_CREAT | os.O_TRUNC | os.O_NOFOLLOW, 0o600)
    with os.fdopen(handle, 'w') as output:
        json.dump(value, output)
        output.flush()
        os.fsync(output.fileno())


def stopped_services():
    values = {name: unit(name) for name in UNITS}
    assert all(row['MainPID'] == '0' and row['ActiveState'] in ('inactive', 'failed') for row in values.values())
    return values


def inject(material):
    assert material in ('host-netns.json', 'object-capacity.json')
    zero_work()
    assert not inventory()
    boot = json.loads((STATE / 'boot-recovery.json').read_bytes())['current']
    assert boot['phase'] == 'prepared' and len(boot['steps']) == 13
    assert boot['binding']['boot_id'] == Path('/proc/sys/kernel/random/boot_id').read_text().strip()
    assert boot['binding']['core_id'] == SEAL
    subprocess.run(['/usr/bin/systemctl', 'stop', 'crabot-execution-boot.service', *UNITS], check=True, timeout=180)
    stopped_services()
    hashes = {name: checksum(STATE / name) for name in MATERIALS}
    target = STATE / material
    before = target.lstat()
    assert stat.S_ISREG(before.st_mode) and before.st_uid == 0 and before.st_nlink == 1
    assert before.st_mode & 0o077 == 0 and 0 < before.st_size <= 8192
    original = target.read_bytes()
    json.loads(original)
    backup = HERE / (material + '.original')
    with backup.open('xb') as output:
        output.write(original)
        output.flush()
        os.fsync(output.fileno())
    handle = os.open(target, os.O_WRONLY | os.O_APPEND | os.O_NOFOLLOW)
    try:
        assert os.write(handle, b' ') == 1
        os.fsync(handle)
    finally:
        os.close(handle)
    assert target.read_bytes() == original + b' '
    identity = lambda st: [st.st_dev, st.st_ino, st.st_uid, st.st_gid, st.st_mode]
    assert identity(target.lstat()) == identity(before)
    assert all(checksum(STATE / name) == digest for name, digest in hashes.items() if name != material)
    proof = {'material': material, 'original_sha256': hashes, 'mutated_sha256': checksum(target),
             'original_identity': identity(before), 'original_bytes': len(original), 'boot': boot['binding']['boot_id']}
    checkpoint(proof)
    save('material-injected-' + material, proof)


def repair(proof):
    material = proof['material']
    assert material in ('host-netns.json', 'object-capacity.json')
    wait_for(lambda: unit('crabot-execution-boot.service')['ActiveState'] == 'failed', 'exact original material refusal', 150, .5)
    boot = unit('crabot-execution-boot.service')
    assert boot['MainPID'] == '0' and boot['Result'] == 'exit-code'
    services = stopped_services()
    target = STATE / material
    assert checksum(target) == proof['mutated_sha256']
    assert all(checksum(STATE / name) == digest for name, digest in proof['original_sha256'].items() if name != material)
    zero_work()
    journal = subprocess.check_output(['/usr/bin/journalctl', '--boot=0', '--unit=crabot-execution-boot.service',
        '--no-pager', '--output=cat', '-n', '20'], text=True, timeout=15)
    assert '阶段=boot_preflight' in journal and material in journal and 'boot-recovery.json' in journal
    assert '保留原文件' in journal and 'sudo systemctl start crabot-execution-boot.service' in journal
    assert 'journalctl -u crabot-execution-boot.service -n 80 --no-pager' in journal
    diagnostic = subprocess.run([CLI, 'system', 'status'], capture_output=True, text=True, timeout=25)
    assert diagnostic.returncode != 0 and len(diagnostic.stdout.encode()) + len(diagnostic.stderr.encode()) <= 65536
    save('material-refusal-' + material, {'material': material, 'boot_unit': boot, 'fixed_services': services,
        'other_original_bytes_preserved': True, 'Core_idle_and_work_zero': True, 'journal': journal,
        'administrator_status_exit': diagnostic.returncode, 'exact_log_and_explicit_retry_hint': True})
    def manager_ready():
        current = subprocess.check_output(['/usr/bin/systemctl', 'show', '--property=SystemState', '--value'],
                                          text=True, timeout=8).strip()
        return current if current in ('running', 'degraded') else None
    manager_state = wait_for(manager_ready, 'OS boot finished before explicit repair', 60, .5)
    original = (HERE / (material + '.original')).read_bytes()
    assert len(original) == proof['original_bytes'] and hashlib.sha256(original).hexdigest() == proof['original_sha256'][material]
    identity = lambda st: [st.st_dev, st.st_ino, st.st_uid, st.st_gid, st.st_mode]
    assert identity(target.lstat()) == proof['original_identity']
    handle = os.open(target, os.O_WRONLY | os.O_TRUNC | os.O_NOFOLLOW)
    with os.fdopen(handle, 'wb') as output:
        output.write(original)
        output.flush()
        os.fsync(output.fileno())
    assert identity(target.lstat()) == proof['original_identity']
    assert all(checksum(STATE / name) == digest for name, digest in proof['original_sha256'].items())
    with (HERE / ('explicit-facility-retry-' + material + '.log')).open('xb') as output:
        retried = subprocess.run(['/usr/bin/systemctl', 'start', 'crabot-execution-boot.service'],
                                 stdout=output, stderr=subprocess.STDOUT, timeout=360)
    assert retried.returncode == 0, 'Documented facility retry failed; original state retained'
    attempt = json.loads((STATE / 'boot-instances.json').read_bytes())['current']
    assert attempt['boot_id'] == Path('/proc/sys/kernel/random/boot_id').read_text().strip()
    assert attempt['autostart_invocation_id'] is None and all(row['autostart'] == 'off' for row in attempt['entries'])
    zero_work()
    assert not inventory()
    save('material-repaired-' + material, {'material': material, 'original_inode_and_bytes_restored': True,
        'documented_explicit_facility_retry_exit': 0, 'manual_facility_retry_did_not_start_instances': True,
        'actual_OS_manager_state_before_explicit_retry': manager_state,
        'no_ledger_or_receipt_deleted_or_regenerated_by_QA': True})


def recovered_git(material):
    global actual
    started = batch('start', 'start-after-' + material)
    assert started['exit_code'] == 0 and started['phase'] == 'completed'
    wait_for(lambda: operational_instances(status(), set(ACCOUNTS)), 'both original instances after explicit repair', 100, 1)
    controls = [core_limits(row) for row in current_cores(rows()).values()]
    actual = pair(False)
    first, facts1 = git_round(actual, material + '-1')
    second, facts2 = git_round(actual, material + '-2')
    for before, after in zip(first, second):
        was_released(before, rows(), after)
        assert before[2]['baseline_id'] == after[2]['baseline_id']
        assert before[0]['domain_id'] != after[0]['domain_id']
    for fixture in actual:
        fixture.close()
    actual = []
    result = batch('stop', 'stop-after-' + material)
    assert result['exit_code'] == 0 and result['phase'] == 'completed'
    wait_returned()
    zero_work()
    save('material-recovered-Git-' + material, {'controls': controls, 'rounds': [facts1, facts2],
        'same_work_slots_reused_with_new_domains': True, 'final_Core_idle_work_zero': True})


try:
    case = json.loads((HERE / 'input.json').read_bytes())
    base = (HERE / 'base-guest.py').read_bytes()
    assert hashlib.sha256(base).hexdigest() == case['base_guest_sha256']
    marker = b"\nstep = 'guest_preflight'"
    assert base.count(marker) == 1
    exec(compile(base.split(marker)[0], str(HERE / 'base-guest.py'), 'exec'), globals())
    assert os.getuid() == os.geteuid() == 0 and os.uname().machine == 'x86_64'
    assert Path('/proc/1/comm').read_text().strip() == 'systemd' and os.cpu_count() == 4
    assert os.readlink('/proc/self/ns/mnt') == os.readlink('/proc/1/ns/mnt')
    assert Path('/sys/fs/cgroup/cgroup.controllers').is_file()
    assert Path('/sys/module/apparmor/parameters/enabled').read_text().strip() == 'Y'
    UNITS = ['crabot-execution.service', 'crabot-execution-server.service', 'crabot-execution-uplink.service',
             'crabot-execution-engine.service', 'crabot-execution-network.service']
    MATERIALS = ['boot-recovery.json', 'boot-instances.json', 'object-capacity.json', 'execution-state.sqlite', 'host-netns.json']
    progress = HERE / 'material-state.json'
    if not progress.exists():
        step = 'same_formal_install'
        install()
        started = batch('start', 'start-initial-material-case')
        assert started['exit_code'] == 0 and started['phase'] == 'completed'
        wait_for(lambda: operational_instances(status(), set(ACCOUNTS)), 'initial original pair', 100, 1)
        actual = pair(True)
        for fixture in actual:
            fixture.close()
        actual = []
        stopped = batch('stop', 'stop-initial-material-case')
        assert stopped['exit_code'] == 0 and stopped['phase'] == 'completed'
        wait_returned()
        zero_work()
        checkpoint({'first_cold_boot': True})
        save('materials-baseline', {'source': EXPECTED_COMMIT, 'seal': SEAL, 'formal_install_and_original_pair_configured': True})
    else:
        load_fixture()
        proof = json.loads(progress.read_bytes())
        if proof.get('first_cold_boot'):
            step = 'cold_recovery_before_injection'
            def ready():
                file = STATE / 'boot-recovery.json'
                if not file.exists():
                    return False
                record = json.loads(file.read_bytes())['current']
                return (record['phase'] == 'prepared' and len(record['steps']) == 13
                        and all(row['status'] == 'completed' for row in record['steps'])
                        and record['binding']['core_id'] == SEAL
                        and record['binding']['boot_id'] == Path('/proc/sys/kernel/random/boot_id').read_text().strip())
            wait_for(ready, 'original 13-step cold recovery', 240, 1)
            wait_for(lambda: operational_instances(status(), {A}), 'original autostart selection', 120, 1)
            stopped = batch('stop', 'stop-before-host-netns-injection')
            assert stopped['exit_code'] == 0 and stopped['phase'] == 'completed'
            wait_returned()
            inject('host-netns.json')
        else:
            step = 'material_refusal_and_explicit_repair_' + proof['material']
            repair(proof)
            recovered_git(proof['material'])
            if proof['material'] == 'host-netns.json':
                inject('object-capacity.json')
            else:
                save('complete', {'source': EXPECTED_COMMIT, 'seal': SEAL, 'both_material_failures_and_documented_repairs': True,
                    'both_explicit_recoveries_dual_Git_and_reuse': True, 'final_Core_idle_work_zero': True,
                    'model_is_local_fixture': True})
except BaseException as error:
    with open('/dev/ttyS0', 'w') as output:
        output.write('CRABOT_X64_FAILED ' + json.dumps({'step': step, 'type': type(error).__name__,
            'message': str(error)[:400], 'frames': [{'function': row.name, 'line': row.lineno}
                for row in traceback.extract_tb(error.__traceback__)]}) + '\n')
    raise
finally:
    for fixture in actual:
        fixture.close()
    subprocess.run(['/usr/bin/systemctl', '--no-block', 'poweroff'], check=False, timeout=10)
