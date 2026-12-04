import hashlib
import io
import json
from pathlib import Path
import runpy
import tarfile
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import call, patch


def sha(data):
    return hashlib.sha256(data).hexdigest()


def add(tar, name, data, mode=0o644):
    entry = tarfile.TarInfo(name)
    entry.size = len(data)
    entry.mode = mode
    tar.addfile(entry, io.BytesIO(data))


def terminal_input(root, architecture):
    packages = root / 'terminal-debs'
    packages.mkdir()
    triplet, machine = {'arm64': ('aarch64-linux-gnu', 183), 'amd64': ('x86_64-linux-gnu', 62)}[architecture]
    binary = b'\x7fELF\x02\x01'.ljust(18, b'\0') + machine.to_bytes(2, 'little')
    lib = 'usr/lib/' + triplet + '/'
    event = 'libevent_core-2.1.so.7.0.2'
    payloads = {}
    pins = {}
    for package, name, mode in (('tmux', 'usr/bin/tmux', 0o755),
                                ('libevent-core-2.1-7t64', lib + event, 0o644),
                                ('libjemalloc2', lib + 'libjemalloc.so.2', 0o644)):
        content = io.BytesIO()
        with tarfile.open(fileobj=content, mode='w') as archive:
            add(archive, './' + name, binary, mode)
            add(archive, './usr/share/doc/' + package + '/copyright', b'license')
            add(archive, './etc/ignored.conf', b'excluded')
            if package.startswith('libevent-'):
                link = tarfile.TarInfo('./' + lib + 'libevent_core-2.1.so.7')
                link.type, link.linkname, link.mode = tarfile.SYMTYPE, event, 0o777
                archive.addfile(link)
        key = package.encode()
        archive_name = package + '.deb'
        (packages / archive_name).write_bytes(key)
        payloads[key] = content.getvalue()
        pins[package] = {'source': 'pool/main/t/' + archive_name, 'bytes': len(key), 'sha256': sha(key)}
    (root / 'terminal-packages.json').write_text(json.dumps({'packages': {architecture: pins}}))
    return packages, payloads


