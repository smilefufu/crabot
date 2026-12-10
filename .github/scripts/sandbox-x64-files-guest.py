"""Same package, normal Admin/Worker file actions and original owner filesystem."""
from pathlib import Path
import hashlib
import json
import os
import subprocess
import traceback

HERE = Path('/var/lib/crabot-x64-qualification')
actual = []


def report(label, value):
    with open('/dev/ttyS0', 'w') as output:
        output.write(label + ' ' + json.dumps(value, sort_keys=True) + '\n')
        output.flush()


step = 'qualified_helper_preflight'
try:
    case = json.loads((HERE / 'input.json').read_bytes())
    base = (HERE / 'base-guest.py').read_bytes()
    assert hashlib.sha256(base).hexdigest() == case['base_guest_sha256']
    marker = b"\nstep = 'guest_preflight'"
    assert base.count(marker) == 1
    # Fixed helpers retain their original install, task and auth semantics.
    exec(compile(base.split(marker)[0], str(HERE / 'base-guest.py'), 'exec'), globals())
    TAG = 'native-x64-files'
    step = 'guest_preflight'
    assert os.getuid() == os.geteuid() == 0 and os.uname().machine == 'x86_64'
    assert Path('/proc/1/comm').read_text().strip() == 'systemd'
    assert os.readlink('/proc/self/ns/mnt') == os.readlink('/proc/1/ns/mnt')
    assert os.cpu_count() == 4 and Path('/sys/fs/cgroup/cgroup.controllers').is_file()
    assert Path('/sys/module/apparmor/parameters/enabled').read_text().strip() == 'Y'
    step = 'same_formal_package_install'
    install()
    step = 'administrator_batch_start'
    started = batch('start', 'start-file-collaboration')
    assert started['exit_code'] == 0 and started['phase'] == 'completed'
    wait_for(lambda: operational_instances(status(), set(ACCOUNTS)), 'two original managed Core instances operational', 100, 1)
    controls = current_cores(rows())
    assert set(controls) == set(ACCOUNTS.values())
    save('controls-file-case', {'batch': started, 'limits': [core_limits(row) for row in controls.values()]})
    actual = pair(True)
    library = (HERE / 'files-library.py').read_bytes()
    assert hashlib.sha256(library).hexdigest() == CASE['files_library_sha256']
    exec(compile(library, str(HERE / 'files-library.py'), 'exec'), globals())
    step = 'real_original_workspace_file_collaboration'
    births = {uid: row['birth'] for uid, row in current_cores(rows()).items()}
    slot = qualify_worker_files(*actual)
    wait_returned()
    assert births == {uid: row['birth'] for uid, row in current_cores(rows()).items()}
    facts = json.loads((LAB / (CASE['tag'] + '-worker-files.json')).read_bytes())
    assert facts['tools'] == ['Write', 'Read', 'Edit', 'Glob', 'Grep']
    artifact = actual[0].work / facts['workspace_relative_file']
    assert artifact.resolve(strict=True) == artifact and artifact.stat().st_uid == actual[0].uid
    assert hashlib.sha256(artifact.read_bytes()).hexdigest() == facts['final_sha256']
    step = 'normal_stop_and_retained_human_artifact'
    stopped = batch('stop', 'stop-file-collaboration')
    assert stopped['exit_code'] == 0 and stopped['phase'] == 'completed'
    wait_returned()
    assert all(row['phase'] == 'idle' for row in current_cores(rows()).values())
    owner_read = subprocess.check_output(['/usr/bin/sudo', '-n', '-H', '-u', actual[0].name,
        '--', '/usr/bin/cat', str(artifact)], timeout=8)
    assert hashlib.sha256(owner_read).hexdigest() == facts['final_sha256']
    save('complete', {'source': EXPECTED_COMMIT, 'seal': SEAL, 'file_facts': facts,
         'file_slot': slot, 'same_original_cores_throughout_work': True,
         'human_file_retained_after_domain_and_instance_stop': True,
         'owner_can_read_after_stop': True, 'final_core_idle_and_work_zero': True,
         'model_is_local_fixture': True, 'real_external_worker_human_approval': False})
except BaseException as error:
    report('CRABOT_X64_FAILED', {'step': step, 'type': type(error).__name__, 'message': str(error)[:500],
         'frames': [{'function': frame.name, 'line': frame.lineno} for frame in traceback.extract_tb(error.__traceback__)]})
    for name in ['install.log', 'lab/start-file-collaboration.log', 'lab/stop-file-collaboration.log']:
        file = HERE / name
        if file.is_file():
            report('CRABOT_X64_DIAGNOSTIC', {'name': name, 'tail': file.read_text(errors='replace')[-2500:]})
    raise
finally:
    for fixture in actual:
        fixture.close()
    subprocess.run(['/usr/bin/systemctl', '--no-block', 'poweroff'], check=False, timeout=10)
