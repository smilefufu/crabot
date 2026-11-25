"""Bounded disposable-VM cache accounting experiment; no engine or business processes."""
import ctypes
import errno
import hashlib
import json
import mmap
import os
from pathlib import Path
import signal
import subprocess
import sys
import time

ROOT = Path('/var/lib/crabot-qualification')
TARGET = ROOT / 'cache-retention-20261125'
WORKSPACE = ROOT / 'execution-backend-20261125/workspaces/62001/work'
DATA = WORKSPACE / 'cache-retention-fixture.bin'
PREFIX = 'cqcache20261125'
MIB = 1024 * 1024


def run(arguments, timeout=5):
    return subprocess.run(arguments, check=True, timeout=timeout, capture_output=True, text=True,
                          env={'PATH': '/usr/bin:/bin:/usr/sbin:/sbin', 'LANG': 'C.UTF-8'}).stdout.strip()


def guard():
    assert os.geteuid() == 0 and sys.platform == 'linux'
    assert Path(__file__).resolve().parent == TARGET
    assert (ROOT / '.guest-authorization').read_text() == 'crabot-sandbox-qualification-phase1\n' + Path('/etc/machine-id').read_text().strip() + '\n'


def producer():
    assert os.getuid() == os.getgid() == 62001
    with DATA.open('xb') as stream:
        for _ in range(32):
            stream.write(b'x' * MIB)
        stream.flush(); os.fsync(stream.fileno())


def locker():
    assert os.getuid() == os.getgid() == 62001
    with DATA.open('r+b') as stream, mmap.mmap(stream.fileno(), mmap.PAGESIZE) as mapping:
        pointer = ctypes.addressof(ctypes.c_char.from_buffer(mapping))
        libc = ctypes.CDLL(None, use_errno=True)
        assert libc.mlock(ctypes.c_void_p(pointer), ctypes.c_size_t(mmap.PAGESIZE)) == 0
        assert mapping[:4] == b'xxxx'
        (WORKSPACE / 'cache-lock-ready.json').write_text(json.dumps({'locked': True, 'uid': os.getuid()}))
        signal.signal(signal.SIGTERM, lambda *_args: sys.exit(0))
        signal.pause()


def reclaim():
    guard()
    path = Path('/sys/fs/cgroup/' + PREFIX + '.slice/' + PREFIX + '-owner.slice/memory.reclaim')
    try:
        path.write_text(str(256 * MIB))
        print(json.dumps({'errno': 0}))
    except OSError as error:
        assert error.errno == errno.EAGAIN
        print(json.dumps({'errno': error.errno}))


def snapshot(group):
    statistics = dict(line.split() for line in (group / 'memory.stat').read_text().splitlines())
    events = (group / 'cgroup.events').read_text().splitlines()
    return {'memory_current': int((group / 'memory.current').read_text()),
            'memory_max': (group / 'memory.max').read_text().strip(),
            'pids_current': int((group / 'pids.current').read_text()),
            'pids_max': (group / 'pids.max').read_text().strip(),
            'populated': 'populated 1' in events,
            'file': int(statistics['file']), 'anon': int(statistics['anon']),
            'slab': int(statistics['slab'])}


