import test from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs, constants } from 'node:fs'
import path from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { promisify } from 'node:util'
import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import vm from 'node:vm'
import identity from '../process-identity.cjs'
import nativeBuild from '../native-build.cjs'
import { prepareSourceNative, verifySourceNative } from '../source-native.mjs'
import { desktopMaintenanceBootstrap } from '../desktop-maintenance-bootstrap.mjs'

const exec = promisify(execFile), product = fileURLToPath(new URL('../../../', import.meta.url))
const git = (root, args) => exec('git', args, { cwd: root })
const commit = async root => {
  await git(root, ['add', '.'])
  await git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--allow-empty', '-qm', 'fixture'])
}
async function fixture(t) {
  let root
  if (process.platform === 'win32') {
    root = path.join(await fs.realpath(process.env.RUNNER_TEMP || tmpdir()), 'n-' + randomUUID())
    identity.createPrivateDirectory(root)
  } else root = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'n-')))
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }))
  await fs.cp(path.join(product, 'scripts'), path.join(root, 'scripts'), { recursive: true,
    filter: name => !['node_modules', '__tests__'].includes(path.basename(name)) })
  await fs.cp(path.join(product, 'crabot-native/src'), path.join(root, 'crabot-native/src'), { recursive: true })
  for (const name of ['cli.mjs', 'package.json', '.gitignore']) await fs.copyFile(path.join(product, name), path.join(root, name))
  await fs.mkdir(path.join(root, '.desktop-build/native'), { recursive: true })
  // Pinned archives only. The actual entry must compile its own addon, never receive one.
  for (const name of await fs.readdir(path.join(product, '.desktop-build/native'))) {
    if (name.endsWith('.tar.gz') || name.endsWith('node.lib')) await fs.copyFile(path.join(product, '.desktop-build/native', name), path.join(root, '.desktop-build/native', name), constants.COPYFILE_FICLONE)
  }
  await git(root, ['init', '-q']); await commit(root)
  return root
}

test('actual source CLI and Web wrappers bootstrap from zero addon, preserve live files and reuse an isolated helper', { timeout: 180000 }, async t => {
  const root = await fixture(t), data = path.join(root, 'data')
  await fs.mkdir(data); await fs.writeFile(path.join(data, 'mm.pid'), String(process.pid))
  await fs.writeFile(path.join(data, 'business'), 'keep business')
  await fs.mkdir(path.join(root, 'dist')); await fs.writeFile(path.join(root, 'dist/live'), 'old program')
  for (const name of ['upgrade', 'ui-upgrade']) {
    await fs.writeFile(path.join(root, `scripts/${name}-main.mjs`), `
      import identity from './lib/process-identity.cjs';
      import{existsSync}from'node:fs';
      if(existsSync(new URL('../crabot-native/build/Release/crabot-native.node',import.meta.url)))throw Error('in-place native build');
      console.log(JSON.stringify({pid:identity.inspectProcess(process.pid).pid,data:process.env.DATA_DIR}));
    `)
  }
  await commit(root)
  const { stdout } = await exec(process.execPath, [path.join(root, 'cli.mjs'), 'upgrade', '--yes'], { cwd: root, env: { ...process.env, DATA_DIR: data }, timeout: 150000 })
  assert.match(stdout, /preparing isolated native helper/)
  assert.equal(JSON.parse(stdout.trim().split('\n').at(-1)).data, data)
  const signature = nativeBuild.nativeSignature(root), directory = nativeBuild.bootstrapDirectory(root, signature)
  const addon = nativeBuild.resolveNative(root)
  assert.equal(addon, path.join(directory, 'crabot-native.node'))
  const before = await fs.stat(addon)
  const web = await exec(process.execPath, [path.join(root, 'scripts/ui-upgrade.mjs')], { cwd: root, env: { ...process.env, DATA_DIR: data }, timeout: 30000 })
  assert.doesNotMatch(web.stdout, /preparing isolated native helper/)
  assert.equal((await fs.stat(addon)).mtimeMs, before.mtimeMs)
  assert.equal(await fs.readFile(path.join(root, 'dist/live'), 'utf8'), 'old program')
  assert.equal(await fs.readFile(path.join(data, 'business'), 'utf8'), 'keep business')
  assert.equal(await fs.readFile(path.join(data, 'mm.pid'), 'utf8'), String(process.pid))
  assert.equal((await git(root, ['status', '--porcelain'])).stdout, '')
  // The upgrade process must not pin the target DLL on Windows.
  const standard = nativeBuild.standardDirectory(root)
  await fs.cp(nativeBuild.standardDirectory(product), standard, { recursive: true })
  const holder = spawn(process.execPath, ['-e', 'require(process.argv[1]);process.send("loaded");process.on("message",()=>process.exit(0))',
    path.join(root, 'scripts/lib/process-identity.cjs')], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] })
  t.after(() => { if (holder.exitCode === null) holder.kill() })
  await once(holder, 'message', { signal: AbortSignal.timeout(30000) })
  await fs.rename(standard, standard + '-old')
  await fs.cp(nativeBuild.standardDirectory(product), standard, { recursive: true })
  await fs.rm(standard + '-old', { recursive: true })
  const exited = once(holder, 'exit'); holder.send('done'); await exited
  await fs.rm(standard, { recursive: true })
  // Tampering is detected before executing the candidate; read-only loaders never rebuild.
  await fs.appendFile(addon, 'tamper')
  assert.throws(() => nativeBuild.resolveNative(root), /crabot upgrade/)
  await assert.rejects(verifySourceNative(root, directory), /损坏/)
})

