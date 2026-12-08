"""P09 native installation witness. Run only in the disposable KVM guest after transfer approval."""
import hashlib
import json
import os
from pathlib import Path
import stat
import subprocess
import time
import traceback

ARCHIVE_BYTES = 1789732387
ARCHIVE_SHA256 = '2241466572cfcb545a7a699b8e6d072c8726fbcbeb824fece907cdc5d1748c59'
CORE_ID = '3581788172b4026ecfef5bfe8827d5eb64189c65451608290bc304c2e93fee67'
INSTALL_STEPS = ['state', 'account', 'credentials', 'configuration', 'units', 'platform_parent',
                 'infrastructure_parent', 'helpers_parent', 'object_capacity', 'security_policy',
                 'anchor', 'engine', 'images', 'uplink', 'server']

def emit(label, value):
    with open('/dev/ttyS0', 'w') as output:
        output.write(label + ' ' + json.dumps(value, sort_keys=True) + '\n')
        output.flush()

environment = {'PATH': '/usr/sbin:/usr/bin:/sbin:/bin', 'LANG': 'C.UTF-8', 'DEBIAN_FRONTEND': 'noninteractive'}

def run(*arguments, timeout=15, check=True):
    return subprocess.run(arguments, capture_output=True, text=True, check=check, timeout=timeout, env=environment, cwd='/')

