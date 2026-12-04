"""Build-only Docker archive assembler. No daemon, root, network or package scripts."""
import argparse
import base64
import copy
import hashlib
import io
import json
import os
from pathlib import Path, PurePosixPath
import shlex
import shutil
import stat
import subprocess
import tarfile
from tempfile import TemporaryDirectory


PREFIX = 'opt/crabot-runtime'
LINUX_ARCHES = {'aarch64': ('arm64', 'arm64'), 'x86_64': ('x64', 'amd64')}
DEBIAN_ARCHES = {'arm64': ('aarch64-linux-gnu', 183), 'amd64': ('x86_64-linux-gnu', 62)}
X11_PROGRAMS = ('usr/bin/Xvfb', 'usr/bin/xkbcomp')
TIGERVNC_PROGRAMS = ('usr/bin/X0tigervnc', 'usr/bin/tigervncpasswd')
TIGERVNC_PREFIX = PREFIX + '/tigervnc'
TMUX_PREFIX = PREFIX + '/tmux'
WORKER_EXECUTORS_PREFIX = PREFIX + '/worker-executors'
CODEX_EXECUTABLES = ('bin/codex', 'bin/codex-code-mode-host', 'codex-resources/bwrap',
                     'codex-resources/zsh/bin/zsh', 'codex-path/rg')


def checksum(file):
    h = hashlib.sha256()
    with file.open('rb') as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b''):
            h.update(block)
    return h.hexdigest()


def safe_name(name):
    if not isinstance(name, str) or not name or str(PurePosixPath(name)) != name or name.startswith('/') or '..' in name.split('/') or '\\' in name or '\0' in name:
        raise ValueError('unsafe image material path')
    return name


def add(tar, name, *, data=None, file=None, mode=0o644, link=None, directory=False):
    info = tarfile.TarInfo(safe_name(name))
    info.mode, info.uid, info.gid, info.mtime = mode, 0, 0, 0
    if link is not None:
        info.type, info.linkname = tarfile.SYMTYPE, link
    elif directory:
        info.type = tarfile.DIRTYPE
    elif file is not None:
        info.size = file.stat().st_size
        with file.open('rb') as stream:
            tar.addfile(info, stream)
        return
    else:
        info.size = len(data)
    tar.addfile(info, io.BytesIO(data) if data is not None else None)


def add_runtime_launcher(tar, alias, target):
    command = shlex.quote('/' + PREFIX + '/' + target)
    add(tar, alias, data=f'#!/bin/sh\nexec {command} "$@"\n'.encode(), mode=0o755)


def open_debian_package(directory, record, package, purpose):
    archive = directory / PurePosixPath(record['source']).name
    with archive.open('rb') as src:
        data = src.read(record['bytes'] + 1)
    if len(data) != record['bytes'] or hashlib.sha256(data).hexdigest() != record['sha256']:
        raise ValueError(f'fixed {purpose} package checksum failed: {package}')
    # This is a host tool, even when the builder runs under bundled Python.
    unpacked = subprocess.run(['/usr/bin/dpkg-deb', '--fsys-tarfile', '-'], input=data,
                              capture_output=True, timeout=30, check=True,
                              env={'PATH': '/usr/bin:/bin', 'LANG': 'C.UTF-8'}).stdout
    return tarfile.open(fileobj=io.BytesIO(unpacked), mode='r:')


