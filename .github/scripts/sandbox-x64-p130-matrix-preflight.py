"""Stage fixed public cases against the previously verified native package."""
import ast
import hashlib
import json
import os
import shutil
import subprocess
import sys
from pathlib import Path


def prepare_fixture(kind, root, here):
    scripts = root / '.github/scripts'
    references = {
        'materials': ('d0c56513bf0578fea21331cf9de36ec02ce196e9cc7a7cb120d677045dfcc463', 'e499e62315a27aa8ea5e51e22874d2434d14e9d4a7d59da0e65f3bdf835b9901'),
        'warm': ('4e8bf29d5e34951d0c98b0c8e000aac6ad5875782f31273076d20d7fccc7ac39', '9c559a6131897f604564f1360a6d821309977bab2bf617e0fc0122a9127b0d10'),
        'limits': ('55f543842bdd0a855530ac8dcf178d588aa91adfc0d8d9fdccf0e58d3903e693', '600922e6d3427e88d4f7f28f0e33ca11c1e7283c65ac4abe8a282b5a09ec6753'),
    }
    for role, expected in zip(('host', 'guest'), references[kind]):
        path = scripts / f'sandbox-x64-{kind}-{role}.py'
        assert hashlib.sha256(path.read_bytes()).hexdigest() == expected
    for filename in ('sandbox-x64-business-library.py', 'sandbox-x64-current-guest.py'):
        shutil.copyfile(here / filename, scripts / filename)
        assert (here / filename).read_bytes() == (scripts / filename).read_bytes()
    if kind in ('materials', 'warm'):
        patch = here / f'sandbox-x64-p130-{kind}-reuse.patch'
        command = ['git', '-C', str(root), 'apply', '--unidiff-zero']
        subprocess.run([*command, '--check', str(patch)], check=True)
        subprocess.run([*command, str(patch)], check=True)
    for file in scripts.glob(f'sandbox-x64-{kind}-*.py'):
        ast.parse(file.read_bytes())


def verify_package(directory):
    proof_file = directory / 'package-proof.json'
    raw = proof_file.read_bytes()
    assert len(raw) == 583 and hashlib.sha256(raw).hexdigest() == '438b89fb7723e85d8cc37bddb2245b96abc05e9b8e9f45ff42b3c871c564b949'
    proof = json.loads(raw)
    archive = directory / 'current-system-linux-x64.tar.gz'
    assert archive.resolve(strict=True) == archive and archive.stat().st_size == proof['bytes'] == 1695813485
    with archive.open('rb') as source:
        assert hashlib.file_digest(source, 'sha256').hexdigest() == proof['sha256']
    if proof['archive'] != str(archive):
        proof_file.with_name('original-package-proof.json').write_bytes(raw)
        proof_file.write_text(json.dumps({**proof, 'archive': str(archive)}, indent=2) + '\n')


if __name__ == '__main__':
    here = Path(__file__).resolve().parent
    prepare_fixture(sys.argv[1], here.parents[1] / 'original-fixture', here)
    verify_package(Path(os.environ['RUNNER_TEMP']).resolve(strict=True) / 'crabot-x64-current-build')
