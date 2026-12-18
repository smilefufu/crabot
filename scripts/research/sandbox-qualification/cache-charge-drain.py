"""Disposable-VM contrast of reclaim and empty-group charge-cache draining; no product ledger."""
import errno
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import time

ROOT = Path('/var/lib/crabot-qualification')
TARGET = ROOT / 'cache-charge-drain-20261126'
HELPER = ROOT / 'transient-slice-20261126/transient-slice.py'
PREFIX = 'cqchargedrain20261126'
MIB = 1048576
assert hashlib.sha256(HELPER.read_bytes()).hexdigest() == '4f90b4f8e514f7c13735bfbc875de091c02ee578ddf9c9d5e8638868345e3805'
spec = importlib.util.spec_from_file_location('transient_fixture', HELPER)
fixture = importlib.util.module_from_spec(spec)
spec.loader.exec_module(fixture)
command = fixture.command


def snapshot(facts):
    group = Path('/sys/fs/cgroup' + facts['ControlGroup'])
    return {name: int((group / name).read_text()) for name in ['memory.current', 'pids.current']} | {
        'memory.max': (group / 'memory.max').read_text().strip(),
        'memory.high': (group / 'memory.high').read_text().strip(),
        'populated': 'populated 1' in (group / 'cgroup.events').read_text().splitlines(),
        'memory.stat': dict((key, int(value)) for key, value in (line.split() for line in (group / 'memory.stat').read_text().splitlines())),
        'cgroup.stat': dict((key, int(value)) for key, value in (line.split() for line in (group / 'cgroup.stat').read_text().splitlines()))}


def drain(roles):
    # All original scopes must be empty before any write; a high limit does not invoke OOM killing.
    assert all(not snapshot(role)['populated'] for role in roles)
    for role in roles:
        (Path('/sys/fs/cgroup' + role['ControlGroup']) / 'memory.high').write_text('0')
    samples = []
    for _ in range(20):
        sample = [snapshot(role) for role in roles]; samples.append(sample)
        assert all(not value['populated'] and value['pids.current'] == 0 for value in sample)
        if all(value['memory.current'] == 0 for value in sample):
            break
        time.sleep(.05)
    return samples


