"""Disposable-VM proof: retire empty role groups while retaining the original domain observer."""
import errno
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import time

ROOT = Path('/var/lib/crabot-qualification')
TARGET = ROOT / 'anchor-retirement-20261126b'
HELPER = ROOT / 'transient-slice-20261126/transient-slice.py'
PREFIX = 'cqanchor20261126b'
MIB = 1048576
assert hashlib.sha256(HELPER.read_bytes()).hexdigest() == '4f90b4f8e514f7c13735bfbc875de091c02ee578ddf9c9d5e8638868345e3805'
spec = importlib.util.spec_from_file_location('transient_fixture', HELPER)
fixture = importlib.util.module_from_spec(spec); spec.loader.exec_module(fixture)
command = fixture.command


def snapshot(facts):
    group = Path('/sys/fs/cgroup' + facts['ControlGroup'])
    return {'memory_current': int((group / 'memory.current').read_text()),
            'memory_max': (group / 'memory.max').read_text().strip(),
            'populated': 'populated 1' in (group / 'cgroup.events').read_text().splitlines(),
            'memory_stat': dict((k, int(v)) for k, v in (line.split() for line in (group / 'memory.stat').read_text().splitlines())),
            'cgroup_stat': dict((k, int(v)) for k, v in (line.split() for line in (group / 'cgroup.stat').read_text().splitlines()))}


def reclaim(facts):
    assert not snapshot(facts)['populated']
    try: (Path('/sys/fs/cgroup' + facts['ControlGroup']) / 'memory.reclaim').write_text(str(96 * MIB))
    except OSError as error: assert error.errno == errno.EAGAIN


def wait_zero(facts, seconds=5):
    samples = []; deadline = time.monotonic() + seconds
    while True:
        reclaim(facts)
        (Path('/sys/fs/cgroup' + facts['ControlGroup']) / 'memory.high').write_text('0')
        value = snapshot(facts); samples.append(value)
        if value['memory_current'] == 0 or time.monotonic() >= deadline: return samples
        time.sleep(.1)


