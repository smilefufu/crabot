"""Bounded research of a fixed, separately counted residual floor; not a product ledger implementation."""
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import time
import traceback

ROOT = Path('/var/lib/crabot-qualification')
TARGET = ROOT / 'resource-floor-20261126d'
HELPER = ROOT / 'anchor-retirement-20261126b/anchor-retirement.py'
PREFIX = 'cqfloor20261126d'
MIB = 1048576
FLOOR, LOAN, OTHER = 4*MIB, 96*MIB, 32*MIB
assert hashlib.sha256(HELPER.read_bytes()).hexdigest() == 'ae62784346b935dd7c24eec05872a93ac346deef6cb87c60fa44b8bfc21aabf8'
spec = importlib.util.spec_from_file_location('anchor_fixture', HELPER)
base = importlib.util.module_from_spec(spec); spec.loader.exec_module(base)
command, snapshot, reclaim = base.command, base.snapshot, base.reclaim


def properties(unit, memory, pids, high):
    command(['/usr/bin/systemctl','set-property','--runtime',unit,'MemoryMax='+str(memory),'MemorySwapMax=0','TasksMax='+str(pids)]+(['MemoryHigh=infinity'] if high=='infinity' else []))
    facts = command(['/usr/bin/systemctl','show',unit,'--property=Job','--property=ControlGroup'])
    assert 'Job=\n' in facts+'\n'


def clean_sample(slot, seconds):
    values=[]; deadline=time.monotonic()+seconds
    assert not snapshot(slot)['populated']
    while True:
        reclaim(slot)
        (Path('/sys/fs/cgroup'+slot['ControlGroup'])/'memory.high').write_text('0')
        value=snapshot(slot); values.append(value)
        if value['memory_current']<=FLOOR or time.monotonic()>=deadline: return values
        time.sleep(.1)


def seal(slot):
    actual=snapshot(slot)
    assert not actual['populated'] and actual['memory_current']<=FLOOR
    properties(slot['Id'],FLOOR,1,'0')
    actual=snapshot(slot)
    actual['memory_high_after_systemd']=(Path('/sys/fs/cgroup'+slot['ControlGroup'])/'memory.high').read_text().strip()
    assert not actual['populated'] and actual['memory_current']<=FLOOR and actual['memory_max']==str(FLOOR)
    return actual


def wait_reusable(slot):
    deadline=time.monotonic()+10
    while True:
        reclaim(slot); actual=snapshot(slot)
        if actual['cgroup_stat']['nr_descendants']==actual['cgroup_stat']['nr_dying_descendants']==0: return actual
        assert time.monotonic()<deadline, 'old cgroup controllers still retained; do not reuse slot'
        time.sleep(.1)


