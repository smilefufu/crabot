"""Bounded VM experiment: track original charges after an empty cgroup is retired."""
import errno
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
import time

ROOT = Path('/var/lib/crabot-qualification')
TARGET = ROOT / 'cache-retirement-20261125c'
HELPER = ROOT / 'cache-retention-20261125/cache-retention.py'
assert hashlib.sha256(HELPER.read_bytes()).hexdigest() == '316c34664d9eaf295b6dff88a0ff6f1299cd615a3ae734912fe5997d2076b0ed'
spec = importlib.util.spec_from_file_location('cache_retention_fixture', HELPER)
fixture = importlib.util.module_from_spec(spec)
spec.loader.exec_module(fixture)
fixture.PREFIX = 'cqretire20261125c'
fixture.WORKSPACE = fixture.WORKSPACE / 'cache-retirement-study-c'
fixture.DATA = fixture.WORKSPACE / 'cache-retirement-fixture.bin'
PREFIX = fixture.PREFIX
MIB = fixture.MIB
run = fixture.run


def snapshot(group):
    result = fixture.snapshot(group)
    result['cgroup_stat'] = dict((key, int(value)) for key, value in
                                (line.split() for line in (group / 'cgroup.stat').read_text().splitlines()))
    result['memory_stat'] = dict((key, int(value)) for key, value in
                                (line.split() for line in (group / 'memory.stat').read_text().splitlines()))
    return result


def guard():
    assert os.geteuid() == 0 and sys.platform == 'linux' and Path(__file__).resolve().parent == TARGET
    assert (ROOT / '.guest-authorization').read_text() == 'crabot-sandbox-qualification-phase1\n' + Path('/etc/machine-id').read_text().strip() + '\n'


