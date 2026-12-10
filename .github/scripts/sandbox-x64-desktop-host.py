"""Actual authenticated Admin desktop and headed browser using the qualified package."""
import fcntl
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import shutil
import stat
import subprocess
import time
import urllib.request

IMAGE_SHA = 'd80fe50055e780901549d0dfab203551d79e31cb0fa9ac2b4d45efa1e8a51052'
ENV = {'PATH': '/usr/sbin:/usr/bin:/sbin:/bin', 'LANG': 'C.UTF-8'}


def digest(file):
    with Path(file).open('rb') as source:
        return hashlib.file_digest(source, 'sha256').hexdigest()


def run(*args, timeout=60):
    return subprocess.check_output(list(map(str, args)), env=ENV, cwd='/', timeout=timeout, text=True).strip()


def handoff_evidence(temporary):
    """After the bounded QEMU process exits, give only fixed evidence to the uploader."""
    assert os.getuid() == os.geteuid() == 0 and temporary.resolve(strict=True) == temporary
    uploader = temporary.stat()
    assert uploader.st_uid > 0
    stage = temporary / 'crabot-x64-current-kvm'
    if not stage.exists():
        return
    assert stage.resolve(strict=True) == stage and stat.S_ISDIR(stage.lstat().st_mode) and stage.stat().st_uid == 0
    names = ['boot-1.log', 'boot-2.log', 'qemu-1.log', 'qemu-2.log', 'result.json',
             'guest.qcow2', 'OVMF_VARS_4M.fd', 'meta-data', 'viewer.log', 'browser-ui.json']
    selected = []
    for name in names:
        file = stage / name
        if not file.exists() and not file.is_symlink():
            continue
        info = file.lstat()
        assert stat.S_ISREG(info.st_mode) and info.st_uid == 0 and info.st_nlink == 1 and info.st_size <= 49 * 1024**3
        selected.append(file)
    for file in selected:
        file.chmod(0o600)
        os.chown(file, uploader.st_uid, uploader.st_gid, follow_symlinks=False)
    stage.chmod(0o700)
    os.chown(stage, uploader.st_uid, uploader.st_gid, follow_symlinks=False)
    print('CRABOT_X64_EVIDENCE_HANDOFF ' + json.dumps([file.name for file in selected]), flush=True)


def poweroff(client):
    subprocess.run(client['ssh'] + ['sudo -n /usr/bin/systemctl --no-block poweroff'],
                   env=ENV, cwd='/', stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                   stderr=subprocess.DEVNULL, timeout=12, check=False)


def wait_ready(client, process, deadline):
    end = min(deadline, time.monotonic() + 900)
    while time.monotonic() < end:
        assert process.poll() is None, 'Guest exited before the desktop setup receipt'
        try:
            result = subprocess.run(client['ssh'] + ['sudo -n /usr/bin/cat /var/lib/crabot-x64-qualification/desktop-ready.json'],
                    env=ENV, cwd='/', stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                    text=True, timeout=8, check=False)
            if result.returncode == 0:
                ready = json.loads(result.stdout)
                assert len(ready['machine']) == 32 and all(c in '0123456789abcdef' for c in ready['machine'])
                assert len(ready['boot']) == 36
                assert ready['source'] == '3244d0a1ad8cabc6aa9e5e52c1d8fe418d06f8b2'
                assert ready['seal'] == '3e8cfcc57ceb7d1e04824f31134ef1a30f75bcc025faed76b9429e6aca5058ea'
                return ready
        except subprocess.TimeoutExpired:
            pass
        time.sleep(2)
    raise TimeoutError('Original formal install and dual-instance desktop setup did not finish')