def display_files(directory, architecture):
    packages = json.loads(Path(__file__).with_name('display-packages.json').read_bytes())['packages'][architecture]
    triplet, machine = DEBIAN_ARCHES[architecture]
    entries = {}
    total = 0
    for package, record in sorted(packages.items()):
        component = record.get('component', 'x11')
        if component not in ('x11', 'tigervnc'):
            raise ValueError(f'invalid display package component: {package}')
        tigervnc = component == 'tigervnc'
        programs = TIGERVNC_PROGRAMS if tigervnc else X11_PROGRAMS
        notice = 'usr/share/doc/' + package + '/copyright'
        with open_debian_package(directory, record, package, 'display') as deb:
            for member in deb:
                name = member.name.removeprefix('./')
                path = PurePosixPath(name)
                library = path.parent == PurePosixPath('usr/lib') / triplet and '.so' in path.name
                x11_data = not tigervnc and name.startswith(('usr/share/X11/xkb/', 'usr/share/X11/locale/'))
                if member.isdir() or not (library or name in programs or name == notice or x11_data):
                    continue
                safe_name(name)
                if tigervnc and name != notice:
                    location = '/lib/' if library else '/bin/'
                    name = TIGERVNC_PREFIX + location + path.name
                if name in entries:
                    raise ValueError(f'duplicate display material: {name}')
                if member.issym() and name != notice and PurePosixPath(member.linkname).name == member.linkname:
                    entries[name] = {'link': safe_name(member.linkname), 'mode': 0o777}
                elif member.isfile():
                    total += member.size
                    if total > 32 * 1024**2 or member.mode & 0o7022:
                        raise ValueError(f'invalid display material size or mode: {name}')
                    entries[name] = {'data': deb.extractfile(member).read(),
                                     'mode': 0o755 if member.mode & 0o111 else 0o644}
                else:
                    raise ValueError(f'invalid display material type: {name}')
        if notice not in entries:
            raise ValueError(f'missing display package license: {package}')
    for name, entry in entries.items():
        if 'link' in entry and 'data' not in entries.get(str(PurePosixPath(name).with_name(entry['link'])), {}):
            raise ValueError(f'missing display link target: {name}')
    executables = (*X11_PROGRAMS, *(TIGERVNC_PREFIX + '/bin/' + PurePosixPath(name).name for name in TIGERVNC_PROGRAMS))
    for executable in executables:
        entry = entries.get(executable, {})
        header = entry.get('data', b'')[:20]
        if (len(header) != 20 or not header.startswith(b'\x7fELF\x02\x01')
                or int.from_bytes(header[18:20], 'little') != machine or entry.get('mode') != 0o755):
            raise ValueError(f'invalid native display executable: {executable}')
    if 'usr/share/X11/xkb/rules/evdev' not in entries:
        raise ValueError('missing XKB rules')
    return entries


def terminal_files(directory, architecture):
    packages = json.loads(Path(__file__).with_name('terminal-packages.json').read_bytes())['packages'][architecture]
    triplet, machine = DEBIAN_ARCHES[architecture]
    lib = f'usr/lib/{triplet}/'
    event = 'libevent_core-2.1.so.7.0.2'
    event_alias = 'libevent_core-2.1.so.7'
    jemalloc = 'libjemalloc.so.2'
    assets = {
        'tmux': {'usr/bin/tmux': ('bin/tmux', 0o755)},
        'libevent-core-2.1-7t64': {lib + event: ('lib/' + event, 0o644),
                                lib + event_alias: ('lib/' + event_alias, 0o777)},
        'libjemalloc2': {lib + jemalloc: ('lib/' + jemalloc, 0o644)},
    }
    if packages.keys() != assets.keys():
        raise ValueError('missing fixed terminal packages')
    entries = {}
    total = 0
    for package, paths in assets.items():
        notice = f'usr/share/doc/{package}/copyright'
        expected = {name: (TMUX_PREFIX + '/' + target, mode) for name, (target, mode) in paths.items()}
        expected[notice] = (notice, 0o644)
        pending = set(expected)
        with open_debian_package(directory, packages[package], package, 'terminal') as deb:
            for member in deb:
                name = member.name.removeprefix('./')
                if name not in expected:
                    continue
                target, mode = expected[name]
                if name not in pending or member.mode != mode:
                    raise ValueError(f'invalid terminal material: {name}')
                pending.remove(name)
                if name == lib + event_alias and member.issym() and member.linkname == event:
                    entries[target] = {'link': event, 'mode': mode}
                elif name != lib + event_alias and member.isfile():
                    total += member.size
                    if total > 8 * 1024**2:
                        raise ValueError('fixed terminal material exceeds its build limit')
                    value = deb.extractfile(member).read()
                    if name != notice and (len(value) < 20 or not value.startswith(b'\x7fELF\x02\x01')
                                           or int.from_bytes(value[18:20], 'little') != machine):
                        raise ValueError(f'invalid native terminal material: {name}')
                    entries[target] = {'data': value, 'mode': mode}
                else:
                    raise ValueError(f'invalid terminal material: {name}')
        if pending:
            raise ValueError(f'missing terminal material: {package}')
    return entries