def finish():
    """Observe the failed zero assertion without disguising its retained kernel cost."""
    guard()
    first = json.loads((TARGET / 'report.json').read_text())
    assert first['failure']['type'] == 'AssertionError' and first['exact_units_stopped']
    group = Path('/sys/fs/cgroup/' + PREFIX + '.slice/' + PREFIX + '-owner.slice')
    before = snapshot(group)
    assert not before['populated'] and before['pids_max'] == '0' and before['file'] == before['anon'] == 0
    assert 0 < before['memory_current'] < MIB
    original = WORKSPACE / 'result.txt'
    original_hash = hashlib.sha256(original.read_bytes()).hexdigest()
    bound = ((before['memory_current'] + MIB + mmap.PAGESIZE - 1) // mmap.PAGESIZE) * mmap.PAGESIZE
    (group / 'memory.max').write_text(str(bound))
    samples = []
    for _ in range(20):
        sample = snapshot(group)
        assert not sample['populated'] and sample['pids_current'] == 0 and sample['pids_max'] == '0'
        assert sample['memory_current'] <= bound and sample['memory_max'] == str(bound)
        samples.append(sample)
        time.sleep(.1)
    assert hashlib.sha256(DATA.read_bytes()).hexdigest() == hashlib.sha256(b'x' * (32 * MIB)).hexdigest()
    assert hashlib.sha256(original.read_bytes()).hexdigest() == original_hash
    report = {'scope': 'bounded_retention_is_not_full_reclamation', 'boot': first['boot'],
              'before': before, 'retained_memory_bound': bound, 'samples': samples,
              'data_preserved': True, 'original_result_unchanged': True,
              'full_reclamation_proven': False, 'all_test_processes_stopped': True}
    with (TARGET / 'report-round2.json').open('x') as stream:
        json.dump(report, stream, indent=2)
    print(json.dumps({key: value for key, value in report.items() if key != 'samples'}))


def main():
    guard()
    assert not DATA.exists() and not (WORKSPACE / 'cache-lock-ready.json').exists()
    assert any(line.split(' ')[4] == str(WORKSPACE.parent) for line in Path('/proc/self/mountinfo').read_text().splitlines())
    assert WORKSPACE.stat().st_uid == 62001 and WORKSPACE.stat().st_mode & 0o077 == 0
    original = WORKSPACE / 'result.txt'
    original_hash = hashlib.sha256(original.read_bytes()).hexdigest()
    units = []
    group = Path('/sys/fs/cgroup/' + PREFIX + '.slice/' + PREFIX + '-owner.slice')
    report = {'scope': 'empty_group_cache_and_pinned_page_only', 'boot': Path('/proc/sys/kernel/random/boot_id').read_text().strip(), 'stages': {}}
    for unit, memory in [(PREFIX + '.slice', 384 * MIB), (PREFIX + '-owner.slice', 256 * MIB)]:
        run(['systemctl', 'start', unit])
        run(['systemctl', 'set-property', '--runtime', unit, 'MemoryMax=' + str(memory), 'MemorySwapMax=0', 'TasksMax=64', 'CPUQuota=50%'])
    try:
        producer_unit = PREFIX + '-producer.service'; units.append(producer_unit)
        run(['systemd-run', '--quiet', '--wait', '--pipe', '--collect', '--unit=' + producer_unit, '--slice=' + PREFIX + '-owner.slice',
             '--property=MemoryMax=64M', '--property=MemorySwapMax=0', '--property=TasksMax=16', '--property=CPUQuota=25%',
             '--property=RuntimeMaxSec=30', '/usr/bin/setpriv', '--reuid=62001', '--regid=62001', '--clear-groups', '/usr/bin/python3', str(Path(__file__)), 'producer'], 35)
        report['stages']['after_exit'] = snapshot(group)
        assert not report['stages']['after_exit']['populated'] and report['stages']['after_exit']['file'] >= 32 * MIB
        locker_unit = PREFIX + '-locker.service'; units.append(locker_unit)
        run(['systemd-run', '--quiet', '--collect', '--unit=' + locker_unit, '--slice=' + PREFIX + '.slice',
             '--property=MemoryMax=64M', '--property=MemorySwapMax=0', '--property=TasksMax=16', '--property=CPUQuota=10%',
             '--property=LimitMEMLOCK=65536', '--property=RuntimeMaxSec=60', '/usr/bin/setpriv', '--reuid=62001', '--regid=62001', '--clear-groups',
             '/usr/bin/python3', str(Path(__file__)), 'locker'])
        for _ in range(100):
            if (WORKSPACE / 'cache-lock-ready.json').exists():
                break
            time.sleep(.05)
        assert json.loads((WORKSPACE / 'cache-lock-ready.json').read_text()) == {'locked': True, 'uid': 62001}
        result = run(['/usr/bin/python3', str(Path(__file__)), 'reclaim'], 10)
        report['first_reclaim'] = json.loads(result)
        report['stages']['pinned_after_reclaim'] = snapshot(group)
        current = report['stages']['pinned_after_reclaim']['memory_current']
        assert current >= mmap.PAGESIZE and not report['stages']['pinned_after_reclaim']['populated']
        # No live process has its limit reduced; the retained cache remains attributed to its original empty group.
        bound = min(256 * MIB, ((current + MIB + mmap.PAGESIZE - 1) // mmap.PAGESIZE) * mmap.PAGESIZE)
        (group / 'pids.max').write_text('0')
        (group / 'memory.max').write_text(str(bound))
        report['stages']['bounded_retained'] = snapshot(group)
        assert report['stages']['bounded_retained']['memory_current'] <= bound < 256 * MIB
        assert report['stages']['bounded_retained']['pids_max'] == '0' and not report['stages']['bounded_retained']['populated']
        assert DATA.stat().st_size == 32 * MIB
        run(['systemctl', 'stop', locker_unit])
        for _ in range(40):
            run(['/usr/bin/python3', str(Path(__file__)), 'reclaim'], 10)
            if snapshot(group)['memory_current'] == 0:
                break
            time.sleep(.05)
        report['stages']['after_unlock_reclaim'] = snapshot(group)
        assert report['stages']['after_unlock_reclaim']['memory_current'] == 0
        with DATA.open('rb') as stream:
            assert stream.read(4) == b'xxxx'
        assert DATA.stat().st_size == 32 * MIB and hashlib.sha256(original.read_bytes()).hexdigest() == original_hash
        report.update(passed=True, data_preserved_through_reclaim=True, original_result_unchanged=True)
    except BaseException as error:
        report['failure'] = {'type': type(error).__name__, 'message': str(error)}
        raise
    finally:
        for unit in reversed(units):
            subprocess.run(['systemctl', 'stop', unit], capture_output=True, timeout=5)
        for unit in units:
            status = subprocess.run(['systemctl', 'show', unit, '--property=MainPID', '--property=ActiveState'], capture_output=True, text=True).stdout
            assert 'MainPID=0' in status and 'ActiveState=inactive' in status
        report['exact_units_stopped'] = True
        with (TARGET / 'report.json').open('x') as stream:
            json.dump(report, stream, indent=2)
    print(json.dumps({'passed': True, 'stages': report['stages'], 'data_preserved': True}))


if __name__ == '__main__':
    if sys.argv[1:] == ['producer']:
        producer()
    elif sys.argv[1:] == ['locker']:
        locker()
    elif sys.argv[1:] == ['reclaim']:
        reclaim()
    elif sys.argv[1:] == ['finish']:
        finish()
    else:
        main()