def main():
    assert os.geteuid()==0 and Path(__file__).resolve().parent==TARGET
    assert (ROOT/'.guest-authorization').read_text()=='crabot-sandbox-qualification-phase1\n'+Path('/etc/machine-id').read_text().strip()+'\n'
    workspace=ROOT/'execution-backend-20261125/workspaces/62001/work'
    assert any(line.split(' ')[4]==str(workspace.parent) for line in Path('/proc/self/mountinfo').read_text().splitlines())
    assert os.statvfs(workspace).f_bavail*os.statvfs(workspace).f_frsize>12*MIB
    directory=workspace/'resource-floor-study-d';directory.mkdir(mode=0o700);os.chown(directory,62001,62001)
    original_hash=hashlib.sha256((workspace/'result.txt').read_bytes()).hexdigest()
    data,ready=directory/'data.bin',directory/'locked.json'
    report={'scope':'fixed_floor_and_hard_cap_accounting_model_only','boot':Path('/proc/sys/kernel/random/boot_id').read_text().strip(),'checks':[],
            'fixed_floor_bytes_per_slot':FLOOR,'work_loan_bytes':LOAN,'cycles':[],'product_ledger_credit_issued':False,'product_integration_qualified':False}
    units,services=[],[]
    try:
        parent=base.fixture.create(PREFIX+'.slice',192*MIB,96,750000);units.append(parent)
        a=base.fixture.create(PREFIX+'-a.slice',FLOOR+LOAN,32,500000);units.append(a)
        b=base.fixture.create(PREFIX+'-b.slice',FLOOR+OTHER,16,250000);units.append(b)
        sibling=PREFIX+'-sibling.service';services.append(sibling)
        command(['/usr/bin/systemd-run','--quiet','--collect','--unit='+sibling,'--slice='+b['Id'],'--property=MemoryMax=16M','--property=MemorySwapMax=0',
                 '--property=TasksMax=4','--property=CPUQuota=10%','--property=RuntimeMaxSec=110','/usr/bin/setpriv','--reuid=62002','--regid=62002','--clear-groups','/usr/bin/sleep','100'])
        sibling_pid=command(['/usr/bin/systemctl','show',sibling,'--property=MainPID','--value']);assert int(sibling_pid)>1
        def sibling_unchanged():
            assert command(['/usr/bin/systemctl','is-active',sibling])=='active'
            assert command(['/usr/bin/systemctl','show',sibling,'--property=MainPID','--value'])==sibling_pid
            assert snapshot(b)['memory_max']==str(FLOOR+OTHER)
        for index in range(4):
            if index:
                report.setdefault('reuse_checks',[]).append(wait_reusable(a))
                properties(a['Id'],FLOOR+LOAN,32,'infinity')
            # The model holds A's complete loan before increasing its cap or creating a domain.
            assert int(snapshot(a)['memory_max'])+int(snapshot(b)['memory_max'])==2*FLOOR+LOAN+OTHER<=192*MIB
            domain=base.fixture.create(PREFIX+'-a-d'+str(index)+'.slice',96*MIB,24,350000);units.append(domain)
            work=base.fixture.create(PREFIX+'-a-d'+str(index)+'-work.slice',64*MIB,16,250000);units.append(work)
            aux=base.fixture.create(PREFIX+'-a-d'+str(index)+'-auxiliary.slice',32*MIB,8,100000);units.append(aux)
            if index==3:
                producer=PREFIX+'-producer.service';services.append(producer)
                code="import os; from pathlib import Path; assert os.getuid()==os.getgid()==62001; f=Path("+repr(str(data))+").open('xb'); [f.write(b'x'*1048576) for _ in range(8)]; f.flush(); os.fsync(f.fileno()); f.close()"
                command(['/usr/bin/systemd-run','--quiet','--wait','--pipe','--collect','--unit='+producer,'--slice='+work['Id'],'--property=MemoryMax=32M',
                         '--property=MemorySwapMax=0','--property=TasksMax=8','--property=CPUQuota=25%','--property=RuntimeMaxSec=20',
                         '/usr/bin/setpriv','--reuid=62001','--regid=62001','--clear-groups','/usr/bin/python3','-c',code])
                locker=PREFIX+'-locker.service';services.append(locker)
                code="import ctypes,mmap,os,signal; from pathlib import Path; assert os.getuid()==os.getgid()==62001; f=Path("+repr(str(data))+").open('r+b'); m=mmap.mmap(f.fileno(),8388608); assert ctypes.CDLL(None).mlock(ctypes.c_void_p(ctypes.addressof(ctypes.c_char.from_buffer(m))),ctypes.c_size_t(8388608))==0; Path("+repr(str(ready))+").write_text('locked'); signal.pause()"
                command(['/usr/bin/systemd-run','--quiet','--collect','--unit='+locker,'--slice='+b['Id'],'--property=MemoryMax=32M','--property=MemorySwapMax=0',
                         '--property=TasksMax=8','--property=CPUQuota=10%','--property=LimitMEMLOCK=16777216','--property=RuntimeMaxSec=40',
                         '/usr/bin/setpriv','--reuid=62001','--regid=62001','--clear-groups','/usr/bin/python3','-c',code])
                for _ in range(60):
                    if ready.exists(): break
                    time.sleep(.05)
                assert ready.read_text()=='locked'
            before=snapshot(domain)
            for role in [aux,work,domain]:base.fixture.stop(role);units.remove(role)
            samples=clean_sample(a,2)
            if index==3:
                assert samples[-1]['memory_current']>=8*MIB>FLOOR
                assert snapshot(a)['memory_max']==str(FLOOR+LOAN)
                sibling_unchanged();assert command(['/usr/bin/systemctl','is-active',locker])=='active'
                report['blocked_large_residual']={'actual':samples[-1],'loan_model_still_held':LOAN,'cap_not_lowered':True,'B_same_process':True}
                report['checks'].append('oversized_locked_residual_refuses_return_and_keeps_original_cap')
                command(['/usr/bin/systemctl','stop',locker]);samples+=clean_sample(a,10)
            after=seal(a);sibling_unchanged()
            # Return in the model only after the physical parent cap was reduced and read back.
            assert int(snapshot(a)['memory_max'])+int(snapshot(b)['memory_max'])==2*FLOOR+OTHER
            report['cycles'].append({'index':index,'original_domain_before_retirement':before,'after_seal':after,'model_loan_returned':LOAN,'B_same_process':True})
        report['checks'].append('three_empty_and_one_real_cache_cycle_sealed_before_model_loan_return')
        report['checks'].append('fixed_floor_reused_without_retired_controller_overlap_or_sibling_cap_change')
        assert hashlib.sha256(data.read_bytes()).hexdigest()==hashlib.sha256(b'x'*(8*MIB)).hexdigest()
        assert hashlib.sha256((workspace/'result.txt').read_bytes()).hexdigest()==original_hash
        report['checks'].append('new_and_original_result_bytes_preserved')
        # A's cap has already shrunk; give its model loan to a new actual B workload.
        properties(b['Id'],FLOOR+OTHER+LOAN,40,'infinity')
        assert int(snapshot(a)['memory_max'])+int(snapshot(b)['memory_max'])==2*FLOOR+OTHER+LOAN<=192*MIB
        borrower=PREFIX+'-borrower.service';services.append(borrower)
        code="import os,json; from pathlib import Path; assert os.getuid()==os.getgid()==62002; value=bytearray(48*1048576); print(json.dumps({'uid':os.getuid(),'bytes':len(value),'group':Path('/proc/self/cgroup').read_text().strip()}))"
        output=command(['/usr/bin/systemd-run','--quiet','--wait','--pipe','--collect','--unit='+borrower,'--slice='+b['Id'],'--property=MemoryMax=80M',
                        '--property=MemorySwapMax=0','--property=TasksMax=8','--property=CPUQuota=25%','--property=RuntimeMaxSec=15',
                        '/usr/bin/setpriv','--reuid=62002','--regid=62002','--clear-groups','/usr/bin/python3','-c',code])
        report['actual_B_borrower']=json.loads(output)
        assert report['actual_B_borrower']=={'uid':62002,'bytes':48*MIB,'group':'0::'+b['ControlGroup']+'/'+borrower}
        assert command(['/usr/bin/systemctl','is-active',sibling])=='active'
        assert command(['/usr/bin/systemctl','show',sibling,'--property=MainPID','--value'])==sibling_pid
        report['checks'].append('released_A_model_loan_funds_real_B_48MiB_workload_without_stopping_existing_B')

    except BaseException as error:
        report['failure']={'type':type(error).__name__,'message':str(error),'frames':[{'file':Path(frame.filename).name,'line':frame.lineno} for frame in traceback.extract_tb(error.__traceback__)]};raise
    finally:
        for name in reversed(services):
            if command(['/usr/bin/systemctl','show',name,'--property=ActiveState','--value'])=='active':command(['/usr/bin/systemctl','stop',name])
            assert command(['/usr/bin/systemctl','show',name,'--property=MainPID','--value'])=='0'
        for facts in reversed(units):base.fixture.stop(facts)
        report['test_units_retired']=True
        with (TARGET/'report.json').open('x') as output:json.dump(report,output,indent=2)
    print(json.dumps({k:v for k,v in report.items() if k not in ['cycles','reuse_checks','blocked_large_residual']}))


if __name__=='__main__':main()