def stage_verified_file(source, target, size, algorithm, expected):
    digest = hashlib.new(algorithm)
    flags = os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW
    with os.fdopen(os.open(source, flags), 'rb') as src, target.open('xb') as dest:
        info = os.fstat(src.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_size != size:
            raise ValueError('fixed Worker material size mismatch')
        remaining = size
        while remaining:
            block = src.read(min(1024**2, remaining))
            if not block:
                raise ValueError('incomplete fixed Worker material')
            digest.update(block)
            dest.write(block)
            remaining -= len(block)
        if src.read(1) or digest.digest() != expected:
            raise ValueError('fixed Worker material checksum mismatch')


def require_worker_elf(file, machine):
    with file.open('rb') as source:
        header = source.read(20)
    if (len(header) != 20 or not header.startswith(b'\x7fELF\x02\x01')
            or int.from_bytes(header[18:20], 'little') != machine):
        raise ValueError('fixed Worker material ELF architecture mismatch')


def stage_worker_executors(staging, architecture, codex_package, claude_executable):
    if codex_package is None and claude_executable is None:
        return {}, []
    pins = json.loads(Path(__file__).with_name('worker-executors.json').read_bytes())['architectures'][architecture]
    _, machine = DEBIAN_ARCHES[architecture]
    files, executors = {}, []
    if claude_executable is not None:
        pin = pins['claude']
        program = staging / 'claude'
        stage_verified_file(claude_executable, program, pin['bytes'], 'sha256', bytes.fromhex(pin['sha256']))
        require_worker_elf(program, machine)
        files[WORKER_EXECUTORS_PREFIX + '/bin/claude'] = {'file': program, 'mode': 0o755}
        executors.append('claude-code')
    if codex_package is not None:
        pin = pins['codex']
        package = staging / 'codex.tgz'
        stage_verified_file(codex_package, package, pin['bytes'], 'sha512',
                            base64.b64decode(pin['sha512_sri'].removeprefix('sha512-'), validate=True))
        vendor = 'package/vendor/' + pin['target'] + '/'
        mode_by_name = {vendor + name: 0o755 for name in CODEX_EXECUTABLES}
        mode_by_name.update({vendor + 'codex-package.json': 0o644, 'package/package.json': 0o644, 'package/README.md': 0o644})
        seen, total = set(), 0
        with tarfile.open(package, 'r|gz') as archive:
            for member in archive:
                mode = mode_by_name.get(member.name)
                if mode is None or member.name in seen or not member.isfile() or member.mode != mode or member.size <= 0:
                    raise ValueError('unexpected fixed Codex package member')
                seen.add(member.name)
                total += member.size
                if total > pin['unpacked_bytes']:
                    raise ValueError('fixed Codex package exceeds its expanded size')
                if not member.name.startswith(vendor):
                    continue
                relative = member.name.removeprefix(vendor)
                target = staging / PurePosixPath(relative).name
                with archive.extractfile(member) as source, target.open('xb') as dest:
                    shutil.copyfileobj(source, dest, 1024**2)
                if mode == 0o755:
                    require_worker_elf(target, machine)
                files[WORKER_EXECUTORS_PREFIX + '/' + relative] = {'file': target, 'mode': mode}
        if seen != mode_by_name.keys() or total != pin['unpacked_bytes']:
            raise ValueError('incomplete fixed Codex package')
        package.unlink()
        source_dir = Path(__file__).parent
        files['etc/codex/requirements.toml'] = {'file': source_dir / 'work-codex-requirements.toml', 'mode': 0o444}
        files[WORKER_EXECUTORS_PREFIX + '/bin/crabot-codex-event'] = {'file': source_dir / 'work-codex-event.sh', 'mode': 0o555}
        executors.append('codex')
    return files, executors


def build(core, base_archive, output, display_packages, terminal_packages=None, *,
           codex_package=None, claude_executable=None):
    if (codex_package is not None or claude_executable is not None) and terminal_packages is None:
        raise ValueError('fixed Worker material requires the terminal packages')
    host = os.uname()
    if host.sysname != 'Linux' or host.machine not in LINUX_ARCHES:
        raise ValueError('work image requires a native supported Linux architecture')
    core_arch, image_arch = LINUX_ARCHES[host.machine]
    fixed = json.loads(Path(__file__).with_name('image-assets.json').read_bytes())[image_arch]['python']
    base_id = fixed['id'].removeprefix('sha256:')
    if output.exists() or checksum(base_archive) != fixed['sha256']:
        raise ValueError('output exists or fixed Python base archive does not match')
    release = json.loads((core / 'core-release.json').read_bytes())
    index_bytes = (core / 'core-files.json').read_bytes()
    if release['platform'] != 'linux' or release['arch'] != core_arch or hashlib.sha256(index_bytes).hexdigest() != release['inventory_sha256']:
        raise ValueError('Core inventory or architecture mismatch')
    index = json.loads(index_bytes)['files']
    runtime = json.loads((core / 'product-runtime.json').read_bytes())
    # The image contains the inventoried program payload, not a second host installation.
    files = {name: value for name, value in index.items()
             if not name.startswith(('.execution-runtime/', '.execution-images/')) and name != 'execution-profile.json'}
    if any(name == 'worker-executors' or name.startswith('worker-executors/') for name in files):
        raise ValueError('Core inventory contains a reserved Worker executable path')
    for name, value in files.items():
        file = core / safe_name(name)
        if value['type'] == 'file':
            if file.is_symlink() or file.stat().st_size != value['size'] or checksum(file) != value['sha256'] or file.stat().st_mode & 0o777 != value['mode']:
                raise ValueError('Core file changed during image preparation')
        elif value['type'] == 'link':
            if not file.is_symlink() or os.readlink(file) != value['target'] or not file.resolve().is_relative_to(core):
                raise ValueError('Core link changed or escaped during image preparation')
        else:
            raise ValueError('unsupported Core entry')
    native_payload = display_files(display_packages, image_arch)
    if terminal_packages is not None:
        terminal = terminal_files(terminal_packages, image_arch)
        if native_payload.keys() & terminal.keys():
            raise ValueError('native image material path conflict')
        native_payload.update(terminal)
    layer = output.with_suffix('.layer.tar')
    with TemporaryDirectory(prefix='worker-material-', dir=output.parent) as scratch:
        executables, executor_names = stage_worker_executors(Path(scratch), image_arch, codex_package, claude_executable)
        native_payload.update(executables)
        with layer.open('xb') as stream, tarfile.open(fileobj=stream, mode='w', format=tarfile.PAX_FORMAT) as tar:
            directories = {'opt', PREFIX, PREFIX + '/bin', 'usr', 'usr/bin'}
            payload_paths = [PREFIX + '/' + name for name in files]
            payload_paths.extend(native_payload)
            for name in payload_paths:
                directory = PurePosixPath(name).parent
                while str(directory) != '.':
                    directories.add(str(directory))
                    directory = directory.parent
            for directory in sorted(directories, key=lambda p: (len(p.split('/')), p)):
                add(tar, directory, directory=True, mode=0o755)
            for name, value in sorted(files.items()):
                add(tar, PREFIX + '/' + name, **({'file': core / name, 'mode': value['mode']} if value['type'] == 'file' else {'link': value['target']}))
            for name, entry in sorted(native_payload.items()):
                add(tar, name, **entry)
            for name, target in runtime['executables'].items():
                safe_name(target)
                if name not in ('node', 'python', 'uv', 'bash', 'git', 'rg') or target not in files or PREFIX + '/bin/' + name in directories or 'bin/' + name in files:
                    raise ValueError('invalid or conflicting runtime command')
                alias = PREFIX + '/bin/' + name
                if name in ('git', 'python'):
                    # These bundled wrappers locate support files relative to their invoked path.
                    add_runtime_launcher(tar, alias, target)
                else:
                    add(tar, alias, link='../' + target, mode=0o777)
            if 'bridge' in files or PREFIX + '/bridge' in directories:
                raise ValueError('bridge path conflict')
            add(tar, PREFIX + '/bridge', link='crabot-core/dist', mode=0o777)
            add_runtime_launcher(tar, 'usr/bin/python3', runtime['executables']['python'])
    layer_sha = checksum(layer)
    with tarfile.open(base_archive, 'r:') as source:
        members = source.getmembers()
        if len(members) > 256 or len({m.name for m in members}) != len(members) or any(not m.isfile() or m.size > 1024 ** 3 for m in members):
            raise ValueError('invalid fixed base archive')
        for member in members:
            safe_name(member.name)
        manifest = json.load(source.extractfile('manifest.json'))
        if len(manifest) != 1 or manifest[0]['Config'] != base_id + '.json':
            raise ValueError('fixed base image ID mismatch')
        config_bytes = source.extractfile(manifest[0]['Config']).read()
        if hashlib.sha256(config_bytes).hexdigest() != base_id:
            raise ValueError('base image config changed')
        config = json.loads(config_bytes)
        if config['os'] != 'linux' or config['architecture'] != image_arch or config['rootfs']['type'] != 'layers' or len(config['rootfs']['diff_ids']) != len(manifest[0]['Layers']):
            raise ValueError('base image architecture/layers mismatch')
        for name, expected in zip(manifest[0]['Layers'], config['rootfs']['diff_ids']):
            h = hashlib.sha256()
            with source.extractfile(safe_name(name)) as stream:
                for block in iter(lambda: stream.read(1024 * 1024), b''):
                    h.update(block)
            if 'sha256:' + h.hexdigest() != expected:
                raise ValueError('base image layer changed')
        config = copy.deepcopy(config)
        config['rootfs']['diff_ids'].append('sha256:' + layer_sha)
        config.setdefault('history', []).append({'created_by': 'Crabot sealed workload payload v1'})
        config['config'].update({'User': '65534:65534', 'WorkingDir': '/workspace', 'Entrypoint': None, 'Cmd': ['/bin/sleep', 'infinity']})
        config['config']['Env'] = [v for v in config['config'].get('Env', []) if not v.startswith('PATH=')] + ['PATH=/' + PREFIX + '/bin:/usr/local/bin:/usr/bin:/bin']
        config['config']['Labels'] = {**config['config'].get('Labels', {}), 'org.crabot.workload.core': release['inventory_sha256']}
        if executor_names:
            config['config']['Labels']['org.crabot.workload.worker-executors'] = ','.join(executor_names)
        config_bytes = (json.dumps(config, separators=(',', ':'), sort_keys=True) + '\n').encode()
        image_id = hashlib.sha256(config_bytes).hexdigest()
        manifest = [{'Config': image_id + '.json', 'RepoTags': [], 'Layers': manifest[0]['Layers'] + [layer_sha + '/layer.tar']}]
        with output.open('xb') as stream, tarfile.open(fileobj=stream, mode='w', format=tarfile.PAX_FORMAT) as tar:
            for name in manifest[0]['Layers'][:-1]:
                member = source.getmember(name)
                info = tarfile.TarInfo(name)
                info.size, info.mode = member.size, 0o644
                with source.extractfile(member) as body:
                    tar.addfile(info, body)
            add(tar, layer_sha + '/layer.tar', file=layer)
            add(tar, image_id + '.json', data=config_bytes)
            add(tar, 'manifest.json', data=(json.dumps(manifest, separators=(',', ':')) + '\n').encode())
    # Only the exact completed intermediate created by this assembler is retired.
    layer.unlink()
    return {'id': 'sha256:' + image_id, 'bytes': output.stat().st_size, 'sha256': checksum(output),
            'source_core_id': release['inventory_sha256'], **({'worker_executors': executor_names} if executor_names else {})}


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--core', type=Path, required=True)
    parser.add_argument('--base', type=Path, required=True)
    parser.add_argument('--display-packages', type=Path, required=True)
    parser.add_argument('--terminal-packages', type=Path)
    parser.add_argument('--codex-package', type=Path)
    parser.add_argument('--claude-executable', type=Path)
    parser.add_argument('--out', type=Path, required=True)
    args = parser.parse_args()
    result = build(args.core.resolve(strict=True), args.base.resolve(strict=True), args.out.absolute(),
                   args.display_packages.resolve(strict=True),
                   args.terminal_packages.resolve(strict=True) if args.terminal_packages is not None else None,
                   codex_package=args.codex_package, claude_executable=args.claude_executable)
    print(json.dumps(result, separators=(',', ':')))