step = 'native_guest'
install_log = Path('/root/crabot-p09-native-install.log')
try:
    assert os.geteuid() == 0 and os.uname().machine == 'x86_64'
    assert Path('/proc/1/comm').read_text().strip() == 'systemd'
    assert os.readlink('/proc/self/ns/mnt') == os.readlink('/proc/1/ns/mnt')
    assert os.cpu_count() == 4 and Path('/sys/fs/cgroup/cgroup.controllers').is_file()
    assert Path('/sys/module/apparmor/parameters/enabled').read_text().strip() == 'Y'
    assert not any(path.exists() for path in (Path('/opt/crabot'), Path('/etc/crabot'), Path('/var/lib/crabot-execution')))
    step = 'os_dependencies'
    run('/usr/bin/apt-get', 'update', '-qq', timeout=180)
    run('/usr/bin/apt-get', 'install', '-y', '--no-install-recommends', 'apparmor', 'iproute2', 'iptables',
        'logrotate', 'ca-certificates', timeout=180)
    step = 'read_only_package'
    device = Path('/dev/vdc')
    assert stat.S_ISBLK(device.stat().st_mode)
    assert Path('/sys/class/block/vdc/ro').read_text().strip() == '1'
    padding_bytes = (-ARCHIVE_BYTES) % 512
    carrier_bytes = int(Path('/sys/class/block/vdc/size').read_text().strip()) * 512
    assert carrier_bytes == ARCHIVE_BYTES + padding_bytes
    sha = hashlib.sha256()
    remaining = ARCHIVE_BYTES
    digest_started = time.monotonic()
    with device.open('rb', buffering=0) as source:
        while remaining:
            data = source.read(min(8 * 1024**2, remaining))
            assert data
            remaining -= len(data)
            sha.update(data)
        assert source.read(padding_bytes) == bytes(padding_bytes) and not source.read(1)
    assert sha.hexdigest() == ARCHIVE_SHA256
    digest_seconds = round(time.monotonic() - digest_started, 3)
    step = 'extract_package'
    source = Path('/root/crabot-p09-native-input')
    source.mkdir(mode=0o700)
    extract_started = time.monotonic()
    run('/usr/bin/tar', '--extract', '--gzip', '--file=' + str(device), '--directory=' + str(source), '--no-same-owner', timeout=180)
    extract_seconds = round(time.monotonic() - extract_started, 3)
    step = 'formal_installer'
    descriptor = os.open(install_log, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_CLOEXEC, 0o600)
    started = time.monotonic()
    with os.fdopen(descriptor, 'wb') as output:
        installation = subprocess.run(['/usr/bin/bash', str(source / 'install.sh'), '--system'],
                                      stdin=subprocess.DEVNULL, stdout=output, stderr=subprocess.STDOUT,
                                      cwd='/', env=environment, timeout=900)
        output.flush()
        os.fsync(output.fileno())
    installation_seconds = round(time.monotonic() - started, 3)
    assert installation.returncode == 0
    assert '平台首次准备已完成，正式控制入口已核验' in install_log.read_text(errors='replace')
    step = 'prepared_record'
    selected = Path('/opt/crabot/current-core').read_text().strip()
    assert selected == CORE_ID
    core = Path('/opt/crabot/releases') / CORE_ID
    record_file = Path('/var/lib/crabot-execution-install.json')
    record = json.loads(record_file.read_text())
    assert record['phase'] == 'prepared' and record['binding']['core_id'] == CORE_ID
    assert record['binding']['boot_id'] == Path('/proc/sys/kernel/random/boot_id').read_text().strip()
    assert [item['step'] for item in record['steps']] == INSTALL_STEPS
    assert all(item['status'] == 'completed' for item in record['steps'])
    profile = json.loads((core / 'execution-profile.json').read_text())
    assert profile['arch'] == 'amd64'
    roles = {'control': 'crabot-execution.service', 'anchor': 'crabot-execution-network.service',
             'engine': 'crabot-execution-engine.service', 'uplink': 'crabot-execution-uplink.service',
             'server': 'crabot-execution-server.service'}
    services = {}
    for role, unit in roles.items():
        step = 'service:' + role
        facts = dict(line.split('=', 1) for line in run('/usr/bin/systemctl', 'show', unit,
                     '--property=ActiveState,MainPID,InvocationID,ControlGroup').stdout.splitlines() if '=' in line)
        assert facts['ActiveState'] == 'active' and int(facts['MainPID']) > 0
        group = Path('/sys/fs/cgroup') / facts['ControlGroup'].lstrip('/')
        limits = {name: (group / name).read_text().strip() for name in ('memory.max', 'memory.swap.max', 'pids.max', 'cpu.max')}
        budget = profile['services'][role]
        assert int(limits['memory.max']) == budget['memory_bytes'] and limits['memory.swap.max'] == '0'
        assert int(limits['pids.max']) == budget['pids']
        quota, period = map(int, limits['cpu.max'].split())
        assert quota * 1000000000 == period * budget['nano_cpus']
        services[role] = {'unit': unit, 'main_pid': int(facts['MainPID']), 'invocation_id': facts['InvocationID'],
                          'control_group': facts['ControlGroup'], 'limits': limits}
    step = 'existing_architecture_gate'
    gate = run(str(core / '.product-runtime/node/bin/node'), '--input-type=module', '-e',
               'const m=await import(process.argv[1]);console.log(JSON.stringify({arch:process.arch,qualified:m.isQualifiedLinuxExecutionArchitecture(process.arch)}))',
               str(core / 'crabot-core/dist/execution-installed-profile.js'))
    gate = json.loads(gate.stdout)
    assert gate == {'arch': 'x64', 'qualified': False}
    emit('CRABOT_P09_NATIVE_INSTALL', {'architecture': os.uname().machine, 'kernel': os.uname().release,
         'boot_id': Path('/proc/sys/kernel/random/boot_id').read_text().strip(), 'core_id': CORE_ID,
         'archive_sha256': ARCHIVE_SHA256, 'archive_digest_seconds': digest_seconds, 'extraction_seconds': extract_seconds,
         'read_only_carrier_bytes': carrier_bytes, 'carrier_zero_padding_bytes': padding_bytes,
         'formal_install_seconds': installation_seconds, 'prepared_steps': INSTALL_STEPS,
         'services': services, 'installed_architecture_gate': gate, 'product_business_qualified': False,
         'record_sha256': hashlib.sha256(record_file.read_bytes()).hexdigest(),
         'install_log_sha256': hashlib.sha256(install_log.read_bytes()).hexdigest()})
except BaseException as error:
    detail = getattr(error, 'stderr', None) or ''
    if isinstance(detail, bytes):
        detail = detail.decode(errors='replace')
    emit('CRABOT_P09_NATIVE_INSTALL_FAILED', {'step': step, 'type': type(error).__name__, 'message': str(error)[:300],
         'stderr': detail[-1200:], 'frames': [{'function': frame.name, 'line': frame.lineno}
                                           for frame in traceback.extract_tb(error.__traceback__)]})
    if install_log.exists():
        emit('CRABOT_P09_NATIVE_INSTALL_LOG_TAIL', {'text': install_log.read_text(errors='replace')[-4000:]})
    raise
finally:
    if os.uname().machine == 'x86_64' and Path('/run/systemd/system').is_dir():
        subprocess.run(['/usr/bin/systemctl', '--no-block', 'poweroff'], check=False, timeout=10)
