"""Original native connection refusal and explicit warm repair, on the qualified x64 package."""
from pathlib import Path
import hashlib,json,os,subprocess,traceback,types
HERE = Path('/var/lib/crabot-x64-qualification')
actual = []
step = 'warm_preflight'


def zero_work(state):
    assert not domains_active(state) and not any(kind == 'commitment' or kind == 'work_slot' and row.get('lease') for kind,row in state)


def baseline(name):
    global actual
    started = batch('start', name + '-start')
    assert started['exit_code'] == 0 and started['phase'] == 'completed'
    wait_for(lambda: operational_instances(status(), set(ACCOUNTS)), 'both original instances after warm repair', 100, 1)
    controls = [core_limits(row) for row in current_cores(rows()).values()]
    actual = pair(False)
    first, one = git_round(actual, name + '-1')
    second, two = git_round(actual, name + '-2')
    for before, after in zip(first, second):
        assert before[2]['baseline_id'] == after[2]['baseline_id'] and before[0]['domain_id'] != after[0]['domain_id']
        assert before[1]['resources'] == after[1]['resources'] and before[2]['lease']['lease_id'] != after[2]['lease']['lease_id']
    for fixture in actual:
        fixture.close()
    actual = []
    stopped = batch('stop', name + '-stop')
    assert stopped['exit_code'] == 0 and stopped['phase'] == 'completed'
    wait_returned()
    zero_work(rows())
    assert all(row['phase'] == 'idle' for row in current_cores(rows()).values())
    save(name,{'controls':controls,'rounds':[one,two],'new_domains_and_leases_same_slots':True,'final_Core_idle_work_zero':True})


try:
    case = json.loads((HERE / 'input.json').read_bytes())
    base = (HERE / 'base-guest.py').read_bytes()
    assert hashlib.sha256(base).hexdigest() == case['base_guest_sha256']
    marker = b"\nstep = 'guest_preflight'"
    assert base.count(marker) == 1
    exec(compile(base.split(marker)[0], str(HERE / 'base-guest.py'), 'exec'), globals())
    TAG = 'native-x64-warm-repair'
    assert os.getuid() == os.geteuid() == 0 and os.uname().machine == 'x86_64'
    assert Path('/proc/1/comm').read_text().strip() == 'systemd' and os.cpu_count() == 4
    assert os.readlink('/proc/self/ns/mnt') == os.readlink('/proc/1/ns/mnt')
    assert Path('/sys/fs/cgroup/cgroup.controllers').is_file()
    assert Path('/sys/module/apparmor/parameters/enabled').read_text().strip() == 'Y'
    if not (HERE / 'before-warm-boot.json').exists():
        step = 'same_formal_install'
        install()
        started = batch('start','warm-initial-start')
        assert started['exit_code'] == 0 and started['phase'] == 'completed'
        wait_for(lambda:operational_instances(status(),set(ACCOUNTS)), 'original two instances before cold boot',100,1)
        actual = pair(True)
        for fixture in actual:
            fixture.close()
        actual = []
        stopped = batch('stop','warm-initial-stop')
        assert stopped['exit_code'] == 0 and stopped['phase'] == 'completed'
        wait_returned()
        save('before-warm-boot',{'source':EXPECTED_COMMIT,'seal':SEAL,'boot':Path('/proc/sys/kernel/random/boot_id').read_text().strip()})
    else:
        load_fixture()
        step = 'original_cold_recovery'
        def ready():
            file = STATE / 'boot-recovery.json'
            if not file.exists():
                return False
            record = json.loads(file.read_bytes())['current']
            return (record['phase'] == 'prepared' and len(record['steps']) == 13
                    and all(row['status'] == 'completed' for row in record['steps'])
                    and record['binding']['core_id'] == SEAL
                    and record['binding']['boot_id'] == Path('/proc/sys/kernel/random/boot_id').read_text().strip())
        wait_for(ready,'original thirteen-step cold recovery',240,1)
        wait_for(lambda:operational_instances(status(),{A}),'original autostart before warm fault',120,1)
        launch = {'machine':CASE['machine_id'],'seal':SEAL,'boot':Path('/proc/sys/kernel/random/boot_id').read_text().strip()}
        assert json.loads((HERE / 'before-warm-boot.json').read_bytes())['boot'] != launch['boot']
        raw = (HERE / 'warm-case.py').read_bytes()
        assert hashlib.sha256(raw).hexdigest() == CASE['warm_case_sha256']
        step = 'original_native_server_refusal_and_explicit_warm_repair'
        exec(compile(raw,str(HERE / 'warm-case.py'),'exec'),globals())
        final = json.loads((HERE / 'connection-repaired.json').read_bytes())
        assert final['final_Core_idle_work_zero'] and final['original_quota_preserved_until_verified_exit']
        assert final['no_product_file_or_runtime_parameter_patched'] and final['no_backend_observer_or_transport_mock']
        zero_work(rows())
        assert not inventory() and all(row['phase'] == 'idle' for row in current_cores(rows()).values())
        save('complete',{'source':EXPECTED_COMMIT,'seal':SEAL,'original_actual_connection_refusal_and_explicit_warm_repair':True,
            'old_charge_retained_until_original_exit_proven':True,'new_start_rejected_before_settlement':True,
            'dual_Git_and_durable_delivery_after_repair':True,'final_Core_idle_work_zero':True,'model_is_local_fixture':True})
except BaseException as error:
    with open('/dev/ttyS0','w') as output:
        output.write('CRABOT_X64_FAILED ' + json.dumps({'step':step,'type':type(error).__name__,'message':str(error)[:400],
            'frames':[{'function':row.name,'line':row.lineno} for row in traceback.extract_tb(error.__traceback__)]})+'\n')
    raise
finally:
    for fixture in actual:
        fixture.close()
    subprocess.run(['/usr/bin/systemctl','--no-block','poweroff'],check=False,timeout=10)
