"""One-shot offline fixture setup in the authorized disposable VM; never a product installer."""
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tarfile
import time

ROOT = Path('/var/lib/crabot-qualification')
TARGET = ROOT / 'execution-backend-20261125'
BASE = 'cqbackend20261125'
NODE = ROOT / 'core-offline/tools/node-v22.22.3-linux-arm64/bin/node'
UNITS = []


def run(args, **kwargs):
    return subprocess.run([str(value) for value in args], check=True, timeout=kwargs.pop('timeout', 15),
                          env={'PATH': str(ROOT / 'p/bin') + ':/usr/bin:/bin:/usr/sbin:/sbin', 'LANG': 'C.UTF-8'},
                          capture_output=True, text=True, **kwargs).stdout.strip()


def slice_limit(name, memory, tasks, cpu):
    unit = name + '.slice'
    run(['systemctl', 'start', unit])
    run(['systemctl', 'set-property', '--runtime', unit, 'MemoryAccounting=yes', 'CPUAccounting=yes', 'TasksAccounting=yes',
         'MemoryMax=' + str(memory), 'MemorySwapMax=0', 'TasksMax=' + str(tasks), 'CPUWeight=100', 'CPUQuota=' + str(cpu) + '%', 'CPUQuotaPeriodSec=100ms'])
    group = run(['systemctl', 'show', '--property=ControlGroup', '--value', unit])
    path = Path('/sys/fs/cgroup') / group.lstrip('/')
    assert (path / 'memory.max').read_text().strip() == str(memory)
    assert (path / 'memory.swap.max').read_text().strip() == '0'
    assert (path / 'pids.max').read_text().strip() == str(tasks)
    return {'parent': unit, 'cgroup_path': group, 'memory_bytes': memory, 'nano_cpus': cpu * 10000000, 'pids': tasks}


def service(name, memory, tasks, cpu, argv, private=False):
    unit = BASE + '-' + name + '.service'
    args = ['systemd-run', '--quiet', '--collect', '--unit=' + unit, '--slice=' + BASE + '-infrastructure.slice',
            '--property=MemoryMax=' + str(memory), '--property=MemorySwapMax=0', '--property=TasksMax=' + str(tasks),
            '--property=CPUQuota=' + str(cpu) + '%', '--property=RuntimeMaxSec=900', '--property=TimeoutStopSec=5',
            '--property=StandardOutput=append:' + str(TARGET / 'logs' / (name + '.log')),
            '--property=StandardError=append:' + str(TARGET / 'logs' / (name + '.log'))]
    if private:
        args += ['--property=PrivateNetwork=yes']
    run(args + ['--', *argv])
    UNITS.append(unit)
    (TARGET / 'state/units.json').write_text(json.dumps(UNITS))
    return unit