test('concurrent native bootstrap publishes one complete immutable generation', { timeout: 180000 }, async t => {
  const root = await fixture(t)
  await Promise.all([prepareSourceNative(root), prepareSourceNative(root)])
  const directory = nativeBuild.bootstrapDirectory(root, nativeBuild.nativeSignature(root))
  await verifySourceNative(root, directory)
  assert.deepEqual((await fs.readdir(path.dirname(directory))).filter(name => name.startsWith('.preparing-')), [])
  assert.equal(await fs.stat(nativeBuild.standardDirectory(root)).then(() => true, () => false), false)
})

test('native compilation failure is reported before main, leaves the running installation alone and cleans only its temporary output', { timeout: 180000 }, async t => {
  const root = await fixture(t)
  await fs.appendFile(path.join(root, 'crabot-native/src/identity.cc'), '\n#error source_native_failure_fixture\n')
  await fs.writeFile(path.join(root, 'scripts/upgrade-main.mjs'), 'throw Error("must not enter upgrade main")')
  await commit(root)
  const standard = nativeBuild.standardDirectory(root)
  await fs.mkdir(standard, { recursive: true }); await fs.writeFile(path.join(standard, 'crabot-native.node'), 'old component')
  await assert.rejects(exec(process.execPath, [path.join(root, 'scripts/upgrade.mjs'), '--yes'], { cwd: root, timeout: 150000 }), error => {
    assert.match(error.stdout + error.stderr, /source_native_failure_fixture/)
    assert.doesNotMatch(error.stdout + error.stderr, /must not enter upgrade main/)
    return error.code === 1
  })
  assert.equal(await fs.readFile(path.join(standard, 'crabot-native.node'), 'utf8'), 'old component')
  assert.deepEqual(await fs.readdir(path.join(root, '.desktop-build/upgrade-native')), [])
  const data = path.join(root, 'data')
  await assert.rejects(exec(process.execPath, [path.join(root, 'scripts/ui-upgrade.mjs')], {
    cwd: root, env: { ...process.env, DATA_DIR: data }, timeout: 150000,
  }))
  const status = JSON.parse(await fs.readFile(path.join(data, 'admin/upgrade-status.json'), 'utf8'))
  assert.equal(status.phase, 'failed'); assert.match(status.error, /准备阶段失败，服务未停/)
})

test('dirty sources and escaped caches cannot bootstrap; sealed installations never compile', { timeout: 30000 }, async t => {
  const root = await fixture(t)
  await fs.appendFile(path.join(root, 'crabot-native/src/identity.cc'), '\n// uncommitted')
  await assert.rejects(prepareSourceNative(root), /uncommitted/)
  await commit(root)
  const foreign = await fs.mkdtemp(path.join(process.env.RUNNER_TEMP || tmpdir(), 'n-'))
  t.after(() => fs.rm(foreign, { recursive: true, force: true }))
  await fs.symlink(foreign, path.join(root, '.desktop-build/upgrade-native'), process.platform === 'win32' ? 'junction' : 'dir')
  await assert.rejects(prepareSourceNative(root), /归属|写权限/)
  assert.deepEqual(await fs.readdir(foreign), [])
  await fs.writeFile(path.join(root, 'core-release.json'), '{}')
  await prepareSourceNative(root)
  assert.equal(nativeBuild.resolveNative(root), path.join(nativeBuild.standardDirectory(root), 'crabot-native.node'))
})