class WorkImageTests(unittest.TestCase):
    def make_input(self, root, core_arch, image_arch):
        builder = root / 'build-work-image.py'
        builder.write_bytes(Path(__file__).with_name(builder.name).read_bytes())
        core = root / 'core'
        core.mkdir()
        binary = core / 'python'
        binary.write_bytes(b'fixture program')
        binary.chmod(0o755)
        index = json.dumps({'files': {'python': {
            'type': 'file', 'size': binary.stat().st_size, 'sha256': sha(binary.read_bytes()), 'mode': 0o755
        }}}).encode()
        (core / 'core-files.json').write_bytes(index)
        (core / 'core-release.json').write_text(json.dumps({'platform': 'linux', 'arch': core_arch, 'inventory_sha256': sha(index)}))
        (core / 'product-runtime.json').write_text(json.dumps({'executables': {'python': 'python'}}))
        base_layer = io.BytesIO()
        with tarfile.open(fileobj=base_layer, mode='w') as layer:
            add(layer, 'identity', image_arch.encode())
        content = base_layer.getvalue()
        diff = sha(content)
        config = json.dumps({'os': 'linux', 'architecture': image_arch, 'config': {},
                             'rootfs': {'type': 'layers', 'diff_ids': ['sha256:' + diff]}}).encode()
        config_file = sha(config) + '.json'
        base = root / 'base.tar'
        with tarfile.open(base, 'w') as archive:
            add(archive, diff + '/layer.tar', content)
            add(archive, config_file, config)
            add(archive, 'manifest.json', json.dumps([{'Config': config_file, 'Layers': [diff + '/layer.tar']}]).encode())
        packages = root / 'display-debs'
        packages.mkdir()
        archive = b'display package fixture'
        rfb_archive = b'tigervnc package fixture'
        (packages / 'display.deb').write_bytes(archive)
        (packages / 'tigervnc.deb').write_bytes(rfb_archive)
        data_tar = io.BytesIO()
        rfb_tar = io.BytesIO()
        machine = {'arm64': 183, 'amd64': 62}[image_arch]
        triplet = {'arm64': 'aarch64-linux-gnu', 'amd64': 'x86_64-linux-gnu'}[image_arch]
        program = b'\x7fELF\x02\x01'.ljust(18, b'\0') + machine.to_bytes(2, 'little')
        with tarfile.open(fileobj=data_tar, mode='w') as data:
            add(data, './usr/bin/Xvfb', program, mode=0o755)
            add(data, './usr/bin/xkbcomp', program, mode=0o755)
            add(data, './usr/share/X11/xkb/rules/evdev', b'fixed layout')
            add(data, './usr/share/doc/display/copyright', b'display license')
            add(data, './usr/bin/unrelated-helper', b'excluded', mode=0o755)
        with tarfile.open(fileobj=rfb_tar, mode='w') as data:
            add(data, './usr/bin/X0tigervnc', program, mode=0o755)
            add(data, './usr/bin/tigervncpasswd', program, mode=0o755)
            add(data, './usr/bin/x0tigervncserver', b'excluded wrapper', mode=0o755)
            add(data, './usr/lib/' + triplet + '/librfb.so.0', program)
            add(data, './usr/share/doc/tigervnc/copyright', b'tigervnc license')
        (root / 'display-packages.json').write_text(json.dumps({'packages': {image_arch: {
            'display': {'source': 'pool/main/x/display.deb', 'bytes': len(archive), 'sha256': sha(archive)},
            'tigervnc': {'source': 'pool/main/t/tigervnc.deb', 'bytes': len(rfb_archive), 'sha256': sha(rfb_archive), 'component': 'tigervnc'},
        }}}))
        return runpy.run_path(str(builder))['build'], core, base, packages, {
            archive: data_tar.getvalue(), rfb_archive: rfb_tar.getvalue(),
        }, {
            'id': 'sha256:' + sha(config), 'sha256': sha(base.read_bytes())
        }

    def test_builds_native_work_images_with_the_fixed_display_on_each_architecture(self):
        for machine, core_arch, image_arch in [('aarch64', 'arm64', 'arm64'), ('x86_64', 'x64', 'amd64')]:
            with self.subTest(machine=machine), tempfile.TemporaryDirectory() as temp:
                root = Path(temp)
                build, core, base, packages, payload, fixed = self.make_input(root, core_arch, image_arch)
                (root / 'image-assets.json').write_text(json.dumps({image_arch: {'python': fixed}}))
                def unpack_payload(*_, input, **__):
                    return SimpleNamespace(stdout=payload[input])
                with (patch('os.uname', return_value=SimpleNamespace(sysname='Linux', machine=machine)),
                      patch.dict('os.environ', {'LD_LIBRARY_PATH': '/fixture/python-libraries'}),
                      patch('subprocess.run', side_effect=unpack_payload) as unpack):
                    result = build(core, base, root / 'work.tar', packages)
                self.assertEqual(unpack.call_args_list, [call(
                    ['/usr/bin/dpkg-deb', '--fsys-tarfile', '-'],
                    input=(packages / name).read_bytes(), capture_output=True, timeout=30, check=True,
                    env={'PATH': '/usr/bin:/bin', 'LANG': 'C.UTF-8'},
                ) for name in ('display.deb', 'tigervnc.deb')])
                with tarfile.open(root / 'work.tar') as output:
                    item, = json.load(output.extractfile('manifest.json'))
                    config = json.load(output.extractfile(item['Config']))
                    self.assertEqual(config['architecture'], image_arch)
                    self.assertEqual(config['config']['User'], '65534:65534')
                    self.assertEqual(config['config']['Labels']['org.crabot.workload.core'], result['source_core_id'])
                    self.assertEqual(len(item['Layers']), 2)
                    with tarfile.open(fileobj=output.extractfile(item['Layers'][-1]), mode='r:') as layer:
                        for alias in ('opt/crabot-runtime/bin/python', 'usr/bin/python3'):
                            entry = layer.getmember(alias)
                            self.assertTrue(entry.isfile(), alias)
                            self.assertEqual(entry.mode, 0o755)
                            self.assertEqual(layer.extractfile(entry).read(),
                                             b'#!/bin/sh\nexec /opt/crabot-runtime/python "$@"\n')
                        self.assertEqual(layer.getmember('usr/bin/Xvfb').mode, 0o755)
                        self.assertEqual(layer.extractfile('usr/share/X11/xkb/rules/evdev').read(), b'fixed layout')
                        self.assertEqual(layer.extractfile('usr/share/doc/display/copyright').read(), b'display license')
                        self.assertNotIn('usr/bin/unrelated-helper', layer.getnames())
                        rfb = 'opt/crabot-runtime/tigervnc/'
                        self.assertEqual(layer.getmember(rfb + 'bin/X0tigervnc').mode, 0o755)
                        self.assertEqual(layer.getmember(rfb + 'bin/tigervncpasswd').mode, 0o755)
                        self.assertEqual(layer.getmember(rfb + 'lib/librfb.so.0').mode, 0o644)
                        self.assertEqual(layer.extractfile('usr/share/doc/tigervnc/copyright').read(), b'tigervnc license')
                        self.assertFalse(any(name.startswith('usr/lib/') and name.endswith('/librfb.so.0')
                                             for name in layer.getnames()))
                        self.assertNotIn(rfb + 'bin/x0tigervncserver', layer.getnames())
                self.assertEqual(result['id'], 'sha256:' + item['Config'].removesuffix('.json'))

    def test_refuses_the_wrong_core_and_the_wrong_base_on_linux_x64(self):
        with tempfile.TemporaryDirectory() as temp, patch('os.uname', return_value=SimpleNamespace(sysname='Linux', machine='x86_64')):
            root = Path(temp)
            build, core, base, packages, _, fixed = self.make_input(root, 'arm64', 'arm64')
            output = root / 'work.tar'
            (root / 'image-assets.json').write_text(json.dumps({'amd64': {'python': fixed}}))
            with self.assertRaisesRegex(ValueError, 'Core inventory or architecture'):
                build(core, base, output, packages)
            release = core / 'core-release.json'
            release.write_text(release.read_text().replace('"arm64"', '"x64"'))
            with patch.dict(build.__globals__, {'display_files': lambda *_: {}}):
                with self.assertRaisesRegex(ValueError, 'base image architecture/layers'):
                    build(core, base, output, packages)
            self.assertFalse(output.exists())

    def test_rejects_modified_display_archives_before_decompression(self):
        with tempfile.TemporaryDirectory() as temp, patch('os.uname', return_value=SimpleNamespace(sysname='Linux', machine='aarch64')):
            root = Path(temp)
            build, core, base, packages, _, fixed = self.make_input(root, 'arm64', 'arm64')
            (root / 'image-assets.json').write_text(json.dumps({'arm64': {'python': fixed}}))
            archive = packages / 'display.deb'
            archive.write_bytes(b'!' * archive.stat().st_size)
            with patch('subprocess.run') as unpack, self.assertRaisesRegex(ValueError, 'display package checksum'):
                build(core, base, root / 'work.tar', packages)
            unpack.assert_not_called()
            self.assertFalse((root / 'work.layer.tar').exists())

    def test_builds_bundled_tmux_with_private_libraries(self):
        for machine, core_arch, arch in [('aarch64', 'arm64', 'arm64'), ('x86_64', 'x64', 'amd64')]:
            with self.subTest(arch=arch), tempfile.TemporaryDirectory() as temp:
                root = Path(temp)
                build, core, base, display, payloads, fixed = self.make_input(root, core_arch, arch)
                terminal, terminal_payloads = terminal_input(root, arch)
                payloads.update(terminal_payloads)
                (root / 'image-assets.json').write_text(json.dumps({arch: {'python': fixed}}))
                with (patch('os.uname', return_value=SimpleNamespace(sysname='Linux', machine=machine)),
                      patch('subprocess.run', side_effect=lambda *_, input, **__: SimpleNamespace(stdout=payloads[input]))):
                    build(core, base, root / 'work.tar', display, terminal)
                with tarfile.open(root / 'work.tar') as output:
                    descriptor, = json.load(output.extractfile('manifest.json'))
                    with tarfile.open(fileobj=output.extractfile(descriptor['Layers'][-1]), mode='r:') as layer:
                        prefix = 'opt/crabot-runtime/tmux/'
                        self.assertEqual(layer.getmember(prefix + 'bin/tmux').mode, 0o755)
                        self.assertTrue(layer.getmember(prefix + 'lib/libjemalloc.so.2').isfile())
                        link = layer.getmember(prefix + 'lib/libevent_core-2.1.so.7')
                        self.assertTrue(link.issym())
                        self.assertEqual(link.linkname, 'libevent_core-2.1.so.7.0.2')
                        self.assertTrue(layer.getmember(prefix + 'lib/' + link.linkname).isfile())
                        self.assertEqual(layer.extractfile('usr/share/doc/tmux/copyright').read(), b'license')
                        self.assertNotIn('usr/bin/tmux', layer.getnames())
                        self.assertNotIn('etc/ignored.conf', layer.getnames())

    def test_terminal_library_link_must_stay_with_its_fixed_target(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            build, *_ = self.make_input(root, 'arm64', 'arm64')
            directory, payloads = terminal_input(root, 'arm64')
            package = b'libevent-core-2.1-7t64'
            modified_payload = io.BytesIO()
            with (tarfile.open(fileobj=io.BytesIO(payloads[package]), mode='r:') as original,
                  tarfile.open(fileobj=modified_payload, mode='w') as modified):
                for member in original.getmembers():
                    if member.issym():
                        member.linkname = '../libevent_core-2.1.so.7.0.2'
                    modified.addfile(member, original.extractfile(member) if member.isfile() else None)
            payloads[package] = modified_payload.getvalue()
            select_terminal = build.__globals__['terminal_files']
            with (patch('subprocess.run', side_effect=lambda *_, input, **__: SimpleNamespace(stdout=payloads[input])),
                  self.assertRaisesRegex(ValueError, 'invalid terminal material')):
                select_terminal(directory, 'arm64')


if __name__ == '__main__':
    unittest.main()