def main():
    guard()
    assert not fixture.DATA.exists() and not (fixture.WORKSPACE / 'cache-lock-ready.json').exists()
    assert any(line.split(' ')[4] == str(fixture.WORKSPACE.parent.parent) for line in Path('/proc/self/mountinfo').read_text().splitlines())
    assert fixture.WORKSPACE.stat().st_uid == 62001 and fixture.WORKSPACE.stat().st_mode & 0o077 == 0
    original = fixture.WORKSPACE.parent / 'result.txt'
    original_hash = hashlib.sha256(original.read_bytes()).hexdigest()
    report = {'scope': 'retired_group_is_not_a_release_proof', 'boot': Path('/proc/sys/kernel/random/boot_id').read_text().strip(),
              'kernel': os.uname().release, 'driver_cgroup': Path('/proc/self/cgroup').read_text().strip(), 'stages': {}}
    mount = [line for line in Path('/proc/self/mountinfo').read_text().splitlines() if line.split(' ')[4] == str(fixture.WORKSPACE.parent.parent)]
    device = mount[0].split(' - ')[1].split(' ')[1]
    assert device.startswith('/dev/loop') and device[len('/dev/loop'):].isdigit()
    report['loop_direct_io'] = (Path('/sys/block') / Path(device).name / 'loop/dio').read_text().strip()
    assert report['loop_direct_io'] == '1'
    parent_unit = PREFIX + '.slice'
    owner_unit = PREFIX + '-owner.slice'
    parent = Path('/sys/fs/cgroup/' + parent_unit)
    owner = parent / owner_unit
    units = []
    try:
        for unit, memory in [(parent_unit, 256 * MIB), (owner_unit, 128 * MIB)]:
            run(['systemctl', 'start', unit])
            run(['systemctl', 'set-property', '--runtime', unit, 'MemoryMax=' + str(memory), 'MemorySwapMax=0', 'TasksMax=64', 'CPUQuota=50%'])
        report['stages']['before'] = snapshot(parent)
        producer = PREFIX + '-producer.service'; units.append(producer)
        run(['systemd-run', '--quiet', '--wait', '--pipe', '--collect', '--unit=' + producer, '--slice=' + owner_unit,
             '--property=MemoryMax=64M', '--property=MemorySwapMax=0', '--property=TasksMax=16', '--property=CPUQuota=25%',
             '--property=RuntimeMaxSec=30', '/usr/bin/setpriv', '--reuid=62001', '--regid=62001', '--clear-groups',
             '/usr/bin/python3', str(Path(__file__)), 'producer'], 35)
        report['stages']['owner_after_producer_exit'] = snapshot(owner)
        assert not report['stages']['owner_after_producer_exit']['populated']
        locker = PREFIX + '-locker.service'; units.append(locker)
        # The mapper is outside the observed parent and has its own finite limits.
        run(['systemd-run', '--quiet', '--collect', '--unit=' + locker, '--property=MemoryMax=64M', '--property=MemorySwapMax=0',
             '--property=TasksMax=16', '--property=CPUQuota=10%', '--property=LimitMEMLOCK=65536', '--property=RuntimeMaxSec=60',
             '/usr/bin/setpriv', '--reuid=62001', '--regid=62001', '--clear-groups', '/usr/bin/python3', str(Path(__file__)), 'locker'])
        for _ in range(100):
            if (fixture.WORKSPACE / 'cache-lock-ready.json').exists():
                break
            time.sleep(.05)
        assert json.loads((fixture.WORKSPACE / 'cache-lock-ready.json').read_text()) == {'locked': True, 'uid': 62001}
        locker_pid = int(run(['systemctl', 'show', locker, '--property=MainPID', '--value']))
        report['locker_cgroup'] = Path('/proc/' + str(locker_pid) + '/cgroup').read_text().strip()
        assert '/' + parent_unit + '/' not in report['locker_cgroup']
        report['first_reclaim'] = json.loads(run(['/usr/bin/python3', str(Path(__file__)), 'reclaim'], 10))
        report['stages']['owner_locked'] = snapshot(owner)
        report['stages']['parent_after_first_reclaim'] = snapshot(parent)
        bound = ((report['stages']['owner_locked']['memory_current'] + MIB + 4095) // 4096) * 4096
        assert bound < 128 * MIB
        (owner / 'pids.max').write_text('0')
        (owner / 'memory.max').write_text(str(bound))
        report['retained_bound'] = bound
        report['stages']['owner_after_seal'] = snapshot(owner)
        report['stages']['parent_after_seal'] = snapshot(parent)
        assert report['stages']['owner_after_seal']['memory_current'] <= bound
        fd = os.open(owner / 'memory.current', os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW)
        try:
            run(['systemctl', 'stop', owner_unit])
            assert not owner.exists()
            try:
                os.lseek(fd, 0, os.SEEK_SET)
                report['removed_group_open_fd'] = {'value': os.read(fd, 128).decode().strip()}
            except OSError as error:
                report['removed_group_open_fd'] = {'errno': error.errno}
        finally:
            os.close(fd)
        report['stages']['parent_after_retire_locked'] = snapshot(parent)
        assert not report['stages']['parent_after_retire_locked']['populated']
        assert report['stages']['parent_after_retire_locked']['memory_current'] >= 4096
        run(['systemctl', 'stop', locker])
        samples = []
        for _ in range(100):
            try:
                (parent / 'memory.reclaim').write_text(str(128 * MIB))
            except OSError as error:
                assert error.errno == errno.EAGAIN
            sample = snapshot(parent); samples.append(sample)
            if sample['cgroup_stat']['nr_dying_descendants'] == 0 and sample['file'] == 0:
                break
            time.sleep(.1)
        report['samples_after_unlock'] = samples
        report['stages']['parent_after_unlock_reclaim'] = snapshot(parent)
        assert hashlib.sha256(fixture.DATA.read_bytes()).hexdigest() == hashlib.sha256(b'x' * (32 * MIB)).hexdigest()
        assert hashlib.sha256(original.read_bytes()).hexdigest() == original_hash
        report.update(data_preserved=True, original_result_unchanged=True)
    except BaseException as error:
        report['failure'] = {'type': type(error).__name__, 'message': str(error)}
        raise
    finally:
        states = {}
        for unit in reversed(units):
            subprocess.run(['systemctl', 'stop', unit], capture_output=True, timeout=5)
            status = run(['systemctl', 'show', unit, '--property=MainPID', '--property=ActiveState'])
            assert 'MainPID=0' in status and 'ActiveState=active\n' not in status
            states[unit] = status
        for unit, group in [(owner_unit, owner), (parent_unit, parent)]:
            if group.exists():
                assert not snapshot(group)['populated']
                run(['systemctl', 'stop', unit])
        report['stopped_test_units'] = states
        with (TARGET / 'report.json').open('x') as output:
            json.dump(report, output, indent=2)
    print(json.dumps({'data_preserved': report['data_preserved'], 'fd': report['removed_group_open_fd'],
                      'actors': {'driver': report['driver_cgroup'], 'locker': report['locker_cgroup']},
                      'stages': {name: {key: value[key] for key in ['memory_current', 'file', 'anon', 'cgroup_stat']} for name, value in report['stages'].items()}}))


if __name__ == '__main__':
    if sys.argv[1:] == ['producer']:
        fixture.producer()
    elif sys.argv[1:] == ['locker']:
        fixture.locker()
    elif sys.argv[1:] == ['reclaim']:
        fixture.reclaim()
    else:
        main()