test('standard native receipts bind every runtime output and source/Node/compiler inputs', { timeout: 30000 }, async t => {
  const root = await fixture(t), directory = nativeBuild.standardDirectory(root)
  await fs.mkdir(directory, { recursive: true })
  for (const name of nativeBuild.nativeFiles()) await fs.copyFile(path.join(nativeBuild.standardDirectory(product), name), path.join(directory, name))
  const signature = nativeBuild.nativeSignature(root)
  nativeBuild.writeNativeReceipt(root, directory, signature)
  await verifySourceNative(root)
  for (const electron of [true, false]) {
    const module = { exports: {} }
    vm.runInNewContext(await fs.readFile(path.join(product, 'scripts/lib/native-build.cjs'), 'utf8'), {
      module, require: createRequire(import.meta.url),
      process: { platform: process.platform, arch: process.arch, version: 'v99.0.0', versions: electron ? { electron: 'fixture' } : {},
        env: process.env, getuid: process.getuid },
    })
    if (electron) assert.equal(module.exports.resolveNative(root), path.join(directory, 'crabot-native.node'))
    else assert.throws(() => module.exports.resolveNative(root), /crabot upgrade/)
  }
  await fs.appendFile(path.join(root, 'crabot-native/src/identity.cc'), '\n// changed')
  assert.notEqual(nativeBuild.nativeSignature(root), signature)
  assert.equal(nativeBuild.nativeReady(root, directory), false)
})

test('fixed maintenance bootstrap carries the native loader and loads without any source tree or compiler', async t => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'n-')))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  for (const name of desktopMaintenanceBootstrap.filter(name => /\/(process-identity|native-build)\.cjs$/.test(name))) {
    await fs.mkdir(path.dirname(path.join(root, name)), { recursive: true })
    await fs.copyFile(path.join(product, name), path.join(root, name))
  }
  const directory = nativeBuild.standardDirectory(root)
  await fs.mkdir(directory, { recursive: true })
  await fs.copyFile(path.join(nativeBuild.standardDirectory(product), 'crabot-native.node'), path.join(directory, 'crabot-native.node'))
  const { stdout } = await exec(process.execPath, ['-e', 'console.log(require(process.argv[1]).inspectProcess(process.pid).pid)', path.join(root, 'scripts/lib/process-identity.cjs')])
  assert.ok(Number(stdout.trim()) > 0)
  assert.equal(await fs.stat(path.join(root, '.desktop-build')).then(() => true, () => false), false)
})

test('Windows native receipts cover the ordinary installer, launcher and cleanup programs', async () => {
  const module = { exports: {} }
  vm.runInNewContext(await fs.readFile(path.join(product, 'scripts/lib/native-build.cjs'), 'utf8'), {
    module, process: { platform: 'win32' }, require: createRequire(import.meta.url),
  })
  assert.deepEqual([...module.exports.nativeFiles()], [
    'crabot-native.node', 'crabot.exe', 'crabot-copy-cleanup.exe', 'crabot-install-directory.exe', 'crabot-hidden-console.exe',
  ])
})

test('Windows source ACL lookup handles case-sensitive worker environment snapshots', () => {
  const module = { exports: {} }, calls = [], require = createRequire(import.meta.url)
  vm.runInNewContext(require('node:fs').readFileSync(path.join(product, 'scripts/lib/native-build.cjs'), 'utf8'), {
    module, process: { platform: 'win32', env: { sYsTeMrOoT: 'fixed-system-root' } },
    require: name => name === 'node:child_process' ? { execFileSync: command => calls.push(command) } : require(name),
  })
  module.exports.trustedPaths(product.replace(/[\\/]$/, ''), [])
  assert.deepEqual(calls, [path.join('fixed-system-root', 'System32/WindowsPowerShell/v1.0/powershell.exe')])
})

