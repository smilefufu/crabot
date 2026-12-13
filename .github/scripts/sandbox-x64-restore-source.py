"""Restore the approved unpublished source from an independently pinned draft asset."""
import argparse
import hashlib
import json
from pathlib import Path
import subprocess


def git(source, *args):
    return subprocess.check_output(['git', '-C', str(source), *args], text=True).strip()


def restore(source, bundle, pin):
    assert not git(source, 'status', '--porcelain')
    assert git(source, 'rev-parse', '--is-shallow-repository') == 'false'
    assert bundle.stat().st_size == pin['bytes']
    with bundle.open('rb') as stream:
        assert hashlib.file_digest(stream, 'sha256').hexdigest() == pin['sha256']
    git(source, 'bundle', 'verify', str(bundle))
    assert git(source, 'bundle', 'list-heads', str(bundle)) == pin['source'] + ' ' + pin['bundle_ref']
    git(source, 'fetch', '--no-tags', str(bundle), pin['bundle_ref'])
    assert git(source, 'rev-parse', 'FETCH_HEAD') == pin['source']
    git(source, 'switch', '--detach', pin['source'])
    assert git(source, 'rev-parse', 'HEAD') == pin['source']
    assert not git(source, 'status', '--porcelain')


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--source', type=Path, required=True)
    parser.add_argument('--bundle', type=Path, required=True)
    args = parser.parse_args()
    pin = json.loads(Path(__file__).with_name('sandbox-x64-r9-source.json').read_text())
    restore(args.source.resolve(strict=True), args.bundle.resolve(strict=True), pin)
    print(json.dumps({'verified_source': pin['source'], 'bundle_sha256': pin['sha256']}))