def main():
    assert os.getuid() == os.geteuid() == 0 and os.uname().machine == 'x86_64'
    assert stat.S_ISCHR(Path('/dev/kvm').stat().st_mode) and len(os.sched_getaffinity(0)) >= 4
    handles = []
    try:
        device = os.open('/dev/kvm', os.O_RDWR | os.O_CLOEXEC)
        handles.append(device)
        assert fcntl.ioctl(device, 0xAE00, 0) == 12
        machine = fcntl.ioctl(device, 0xAE01, 0)
        handles.append(machine)
        handles.append(fcntl.ioctl(machine, 0xAE41, 0))
    finally:
        for handle in reversed(handles):
            os.close(handle)
    temporary = Path(os.environ['RUNNER_TEMP']).resolve(strict=True)
    assert shutil.disk_usage(temporary).free >= 18 * 1024**3
    memory = {line.split(':')[0]: int(line.split()[1]) * 1024 for line in Path('/proc/meminfo').read_text().splitlines() if line.startswith(('MemTotal:', 'MemAvailable:'))}
    assert memory['MemAvailable'] >= 14 * 1024**3
    package = temporary / 'crabot-x64-current-build/package-proof.json'
    proof = json.loads(package.read_bytes())
    archive = Path(proof['archive'])
    identity = lambda info: (info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns)
    original = archive.stat()
    assert stat.S_ISREG(original.st_mode) and not archive.is_symlink() and original.st_size == proof['bytes']
    assert digest(archive) == proof['sha256'] and not proof['business_qualified']
    stage = temporary / 'crabot-x64-current-kvm'
    stage.mkdir(mode=0o700)
    os.umask(0o077)
    scripts = Path(__file__).resolve().parent
    spec = importlib.util.spec_from_file_location('desktop_tools', scripts / 'sandbox-x64-desktop-tools.py')
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    client = module.prepare(temporary, stage, archive, scripts)
    carrier = stage / 'candidate-readonly.raw'
    checksum = hashlib.sha256()
    with archive.open('rb') as incoming, carrier.open('xb') as outgoing:
        while block := incoming.read(8 * 1024**2):
            checksum.update(block)
            outgoing.write(block)
        outgoing.write(bytes((-proof['bytes']) % 512))
        outgoing.flush()
        os.fsync(outgoing.fileno())
    assert checksum.hexdigest() == proof['sha256'] and identity(archive.stat()) == identity(original)
    carrier.chmod(0o400)
    image = stage / 'base.qcow2'
    url = 'https://cloud-images.ubuntu.com/minimal/releases/noble/release-20261124/ubuntu-24.04-minimal-cloudimg-amd64.img'
    deadline, count = time.monotonic() + 180, 0
    with urllib.request.urlopen(url, timeout=60) as incoming, image.open('xb') as outgoing:
        while block := incoming.read(8 * 1024**2):
            count += len(block)
            assert count <= 1024**3 and time.monotonic() < deadline
            outgoing.write(block)
    assert digest(image) == IMAGE_SHA
    image.chmod(0o400)
    disk = stage / 'guest.qcow2'
    run('/usr/bin/qemu-img', 'create', '-f', 'qcow2', '-F', 'qcow2', '-b', image, disk, '48G')
    firmware = stage / 'OVMF_VARS_4M.fd'
    shutil.copyfile('/usr/share/OVMF/OVMF_VARS_4M.fd', firmware)
    scripts = Path(__file__).resolve().parent
    library = scripts / 'sandbox-x64-business-library.py'
    guest = scripts / 'sandbox-x64-desktop-setup.py'
    base_guest = scripts / 'sandbox-x64-current-guest.py'
    desktop = scripts / 'sandbox-x64-desktop-guest.py'
    observers = scripts / 'sandbox-x64-desktop-observers.py'
    case = {**proof, 'business_library_sha256': digest(library), 'base_guest_sha256': digest(base_guest),
            'desktop_observers_sha256': digest(observers), 'tag': 'p125h47qnudws'}
    files = []
    for target, content, mode in [('input.json', json.dumps(case), '0600'), ('business-library.py', library.read_text(), '0600'),
                                  ('guest.py', guest.read_text(), '0700'), ('base-guest.py', base_guest.read_text(), '0600'),
                                  ('desktop-guest.py', desktop.read_text(), '0600'),
                                  ('desktop-observers.py', observers.read_text(), '0600')]:
        files.append({'path': '/var/lib/crabot-x64-qualification/' + target, 'content': content, 'permissions': mode})
    unit = '''[Unit]
Description=Crabot isolated x64 current-source qualification
After=network-online.target
Wants=network-online.target

[Service]
Type=oneshot
ExecStart=/usr/bin/python3 -I -B /var/lib/crabot-x64-qualification/guest.py
TimeoutStartSec=1800

[Install]
WantedBy=multi-user.target
'''
    files.append({'path': '/etc/systemd/system/crabot-x64-qualification.service', 'content': unit, 'permissions': '0644'})
    user_data = stage / 'user-data'
    user_data.write_text('#cloud-config\n' + json.dumps({**client['cloud'], 'hostname': 'crabot-x64-current', 'write_files': files,
                         'runcmd': [['systemctl', 'daemon-reload'], ['systemctl', 'enable', '--now', 'crabot-x64-qualification.service']]}) + '\n')
    metadata = stage / 'meta-data'
    metadata.write_text('instance-id: crabot-x64-current-20261210\nlocal-hostname: crabot-x64-current\n')
    network = stage / 'network-config'
    network.write_text(json.dumps({'version': 2, 'ethernets': {'test-nic': {'match': {'macaddress': '52:54:00:12:34:56'},
                              'dhcp4': True, 'optional': True}}}) + '\n')
    seed = stage / 'seed.iso'
    run('/usr/bin/cloud-localds', '--network-config=' + str(network), seed, user_data, metadata)
    started = time.monotonic()
    deadline = started + 2700
    phases = []
    for index in [1]:
        serial = stage / ('boot-' + str(index) + '.log')
        arguments = ['/usr/bin/qemu-system-x86_64', '-no-user-config', '-nodefaults', '-accel', 'kvm', '-cpu', 'host', '-machine', 'q35',
                     '-smp', '4', '-m', '12288', '-display', 'none', '-monitor', 'none', '-no-reboot', '-serial', 'file:' + str(serial),
                     '-netdev', 'user,id=test-net,ipv6=off,hostfwd=tcp:127.0.0.1:' + str(client['port']) + '-:22', '-device', 'virtio-net-pci,netdev=test-net,mac=52:54:00:12:34:56',
                     '-drive', 'if=pflash,format=raw,readonly=on,file=/usr/share/OVMF/OVMF_CODE_4M.fd',
                     '-drive', 'if=pflash,format=raw,file=' + str(firmware), '-drive', 'if=virtio,format=qcow2,file=' + str(disk),
                     '-drive', 'if=virtio,format=raw,readonly=on,file=' + str(seed),
                     '-drive', 'if=virtio,format=raw,readonly=on,file=' + str(carrier)]
        with (stage / ('qemu-' + str(index) + '.log')).open('xb') as output:
            process = subprocess.Popen(arguments, env=ENV, cwd='/', stdin=subprocess.DEVNULL,
                                       stdout=output, stderr=subprocess.STDOUT)
            try:
                ready = wait_ready(client, process, deadline)
                config = client['viewer'] / 'config.json'
                config.write_text(json.dumps({**ready, 'ssh': client['ssh'],
                                  'result_file': str(client['viewer'] / 'browser-ui.json')}))
                os.chown(config, client['uid'], client['gid'])
                viewer_env = {**ENV, 'HOME': str(client['viewer']), 'TMPDIR': str(client['viewer'] / 'temp'),
                              'CRABOT_QA_CHROME': str(client['chrome'])}
                with (stage / 'viewer.log').open('xb') as viewer_log:
                    ui = subprocess.run([str(client['viewer'] / 'node'), str(client['viewer'] / 'ui.mjs'), str(config)],
                            user=client['uid'], group=client['gid'], extra_groups=[], cwd=client['viewer'],
                            env=viewer_env, stdin=subprocess.DEVNULL, stdout=viewer_log, stderr=subprocess.STDOUT,
                            timeout=min(900, deadline - time.monotonic()))
                result = client['viewer'] / 'browser-ui.json'
                if result.exists():
                    assert result.is_file() and not result.is_symlink() and result.stat().st_size < 256 * 1024
                    shutil.copyfile(result, stage / 'browser-ui.json')
                assert ui.returncode == 0, 'Authenticated UI failed; original viewer log retained'
                gui = json.loads((stage / 'browser-ui.json').read_bytes())
                assert gui['verified_empty_ledger'] and gui['separate_delivery_observation']['delivery_confirmed']
                assert gui['source'] == proof['source'] and gui['seal'] == proof['seal']
                poweroff(client)
                assert process.wait(timeout=min(120, deadline - time.monotonic())) == 0
            finally:
                if process.poll() is None:
                    try:
                        poweroff(client)
                        process.wait(timeout=30)
                    except (subprocess.SubprocessError, OSError):
                        process.kill()
                        process.wait(timeout=10)
                assert process.poll() is not None
        log = serial.read_text(errors='replace')
        markers = []
        for line in log.splitlines():
            for tag in ['CRABOT_X64_PHASE', 'CRABOT_X64_FAILED', 'CRABOT_X64_DIAGNOSTIC']:
                if tag + ' ' in line:
                    payload = line.split(tag + ' ', 1)[1]
                    if payload.startswith('{'):
                        markers.append({'tag': tag, 'value': json.loads(payload)})
        print('CRABOT_X64_BOOT ' + json.dumps({'boot': index, 'markers': markers}), flush=True)
        phases += markers
        assert not any(row['tag'] == 'CRABOT_X64_FAILED' for row in markers), 'Guest failure; original disk and serial log retained'
        expected = 'desktop-native-completed'
        assert any(row['tag'] == 'CRABOT_X64_PHASE' and row['value']['name'] == expected for row in markers), 'Expected native phase absent'
        assert 'Power down' in log or 'Powering off' in log
        assert digest(image) == IMAGE_SHA and digest(archive) == proof['sha256']
    receipt = {'source': proof['source'], 'seal': proof['seal'], 'package_sha256': proof['sha256'], 'acceleration': 'kvm',
               'guest_architecture': 'x86_64', 'guest_vcpus': 4, 'guest_memory_mib': 12288, 'guest_disk_gib': 48,
               'guest_shared_directories': 0, 'guest_port_forwarding': 'pinned localhost-only SSH for authenticated QA UI',
               'guest_public_admin_or_vnc_forwarding': False, 'guest_github_credentials': False,
               'normal_guest_final_shutdown': True, 'immutable_base_sha256': IMAGE_SHA, 'phases': phases,
               'elapsed_seconds': round(time.monotonic() - started, 3), 'model_is_local_fixture': True,
               'qualification': 'headed-scrapling-authenticated-admin-ui', 'same_already_qualified_package': True,
               'gui': gui, 'viewer_browser_preflight': client['browser'], 'human_authorization_test': False}
    (stage / 'result.json').write_text(json.dumps(receipt, indent=2) + '\n')
    print('CRABOT_X64_CURRENT_ACCEPTANCE ' + json.dumps(receipt), flush=True)


if __name__ == '__main__':
    try:
        main()
    finally:
        handoff_evidence(Path(os.environ['RUNNER_TEMP']).resolve(strict=True))
