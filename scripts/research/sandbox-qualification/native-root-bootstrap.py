"""Disposable VM only: actual native Root bootstrap, not a complete installed service."""
from pathlib import Path
import hashlib
import json
import os
import pwd
import subprocess

ROOT = Path('/var/lib/crabot-qualification')
HERE = ROOT / 'native-root-bootstrap-20261126b'
NODE = ROOT / 'core-offline/tools/node-v22.22.3-linux-arm64/bin/node'
NODE_SHA = '41c1ec75816937af3893453a82b1535c566c65b682c67fbc59a0546b27c027bd'
ENV = {'PATH': '/usr/sbin:/usr/bin:/sbin:/bin', 'LANG': 'C.UTF-8'}


def digest(file):
    with file.open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def node_identity():
    info = NODE.stat()
    return [info.st_dev, info.st_ino, info.st_uid, info.st_gid, info.st_mode, info.st_nlink, info.st_size, digest(NODE)]


def command(args, *, env=ENV, inherited=(), code=0, timeout=10):
    result = subprocess.run([str(v) for v in args], env=env, cwd=HERE, pass_fds=inherited,
                            capture_output=True, text=True, timeout=timeout)
    assert len(result.stdout) + len(result.stderr) < 16384
    assert result.returncode == code, [result.returncode, result.stderr[-1024:]]
    return result