def main():
    assert os.geteuid() == 0 and Path(__file__).resolve().parent == TARGET
    assert (ROOT / '.guest-authorization').read_text() == 'crabot-sandbox-qualification-phase1\n' + Path('/etc/machine-id').read_text().strip() + '\n'
    workspace = ROOT / 'execution-backend-20261125/workspaces/62001/work'
    assert any(line.split(' ')[4] == str(workspace.parent) for line in Path('/proc/self/mountinfo').read_text().splitlines())
    assert os.statvfs(workspace).f_bavail * os.statvfs(workspace).f_frsize > 12 * MIB
    directory = workspace / 'anchor-retirement-study-b'; directory.mkdir(mode=0o700); os.chown(directory, 62001, 62001)
    original_hash = hashlib.sha256((workspace / 'result.txt').read_bytes()).hexdigest()
    data, ready = directory / 'data.bin', directory / 'locked.json'
    report = {'scope': 'original_parent_retained_while_empty_roles_retire', 'boot': Path('/proc/sys/kernel/random/boot_id').read_text().strip(),
              'kernel': os.uname().release, 'checks': [], 'ledger_credit_issued': False, 'product_cleanup_qualified': False}
    units, services = [], []
    try:
        parent = fixture.create(PREFIX + '.slice', 192*MIB, 64, 750000); units.append(parent)
        sibling = PREFIX + '-sibling.service'; services.append(sibling)
        command(['/usr/bin/systemd-run', '--quiet', '--collect', '--unit='+sibling, '--slice='+parent['Id'], '--property=MemoryMax=16M',
                 '--property=MemorySwapMax=0', '--property=TasksMax=4', '--property=CPUQuota=10%', '--property=RuntimeMaxSec=60',
                 '/usr/bin/setpriv', '--reuid=62002', '--regid=62002', '--clear-groups', '/usr/bin/sleep', '50'])
        sibling_pid = command(['/usr/bin/systemctl', 'show', sibling, '--property=MainPID', '--value'])
        assert int(sibling_pid)>1
        for index in range(3):
            domain = fixture.create(PREFIX+'-empty'+str(index)+'.slice', 96*MIB, 24, 350000); units.append(domain)
            roles = [fixture.create(PREFIX+'-empty'+str(index)+'-'+name+'.slice', memory, pids, cpu)
                     for name, memory, pids, cpu in [('work',64*MIB,16,250000),('auxiliary',32*MIB,8,100000)]]
            units.extend(roles); before = snapshot(domain)
            for role in reversed(roles): fixture.stop(role); units.remove(role)
            samples = wait_zero(domain)
            report.setdefault('empty_cycles', []).append({'before':before,'after_roles_retired':samples})
            assert samples[-1]['memory_current'] == 0
            fixture.stop(domain); units.remove(domain)
        report['checks'].append('three_empty_domains_reach_actual_zero_after_roles_retire')
        domain = fixture.create(PREFIX+'-cached.slice', 96*MIB, 24, 350000); units.append(domain)
        work = fixture.create(PREFIX+'-cached-work.slice',64*MIB,16,250000); units.append(work)
        auxiliary = fixture.create(PREFIX+'-cached-auxiliary.slice',32*MIB,8,100000); units.append(auxiliary)
        producer = PREFIX+'-producer.service'; services.append(producer)
        code = "import os; from pathlib import Path; assert os.getuid()==os.getgid()==62001; f=Path("+repr(str(data))+").open('xb'); [f.write(b'x'*1048576) for _ in range(8)]; f.flush(); os.fsync(f.fileno()); f.close()"
        command(['/usr/bin/systemd-run','--quiet','--wait','--pipe','--collect','--unit='+producer,'--slice='+work['Id'],'--property=MemoryMax=32M',
                 '--property=MemorySwapMax=0','--property=TasksMax=8','--property=CPUQuota=25%','--property=RuntimeMaxSec=20',
                 '/usr/bin/setpriv','--reuid=62001','--regid=62001','--clear-groups','/usr/bin/python3','-c',code])
        assert not snapshot(domain)['populated'] and snapshot(domain)['memory_stat']['file']>=8*MIB
        locker = PREFIX+'-locker.service'; services.append(locker)
        code = "import ctypes,mmap,os,signal; from pathlib import Path; assert os.getuid()==os.getgid()==62001; f=Path("+repr(str(data))+").open('r+b'); m=mmap.mmap(f.fileno(),4096); assert ctypes.CDLL(None).mlock(ctypes.c_void_p(ctypes.addressof(ctypes.c_char.from_buffer(m))),ctypes.c_size_t(4096))==0; Path("+repr(str(ready))+").write_text('locked'); signal.pause()"
        command(['/usr/bin/systemd-run','--quiet','--collect','--unit='+locker,'--slice='+parent['Id'],'--property=MemoryMax=32M','--property=MemorySwapMax=0',
                 '--property=TasksMax=8','--property=CPUQuota=10%','--property=LimitMEMLOCK=65536','--property=RuntimeMaxSec=35',
                 '/usr/bin/setpriv','--reuid=62001','--regid=62001','--clear-groups','/usr/bin/python3','-c',code])
        for _ in range(60):
            if ready.exists(): break
            time.sleep(.05)
        assert ready.read_text()=='locked'
        for role in [auxiliary,work]: fixture.stop(role); units.remove(role)
        reclaim(domain); report['locked_after_role_retirement']=snapshot(domain)
        assert report['locked_after_role_retirement']['memory_current']>=4096
        assert command(['/usr/bin/systemctl','is-active',locker])=='active'
        report['checks'].append('retired_role_paths_do_not_hide_foreign_locked_cache_from_original_parent')
        command(['/usr/bin/systemctl','stop',locker])
        report['unlocked_samples']=wait_zero(domain,10)
        report['cached_domain_reached_zero']=report['unlocked_samples'][-1]['memory_current']==0
        assert command(['/usr/bin/systemctl','is-active',sibling])=='active'
        assert command(['/usr/bin/systemctl','show',sibling,'--property=MainPID','--value'])==sibling_pid
        assert snapshot(domain)['memory_max']==str(96*MIB)
        report['checks'].append('B_same_payload_and_original_domain_hard_limit_preserved')
        assert hashlib.sha256(data.read_bytes()).hexdigest()==hashlib.sha256(b'x'*(8*MIB)).hexdigest()
        assert hashlib.sha256((workspace/'result.txt').read_bytes()).hexdigest()==original_hash
        report['checks'].append('new_and_original_results_preserved')
    except BaseException as error:
        report['failure']={'type':type(error).__name__,'message':str(error)}; raise
    finally:
        for name in reversed(services):
            if command(['/usr/bin/systemctl','show',name,'--property=ActiveState','--value'])=='active': command(['/usr/bin/systemctl','stop',name])
            assert command(['/usr/bin/systemctl','show',name,'--property=MainPID','--value'])=='0'
        for facts in reversed(units): fixture.stop(facts)
        report['test_units_retired']=True
        with (TARGET/'report.json').open('x') as output: json.dump(report,output,indent=2)
    print(json.dumps({k:v for k,v in report.items() if k not in ['empty_cycles','unlocked_samples','locked_after_role_retirement']}))


if __name__=='__main__': main()
