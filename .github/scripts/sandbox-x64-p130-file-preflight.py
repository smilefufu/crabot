"""Prepare one pinned public test case for the already built P130 package."""
import ast
import hashlib
import json
import os
import shutil
from pathlib import Path


def digest(file):
    with file.open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def main():
    here = Path(__file__).resolve().parent
    fixture = here.parents[1] / 'original-files-fixture' / '.github/scripts'
    for name, expected in {
        'sandbox-x64-files-host.py': '3399029fbee1cb70b06587fb68f28094dfca33b1531af598b478fad9ed095577',
        'sandbox-x64-files-guest.py': '67be54cb20295aee9c05b4c92f797ca9a3d708b81b3b2b4ab037106b20a88047',
    }.items():
        assert digest(fixture / name) == expected
    for source, dest in (
        ('sandbox-x64-business-library.py', 'sandbox-x64-business-library.py'),
        ('sandbox-x64-current-guest.py', 'sandbox-x64-current-guest.py'),
        ('sandbox-x64-p130-files-library.py', 'sandbox-x64-files-library.py'),
    ):
        ast.parse((here / source).read_bytes())
        shutil.copyfile(here / source, fixture / dest)
        assert digest(here / source) == digest(fixture / dest)

    directory = Path(os.environ['RUNNER_TEMP']).resolve(strict=True) / 'crabot-x64-current-build'
    archive = directory / 'current-system-linux-x64.tar.gz'
    proof_file = directory / 'package-proof.json'
    proof = json.loads(proof_file.read_bytes())
    assert archive.resolve(strict=True) == archive and archive.stat().st_size == proof['bytes'] == 1695813485
    assert proof['source'] == '6c2cea5028000d4f2ed288dadd1219d4516b230f'
    assert proof['seal'] == '93f4478ccc9e841f25f98bbd8aa6f5a3e7c98467826f499e9026704dad701948'
    assert proof['sha256'] == '9bded24eb533df7f292841ebd141d718e22848d6fefc6b823d49fae03e011b89'
    assert digest(archive) == proof['sha256'] and proof['business_qualified'] is False
    if proof['archive'] != str(archive):
        proof_file.with_name('original-package-proof.json').write_bytes(proof_file.read_bytes())
        proof_file.write_text(json.dumps({**proof, 'archive': str(archive)}, indent=2) + '\n')


if __name__ == '__main__':
    main()