def main():
    assert os.geteuid() == 0 and sys.platform == 'linux'
    assert (ROOT / '.guest-authorization').read_text() == 'crabot-sandbox-qualification-phase1\n' + Path('/etc/machine-id').read_text().strip() + '\n'
    assert Path(__file__).resolve().parent == TARGET
    resume = sys.argv[1:] == ['--resume-before-payload']
    assert not (ROOT / 'docker.sock').exists()
    if resume:
        assert (TARGET / 'state').is_dir() and not (TARGET / 'state/fixture.json').exists() and not any((TARGET / 'state/plans').iterdir())
        assert not (TARGET / 'source').exists() and not (TARGET / 'build/Dockerfile').exists()
        for unit in json.loads((TARGET / 'state/units.json').read_text()):
            status = run(['systemctl', 'show', unit, '--property=MainPID', '--property=ActiveState'])
            assert 'MainPID=0' in status and 'ActiveState=inactive' in status
    else:
        assert not (TARGET / 'state').exists()
    os.umask(0o077)
    for name, mode in [('state', 0o700), ('state/plans', 0o700), ('logs', 0o700), ('volumes', 0o700), ('workspaces', 0o755), ('build', 0o755)]:
        if not resume:
            (TARGET / name).mkdir(mode=mode)
    for directory in [Path('/run/cq-backend-control-20261125'), Path('/run/cq-backend-domains-20261125')]:
        if not resume:
            directory.mkdir(mode=0o755 if 'control' in directory.name else 0o700)
        else:
            assert not any(directory.iterdir())
        directory.chmod(0o755 if 'control' in directory.name else 0o700)
    (TARGET / 'workspaces').chmod(0o711)
    if not resume:
        (TARGET / 'state/forward-before').write_text(Path('/proc/sys/net/ipv4/ip_forward').read_text())
        (TARGET / 'state/boot').write_text(Path('/proc/sys/kernel/random/boot_id').read_text())
    else:
        assert (TARGET / 'state/boot').read_text() == Path('/proc/sys/kernel/random/boot_id').read_text()
    slice_limit(BASE, 6 * 1024 ** 3, 2048, 250)
    infra = slice_limit(BASE + '-infrastructure', 3 * 1024 ** 3, 768, 100)
    parents = {str(uid): slice_limit(BASE + '-u' + str(uid), 1536 * 1024 ** 2, 512, 150) for uid in [62001, 62002]}
    workspaces = {}
    for uid in [62001, 62002]:
        image = TARGET / 'volumes' / (str(uid) + '.ext4')
        volume = TARGET / 'workspaces' / str(uid)
        if not resume:
            with image.open('xb') as stream:
                os.posix_fallocate(stream.fileno(), 0, 256 * 1024 ** 2)
            run(['mkfs.ext4', '-q', '-F', '-m', '0', '-N', '16384', image])
            volume.mkdir(mode=0o700)
            run(['mount', '-t', 'ext4', '-o', 'loop,nodev,nosuid', image, volume])
            volume.chmod(0o711)
            workspace = volume / 'work'; workspace.mkdir(mode=0o700); os.chown(workspace, uid, uid)
        else:
            workspace = volume / 'work'
            assert workspace.stat().st_uid == uid and not any(workspace.iterdir())
            assert any(line.split(' ')[4] == str(volume) for line in Path('/proc/self/mountinfo').read_text().splitlines())
        workspaces[str(uid)] = {'path': str(workspace), 'volume': str(volume), 'max_bytes': 256 * 1024 ** 2, 'max_inodes': 16384}
    # Reuse only the previously verified disposable test image store; never format it.
    backing = ROOT / 'p/docker-data.xfs'; target = ROOT / 'p/docker-data'
    assert backing.is_file() and backing.stat().st_uid == 0 and backing.stat().st_nlink == 1 and backing.stat().st_size == 8 * 1024 ** 3
    if not resume:
        assert not any(line.split(' ')[4] == str(target) for line in Path('/proc/self/mountinfo').read_text().splitlines())
        loop = run(['losetup', '--find', '--show', '--nooverlap', backing])
        (TARGET / 'state/engine-loop').write_text(loop)
        # Moby queries project quotas through its private backingFsBlockDev device.
        # The engine data root is root-private; workload workspace mounts remain nodev.
        run(['mount', '-t', 'xfs', '-o', 'prjquota,nosuid', loop, target])
    else:
        loop = (TARGET / 'state/engine-loop').read_text()
        assert run(['losetup', '--noheadings', '--output', 'BACK-FILE', loop]) == str(backing)
    daemon = json.loads((ROOT / 'p/daemon.json').read_text())
    daemon.update({'exec-root': '/run/cqbackend-engine-20261125', 'pidfile': str(TARGET / 'state/engine.pid'), 'cgroup-parent': infra['parent'],
                   'userland-proxy-path': str(ROOT / 'p/bin/docker-proxy')})
    (TARGET / 'state/daemon.json').write_text(json.dumps(daemon))
    anchor = service('network', 32 * 1024 ** 2, 8, 5, ['/usr/bin/sleep', '900'], private=True)
    anchor_pid = int(run(['systemctl', 'show', '--property=MainPID', '--value', anchor]))
    assert anchor_pid > 1
    netns = os.readlink(f'/proc/{anchor_pid}/ns/net')
    assert netns != os.readlink('/proc/1/ns/net')
    # nsenter changes only network namespace; dynamic bounded mounts remain visible to the dedicated engine.
    enter = ['/usr/bin/nsenter', '--net=/proc/' + str(anchor_pid) + '/ns/net', '--']
    engine = service('engine', 2 * 1024 ** 3, 512, 75, enter + ['/usr/bin/env', 'PATH=' + str(ROOT / 'p/bin') + ':/usr/bin:/bin:/usr/sbin:/sbin',
                     str(ROOT / 'p/bin/dockerd'), '--config-file=' + str(TARGET / 'state/daemon.json')])
    for _ in range(200):
        if (ROOT / 'docker.sock').exists():
            try:
                run([ROOT / 'p/bin/docker', '-H', 'unix://' + str(ROOT / 'docker.sock'), 'info', '--format', '{{.Driver}}'])
                break
            except subprocess.CalledProcessError:
                pass
        time.sleep(.05)
    docker = [str(ROOT / 'p/bin/docker'), '-H', 'unix://' + str(ROOT / 'docker.sock')]
    assert run(docker + ['ps', '-aq']) == ''
    assert os.readlink('/proc/' + run(['systemctl', 'show', '--property=MainPID', '--value', engine]) + '/ns/net') == netns
    archive = ROOT / 'assets/opensandbox-1.2.1.tar.gz'
    if not archive.exists():
        archive = TARGET / 'opensandbox-1.2.1.tar.gz'
    assert hashlib.sha256(archive.read_bytes()).hexdigest() == '3790ea1856f9542b5bb1b3bbd8fb00257b9c0826470ca1318a9a2e4284a2a72d'
    source = TARGET / 'source'
    source.mkdir(mode=0o700)
    with tarfile.open(archive) as stream:
        members = stream.getmembers()
        prefix = members[0].name.split('/')[0] + '/'
        for member in members:
            if not member.name.startswith(prefix + 'server/'):
                continue
            member.name = member.name[len(prefix):]
            stream.extract(member, source, filter='data')
    run(['/usr/bin/python3', TARGET / 'vendor/patch.py', '--source', source])
    build = TARGET / 'build'
    shutil.copytree(TARGET / 'bridge', build / 'bridge')
    shutil.copytree(TARGET / 'node_modules', build / 'node_modules')
    shutil.copy2(NODE, build / 'node')
    (build / 'Dockerfile').write_text('FROM sha256:3617028275c0b0ffabe98f1d7eaa6b85624af2f457678f185c307ff3c1d31ae6\n'
        'COPY node /opt/crabot-runtime/bin/node\nCOPY bridge /opt/crabot-runtime/bridge\nCOPY node_modules /opt/crabot-runtime/node_modules\n'
        'RUN mkdir -p /var/empty /workspace /run/crabot-bridge && chmod 0555 /var/empty\nWORKDIR /workspace\n')
    # Build only from fixed local images/files, no networking or package scripts.
    run(enter + ['/usr/bin/env', 'DOCKER_BUILDKIT=0', *docker, 'build', '--network=none', '--cgroup-parent=' + infra['parent'], '-t', 'cq-backend-runtime:20261125', str(build)], timeout=90)
    image = run(docker + ['image', 'inspect', '--format', '{{.Id}}', 'cq-backend-runtime:20261125'])
    platform = {'version': 1, 'docker_host': 'unix://' + str(ROOT / 'docker.sock'), 'plans_directory': str(TARGET / 'state/plans'),
                'infrastructure': {'parent': infra['parent'], 'cgroup_path': infra['cgroup_path'], 'memory_bytes': 128 * 1024 ** 2, 'nano_cpus': 250000000, 'pids': 64}}
    (TARGET / 'state/platform.json').write_text(json.dumps(platform))
    key = os.urandom(32).hex()
    config = {'api_key': key, 'image': image, 'parents': parents, 'workspaces': workspaces, 'netns': netns}
    (TARGET / 'state/fixture.json').write_text(json.dumps(config))
    toml = '[server]\nhost="127.0.0.1"\nport=18011\napi_key=' + json.dumps(key) + '\n[runtime]\ntype="docker"\nexecd_image="sha256:e61e0af34f0be14f9e113fe28119fc4543c0985578ccc77ee1967274f1cd56fc"\n'
    toml += '[docker]\nnetwork_mode="bridge"\npublish_host="127.0.0.1"\nno_new_privileges=true\npids_limit=128\n[storage]\nallowed_host_paths=' + json.dumps([str(TARGET / 'workspaces'), '/run/cq-backend-domains-20261125']) + '\n'
    toml += '[store]\ntype="sqlite"\npath=' + json.dumps(str(TARGET / 'state/osb.db')) + '\n[log]\nlevel="WARNING"\n[egress]\nimage="sha256:da431f781e7a9018a5c03e5d685476e85c89fd9a6986a4e918782f4a676f6310"\nmode="dns+nft"\n'
    (TARGET / 'state/server.toml').write_text(toml)
    launch = TARGET / 'state/server.py'
    launch.write_text('import os\nos.environ.update(' + repr({'DOCKER_HOST': platform['docker_host'], 'SANDBOX_CONFIG_PATH': str(TARGET / 'state/server.toml'),
        'CRABOT_EXECUTION_PLATFORM': str(TARGET / 'state/platform.json'), 'PYTHONPATH': str(source / 'server'), 'HOME': str(TARGET / 'state')}) + ')\n'
        'import sys\nsys.path.insert(0,' + repr(str(source / 'server')) + ')\nimport uvicorn\nuvicorn.run("opensandbox_server.main:app",host="127.0.0.1",port=18011,log_level="warning")\n')
    server = service('server', 512 * 1024 ** 2, 128, 25, enter + [str(ROOT / 'venv/osb/bin/python'), str(launch)])
    run(['g++', '-std=c++17', '-shared', '-fPIC', '-pthread', '-I' + str(NODE.parent.parent / 'include/node'), TARGET / 'identity.cc', '-o', TARGET / 'native.node'], timeout=30)
    (TARGET / 'native.node').chmod(0o755)
    shutil.copy2(NODE, TARGET / 'node'); (TARGET / 'node').chmod(0o755)
    for tree in ['bridge', 'node_modules']:
        for directory, dirs, files in os.walk(TARGET / tree):
            Path(directory).chmod(0o755)
            for name in files:
                (Path(directory) / name).chmod(0o644)
    (TARGET / 'execution-backend-runtime.cjs').chmod(0o644)
    ready = {'scope': 'offline_disposable_backend_fixture', 'boot': Path('/proc/sys/kernel/random/boot_id').read_text().strip(), 'units': UNITS,
             'image': image, 'anchor_pid': anchor_pid, 'private_netns': netns, 'host_forward_unchanged': Path('/proc/sys/net/ipv4/ip_forward').read_text() == (TARGET / 'state/forward-before').read_text()}
    assert ready['host_forward_unchanged']
    (TARGET / 'state/prepared.json').write_text(json.dumps(ready, indent=2))
    print(json.dumps({'prepared': True, 'image': image, 'private_network': True, 'host_forward_unchanged': True}))


if __name__ == '__main__':
    try:
        main()
    except BaseException as error:
        # No workload has been dispatched in setup. Preserve all files/logs and stop only this setup's precise units.
        for unit in reversed(UNITS):
            subprocess.run(['systemctl', 'stop', unit], capture_output=True, timeout=10)
        if isinstance(error, subprocess.CalledProcessError):
            (TARGET / 'state/prepare-command-error.json').write_text(json.dumps({'program': error.cmd[0], 'arguments': error.cmd[1:], 'returncode': error.returncode,
                'stderr': (error.stderr or '')[-2048:], 'stdout': (error.stdout or '')[-2048:]}))
        print(json.dumps({'prepared': False, 'error_type': type(error).__name__}), file=sys.stderr)
        raise SystemExit(1)
