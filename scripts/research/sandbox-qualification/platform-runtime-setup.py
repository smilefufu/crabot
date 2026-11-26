"""Disposable Linux VM only: fixed-slot backend in one private management netns."""
from pathlib import Path
import hashlib
import importlib.util
import json
import os
import subprocess
import sys
import time

ROOT = Path('/var/lib/crabot-qualification')
TARGET = ROOT / 'platform-runtime-20261126h'
PREFIX = 'cqplatform20261126h'
NODE = ROOT / 'core-offline/tools/node-v22.22.3-linux-arm64/bin/node'
MIB = 1048576
ENV = {'PATH': str(ROOT / 'p/bin') + ':/usr/sbin:/usr/bin:/sbin:/bin', 'LANG': 'C.UTF-8'}
UNITS = []
SLICES = []


def run(args, timeout=8):
    result = subprocess.run([str(v) for v in args], env=ENV, cwd='/', capture_output=True, text=True, timeout=timeout)
    assert len(result.stdout) + len(result.stderr) <= 65536
    if result.returncode:
        raise RuntimeError('fixed_command_failed:' + str(args[0]) + ':' + result.stderr[-1024:])
    return result.stdout.strip()


def facts(unit):
    names = ['Id', 'LoadState', 'Transient', 'FragmentPath', 'ControlGroup', 'InvocationID', 'Job', 'MainPID', 'ActiveState', 'SubState', 'ExecMainCode', 'ExecMainStatus', 'Result']
    value = dict(line.split('=', 1) for line in run(['/usr/bin/systemctl', 'show', unit, *['--property=' + p for p in names]]).splitlines())
    assert value['Id'] == unit and {'LoadState', 'InvocationID', 'ControlGroup', 'Job'} <= set(value)
    return value


def save():
    (TARGET / 'setup-state.json').write_text(json.dumps({'units': UNITS, 'slices': SLICES}, indent=2))


