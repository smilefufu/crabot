"""Real systemd ordering: QA must not keep a target waiting for the entire test."""
import ast
import json
import os
from pathlib import Path
import subprocess
import time
import uuid


def run(*arguments):
    return subprocess.check_output(list(arguments), text=True, timeout=15).strip()


def show(name):
    return dict(line.split('=', 1) for line in run('/usr/bin/systemctl', 'show', name,
        '--property=ActiveState,SubState,MainPID,After').splitlines())


def observe(kind):
    assert kind in ('oneshot', 'exec')
    prefix = 'crabot-qa-target-' + uuid.uuid4().hex
    service, target = prefix + '.service', prefix + '.target'
    directory = Path('/run/systemd/system')
    files = {directory / service: '[Unit]\nDescription=Disposable Crabot QA ordering probe\n[Service]\n'
             + 'Type=' + kind + '\nExecStart=/usr/bin/sleep 30\nTimeoutStartSec=15\nTimeoutStopSec=5\n'
             + 'RuntimeMaxSec=35\nMemoryMax=32M\nMemorySwapMax=0\nTasksMax=2\nCPUQuota=5%\n',
             directory / target: '[Unit]\nDescription=Disposable Crabot QA target\nWants=' + service + '\n'}
    created = []
    expected = Path('/usr/bin/sleep').stat()
    seen = set()
    try:
        for path, value in files.items():
            with path.open('x') as output:
                output.write(value)
            created.append(path)
        run('/usr/bin/systemctl', 'daemon-reload')
        run('/usr/bin/systemctl', '--no-block', 'start', target)
        end = time.monotonic() + 8
        while time.monotonic() < end:
            process, group = show(service), show(target)
            if int(process['MainPID']) > 1 and process['ActiveState'] == ('activating' if kind == 'oneshot' else 'active'):
                try:
                    executable = Path('/proc', process['MainPID'], 'exe')
                    seen.add(executable.resolve(strict=True).name)
                    actual = executable.stat()
                    same_program = (actual.st_dev, actual.st_ino) == (expected.st_dev, expected.st_ino)
                    if same_program and (kind == 'oneshot' or group['ActiveState'] == 'active'):
                        break
                except FileNotFoundError:
                    pass
            time.sleep(.05)
        else:
            raise TimeoutError('Original fixed probe did not enter its expected native state')
        actual = Path('/proc', process['MainPID'], 'exe').stat()
        assert (actual.st_dev, actual.st_ino) == (expected.st_dev, expected.st_ino)
        assert service in group['After'].split()
        facts = {'fixture_type': kind, 'fixture_process_still_live': True,
                 'service_state': process['ActiveState'], 'target_state': group['ActiveState'],
                 'native_executable_identity_verified': True, 'observed_executable_names': sorted(seen),
                 'automatic_target_after_dependency': True}
        print('CRABOT_QA_NATIVE_TARGET ' + json.dumps(facts), flush=True)
        return facts
    finally:
        subprocess.run(['/usr/bin/systemctl', 'stop', target, service], stdout=subprocess.DEVNULL,
                       stderr=subprocess.DEVNULL, timeout=15, check=False)
        subprocess.run(['/usr/bin/systemctl', 'reset-failed', target, service], stdout=subprocess.DEVNULL,
                       stderr=subprocess.DEVNULL, timeout=10, check=False)
        for path in created:
            path.unlink()
        run('/usr/bin/systemctl', 'daemon-reload')
        assert not any(path.exists() for path in created)


assert os.getuid() == os.geteuid() == 0 and Path('/proc/1/comm').read_text().strip() == 'systemd'
assert int(os.environ['SUDO_UID']) > 0
source = Path(__file__).with_name('sandbox-x64-materials-host.py')
tree = ast.parse(source.read_text())
unit, = [ast.literal_eval(node.value) for node in ast.walk(tree) if isinstance(node, ast.Assign)
         and any(isinstance(target, ast.Name) and target.id == 'unit' for target in node.targets)]
selected, = [line.removeprefix('Type=') for line in unit.splitlines() if line.startswith('Type=')]
control = observe('oneshot')
assert control['target_state'] != 'active', 'The original oneshot must keep its target waiting'
candidate = observe(selected)
assert candidate['target_state'] == 'active', 'QA must allow the OS target to finish while its test process remains alive'
print('CRABOT_QA_BOOT_TARGET_PREFLIGHT ' + json.dumps({'control': control, 'selected': candidate,
      'no_default_target_changed': True, 'temporary_probe_units_removed': True}), flush=True)
