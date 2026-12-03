import hashlib
import io
import json
from pathlib import Path
import runpy
import tarfile
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch


def sha(data):
    return hashlib.sha256(data).hexdigest()


def add(tar, name, data):
    entry = tarfile.TarInfo(name)
    entry.size = len(data)
    tar.addfile(entry, io.BytesIO(data))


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
        return runpy.run_path(str(builder))['build'], core, base, {
            'id': 'sha256:' + sha(config), 'sha256': sha(base.read_bytes())
        }

    def test_builds_native_work_images_and_preserves_the_base_architecture(self):
        for machine, core_arch, image_arch in [('aarch64', 'arm64', 'arm64'), ('x86_64', 'x64', 'amd64')]:
            with self.subTest(machine=machine), tempfile.TemporaryDirectory() as temp:
                root = Path(temp)
                build, core, base, fixed = self.make_input(root, core_arch, image_arch)
                (root / 'image-assets.json').write_text(json.dumps({image_arch: {'python': fixed}}))
                with patch('os.uname', return_value=SimpleNamespace(sysname='Linux', machine=machine)):
                    result = build(core, base, root / 'work.tar')
                with tarfile.open(root / 'work.tar') as output:
                    item, = json.load(output.extractfile('manifest.json'))
                    config = json.load(output.extractfile(item['Config']))
                    self.assertEqual(config['architecture'], image_arch)
                    self.assertEqual(config['config']['User'], '65534:65534')
                    self.assertEqual(config['config']['Labels']['org.crabot.workload.core'], result['source_core_id'])
                    self.assertEqual(len(item['Layers']), 2)
                self.assertEqual(result['id'], 'sha256:' + item['Config'].removesuffix('.json'))

    def test_refuses_the_wrong_core_and_the_wrong_base_on_linux_x64(self):
        with tempfile.TemporaryDirectory() as temp, patch('os.uname', return_value=SimpleNamespace(sysname='Linux', machine='x86_64')):
            root = Path(temp)
            build, core, base, fixed = self.make_input(root, 'arm64', 'arm64')
            output = root / 'work.tar'
            (root / 'image-assets.json').write_text(json.dumps({'amd64': {'python': fixed}}))
            with self.assertRaisesRegex(ValueError, 'Core inventory or architecture'):
                build(core, base, output)
            release = core / 'core-release.json'
            release.write_text(release.read_text().replace('"arm64"', '"x64"'))
            with self.assertRaisesRegex(ValueError, 'base image architecture/layers'):
                build(core, base, output)
            self.assertFalse(output.exists())


if __name__ == '__main__':
    unittest.main()