def make_slice(unit, memory, pids, nano):
    props = [['MemoryAccounting', 'b', 'true'], ['CPUAccounting', 'b', 'true'], ['TasksAccounting', 'b', 'true'],
             ['MemoryMax', 't', str(memory)], ['MemorySwapMax', 't', '0'], ['TasksMax', 't', str(pids)], ['CPUWeight', 't', '100'],
             ['CPUQuotaPerSecUSec', 't', str(nano // 1000)], ['CPUQuotaPeriodUSec', 't', '100000'],
             ['StopWhenUnneeded', 'b', 'false'], ['CollectMode', 's', 'inactive-or-failed']]
    run(['/usr/bin/busctl', '--system', 'call', 'org.freedesktop.systemd1', '/org/freedesktop/systemd1', 'org.freedesktop.systemd1.Manager',
         'StartTransientUnit', 'ssa(sv)a(sa(sv))', unit, 'fail', str(len(props)), *[v for p in props for v in p], '0'])
    run(['/usr/bin/systemctl', 'start', unit]); original = facts(unit)
    assert original['Transient'] == 'yes' and original['FragmentPath'] == '/run/systemd/transient/' + unit
    role = {'parent': unit, 'cgroup_path': original['ControlGroup'], 'memory_bytes': memory, 'pids': pids, 'nano_cpus': nano}
    assert Path('/sys/fs/cgroup' + role['cgroup_path'] + '/memory.max').read_text().strip() == str(memory)
    SLICES.append({'role': role, 'invocation': original['InvocationID']}); save()
    return role


def service(suffix, parent, memory, pids, nano, argv, extra=(), finished=False):
    unit = PREFIX + '-' + suffix + '.service'
    args = ['/usr/bin/systemd-run', '--quiet', '--no-block', '--unit=' + unit, '--slice=' + parent,
            '--property=Type=exec', '--property=RemainAfterExit=yes', '--property=Restart=no', '--property=CollectMode=inactive-or-failed',
            '--property=MemoryMax=' + str(memory), '--property=MemorySwapMax=0', '--property=TasksMax=' + str(pids),
            '--property=CPUQuota=' + str(nano // 10000000) + '%', '--property=NoNewPrivileges=yes',
            '--property=RuntimeMaxSec=240s', '--property=TimeoutStopSec=5s', '--property=WorkingDirectory=/',
            '--property=StandardOutput=append:' + str(TARGET / (suffix + '.out')), '--property=StandardError=append:' + str(TARGET / (suffix + '.err')),
            *extra, '--', '/usr/bin/env', '-i', *[k + '=' + v for k, v in ENV.items()], *[str(v) for v in argv]]
    run(args); deadline = time.monotonic() + 8
    while True:
        value = facts(unit)
        if value['LoadState'] == 'loaded' and value['InvocationID'] and value['Job'] == '':
            UNITS.append(value); save()
            assert value['Transient'] == 'yes' and value['FragmentPath'] == '/run/systemd/transient/' + unit
            assert finished or value['SubState'] == 'running'
            return value
        assert time.monotonic() < deadline, 'service_start_unconfirmed:' + suffix
        time.sleep(.05)


def main():
    assert os.geteuid() == 0 and Path(__file__).parent == TARGET
    assert (ROOT / '.guest-authorization').read_text() == 'crabot-sandbox-qualification-phase1\n7b3bb9e4d16b48a98c6980471dfea91f\n'
    assert Path('/proc/self/cgroup').read_text().strip() == '0::/' + PREFIX + '.slice/' + PREFIX + '-setup.service'
    assert not (TARGET / 'setup-state.json').exists()
    os.umask(0o077)
    host_net = os.readlink('/proc/self/ns/net'); host_mount = os.readlink('/proc/self/ns/mnt')
    forwarding = {p: (Path('/proc/sys') / p).read_text() for p in ['net/ipv4/ip_forward', 'net/ipv6/conf/all/forwarding']}
    infra = make_slice(PREFIX + '-infrastructure.slice', 2560 * MIB, 768, 1500000000)
    helpers = make_slice(PREFIX + '-helpers.slice', 128 * MIB, 64, 500000000)
    parents = {str(uid): make_slice(PREFIX + '-u' + str(uid) + '.slice', 1536 * MIB, 512, 1500000000) for uid in (62001, 62002)}
    state = TARGET / 'state'; state.mkdir(mode=0o700); (state / 'plans').mkdir(mode=0o700)
    slots, workspaces = [], {}
    workroot = TARGET / 'workspaces'; workroot.mkdir(mode=0o711); workroot.chmod(0o711)
    for uid in (62001, 62002):
        data = str(state / ('user-' + str(uid)))
        instance = hashlib.sha256((str(uid) + '\0' + data).encode()).hexdigest()
        role = make_slice(PREFIX + '-u' + str(uid) + '-slot0.slice', 8 * MIB, 1, 1250000000)
        inode = str(Path('/sys/fs/cgroup' + role['cgroup_path']).stat().st_ino)
        slots.append({'baseline_id': ('a' if uid == 62001 else 'b') + '0000000-0000-4000-8000-000000000001', 'instance_id': instance, 'parent': role,
                      'identity': {'boot_id': Path('/proc/sys/kernel/random/boot_id').read_text().strip(), 'cgroup_inode': inode, 'invocation_id': facts(role['parent'])['InvocationID']}})
        image = TARGET / (str(uid) + '.ext4'); volume = workroot / str(uid)
        with image.open('xb') as stream: os.posix_fallocate(stream.fileno(), 0, 256 * MIB)
        run(['/usr/sbin/mkfs.ext4', '-q', '-F', '-m', '0', '-N', '16384', image])
        volume.mkdir(mode=0o711); run(['/usr/bin/mount', '-t', 'ext4', '-o', 'loop,nodev,nosuid', image, volume]); volume.chmod(0o711)
        work = volume / 'work'; work.mkdir(mode=0o700); os.chown(work, uid, uid)
        workspaces[str(uid)] = {'path': str(work), 'volume': str(volume), 'max_bytes': 256 * MIB, 'max_inodes': 16384}
    for directory, mode in [('/run/cqplat-control-20261126h', 0o755), ('/run/cqplat-domains-20261126h', 0o700)]:
        Path(directory).mkdir(mode=mode); Path(directory).chmod(mode)
    backing = ROOT / 'p/docker-data.xfs'; mount = ROOT / 'p/docker-data'
    assert backing.is_file() and not backing.is_symlink() and backing.stat().st_size == 8 * 1024 ** 3
    assert not any(line.split(' ')[4] == str(mount) for line in Path('/proc/self/mountinfo').read_text().splitlines())
    loop = run(['/usr/sbin/losetup', '--find', '--show', '--nooverlap', backing]); (TARGET / 'engine-loop').write_text(loop)
    run(['/usr/bin/mount', '-t', 'xfs', '-o', 'prjquota,nosuid', loop, mount])
    keeper = service('keeper', PREFIX + '.slice', 16 * MIB, 8, 100000000, ['/usr/bin/sleep', '230'], ['--property=PrivateNetwork=yes', '--property=PrivateMounts=no', '--property=CapabilityBoundingSet='])
    pid = keeper['MainPID']; net = os.readlink('/proc/' + pid + '/ns/net'); assert net != host_net
    assert os.readlink('/proc/' + pid + '/ns/mnt') == host_mount
    (TARGET / 'etc').mkdir(mode=0o755); (TARGET / 'etc/resolv.conf').write_bytes(Path('/etc/resolv.conf').read_bytes()); (TARGET / 'etc/resolv.conf').chmod(0o444)
    (TARGET / 'etc').chmod(0o555); (TARGET / 'empty-run').mkdir(mode=0o555)
    uplink = service('uplink', PREFIX + '.slice', 64 * MIB, 16, 250000000, ['/usr/bin/python3', TARGET / 'platform-network-bootstrap.py', 'bootstrap', pid],
                     ['--property=CapabilityBoundingSet=CAP_SYS_ADMIN CAP_NET_ADMIN CAP_SETUID CAP_SETGID CAP_SETPCAP CAP_SYS_CHROOT',
                      '--property=BindsTo=' + keeper['Id'], '--property=After=' + keeper['Id'], '--property=ProtectSystem=strict', '--property=ProtectHome=yes', '--property=PrivateTmp=yes',
                      '--property=BindReadOnlyPaths=' + str(TARGET / 'etc') + ':/etc ' + str(TARGET / 'empty-run') + ':/run'])
    deadline = time.monotonic() + 5
    while True:
        status = dict(line.split(':', 1) for line in Path('/proc/' + uplink['MainPID'] + '/status').read_text().splitlines() if ':' in line)
        if status['Uid'].split() == ['62003'] * 4 and all(int(status[k], 16) == 0 for k in ['CapEff', 'CapBnd', 'CapPrm', 'CapInh']) and status['Seccomp'].strip() == '2': break
        assert time.monotonic() < deadline, 'unprivileged_uplink_not_running'; time.sleep(.05)
    common = ['--property=PrivateNetwork=yes', '--property=PrivateMounts=no', '--property=JoinsNamespaceOf=' + keeper['Id'], '--property=BindsTo=' + keeper['Id'], '--property=After=' + keeper['Id']]
    daemon = json.loads((ROOT / 'p/daemon.json').read_text()); daemon.update({'hosts': ['unix://' + str(TARGET / 'engine.sock')], 'exec-root': '/run/cqplat-engine-20261126h', 'pidfile': str(TARGET / 'engine.pid'), 'cgroup-parent': infra['parent'], 'userland-proxy-path': str(ROOT / 'p/bin/docker-proxy'), 'dns': ['10.0.2.3']})
    (TARGET / 'daemon.json').write_text(json.dumps(daemon))
    engine = service('engine', infra['parent'], 1792 * MIB, 512, 1000000000, ['/usr/bin/python3', __file__, 'engine'], common)
    docker = [ROOT / 'p/bin/docker', '-H', 'unix://' + str(TARGET / 'engine.sock')]
    deadline = time.monotonic() + 20
    while True:
        try:
            assert run(docker + ['info', '--format', '{{.CgroupVersion}}/{{.CgroupDriver}}']) == '2/systemd'; break
        except Exception:
            assert time.monotonic() < deadline, 'engine_not_ready'; time.sleep(.1)
    assert run(docker + ['ps', '-aq']) == ''
    config_old = json.loads((ROOT / 'execution-backend-20261125/state/fixture.json').read_text())
    image = config_old['image']; assert run(docker + ['image', 'inspect', '--format', '{{.Id}}', image]) == image
    platform = {'version': 1, 'docker_host': 'unix://' + str(TARGET / 'engine.sock'), 'plans_directory': str(state / 'plans'),
                'infrastructure': {**infra, 'memory_bytes': 128 * MIB, 'pids': 64, 'nano_cpus': 250000000}}
    (state / 'platform.json').write_text(json.dumps(platform))
    helper = TARGET / 'core/execution-linux-resource-helper-main.js'
    helper_policy = {'parent': helpers, 'budget': {'memory_bytes': 96 * MIB, 'pids': 16, 'nano_cpus': 250000000, 'timeout_ms': 15000}, 'max_in_flight': 1, 'slots_max_bytes': 65536,
                     'node_path': str(NODE), 'node_sha256': '41c1ec75816937af3893453a82b1535c566c65b682c67fbc59a0546b27c027bd',
                     'program_path': str(helper), 'program_sha256': hashlib.sha256(helper.read_bytes()).hexdigest()}
    key = os.urandom(32).hex()
    config = {'api_key': key, 'image': image, 'parents': parents, 'workspaces': workspaces, 'slots': slots, 'helper_policy': helper_policy}
    (state / 'fixture.json').write_text(json.dumps(config))
    source = ROOT / 'execution-backend-20261125/source'
    toml = '[server]\nhost="127.0.0.1"\nport=18011\napi_key=' + json.dumps(key) + '\n[runtime]\ntype="docker"\nexecd_image="sha256:e61e0af34f0be14f9e113fe28119fc4543c0985578ccc77ee1967274f1cd56fc"\n'
    toml += '[docker]\nnetwork_mode="bridge"\npublish_host="127.0.0.1"\nno_new_privileges=true\npids_limit=128\n[storage]\nallowed_host_paths=' + json.dumps([str(workroot), '/run/cqplat-domains-20261126h']) + '\n'
    toml += '[store]\ntype="sqlite"\npath=' + json.dumps(str(state / 'osb.db')) + '\n[log]\nlevel="WARNING"\n[egress]\nimage="sha256:da431f781e7a9018a5c03e5d685476e85c89fd9a6986a4e918782f4a676f6310"\nmode="dns+nft"\n'
    (state / 'server.toml').write_text(toml)
    server = service('server', infra['parent'], 512 * MIB, 128, 250000000, [ROOT / 'venv/osb/bin/python', __file__, 'server'], common)
    for item in [engine, server]:
        assert os.readlink('/proc/' + item['MainPID'] + '/ns/net') == net
        assert os.readlink('/proc/' + item['MainPID'] + '/ns/mnt') == host_mount
    deadline = time.monotonic() + 10
    while True:
        try:
            code = "import urllib.request; r=urllib.request.urlopen('http://127.0.0.1:18011/health',timeout=1); assert r.status==200; print('healthy')"
            assert run(['/usr/bin/nsenter', '--target', pid, '--net', '--', '/usr/bin/python3', '-c', code], 3) == 'healthy'
            break
        except Exception:
            assert time.monotonic() < deadline, 'platform_health_not_ready'; time.sleep(.1)
    for uid in (62001, 62002):
        code = "import socket; s=socket.socket(); s.settimeout(1)\ntry:\n s.connect(('127.0.0.1',18011)); raise AssertionError('host_reaches_platform')\nexcept OSError: print('blocked')"
        assert run(['/usr/bin/setpriv', '--reuid=' + str(uid), '--regid=' + str(uid), '--clear-groups', '--', '/usr/bin/python3', '-c', code]) == 'blocked'
    (TARGET / 'platform-health.json').write_text(json.dumps({'private_health': 200, 'host_uids_blocked': [62001, 62002]}))
    # The root backend fixture has a real OS lock/listener; actor connections originate in the host netns.
    driver = service('backend', infra['parent'], 256 * MIB, 64, 500000000, [NODE, TARGET / 'platform-backend-runtime.cjs'], common + ['--property=LimitFSIZE=2M'], finished=True)
    result = {'scope': 'fixed_slot_backend_and_private_platform_not_full_core', 'boot': Path('/proc/sys/kernel/random/boot_id').read_text().strip(), 'private_netns': net, 'host_netns': host_net,
              'host_mount': host_mount, 'host_forward_before': forwarding, 'uplink_pid': uplink['MainPID'], 'driver': driver, 'units': UNITS, 'slices': SLICES}
    (TARGET / 'prepared.json').write_text(json.dumps(result, indent=2)); print(json.dumps({'prepared': True, 'backend_unit': driver['Id'], 'image': image}))


def engine():
    # A bounded rotating sink; do not apply RLIMIT_FSIZE to Docker image-layer writes.
    with (TARGET / 'engine.log').open('xb', buffering=0) as output:
        child = subprocess.Popen([str(ROOT / 'p/bin/dockerd'), '--config-file=' + str(TARGET / 'daemon.json')], env=ENV, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
        while data := child.stdout.read1(65536):
            if output.tell() + len(data) > MIB: output.seek(0); output.truncate()
            output.write(data)
        raise SystemExit(child.wait())


def server():
    state = TARGET / 'state'; source = ROOT / 'execution-backend-20261125/source/server'
    os.environ.clear(); os.environ.update(ENV); os.environ.update({'DOCKER_HOST': 'unix://' + str(TARGET / 'engine.sock'), 'SANDBOX_CONFIG_PATH': str(state / 'server.toml'), 'CRABOT_EXECUTION_PLATFORM': str(state / 'platform.json'), 'PYTHONPATH': str(source), 'HOME': str(state)})
    sys.path.insert(0, str(source)); import uvicorn
    uvicorn.run('opensandbox_server.main:app', host='127.0.0.1', port=18011, log_level='warning')


if __name__ == '__main__':
    if sys.argv[1:] == ['engine']: engine()
    elif sys.argv[1:] == ['server']: server()
    else: main()