def main():
    assert os.geteuid() == 0 and Path(__file__).resolve().parent == TARGET
    assert (ROOT / '.guest-authorization').read_text() == 'crabot-sandbox-qualification-phase1\n' + Path('/etc/machine-id').read_text().strip() + '\n'
    workspace = ROOT / 'execution-backend-20261125/workspaces/62001/work'
    assert any(line.split(' ')[4] == str(workspace.parent) for line in Path('/proc/self/mountinfo').read_text().splitlines())
    assert os.statvfs(workspace).f_bavail * os.statvfs(workspace).f_frsize > 24 * MIB
    directory = workspace / 'charge-drain-study'; directory.mkdir(mode=0o700); os.chown(directory, 62001, 62001)
    data, ready = directory / 'data.bin', directory / 'locked.json'
    original_hash = hashlib.sha256((workspace / 'result.txt').read_bytes()).hexdigest()
    units, services = [], []
    report = {'scope': 'empty_group_charge_drain_primitive_only', 'boot': Path('/proc/sys/kernel/random/boot_id').read_text().strip(),
              'kernel': os.uname().release, 'checks': [], 'stages': {}, 'ledger_credit_issued': False, 'product_cleanup_qualified': False}
    try:
        parent = fixture.create(PREFIX + '.slice', 160 * MIB, 64, 500000); units.append(parent)
        owner = fixture.create(PREFIX + '-owner.slice', 64 * MIB, 24, 350000); units.append(owner)
        work = fixture.create(PREFIX + '-owner-work.slice', 48 * MIB, 16, 250000); units.append(work)
        auxiliary = fixture.create(PREFIX + '-owner-auxiliary.slice', 16 * MIB, 8, 100000); units.append(auxiliary)
        roles = [work, auxiliary, owner]
        producer = PREFIX + '-producer.service'; services.append(producer)
        code = "import os; from pathlib import Path; assert os.getuid()==os.getgid()==62001; f=Path(" + repr(str(data)) + ").open('xb'); [f.write(b'x'*1048576) for _ in range(16)]; f.flush(); os.fsync(f.fileno()); f.close()"
        command(['/usr/bin/systemd-run', '--quiet', '--collect', '--wait', '--pipe', '--unit=' + producer, '--slice=' + work['Id'],
                 '--property=MemoryMax=40M', '--property=MemorySwapMax=0', '--property=TasksMax=8', '--property=CPUQuota=25%', '--property=RuntimeMaxSec=20',
                 '/usr/bin/setpriv', '--reuid=62001', '--regid=62001', '--clear-groups', '/usr/bin/python3', '-c', code])
        report['stages']['after_producer_exit'] = [snapshot(role) for role in roles]
        assert not snapshot(owner)['populated'] and snapshot(owner)['memory.stat']['file'] >= 16 * MIB
        locker = PREFIX + '-locker.service'; services.append(locker)
        code = "import ctypes,mmap,os,signal; from pathlib import Path; assert os.getuid()==os.getgid()==62001; f=Path(" + repr(str(data)) + ").open('r+b'); m=mmap.mmap(f.fileno(),4096); assert ctypes.CDLL(None).mlock(ctypes.c_void_p(ctypes.addressof(ctypes.c_char.from_buffer(m))),ctypes.c_size_t(4096))==0; Path(" + repr(str(ready)) + ").write_text('locked'); signal.pause()"
        command(['/usr/bin/systemd-run', '--quiet', '--collect', '--unit=' + locker, '--slice=' + parent['Id'],
                 '--property=MemoryMax=32M', '--property=MemorySwapMax=0', '--property=TasksMax=8', '--property=CPUQuota=10%', '--property=LimitMEMLOCK=65536', '--property=RuntimeMaxSec=35',
                 '/usr/bin/setpriv', '--reuid=62001', '--regid=62001', '--clear-groups', '/usr/bin/python3', '-c', code])
        for _ in range(60):
            if ready.exists(): break
            time.sleep(.05)
        assert ready.read_text() == 'locked'
        pid = int(command(['/usr/bin/systemctl', 'show', locker, '--property=MainPID', '--value']))
        assert owner['ControlGroup'] + '/' not in Path('/proc/' + str(pid) + '/cgroup').read_text()
        try:
            (Path('/sys/fs/cgroup' + owner['ControlGroup']) / 'memory.reclaim').write_text(str(64 * MIB))
            report['memory_reclaim_errno'] = 0
        except OSError as error:
            assert error.errno == errno.EAGAIN; report['memory_reclaim_errno'] = error.errno
        report['stages']['after_reclaim_locked'] = [snapshot(role) for role in roles]
        report['locked_drain_samples'] = drain(roles)
        assert report['locked_drain_samples'][-1][-1]['memory.current'] >= 4096
        assert command(['/usr/bin/systemctl', 'is-active', locker]) == 'active'
        assert int(command(['/usr/bin/systemctl', 'show', locker, '--property=MainPID', '--value'])) == pid
        report['checks'].append('drain_keeps_foreign_locked_page_charged_and_same_locker_alive')
        command(['/usr/bin/systemctl', 'stop', locker])
        report['unlocked_drain_samples'] = drain(roles)
        final = report['unlocked_drain_samples'][-1]
        report['all_original_groups_zero_after_unlock'] = all(value['memory.current'] == 0 for value in final)
        assert [value['memory.max'] for value in final] == [str(48*MIB), str(16*MIB), str(64*MIB)]
        report['checks'].append('hard_limits_preserved_and_no_original_process_or_ledger_credit')
        assert hashlib.sha256(data.read_bytes()).hexdigest() == hashlib.sha256(b'x' * (16 * MIB)).hexdigest()
        assert hashlib.sha256((workspace / 'result.txt').read_bytes()).hexdigest() == original_hash
        report['checks'].append('new_and_original_result_bytes_preserved')
    except BaseException as error:
        report['failure'] = {'type': type(error).__name__, 'message': str(error)}
        raise
    finally:
        for name in reversed(services):
            if command(['/usr/bin/systemctl', 'show', name, '--property=ActiveState', '--value']) == 'active':
                command(['/usr/bin/systemctl', 'stop', name])
            assert command(['/usr/bin/systemctl', 'show', name, '--property=MainPID', '--value']) == '0'
        for facts in reversed(units): fixture.stop(facts)
        report['test_units_retired'] = True
        with (TARGET / 'report.json').open('x') as output: json.dump(report, output, indent=2)
    print(json.dumps({key: value for key, value in report.items() if key not in ['stages', 'locked_drain_samples', 'unlocked_drain_samples']}))


if __name__ == '__main__': main()
