"""Disposable CI builder: current source + verified P09 immutable runtimes.

No product installation, daemon or business work runs on the build host. The
standard stager and Work assembler produce a new sealed candidate for KVM.
"""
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
import urllib.request

SOURCE = 'd1ea125784fd82245c891d701e77ea5c8e29a0fd'
BASE = '5e5188bfc610e9a4520a968f0f53aaa4c841cca0'
P09_SHA = '2241466572cfcb545a7a699b8e6d072c8726fbcbeb824fece907cdc5d1748c59'
P09_SEAL = '3581788172b4026ecfef5bfe8827d5eb64189c65451608290bc304c2e93fee67'
VERSION = '0.0.0-sandbox-x64-20261210p10'


def digest(file):
    with Path(file).open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def execute(*args, cwd, timeout=240, log=None):
    if log:
        with log.open('xb') as output:
            subprocess.run(list(map(str, args)), cwd=cwd, check=True, timeout=timeout,
                           stdout=output, stderr=subprocess.STDOUT)
        return ''
    return subprocess.check_output(list(map(str, args)), cwd=cwd, text=True, timeout=timeout).strip()


def download(url, target, size, expected, algorithm='sha256'):
    assert url.startswith('https://') and not target.exists()
    checksum = hashlib.new(algorithm)
    count = 0
    deadline = time.monotonic() + 180
    with urllib.request.urlopen(url, timeout=60) as source:
        assert source.geturl().startswith('https://')
        with target.open('xb') as output:
            while data := source.read(1024**2):
                assert time.monotonic() < deadline
                count += len(data)
                assert count <= size
                checksum.update(data)
                output.write(data)
    assert count == size and checksum.digest() == expected


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--source', type=Path, required=True)
    parser.add_argument('--archive', type=Path, required=True)
    args = parser.parse_args()
    source = args.source.resolve(strict=True)
    scratch = Path(os.environ['RUNNER_TEMP']).resolve(strict=True) / 'crabot-x64-current-build'
    assert os.uname().machine == 'x86_64' and not scratch.exists()
    assert shutil.disk_usage(source).free >= 36 * 1024**3
    scratch.mkdir(mode=0o700)
    commit = execute('git', 'rev-parse', 'HEAD', cwd=source)
    assert commit == SOURCE and not execute('git', 'status', '--porcelain', cwd=source)
    assert args.archive.stat().st_size == 1789732387 and digest(args.archive) == P09_SHA
    execute('python3', source / 'scripts/research/sandbox-qualification/pull_fixed_images.py',
            '--root', scratch, '--arch', 'amd64', '--image', 'python', cwd=source, timeout=1250, log=scratch / 'python-base.log')
    frozen = json.loads((scratch / 'downloads/fixed-images/provenance-amd64.json').read_bytes())['python']
    original = scratch / 'p09'
    original.mkdir()
    execute('tar', '--extract', '--gzip', '--no-same-owner', '--file=' + str(args.archive),
            '--directory=' + str(original), cwd=scratch, timeout=180)
    node = original / '.product-runtime/node/bin/node'
    verify = "import{pathToFileURL}from'node:url';const r=process.argv[1];const m=await import(pathToFileURL(r+'/scripts/lib/core-release.mjs'));console.log(JSON.stringify(await m.verifyCoreRelease(r)));"
    previous = json.loads(execute(node, '--input-type=module', '-e', verify, original, cwd=scratch, timeout=120))
    assert previous['commit'] == BASE and previous['inventory_sha256'] == P09_SEAL and not previous['source_dirty']
    assert previous['arch'] == 'x64' and previous['platform'] == 'linux'
    # Reuse only inventoried immutable assets, never old application code.
    assets = []
    for entry in original.iterdir():
        if entry.name.startswith('.') and entry.is_dir() and entry.name != '.execution-images':
            assert entry.name in {'.product-runtime', '.scrapling-runtime', '.computer-use-runtime', '.execution-runtime'}
            assert not (source / entry.name).exists()
            shutil.copytree(entry, source / entry.name, symlinks=True)
            assets.append(entry.name)
    for name in ('product-runtime.json', 'scrapling-runtime.json'):
        assert not (source / name).exists()
        shutil.copyfile(original / name, source / name)
    node = source / '.product-runtime/node/bin/node'
    assert execute(node, '--version', cwd=source) == 'v22.22.3'
    runtime = json.loads((source / 'product-runtime.json').read_bytes())
    backend = source / '.execution-runtime'
    manifest = json.loads((backend / 'ready.json').read_bytes())
    vendor = source / 'crabot-core/vendor/opensandbox'
    inputs = ['scripts/execution/runtime.json', 'scripts/lib/execution-runtime.mjs',
              'crabot-core/vendor/opensandbox/patch.py', 'crabot-core/vendor/opensandbox/crabot_policy.py']
    inputs += ['crabot-core/vendor/opensandbox/security/' + name.name for name in sorted((vendor / 'security').iterdir())]
    before, after = hashlib.sha256(), hashlib.sha256()
    changed = []
    for name in inputs:
        old = subprocess.check_output(['git', 'show', BASE + ':' + name], cwd=source)
        new = (source / name).read_bytes()
        before.update(old)
        after.update(new)
        if old != new:
            changed.append(name)
    before.update(runtime['input_fingerprint'].encode())
    after.update(runtime['input_fingerprint'].encode())
    assert manifest['input_fingerprint'] == before.hexdigest()
    assert changed == ['crabot-core/vendor/opensandbox/crabot_policy.py']
    policy = 'server/opensandbox_server/services/docker/crabot_policy.py'
    assert digest(backend / policy) == hashlib.sha256(subprocess.check_output(['git', 'show', BASE + ':crabot-core/vendor/opensandbox/crabot_policy.py'], cwd=source)).hexdigest()
    shutil.copyfile(vendor / 'crabot_policy.py', backend / policy)
    manifest['files'][policy] = {'size': (backend / policy).stat().st_size, 'sha256': digest(backend / policy)}
    manifest['input_fingerprint'] = after.hexdigest()
    (backend / 'ready.json').write_text(json.dumps(manifest) + '\n')
    execute(node, '--input-type=module', '-e', "const m=await import('./scripts/lib/execution-runtime.mjs');await m.readExecutionRuntime(process.cwd(),{required:true});", cwd=source, timeout=90)
    materials = scratch / 'materials'
    materials.mkdir()
    for kind in ['display', 'terminal']:
        (materials / kind).mkdir()
    jobs = []
    for kind in ['display', 'terminal']:
        pins = json.loads((source / ('scripts/execution/' + kind + '-packages.json')).read_bytes())['packages']['amd64']
        for row in pins.values():
            jobs.append(('https://deb.debian.org/debian/' + row['source'], materials / kind / Path(row['source']).name,
                         row['bytes'], bytes.fromhex(row['sha256']), 'sha256'))
    pins = json.loads((source / 'scripts/execution/worker-executors.json').read_bytes())
    codex, claude = pins['architectures']['amd64']['codex'], pins['architectures']['amd64']['claude']
    jobs += [('https://registry.npmjs.org/@openai/codex/-/codex-' + pins['codex_version'] + '-linux-x64.tgz',
              materials / 'codex.tgz', codex['bytes'], base64.b64decode(codex['sha512_sri'][7:]), 'sha512'),
             ('https://downloads.claude.ai/claude-code-releases/' + pins['claude_version'] + '/linux-x64/claude',
              materials / 'claude', claude['bytes'], bytes.fromhex(claude['sha256']), 'sha256')]
    with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
        for future in [pool.submit(download, *job) for job in jobs]:
            future.result()
    for module in ['crabot-client', 'crabot-shared', '', 'scripts/lib', 'crabot-core', 'crabot-agent', 'crabot-admin',
                   'crabot-mcp-tools', 'crabot-admin/web', 'crabot-desktop']:
        execute('pnpm', 'install', '--frozen-lockfile', '--ignore-scripts', cwd=source / module,
                timeout=360, log=scratch / ('install-' + module.replace('/', '-') + '.log'))
        if module in ('crabot-client', 'crabot-shared'):
            execute('pnpm', 'run', 'build', cwd=source / module, log=scratch / ('build-' + module + '.log'))
    core = source / '.desktop-build/x64-current-core'
    execute(node, 'scripts/desktop/stage-core.mjs', '--out=' + str(core), '--version=' + VERSION,
            cwd=source, timeout=1500, log=scratch / 'stage-core.log')
    prework = json.loads(execute(node, '--input-type=module', '-e', verify, core, cwd=source, timeout=120))
    assert prework['commit'] == commit and not prework['source_dirty']
    images = original / '.execution-images'
    old_images = json.loads((images / 'manifest.json').read_bytes())
    (materials / 'capacity.json').write_text(json.dumps({'profile': json.loads((images / 'profile.json').read_bytes()),
                                                      'host_reserve': old_images['host_reserve']}))
    execute(node, source / 'scripts/prepare-execution-images.mjs', '--core=' + str(core), '--base=' + frozen['archive'],
            '--execd=' + str(images / 'execd.tar'), '--egress=' + str(images / 'egress.tar'),
            '--candidate=' + str(materials / 'capacity.json'), '--display-packages=' + str(materials / 'display'),
            '--terminal-packages=' + str(materials / 'terminal'), '--codex-package=' + str(materials / 'codex.tgz'),
            '--claude-executable=' + str(materials / 'claude'), cwd=source, timeout=400, log=scratch / 'work-image.log')
    shutil.move(source / '.execution-images', core / '.execution-images')
    shutil.copyfile(core / '.execution-images/profile.json', core / 'execution-profile.json')
    for file in (core / '.execution-images').iterdir():
        file.chmod(0o644)
    (core / '.execution-images').chmod(0o755)
    (core / 'execution-profile.json').chmod(0o644)
    for name in ['core-files.json', 'core-release.json']:
        (core / name).unlink()
    release = {k: v for k, v in prework.items() if k != 'inventory_sha256'}
    (materials / 'release.json').write_text(json.dumps(release))
    seal = "import fs from'node:fs';const m=await import('./scripts/lib/core-release.mjs');const root=process.argv[1];await m.writeCoreRelease(root,JSON.parse(fs.readFileSync(process.argv[2])));console.log(JSON.stringify(await m.verifyCoreRelease(root)));"
    final = json.loads(execute(node, '--input-type=module', '-e', seal, core, materials / 'release.json', cwd=source, timeout=180))
    assert final['commit'] == commit and final['arch'] == 'x64' and final['inventory_sha256'] != prework['inventory_sha256']
    archive = scratch / 'current-system-linux-x64.tar.gz'
    execute('tar', '--create', '--gzip', '--file=' + str(archive), '--directory=' + str(core), '.', cwd=scratch, timeout=240)
    proof = {'source': commit, 'version': VERSION, 'seal': final['inventory_sha256'],
             'archive': str(archive), 'bytes': archive.stat().st_size, 'sha256': digest(archive),
             'pre_work_seal': prework['inventory_sha256'], 'original_seal': P09_SEAL,
             'reused_assets': assets, 'backend_updated_from_source': changed,
             'original_dependency_checks_preserved': True, 'business_qualified': False}
    (scratch / 'package-proof.json').write_text(json.dumps(proof, indent=2) + '\n')
    # The exact sealed archive and recipe now contain these reproducible build products.
    shutil.rmtree(original)
    shutil.rmtree(core)
    print('CRABOT_X64_CURRENT_PACKAGE ' + json.dumps(proof), flush=True)


if __name__ == '__main__':
    main()
