"""Reassemble unchanged, fully verified public dependencies with current scripts.

This runs only in the disposable builder. It neither installs the old application
nor accepts its code as the current product. All current source is compiled later.
"""
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import shutil
import subprocess
import sys

ARCHIVE_BYTES = 394850412
ARCHIVE_SHA = '83ab7af5d1fc3a69d1d015c4503b53df988fbb03086d4b64aad4454c1882bfe9'
PREFIX = 'crabot-v2026.12.4.1-linux-x64'


def digest(file):
    with Path(file).open('rb') as incoming:
        return hashlib.file_digest(incoming, 'sha256').hexdigest()


def verify_files(directory, files):
    directory = directory.resolve(strict=True)
    for name, expected in files.items():
        assert name and str(PurePosixPath(name)) == name and not name.startswith('/') and '..' not in PurePosixPath(name).parts
        file = directory / name
        assert file.resolve(strict=True).is_relative_to(directory) and file.is_file()
        assert file.stat().st_size == expected['size'] and digest(file) == expected['sha256'], name


def reuse(source, archive, python_archive, scratch):
    assert os.uname().machine == 'x86_64' and not (source / 'scrapling-runtime.json').exists()
    assert archive.stat().st_size == ARCHIVE_BYTES and digest(archive) == ARCHIVE_SHA
    original = scratch / 'verified-public-preview'
    original.mkdir()
    subprocess.run(['tar', '--extract', '--gzip', '--no-same-owner', '--file=' + str(archive), '--directory=' + str(original)], check=True, timeout=180)
    original = original / PREFIX
    for name in ['runtime.json', 'requirements.lock', 'build.py']:
        assert (original / 'scripts/scrapling' / name).read_bytes() == (source / 'scripts/scrapling' / name).read_bytes(), name
    native = json.loads((source / 'scripts/scrapling/linux-resources.json').read_bytes())['x64']
    old_native = json.loads((original / 'scripts/scrapling/linux-resources.json').read_bytes())['x64']
    assert [{k: v for k, v in row.items() if k != 'url'} for row in native] == [{k: v for k, v in row.items() if k != 'url'} for row in old_native]
    index = json.loads((original / 'scrapling-runtime.json').read_bytes())['directory']
    assert index.startswith('.scrapling-runtime-') and PurePosixPath(index).name == index
    baseline = original / index
    assert baseline.resolve(strict=True) == baseline
    ready = json.loads((baseline / 'ready.json').read_bytes())
    assert ready['platform'] == 'linux' and ready['arch'] == 'x64'
    assert ready['versions'] == json.loads((source / 'scripts/scrapling/runtime.json').read_bytes())
    verify_files(baseline, ready['files'])
    target = source / '.scrapling-runtime-public-verified-x64'
    assert not target.exists()
    shutil.copytree(baseline, target, symlinks=True)
    # Use the exact current Python pin, rather than inferring it from version alone.
    pin = json.loads((source / 'scripts/scrapling/python-archives.json').read_bytes())['linux-x64']
    assert pin['version'] == ready['versions']['python'] and python_archive.name == pin['name']
    assert python_archive.stat().st_size == 33887801 and digest(python_archive) == pin['sha256']
    shutil.rmtree(target / 'python')
    (target / 'python').mkdir()
    subprocess.run(['tar', '--extract', '--gzip', '--no-same-owner', '--strip-components=1',
                    '--file=' + str(python_archive), '--directory=' + str(target / 'python')], check=True, timeout=60)
    replacements = {'server.py': 'server.py', 'managed_display.py': 'packages/crabot_managed_display.py',
                    'managed_desktop_stdio.py': 'packages/crabot_managed_desktop_stdio.py'}
    for name, destination in replacements.items():
        shutil.copyfile(source / 'scripts/scrapling' / name, target / destination)
        (target / destination).chmod(0o644)
    (target / 'linux-sources.json').write_text(json.dumps(native, indent=2) + '\n')
    for path in target.rglob('__pycache__'):
        shutil.rmtree(path)
    files = {}
    for file in sorted(target.rglob('*')):
        name = file.relative_to(target).as_posix()
        assert file.resolve(strict=True).is_relative_to(target)
        if name.startswith('.') or name in ['ready.json', 'inventory.json'] or not file.is_file():
            continue
        files[name] = {'size': file.stat().st_size, 'sha256': digest(file)}
    fingerprint = subprocess.check_output(['node', '-e', "console.log(require('./scripts/lib/scrapling-runtime.cjs').fingerprint(process.cwd()))"],
                                          cwd=source, text=True, timeout=15).strip()
    manifest = {**ready, 'files': files, 'fingerprint': fingerprint}
    (target / 'inventory.json').write_text(json.dumps({k: v for k, v in manifest.items() if k not in ['platform', 'arch', 'fingerprint']}, indent=2) + '\n')
    (target / 'ready.json').write_text(json.dumps(manifest, indent=2) + '\n')
    verify_files(target, files)
    (source / 'scrapling-runtime.json').write_text(json.dumps({'directory': target.name}) + '\n')
    proof = {'public_archive_sha256': ARCHIVE_SHA, 'original_inventoried_files_verified': len(ready['files']),
             'native_version_and_hash_count': len(native), 'runtime_versions_and_lock_and_builder_identical': True,
             'current_python_archive_sha256': pin['sha256'], 'current_script_overlays': replacements,
             'current_fingerprint': fingerprint, 'current_inventoried_files_verified': len(files),
             'old_application_code_not_used': True, 'stock_runtime_checks_still_required': True}
    (scratch / 'public-dependency-reuse.json').write_text(json.dumps(proof, indent=2) + '\n')
    shutil.rmtree(original.parent)
    print('CRABOT_X64_REUSED_PUBLIC_DEPENDENCIES ' + json.dumps(proof), flush=True)


if __name__ == '__main__':
    assert len(sys.argv) == 5
    reuse(*(Path(value).resolve(strict=True) for value in sys.argv[1:]))