test('a principal that may only add entries beside the native inputs is trusted; one that may change them is not', () => {
  const module = { exports: {} }, require = createRequire(import.meta.url)
  let script = '', environment = {}
  vm.runInNewContext(require('node:fs').readFileSync(path.join(product, 'scripts/lib/native-build.cjs'), 'utf8'), {
    module, process: { platform: 'win32', env: { SYSTEMROOT: 'fixed-system-root' } },
    require: name => name === 'node:child_process' ? { execFileSync: (_command, arguments_, options) => { script = arguments_.at(-1); environment = options.env } } : require(name),
  })
  module.exports.trustedPaths(product.replace(/[\\/]$/, ''), [])
  const directory = Number(environment.CRABOT_NATIVE_DIRECTORY_RIGHTS), file = Number(environment.CRABOT_NATIVE_FILE_RIGHTS)
  // CreateFiles and CreateDirectories: on a directory they add entries only.
  const create = 0x2 | 0x4
  assert.equal(directory & create, 0, 'adding an entry beside the inputs does not change them')
  assert.equal(file & create, create, 'the same bits on a file rewrite its content')
  // Everything that can change or remove what is already there stays refused.
  for (const right of [0x10, 0x40, 0x100, 0x10000, 0x40000, 0x80000]) assert.equal(directory & right, right, String(right))
  assert.equal(file & 0x40, 0x40)
  // Directories and files are each judged with their own mask, and a refusal names the rule.
  assert.match(script, /\[IO\.Directory\]::Exists\(\$p\)/)
  assert.match(script, /CRABOT_NATIVE_DIRECTORY_RIGHTS/)
  assert.match(script, /CRABOT_NATIVE_FILE_RIGHTS/)
  assert.match(script, /-band \[int\]\$w/)
  // Membership of a broad group does not authorize its other members to rewrite inputs.
  assert.equal(script.includes('"S-1-5-11"'), false, 'Authenticated Users must not be a trusted writer or owner')
  assert.ok(script.includes('throw ("Writable native path: "+$p+" "+$r.IdentityReference.Value+" "+$r.FileSystemRights)'), 'a refusal names the path, the principal and the rights')
})
test('Windows ARM64 prefers non-symlink PowerShell 7 under ProgramFiles and falls back to Windows PowerShell 5.1; x64 stays on 5.1', () => {
  const require = createRequire(import.meta.url), nodeFs = require('node:fs'), source = nodeFs.readFileSync(path.join(product, 'scripts/lib/native-build.cjs'), 'utf8')
  const candidate = path.join('fixed-program-files', 'PowerShell/7/pwsh.exe'), legacy = path.join('fixed-system-root', 'System32/WindowsPowerShell/v1.0/powershell.exe')
  const runCase = (arch, candidateStat) => {
    const module = { exports: {} }
    let call
    vm.runInNewContext(source, {
      module,
      process: { platform: 'win32', arch, env: { sYsTeMrOoT: 'fixed-system-root', pRoGrAmFiLeS: 'fixed-program-files' } },
      require: name => {
        if (name === 'node:child_process') return { execFileSync: (command, args, options) => { call = { command, script: args.at(-1), options } } }
        if (name === 'node:fs') {
          return { ...nodeFs, lstatSync: (target, ...rest) => {
            if (target !== candidate) return nodeFs.lstatSync(target, ...rest)
            if (!candidateStat) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
            return candidateStat
          } }
        }
        return require(name)
      },
    })
    module.exports.trustedPaths(product.replace(/[\\/]$/, ''), [])
    return call
  }
  const armPwsh = runCase('arm64', { isSymbolicLink: () => false, isFile: () => true })
  assert.equal(armPwsh.command, candidate)
  assert.equal(armPwsh.options.timeout, 30000)
  assert.equal(armPwsh.options.env.POWERSHELL_UPDATECHECK, 'Off')
  assert.equal(armPwsh.options.env.POWERSHELL_TELEMETRY_OPTOUT, '1')
  assert.match(armPwsh.script, /Microsoft\.PowerShell\.Security\\Get-Acl -LiteralPath \("Microsoft\.PowerShell\.Core\\FileSystem::"\+\$p\)/)
  assert.match(armPwsh.script, /\[IO\.Directory\]::Exists\(\$p\)/)
  assert.equal(armPwsh.script.includes('"S-1-5-11"'), false)
  for (const fallback of [
    runCase('arm64', null),
    runCase('arm64', { isSymbolicLink: () => true, isFile: () => true }),
  ]) {
    assert.equal(fallback.command, legacy)
    assert.equal(fallback.options.timeout, 60000)
    assert.equal(fallback.options.env.POWERSHELL_UPDATECHECK, undefined)
    assert.match(fallback.script, /\[IO\.Directory\]::GetAccessControl\(\$p\)/)
  }
  const x64 = runCase('x64', { isSymbolicLink: () => false, isFile: () => true })
  assert.equal(x64.command, legacy)
  assert.equal(x64.options.timeout, 30000)
  assert.equal(x64.options.env.POWERSHELL_UPDATECHECK, undefined)
  // Stripped-env child launchers omit PROGRAMFILES; arm64 derives Program Files from SYSTEMROOT's drive root.
  const derivedCandidate = path.join('C:\\', 'Program Files', 'PowerShell/7/pwsh.exe')
  const derivedLegacy = path.join('C:\\Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe')
  const runStripped = (arch, stat) => {
    const module = { exports: {} }
    let call
    vm.runInNewContext(source, {
      module,
      process: { platform: 'win32', arch, env: { SYSTEMROOT: 'C:\\Windows' } },
      require: name => {
        if (name === 'node:child_process') return { execFileSync: (command, _args, options) => { call = { command, options } } }
        if (name === 'node:fs') {
          return { ...nodeFs, lstatSync: (target, ...rest) => {
            if (target !== derivedCandidate) return nodeFs.lstatSync(target, ...rest)
            if (!stat) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
            return stat
          } }
        }
        return require(name)
      },
    })
    module.exports.trustedPaths(product.replace(/[\\/]$/, ''), [])
    return call
  }
  assert.equal(runStripped('arm64', { isSymbolicLink: () => false, isFile: () => true }).command, derivedCandidate)
  assert.equal(runStripped('arm64', { isSymbolicLink: () => true, isFile: () => true }).command, derivedLegacy)
  assert.equal(runStripped('arm64', null).command, derivedLegacy)
  assert.equal(runStripped('x64', { isSymbolicLink: () => false, isFile: () => true }).command, derivedLegacy)
})
test('a real directory grants may only add entries; changing existing native inputs is refused', { skip: process.platform !== 'win32' }, async t => {
  const run = promisify(execFile), parent = path.join(await fs.realpath(tmpdir()), 'Crabot 原生目录权限 ' + randomUUID())
  identity.createPrivateDirectory(parent)
  t.after(() => fs.rm(parent, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }))
  const icacls = path.join(process.env.SystemRoot, 'System32', 'icacls.exe')
  for (const sid of ['S-1-5-32-545', 'S-1-5-11']) await t.test(sid, async () => {
    const root = path.join(parent, sid), inputs = path.join(root, 'crabot-native', 'src')
    const input = path.join(inputs, 'identity.cc')
    await fs.mkdir(inputs, { recursive: true }); await fs.writeFile(input, 'inert')
    // These rights add entries beside existing inputs without changing them.
    await run(icacls, [root, '/grant', `*${sid}:(OI)(CI)(RX)`, `*${sid}:(CI)(AD)`, `*${sid}:(CI)(WD)`])
    assert.doesNotThrow(() => nativeBuild.trustedPaths(root, [input]))
    // On a file the same two bits modify its bytes, even when every ancestor is safe.
    for (const right of ['WD', 'AD']) {
      await run(icacls, [input, '/grant', `*${sid}:(${right})`])
      assert.doesNotThrow(() => nativeBuild.trustedPaths(root, []))
      assert.throws(() => nativeBuild.trustedPaths(root, [input]), new RegExp('Writable native path: .+' + sid))
      await run(icacls, [input, '/remove:g', '*' + sid])
      assert.doesNotThrow(() => nativeBuild.trustedPaths(root, [input]))
    }
    await run(icacls, [root, '/grant', `*${sid}:(OI)(CI)(W)`])
    assert.throws(() => nativeBuild.trustedPaths(root, [input]), new RegExp('Writable native path: .+' + sid))
    assert.equal(await fs.readFile(input, 'utf8'), 'inert')
  })
})
