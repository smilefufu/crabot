"""Prepare only this disposable qualified guest for the original authenticated UI flow."""
from pathlib import Path
import hashlib, json, os, subprocess, traceback

HERE = Path('/var/lib/crabot-x64-qualification')
actual = []
step = 'helper_preflight'
try:
    case = json.loads((HERE / 'input.json').read_bytes())
    base = (HERE / 'base-guest.py').read_bytes()
    assert hashlib.sha256(base).hexdigest() == case['base_guest_sha256']
    marker = b"\nstep = 'guest_preflight'"
    assert base.count(marker) == 1
    exec(compile(base.split(marker)[0], str(HERE / 'base-guest.py'), 'exec'), globals())
    assert os.getuid() == os.geteuid() == 0 and os.uname().machine == 'x86_64'
    assert Path('/proc/1/comm').read_text().strip() == 'systemd'
    assert os.readlink('/proc/self/ns/mnt') == os.readlink('/proc/1/ns/mnt')
    assert os.cpu_count() == 4 and Path('/sys/fs/cgroup/cgroup.controllers').is_file()
    assert Path('/sys/module/apparmor/parameters/enabled').read_text().strip() == 'Y'
    step = 'formal_install'
    install()
    step = 'original_batch_start'
    started = batch('start', 'start-desktop-case')
    assert started['exit_code'] == 0 and started['phase'] == 'completed'
    wait_for(lambda: operational_instances(status(), set(ACCOUNTS)), 'original two instances operational', 100, 1)
    actual = pair(True)
    for fixture in actual:
        fixture.close()
    actual = []
    wait_returned()
    current = current_cores(rows())
    save('desktop-setup', {'source': EXPECTED_COMMIT, 'seal': SEAL, 'original_batch': started,
         'controls': [core_limits(row) for row in current.values()]})
    machine = Path('/etc/machine-id').read_text().strip()
    authorization = HERE / '.guest-authorization'
    authorization.write_text('crabot-sandbox-qualification-phase1\n' + machine)
    authorization.chmod(0o600)
    ready = {'machine': machine, 'boot': Path('/proc/sys/kernel/random/boot_id').read_text().strip(),
             'seal': SEAL, 'source': EXPECTED_COMMIT}
    (HERE / 'desktop-ready.json').write_text(json.dumps(ready) + '\n')
except BaseException as error:
    with open('/dev/ttyS0', 'w') as output:
        output.write('CRABOT_X64_FAILED ' + json.dumps({'step': step, 'type': type(error).__name__,
            'message': str(error)[:400], 'frames': [{'function': f.name, 'line': f.lineno}
                for f in traceback.extract_tb(error.__traceback__)]}) + '\n')
    subprocess.run(['/usr/bin/systemctl', '--no-block', 'poweroff'], check=False, timeout=10)
    raise
finally:
    for fixture in actual:
        fixture.close()
