#!/usr/bin/env python3
"""Build the qualification seed for the published legacy Linux x64 installer."""
import argparse
import ast
import hashlib
import json
from pathlib import Path
import tarfile

TAG = 'v2026.12.4.1'
NAME = f'crabot-{TAG}-linux-x64'
OLD_SIZE = 394850412
OLD_SHA = '83ab7af5d1fc3a69d1d015c4503b53df988fbb03086d4b64aad4454c1882bfe9'
INSTALLER_SHA = 'b3c589a892ab4e7e6c289a4b1d719a00699e8cbec24d9e7f21717e674d6f9315'
SOURCE = '6c2cea5028000d4f2ed288dadd1219d4516b230f'
SEAL = '93f4478ccc9e841f25f98bbd8aa6f5a3e7c98467826f499e9026704dad701948'
NEW_SHA = '9bded24eb533df7f292841ebd141d718e22848d6fefc6b823d49fae03e011b89'
HERE = Path(__file__).resolve().parent

def digest(stream):
    value = hashlib.sha256()
    while block := stream.read(8 * 1024**2):
        value.update(block)
    return value.hexdigest()

def original_installer(archive):
    if archive.is_symlink() or not archive.is_file() or archive.stat().st_size != OLD_SIZE:
        raise ValueError('Legacy archive size/type mismatch')
    with archive.open('rb') as stream:
        if digest(stream) != OLD_SHA:
            raise ValueError('Legacy archive digest mismatch')
        stream.seek(0)
        with tarfile.open(fileobj=stream, mode='r|gz') as package:
            for member in package:
                if member.name == NAME + '/install.sh':
                    if not member.isfile() or member.size > 128 * 1024:
                        raise ValueError('Original installer is not a bounded regular file')
                    body = package.extractfile(member).read()
                    if hashlib.sha256(body).hexdigest() != INSTALLER_SHA:
                        raise ValueError('Legacy installer digest mismatch')
                    return body.decode()
    raise ValueError('Original installer absent')

def build(original, archive, dest):
    if dest.exists():
        raise ValueError('Output must be a fresh directory')
    pinned = {'sandbox-x64-current-host.py': '075206e4d67bc266cc41e0344fd93622cfde566b6ff1ff20b5c80fdfc9528f70',
              'sandbox-x64-business-library.py': '0a6eca8f28bb10d2eb9d360242fb54f4094eec1592f53b80b6eaa744d480f1b8'}
    for filename, checksum in pinned.items():
        p = original / filename
        if p.is_symlink() or not p.is_file() or hashlib.sha256(p.read_bytes()).hexdigest() != checksum:
            raise ValueError('Expected original KVM or Git business fixture changed')
    installer = original_installer(archive)
    guest = (HERE / 'sandbox-x64-legacy-guest.py').read_text()
    host = (original / 'sandbox-x64-current-host.py').read_text()
    # Treat upstream script as an input; permit only the expected seed assembly.
    anchor = "('guest.py', guest.read_text(), '0700')]"
    if host.count(anchor) != 1:
        raise ValueError('Original KVM seed assembly changed')
    host = host.replace(anchor, "('guest.py', guest.read_text(), '0700'),\n"
                        "                                  ('legacy-install.sh', (scripts / 'legacy-install.sh').read_text(), '0700')]")
    original_tag = "assert shutil.disk_usage(temporary).free >= 18 * 1024**3"
    if host.count(original_tag) != 1:
        raise ValueError('KVM capacity preflight changed')
    host = host.replace(original_tag, "assert shutil.disk_usage(temporary).free >= 22 * 1024**3")
    assert host.count('Type=oneshot') == host.count('TimeoutStartSec=1800') == 1
    host = host.replace('Type=oneshot', 'Type=exec').replace('TimeoutStartSec=1800',
                        'TimeoutStartSec=30\nRuntimeMaxSec=1800\nTimeoutStopSec=15')
    ast.parse(guest)
    ast.parse(host)
    dest.mkdir(mode=0o700, parents=False)
    for name, data in [('legacy-install.sh', installer), ('sandbox-x64-current-guest.py', guest),
                       ('sandbox-x64-current-host.py', host),
                       ('sandbox-x64-business-library.py', (original / 'sandbox-x64-business-library.py').read_text())]:
        (dest / name).write_text(data)
    return {'old_tag': TAG, 'old_bytes': OLD_SIZE, 'old_sha256': OLD_SHA, 'old_installer_sha256': INSTALLER_SHA,
            'new_build_run': 49195699192, 'new_source': SOURCE, 'new_seal': SEAL, 'new_sha256': NEW_SHA,
            'files': {p.name: hashlib.sha256(p.read_bytes()).hexdigest() for p in sorted(dest.iterdir())},
            'guest_ran': False}

if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--scripts', type=Path, required=True, help='Original checked out .github/scripts')
    parser.add_argument('--old-archive', type=Path, required=True)
    parser.add_argument('--output', type=Path, required=True)
    args = parser.parse_args()
    print(json.dumps(build(args.scripts, args.old_archive, args.output), sort_keys=True, indent=2))
