"""Original bounded Work hard-limit case on the exact qualified x64 archive."""
from pathlib import Path
import hashlib,json,os,subprocess,traceback
HERE = Path('/var/lib/crabot-x64-qualification')
case = json.loads((HERE / 'input.json').read_bytes())
base = (HERE / 'base-guest.py').read_bytes()
assert hashlib.sha256(base).hexdigest() == case['base_guest_sha256']
marker = b"\nstep = 'guest_preflight'"
assert base.count(marker) == 1
exec(compile(base.split(marker)[0], str(HERE / 'base-guest.py'), 'exec'), globals())
actual = []
step = 'hard_limit_preflight'

try:
    assert os.getuid() == os.geteuid() == 0 and os.uname().machine == 'x86_64'
    assert Path('/proc/1/comm').read_text().strip() == 'systemd' and os.cpu_count() == 4
    assert os.readlink('/proc/self/ns/mnt') == os.readlink('/proc/1/ns/mnt')
    assert Path('/sys/fs/cgroup/cgroup.controllers').is_file()
    assert Path('/sys/module/apparmor/parameters/enabled').read_text().strip() == 'Y'
    step = 'same_formal_package_install'
    install()
    limited = (HERE / 'limits-library.py').read_bytes()
    assert hashlib.sha256(limited).hexdigest() == CASE['limits_library_sha256']
    exec(compile(limited, str(HERE / 'limits-library.py'), 'exec'), globals())
    step = 'original_batch_start'
    started = batch('start', 'start-hard-limit-case')
    assert started['exit_code'] == 0 and started['phase'] == 'completed'
    wait_for(lambda: operational_instances(status(), set(ACCOUNTS)), 'two original instances before hard-limit sample', 100, 1)
    actual = pair(True)
    for fixture in actual:
        fixture.close()
    actual = []
    CGROUP = Path('/sys/fs/cgroup')
    sealed = profile()
    WORK = {key:sum(sealed['workload'][role][key] for role in ('work','auxiliary')) for key in ('memory_bytes','pids')}
    BASE_SLOT = sealed['work_baseline']
    assert WORK == {'memory_bytes':1476395008,'pids':224}
    a = ShellFixture(A)
    actual.append(a)
    b = CataloguedFixture(B)
    actual.append(b)
    for fixture in actual:
        key = LAB / fixture.name / 'fixture-password-rotated'
        assert key.resolve(strict=True) == key and key.stat().st_uid == 0 and key.stat().st_mode & 0o077 == 0
        fixture.token = fixture.api('POST','/auth/login',{'password':key.read_text().strip()})['token']
        fixture.git_id, = [item['id'] for item in fixture.api('GET','/mcp-servers') if item['name']=='git' and item['enabled']]
        fixture.ready()
    step = 'actual_bounded_work_thresholds_with_sibling_Git'
    proof = qualify(a,b)
    save('hard-limit-observation',proof)
    measured = proof['workload']
    assert measured['cpu_throttled_delta'] > 0 and measured['pids_refused_delta'] > 0
    assert measured['cgroup_oom_kill_delta'] > 0 and measured['same_live_core_and_agent']
    program = measured['program_result']
    assert program['cpu_children'] == 2 and program['pids_refused'] == 'EAGAIN'
    assert 0 < program['bounded_processes'] <= 228 and program['memory'] == {'code':None,'signal':'SIGKILL'}
    assert proof['sibling']['same_dom_with_live_git_during_test'] and proof['sibling']['git_tool_result']
    assert proof['sibling']['durable_git']['durable_admin_receipt'] and proof['all_work_returned_while_cores_live']
    for fixture in actual:
        if isinstance(fixture,ShellFixture):
            fixture.case['kill_allowed'].set()
        fixture.close()
    actual = []
    stopped = batch('stop','stop-hard-limit-case')
    assert stopped['exit_code'] == 0 and stopped['phase'] == 'completed'
    wait_returned()
    assert all(row['phase'] == 'idle' for row in current_cores(rows()).values())
    save('complete',{'source':EXPECTED_COMMIT,'seal':SEAL,'actual_CPU_throttling':True,
        'actual_PIDs_refusal':True,'actual_memory_child_OOM_kill':True,'sibling_real_Git_and_durable_delivery':True,
        'same_live_Core_and_Agent_during_sample':True,'final_Core_idle_work_zero':True,'model_is_local_fixture':True})
except BaseException as error:
    emit('CRABOT_X64_FAILED',{'step':step,'type':type(error).__name__,'message':str(error)[:400],
        'frames':[{'function':row.name,'line':row.lineno} for row in traceback.extract_tb(error.__traceback__)]})
    raise
finally:
    for fixture in actual:
        if isinstance(fixture,ShellFixture):
            fixture.case['kill_allowed'].set()
        fixture.close()
    subprocess.run(['/usr/bin/systemctl','--no-block','poweroff'],check=False,timeout=10)