def main():
    assert os.geteuid() == 0 and Path(__file__).resolve().parent == HERE
    assert (ROOT / '.guest-authorization').read_text() == 'crabot-sandbox-qualification-phase1\n7b3bb9e4d16b48a98c6980471dfea91f\n'
    setup = json.loads((HERE / 'setup.json').read_text())
    assert Path('/proc/sys/kernel/random/boot_id').read_text().strip() == setup['boot']
    assert digest(HERE / 'cli-launcher.cc') == setup['source_sha256']
    assert digest(NODE) == NODE_SHA
    group = Path('/sys/fs/cgroup' + Path('/proc/self/cgroup').read_text().strip()[3:])
    for name, value in {'memory.max': '536870912', 'memory.swap.max': '0', 'pids.max': '64', 'cpu.max': '50000 100000'}.items():
        assert (group / name).read_text().strip() == value
    original_node = node_identity()
    compiled = HERE / 'compiled'; compiled.mkdir(mode=0o755)
    command(['/usr/bin/g++', '-std=c++17', '-O2', '-Wall', '-Wextra', '-Werror', HERE / 'cli-launcher.cc', '-o', compiled / 'crabot'], timeout=60)
    install = HERE / 'install'; root = install / 'releases' / ('a' * 64)
    (root / 'bin').mkdir(mode=0o755, parents=True)
    (root / '.product-runtime/node/bin').mkdir(mode=0o755, parents=True)
    (root / 'scripts').mkdir(mode=0o755); (root / 'node_modules/nested').mkdir(mode=0o755, parents=True)
    executable = root / 'bin/crabot'; executable.write_bytes((compiled / 'crabot').read_bytes()); executable.chmod(0o755)
    node = root / '.product-runtime/node/bin/node'
    os.link(NODE, node)  # Reuse immutable Root-owned bytes; no new 122MB runtime copy.
    selector = install / 'current-core'; selector.write_text('a' * 64 + '\n'); selector.chmod(0o644)
    (install / 'cli-installation.json').write_text('{}'); (install / 'cli-installation.json').chmod(0o644)
    for name in ['core-release.json', 'core-files.json']:
        (root / name).write_text('{}'); (root / name).chmod(0o644)
    dependency = root / 'node_modules/nested/code.js'; dependency.write_text('// fixed fixture dependency'); dependency.chmod(0o644)
    os.symlink('../scripts/execution-service.mjs', root / 'node_modules/entry-link.mjs')
    secret = HERE / 'inherited-private-fixture'; secret.write_text('qualification-only-not-a-real-secret'); secret.chmod(0o600)
    info = secret.stat()
    entry = root / 'scripts/execution-service.mjs'
    script = r'''import fs from 'node:fs';
const forbidden=__FORBIDDEN__;
const inherited=fs.readdirSync('/proc/self/fd').some(n=>{try{const s=fs.fstatSync(Number(n));return s.dev===forbidden[0]&&s.ino===forbidden[1]}catch{return false}});
console.log(JSON.stringify({kind:'service',uid:process.getuid(),pid:process.pid,exe:process.execPath,args:process.argv.slice(2),env:process.env,cwd:process.cwd(),mask:process.umask(),inherited}));
'''.replace('__FORBIDDEN__', json.dumps([info.st_dev, info.st_ino]))
    entry.write_text(script); entry.chmod(0o644)
    cli = root / 'cli.mjs'
    cli.write_text("import fs from 'node:fs';console.log(JSON.stringify({kind:'ordinary',args:process.argv.slice(2),marker:process.env.QUALIFICATION_ENV_MARKER,fd:fs.fstatSync(Number(process.env.QUALIFICATION_FD)).isFile()}))")
    cli.chmod(0o644)
    preload = HERE / 'must-not-preload.mjs'; marker = HERE / 'preload-executed'
    preload.write_text("import fs from 'node:fs';fs.writeFileSync(" + json.dumps(str(marker)) + ",'bad')"); preload.chmod(0o644)
    for directory, _, _ in os.walk(install):
        Path(directory).chmod(0o755)  # Only this newly created synthetic payload, never an existing installation.
    checks = []
    report = {'scope': 'actual_native_bootstrap_checks_only_dummy_JS_not_installed_Core_or_ready', 'boot': setup['boot'],
              'source_sha256': setup['source_sha256'], 'binary_sha256': digest(executable), 'checks': checks, 'passed': False}

    def rejected(name, *, args=None, prefix=()):
        result = command([*prefix, executable, *(args or ['_execution-service'])], code=127)
        assert not result.stdout and not marker.exists()
        checks.append(name)

    try:
        descriptor = os.open(secret, os.O_RDONLY)
        try:
            env = {**ENV, 'HOME': '/synthetic-caller-home', 'NODE_OPTIONS': '--import=' + str(preload),
                   'NODE_PATH': str(HERE), 'QUALIFICATION_ENV_MARKER': 'synthetic-env-marker'}
            child = subprocess.Popen([str(executable), '_execution-service'], env=env, cwd=HERE, umask=0o022, pass_fds=[descriptor], stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
            try:
                stdout, stderr = child.communicate(timeout=10)
            except subprocess.TimeoutExpired:
                child.kill(); child.communicate(timeout=5)
                raise
            assert child.returncode == 0 and len(stdout) + len(stderr) < 16384, [child.returncode, stdout[-1024:], stderr[-1024:]]
            result = json.loads(stdout)
            assert result == {'kind': 'service', 'uid': 0, 'pid': child.pid, 'exe': str(node), 'args': [], 'env': {
                'HOME': '/var/lib/crabot-execution', 'PATH': ENV['PATH'], 'LANG': ENV['LANG'], 'CRABOT_PRODUCT_REQUIRED': '1'},
                'cwd': '/', 'mask': 0o077, 'inherited': False}
            assert not marker.exists()
            checks.append('actual_fixed_Node_same_PID_root_clean_env_cwd_umask_all_inherited_private_FDs_closed')
            ordinary = json.loads(command([executable, 'status'], env={**ENV, 'QUALIFICATION_ENV_MARKER': 'ordinary-retained', 'QUALIFICATION_FD': str(descriptor)}, inherited=[descriptor]).stdout)
            assert ordinary == {'kind': 'ordinary', 'args': ['status'], 'marker': 'ordinary-retained', 'fd': True}
            checks.append('ordinary_CLI_keeps_argv_environment_and_delegated_descriptor_semantics')
        finally:
            os.close(descriptor)
        account = pwd.getpwnam('cqagent-a'); assert account.pw_uid == 62001 and account.pw_gid == 62001
        rejected('real_unprivileged_UID_cannot_run_Root_service', prefix=['/usr/bin/setpriv', '--reuid=62001', '--regid=62001', '--clear-groups', '--'])
        rejected('caller_entry_arguments_rejected_before_Node', args=['_execution-service', '--entry=caller.mjs'])
        selector.write_text('b' * 64 + '\n'); rejected('inactive_Core_rejected_before_Node'); selector.write_text('a' * 64 + '\n')
        dependency.chmod(0o666); rejected('writable_indirect_dependency_rejected_before_Node'); dependency.chmod(0o644)
        dependency.parent.chmod(0o777); rejected('writable_dependency_directory_rejected_before_Node'); dependency.parent.chmod(0o755)
        os.chown(dependency, 62001, 62001); rejected('foreign_owned_dependency_rejected_before_Node'); os.chown(dependency, 0, 0)
        outside = HERE / 'outside'; outside.write_text('retained-outside'); outside.chmod(0o644)
        escape = root / 'node_modules/escape'; os.symlink(str(outside), escape)
        rejected('external_link_rejected_and_target_untouched'); assert outside.read_text() == 'retained-outside'; escape.unlink()
        link = root / 'node_modules/entry-link.mjs'; os.lchown(link, 62001, 62001)
        rejected('foreign_owned_internal_link_rejected_before_Node'); os.lchown(link, 0, 0)
        retained = install / 'retained-selector'; selector.rename(retained); os.symlink('retained-selector', selector)
        rejected('selector_symlink_rejected_before_Node'); selector.unlink(); retained.rename(selector)
        alias = root / '.product-runtime/node/bin/node-real'; node.rename(alias); os.symlink('node-real', node)
        rejected('fixed_Node_symlink_rejected_even_inside_Core'); node.unlink(); alias.rename(node)
        node.unlink(); node.write_text('not-an-executable'); node.chmod(0o644)
        rejected('fixed_Node_without_execute_bit_rejected_before_exec'); node.unlink(); os.link(NODE, node)
        alias = root / 'scripts/real-entry.mjs'; entry.rename(alias); os.symlink('real-entry.mjs', entry)
        rejected('fixed_service_entry_symlink_rejected_even_inside_Core'); entry.unlink(); alias.rename(entry)
        fifo = root / 'fifo'; os.mkfifo(fifo, 0o644)
        rejected('special_payload_entry_rejected_without_blocking_on_FIFO'); fifo.unlink()
        os.chown(install / 'releases', 62001, 62001)
        rejected('foreign_owned_ancestor_rejected_before_Node'); os.chown(install / 'releases', 0, 0)
        install.chmod(0o700); rejected('unsearchable_ancestor_rejected_before_Node'); install.chmod(0o755)
        install.chmod(0o733); rejected('writable_ancestor_rejected_before_Node'); install.chmod(0o755)
        selector.write_text('a' * 64 + '\r\n'); rejected('noncanonical_oversized_selector_rejected'); selector.write_text('a' * 64 + '\n')
        assert json.loads(command([executable, '_execution-service']).stdout)['kind'] == 'service'
        checks.append('legitimate_cross_directory_internal_link_and_restored_original_Core_remain_usable')
        report['passed'] = True
    finally:
        # Retire only the test hard link. Never chmod/write the original pinned Node.
        for file in [node, root / '.product-runtime/node/bin/node-real']:
            if file.exists() or file.is_symlink():
                file.unlink()
        assert node_identity() == original_node
        report['original_Node_exactly_retained_and_test_reference_retired'] = True
        (HERE / 'report.json').write_text(json.dumps(report, indent=2) + '\n')
        (HERE / 'report.json').chmod(0o600)
        HERE.chmod(0o700)  # The completed synthetic payload is never left as a usable public runtime.
    print(json.dumps({'passed': report['passed'], 'checks': len(checks)}))


if __name__ == '__main__':
    main()
