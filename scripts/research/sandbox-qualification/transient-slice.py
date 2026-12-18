"""Bounded VM qualification of systemd transient slice limits and metadata collection."""
import json
import os
from pathlib import Path
import subprocess
import time

ROOT = Path('/var/lib/crabot-qualification')
TARGET = ROOT / 'transient-slice-20261126'
PREFIX = 'cqtransient20261126'
MIB = 1048576


def command(arguments):
    return subprocess.run(arguments, check=True, timeout=5, capture_output=True, text=True,
                          env={'PATH': '/usr/bin:/bin:/usr/sbin:/sbin', 'LANG': 'C'}).stdout.strip()


def create(unit, memory, pids, cpu):
    properties = [('MemoryAccounting', 'b', 'true'), ('CPUAccounting', 'b', 'true'), ('TasksAccounting', 'b', 'true'),
                  ('MemoryMax', 't', str(memory)), ('MemorySwapMax', 't', '0'), ('TasksMax', 't', str(pids)),
                  ('CPUWeight', 't', '100'), ('CPUQuotaPerSecUSec', 't', str(cpu)), ('CPUQuotaPeriodUSec', 't', '100000'),
                  ('StopWhenUnneeded', 'b', 'false'), ('CollectMode', 's', 'inactive-or-failed')]
    args = ['/usr/bin/busctl', '--system', 'call', 'org.freedesktop.systemd1', '/org/freedesktop/systemd1',
            'org.freedesktop.systemd1.Manager', 'StartTransientUnit', 'ssa(sv)a(sa(sv))', unit, 'fail', str(len(properties))]
    for entry in properties:
        args.extend(entry)
    command(args + ['0'])
    command(['/usr/bin/systemctl', 'start', unit])
    text = command(['/usr/bin/systemctl', 'show', unit, '--property=Id', '--property=Transient', '--property=FragmentPath', '--property=ControlGroup'])
    facts = dict(line.split('=', 1) for line in text.splitlines())
    assert facts['Id'] == unit and facts['Transient'] == 'yes'
    assert facts['FragmentPath'] == '/run/systemd/transient/' + unit
    group = Path('/sys/fs/cgroup' + facts['ControlGroup'])
    assert (group / 'memory.max').read_text().strip() == str(memory)
    assert (group / 'memory.swap.max').read_text().strip() == '0'
    assert (group / 'pids.max').read_text().strip() == str(pids)
    assert (group / 'cpu.max').read_text().strip() == str(cpu // 10) + ' 100000'
    for directory in ['/run/systemd/system.control/', '/run/systemd/system/', '/etc/systemd/system/']:
        assert not Path(directory + unit + '.d').exists()
    return facts


def stop(facts):
    group = Path('/sys/fs/cgroup' + facts['ControlGroup'])
    if group.exists():
        assert 'populated 0' in (group / 'cgroup.events').read_text().splitlines()
    command(['/usr/bin/systemctl', 'stop', facts['Id']])
    deadline = time.monotonic() + 3
    while time.monotonic() < deadline and (group.exists() or Path(facts['FragmentPath']).exists()):
        time.sleep(.05)
    assert not group.exists() and not Path(facts['FragmentPath']).exists()


def main():
    assert os.geteuid() == 0 and Path(__file__).resolve().parent == TARGET
    assert (ROOT / '.guest-authorization').read_text() == 'crabot-sandbox-qualification-phase1\n' + Path('/etc/machine-id').read_text().strip() + '\n'
    units = []
    report = {'scope': 'transient_slice_primitive_only', 'boot': Path('/proc/sys/kernel/random/boot_id').read_text().strip(), 'checks': []}
    try:
        parent = create(PREFIX + '.slice', 128 * MIB, 32, 500000); units.append(parent)
        work = create(PREFIX + '-work.slice', 64 * MIB, 16, 250000); units.append(work)
        sibling = create(PREFIX + '-sibling.slice', 32 * MIB, 8, 100000); units.append(sibling)
        report['limits'] = [parent, work, sibling]
        report['checks'].append('transient_limits_read_back_without_control_or_persistent_dropins')
        try:
            create(work['Id'], 8 * MIB, 4, 100000)
            raise AssertionError('duplicate transient unit replaced its existing owner')
        except subprocess.CalledProcessError:
            pass
        assert (Path('/sys/fs/cgroup' + work['ControlGroup']) / 'memory.max').read_text().strip() == str(64 * MIB)
        report['checks'].append('duplicate_does_not_replace_existing_limits')
        stop(work); units.remove(work)
        assert command(['/usr/bin/systemctl', 'is-active', sibling['Id']]) == 'active'
        assert (Path('/sys/fs/cgroup' + sibling['ControlGroup']) / 'memory.max').read_text().strip() == str(32 * MIB)
        report['checks'].append('stopped_scope_metadata_collected_and_sibling_preserved')
    except BaseException as error:
        report['failure'] = {'type': type(error).__name__, 'message': str(error)}
        raise
    finally:
        for facts in reversed(units):
            stop(facts)
        report['all_test_units_collected'] = True
        with (TARGET / 'report.json').open('x') as output:
            json.dump(report, output, indent=2)
    print(json.dumps(report))


if __name__ == '__main__':
    main()
