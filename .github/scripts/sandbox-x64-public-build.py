"""Build the exact production source using public pinned assets and read-only CI."""
import argparse
import base64
import concurrent.futures
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import time
import urllib.parse
import urllib.request

SOURCE = 'b26e33d53a55d596e86f283ccbd4efa0c2e66840'
VERSION = '0.0.0-sandbox-x64-20261214p129r9'


def digest(file):
    with Path(file).open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def execute(*args, cwd, timeout=240, log=None, env=None):
    if log:
        print('CRABOT_X64_BUILD_PHASE ' + log.name + ' started', flush=True)
        with log.open('xb') as output:
            subprocess.run(list(map(str, args)), cwd=cwd, env=env, check=True, timeout=timeout,
                           stdout=output, stderr=subprocess.STDOUT)
        print('CRABOT_X64_BUILD_PHASE ' + log.name + ' completed', flush=True)
        return ''
    return subprocess.check_output(list(map(str, args)), cwd=cwd, env=env, text=True, timeout=timeout).strip()


def download(url, target, size, expected, algorithm='sha256'):
    assert url.startswith('https://') and not target.exists()
    checksum, count = hashlib.new(algorithm), 0
    deadline = time.monotonic() + 180
    with urllib.request.urlopen(url, timeout=60) as source:
        assert source.geturl().startswith('https://')
        with target.open('xb') as output:
            while data := source.read(1024**2):
                assert time.monotonic() < deadline
                count += len(data)
                assert count <= (size if size is not None else 128 * 1024**2)
                checksum.update(data)
                output.write(data)
    assert (size is None or count == size) and checksum.digest() == expected


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--source', type=Path, required=True)
    source = parser.parse_args().source.resolve(strict=True)
    scratch = Path(os.environ['RUNNER_TEMP']).resolve(strict=True) / 'crabot-x64-current-build'
    assert os.uname().machine == 'x86_64' and not scratch.exists()
    assert shutil.disk_usage(source).free >= 36 * 1024**3
    scratch.mkdir(mode=0o700)
    commit = execute('git', 'rev-parse', 'HEAD', cwd=source)
    assert commit == SOURCE and not execute('git', 'status', '--porcelain', cwd=source)
    # Fail on missing fixed materials before compiling the product or booting KVM.
    execute('python3', source / 'scripts/research/sandbox-qualification/pull_fixed_images.py',
            '--root', scratch, '--arch', 'amd64', cwd=source, timeout=1250, log=scratch / 'base-images.log')
    frozen = json.loads((scratch / 'downloads/fixed-images/provenance-amd64.json').read_bytes())
    materials = scratch / 'materials'
    materials.mkdir()
    for name in ['display', 'terminal', 'python']:
        (materials / name).mkdir()
    jobs = []
    for kind in ['display', 'terminal']:
        pins = json.loads((source / ('scripts/execution/' + kind + '-packages.json')).read_bytes())['packages']['amd64']
        for row in pins.values():
            jobs.append(('https://deb.debian.org/debian/' + row['source'], materials / kind / Path(row['source']).name,
                         row['bytes'], bytes.fromhex(row['sha256']), 'sha256'))
    pins = json.loads((source / 'scripts/execution/worker-executors.json').read_bytes())
    codex, claude = pins['architectures']['amd64']['codex'], pins['architectures']['amd64']['claude']
    python = json.loads((source / 'scripts/scrapling/python-archives.json').read_bytes())['linux-x64']
    jobs += [('https://registry.npmjs.org/@openai/codex/-/codex-' + pins['codex_version'] + '-linux-x64.tgz',
              materials / 'codex.tgz', codex['bytes'], base64.b64decode(codex['sha512_sri'][7:]), 'sha512'),
             ('https://downloads.claude.ai/claude-code-releases/' + pins['claude_version'] + '/linux-x64/claude',
              materials / 'claude', claude['bytes'], bytes.fromhex(claude['sha256']), 'sha256'),
             ('https://github.com/astral-sh/python-build-standalone/releases/download/20260211/' + urllib.parse.quote(python['name']),
              materials / 'python' / python['name'], 33887801, bytes.fromhex(python['sha256']), 'sha256'),
             ('https://github.com/smilefufu/crabot/releases/download/v2026.12.4.1/crabot-v2026.12.4.1-linux-x64.tar.gz',
              materials / 'public-preview.tar.gz', 394850412,
              bytes.fromhex('83ab7af5d1fc3a69d1d015c4503b53df988fbb03086d4b64aad4454c1882bfe9'), 'sha256')]
    with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
        for future in [pool.submit(download, *job) for job in jobs]:
            future.result()
    environment = {**os.environ, 'PYTHONNOUSERSITE': '1', 'PYTHONDONTWRITEBYTECODE': '1'}
    assert execute('node', '--version', cwd=source) == 'v22.22.3'
    execute('python3', Path(__file__).with_name('sandbox-x64-reuse-public-scrapling.py'), source,
            materials / 'public-preview.tar.gz', materials / 'python' / python['name'], scratch,
            cwd=source, env=environment, timeout=240, log=scratch / 'reuse-public-dependencies.log')
    execute('node', source / 'scripts/prepare-scrapling.mjs', '--check', cwd=source, env=environment,
            timeout=90, log=scratch / 'verify-scrapling.log')
    for script in ['prepare-product-runtime.mjs', 'prepare-computer-use.mjs', 'prepare-execution-runtime.mjs']:
        args = ['--version=' + VERSION] if script == 'prepare-product-runtime.mjs' else []
        execute('node', source / 'scripts' / script, *args, cwd=source, env=environment,
                timeout=1500, log=scratch / (script + '.log'))
    node = source / '.product-runtime/node/bin/node'
    for module in ['crabot-client', 'crabot-shared', '', 'scripts/lib', 'crabot-core', 'crabot-agent', 'crabot-admin',
                   'crabot-mcp-tools', 'crabot-admin/web', 'crabot-desktop']:
        execute('pnpm', 'install', '--frozen-lockfile', '--ignore-scripts', cwd=source / module,
                timeout=360, log=scratch / ('install-' + module.replace('/', '-') + '.log'))
        if module in ('crabot-client', 'crabot-shared'):
            execute('pnpm', 'run', 'build', cwd=source / module, log=scratch / ('build-' + module + '.log'))
    core = source / '.desktop-build/x64-current-core'
    execute(node, 'scripts/build-native.mjs', cwd=source, timeout=120, log=scratch / 'build-native.log')
    execute(node, 'scripts/desktop/stage-core.mjs', '--out=' + str(core), '--version=' + VERSION,
            cwd=source, timeout=1500, log=scratch / 'stage-core.log')
    verify = "import{pathToFileURL}from'node:url';const r=process.argv[1];const m=await import(pathToFileURL(r+'/scripts/lib/core-release.mjs'));console.log(JSON.stringify(await m.verifyCoreRelease(r)));"
    prework = json.loads(execute(node, '--input-type=module', '-e', verify, core, cwd=source, timeout=120))
    assert prework['commit'] == commit and prework['arch'] == 'x64' and not prework['source_dirty']
    capacity = Path(__file__).with_name('sandbox-x64-current-capacity.json')
    execute(node, source / 'scripts/prepare-execution-images.mjs', '--core=' + str(core), '--base=' + frozen['python']['archive'],
            '--execd=' + frozen['execd']['archive'], '--egress=' + frozen['egress']['archive'], '--candidate=' + str(capacity),
            '--display-packages=' + str(materials / 'display'), '--terminal-packages=' + str(materials / 'terminal'),
            '--codex-package=' + str(materials / 'codex.tgz'), '--claude-executable=' + str(materials / 'claude'),
            cwd=source, timeout=400, log=scratch / 'work-image.log')
    shutil.move(source / '.execution-images', core / '.execution-images')
    shutil.copyfile(core / '.execution-images/profile.json', core / 'execution-profile.json')
    for file in (core / '.execution-images').iterdir():
        file.chmod(0o644)
    (core / '.execution-images').chmod(0o755)
    (core / 'execution-profile.json').chmod(0o644)
    for name in ['core-files.json', 'core-release.json']:
        (core / name).unlink()
    (materials / 'release.json').write_text(json.dumps({k: v for k, v in prework.items() if k != 'inventory_sha256'}))
    seal = "import fs from'node:fs';const m=await import('./scripts/lib/core-release.mjs');const root=process.argv[1];await m.writeCoreRelease(root,JSON.parse(fs.readFileSync(process.argv[2])));console.log(JSON.stringify(await m.verifyCoreRelease(root)));"
    final = json.loads(execute(node, '--input-type=module', '-e', seal, core, materials / 'release.json', cwd=source, timeout=180))
    assert final['commit'] == commit and final['arch'] == 'x64' and final['inventory_sha256'] != prework['inventory_sha256']
    archive = scratch / 'current-system-linux-x64.tar.gz'
    execute('tar', '--create', '--gzip', '--file=' + str(archive), '--directory=' + str(core), '.', cwd=scratch, timeout=240)
    proof = {'source': commit, 'version': VERSION, 'seal': final['inventory_sha256'], 'archive': str(archive),
             'bytes': archive.stat().st_size, 'sha256': digest(archive), 'pre_work_seal': prework['inventory_sha256'],
             'public_pinned_dependencies_only': True, 'ci_repository_permission': 'read', 'business_qualified': False}
    (scratch / 'package-proof.json').write_text(json.dumps(proof, indent=2) + '\n')
    shutil.rmtree(core)
    print('CRABOT_X64_CURRENT_PACKAGE ' + json.dumps(proof), flush=True)


if __name__ == '__main__':
    main()
