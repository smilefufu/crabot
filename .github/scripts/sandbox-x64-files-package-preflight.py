"""Bind a read-only CI artifact to the independently retained qualified package."""
from pathlib import Path
import hashlib
import json
import os

def verify_qualified_package(directory):
    proof = json.loads((directory / 'package-proof.json').read_bytes())
    archive = directory / 'current-system-linux-x64.tar.gz'
    assert archive.resolve(strict=True) == archive and archive.stat().st_size == proof['bytes'] == 1694991992
    assert proof['source'] == '3244d0a1ad8cabc6aa9e5e52c1d8fe418d06f8b2'
    assert proof['seal'] == '3e8cfcc57ceb7d1e04824f31134ef1a30f75bcc025faed76b9429e6aca5058ea'
    assert proof['sha256'] == '66b725250cf522dbe74bd856acef3ce3fa3a6f316d5822da5484e87875c983b6'
    with archive.open('rb') as stream:
        assert hashlib.file_digest(stream, 'sha256').hexdigest() == proof['sha256']
    return {**proof, 'archive': str(archive)}


if __name__ == '__main__':
    directory = Path(os.environ['RUNNER_TEMP']).resolve(strict=True) / 'crabot-x64-current-build'
    proof = verify_qualified_package(directory)
    # Only the transport location is rebound; the immutable archive stays unchanged.
    (directory / 'package-proof.json').write_text(json.dumps(proof, indent=2) + '\n')
    print('CRABOT_X64_REUSED_QUALIFIED_PACKAGE ' + json.dumps({key: proof[key] for key in ['source', 'seal', 'sha256']}))
