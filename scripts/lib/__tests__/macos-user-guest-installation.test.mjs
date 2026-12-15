import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { spawnSync } from 'node:child_process'
import { writeCoreRelease } from '../core-release.mjs'

const script = fileURLToPath(new URL('../macos-user-guest-installation.mjs', import.meta.url))
const lib = path.dirname(script)
const repo = path.dirname(path.dirname(lib))
const code = 'CRABOT_MAC_GUEST_INSTALLATION_UNVERIFIED'

test('the direct entry accepts no paths or commands and discloses no caller data', () => {
  for (const args of [[], ['install', '/private/ignored'], ['upgrade']]) {
    const result = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' })
    assert.notEqual(result.status, 0)
    assert.equal(result.stdout, '')
    assert.equal(result.stderr.trim(), code)
  }
})

// Serialized into the isolated child. No process-wide hooks escape the fixture.
function guestSystem(require, { source, home, node, nativeModule, scenario }) {
  const fs = require('node:fs')
  const os = require('node:os')
  const uid = 31001
  require.cache[require.resolve(nativeModule)] = { exports: {
    inspectProcess: pid => ({ pid, owner: String(uid) }),
    isOwnedDirectory: file => fs.lstatSync(file).isDirectory(),
    tryFileLock(file, contents) {
      const fd = fs.openSync(file, 'w', 0o600)
      fs.writeFileSync(fd, contents)
      return fd
    },
    releaseFileLock: fd => fs.closeSync(fd),
  } }
  Object.defineProperty(process, 'platform', { value: 'linux' })
  Object.defineProperty(process, 'execPath', { value: node })
  process.execArgv = []
  process.getuid = process.geteuid = process.getgid = process.getegid = () => uid
  process.getgroups = () => scenario === 'group' ? [uid, 88] : [uid]
  os.userInfo = () => ({ username: 'crabotwork', uid, gid: uid, homedir: home })
  function asGuest(stat, file) {
    if (!stat || typeof file !== 'string') return stat
    const system = source === file || source.startsWith(file + '/') || file.startsWith(source + '/') || file === '/'
    if (system || file === home || file.startsWith(home + '/')) {
      const owner = system ? 0 : uid
      const big = typeof stat.mode === 'bigint'
      stat.uid = stat.gid = big ? BigInt(owner) : owner
      if (system) stat.mode = big ? stat.mode & ~0o022n : stat.mode & ~0o022
    }
    return stat
  }
  const syncStat = fs.lstatSync
  const stat = fs.promises.lstat.bind(fs.promises)
  fs.lstatSync = (file, ...args) => asGuest(syncStat(file, ...args), file)
  fs.promises.lstat = async (file, ...args) => asGuest(await stat(file, ...args), file)
  const read = fs.readFileSync
  fs.readFileSync = (file, ...args) => file === '/proc/self/status'
    ? ['CapInh', 'CapPrm', 'CapEff', 'CapAmb'].map(key => key + ':\t0000\n').join('')
    : read(file, ...args)
  require('node:module').syncBuiltinESMExports()
}

// Relocate only the two fixed roots and emulate the Linux account and native
// ownership/lock observations. The installer, inventory and catalog use real files.
async function guest(t) {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'crabot-guest-install-test-')))
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
  const src = path.join(tmp, 'source'), home = path.join(tmp, 'account'), installs = path.join(tmp, 'calls')
  const root = path.join(home, '.crabot'), data = path.join(root, 'data'), work = path.join(data, 'workspaces/default')
  const write = (name, value, mode = 0o644) => {
    fs.mkdirSync(path.dirname(name), { recursive: true, mode: 0o700 })
    fs.writeFileSync(name, value, { mode })
  }
  fs.mkdirSync(home, { mode: 0o700 }); write(installs, '', 0o600)
  const source = fs.readFileSync(script, 'utf8')
  const relocate = (text, original, local) => {
    assert(text.includes("'" + original + "'"))
    return text.replace("'" + original + "'", JSON.stringify(local))
  }
  const entry = path.join(src, 'scripts/lib', path.basename(script))
  write(entry, relocate(relocate(source, '/opt/crabot-mac-guest/core', src), '/home/crabotwork', home))
  for (const name of ['core-release.mjs','standalone-cli-install.mjs','root-protected-path.mjs']) {
    const from = pathToFileURL(path.join(lib, name)).href
    if (name !== 'standalone-cli-install.mjs') write(path.join(path.dirname(entry), name), 'export * from '+JSON.stringify(from))
    else write(path.join(path.dirname(entry), name), `export { readStandaloneCliBinding } from ${JSON.stringify(from)};
      import { installStandaloneCli as install } from ${JSON.stringify(from)};
      import fs from 'node:fs';
      export async function installStandaloneCli(options) {
        fs.appendFileSync(${JSON.stringify(installs)},'install\\n'); return install(options)
      }`)
  }
  for (const name of ['cli-location.cjs','process-identity.cjs'])
    write(path.join(path.dirname(entry),name),'module.exports=require('+JSON.stringify(path.join(lib,name))+')')
  const catalog=pathToFileURL(path.join(repo,'crabot-shared/dist/workspace-catalog.js')).href
  write(path.join(src,'crabot-shared/dist/workspace-catalog.js'),'export { WorkspaceCatalog } from '+JSON.stringify(catalog))
  write(path.join(src,'package.json'),'{"type":"module","version":"1.2.3"}')
  write(path.join(src,'product-runtime.json'),'{"version":"1.2.3"}')
  write(path.join(src,'cli.mjs'),'export {};')
  const node=path.join(src,'.product-runtime/node/bin/node')
  write(node,'fixture node',0o755); write(path.join(src,'bin/crabot'),'fixture launcher',0o755)
  await writeCoreRelease(src,{schema_version:1,version:'1.2.3',platform:'linux',arch:process.arch,commit:'a'.repeat(40),source_dirty:false})
  const id=JSON.parse(fs.readFileSync(path.join(src,'core-release.json'))).inventory_sha256
  const shim=path.join(tmp,'guest.cjs')
  const invoke = (operation, scenario = '') => {
    const settings = { source: src, home, node, nativeModule: path.join(lib, 'process-identity.cjs'), scenario }
    write(shim, '(' + guestSystem.toString() + ')(require,' + JSON.stringify(settings) + ')')
    return spawnSync(process.execPath, ['--require', shim, entry, operation], {
      env: { PATH: '/usr/bin:/bin', HOME: home, LANG: 'C', ...(scenario === 'redirect' ? { WORKER_WORKSPACES_DIR: tmp } : {}) },
      encoding: 'utf8',
    })
  }
  const ok = result => {
    assert.equal(result.status, 0, result.stderr)
    assert.equal(result.stderr, '')
    assert.equal(result.stdout, JSON.stringify({ core_id: id, prepared: true }) + '\n')
  }
  const refused = result => {
    assert.notEqual(result.status, 0)
    assert.equal(result.stdout, '')
    assert.equal(result.stderr, code + '\n')
  }
  return { root, data, work, id, installs, invoke, ok, refused }
}

test('only a fresh original is installed and subsequent install and verify preserve it', { skip: process.platform === 'win32' }, async t => {
  const f = await guest(t)
  for (const [op, scenario] of [['verify'], ['install', 'group'], ['install', 'redirect']]) f.refused(f.invoke(op, scenario))
  assert(!fs.existsSync(f.root))
  f.ok(f.invoke('install'))

  const catalog = path.join(f.data, 'workspace-control/catalog.json')
  const selector = path.join(f.root, 'current-core')
  const identities = () => [f.work, catalog, selector].map(file => {
    const { ino, mtimeNs, ctimeNs } = fs.lstatSync(file, { bigint: true })
    return [ino, mtimeNs, ctimeNs]
  })
  const before = identities()
  for (const op of ['install', 'verify']) f.ok(f.invoke(op))
  assert.deepEqual(identities(), before)
  assert.equal(fs.readFileSync(f.installs, 'utf8'), 'install\n')

  fs.chmodSync(f.work, 0o755)
  f.refused(f.invoke('install'))
  fs.chmodSync(f.work, 0o700)
  fs.renameSync(f.work, f.work + '.original')
  fs.symlinkSync(f.work + '.original', f.work)
  f.refused(f.invoke('verify'))
  fs.unlinkSync(f.work)
  fs.renameSync(f.work + '.original', f.work)

  const contents = fs.readFileSync(catalog, 'utf8')
  const record = JSON.parse(contents)
  record.storage_root = path.join(f.data, 'other')
  record.workspaces[0].root = path.join(record.storage_root, 'default')
  fs.mkdirSync(record.workspaces[0].root, { mode: 0o700, recursive: true })
  fs.writeFileSync(catalog, JSON.stringify(record))
  f.refused(f.invoke('verify'))
  fs.writeFileSync(catalog, contents)

  fs.writeFileSync(selector, 'b'.repeat(64) + '\n')
  f.refused(f.invoke('install'))
  fs.writeFileSync(selector, f.id + '\n')
  const launcher = path.join(f.root, 'bin/crabot')
  fs.writeFileSync(launcher, 'another launcher')
  f.refused(f.invoke('install'))
  fs.writeFileSync(launcher, 'fixture launcher')
  fs.writeFileSync(path.join(f.root, 'releases', f.id, 'cli.mjs'), 'another payload')
  f.refused(f.invoke('install'))
  assert.equal(fs.readFileSync(f.installs, 'utf8'), 'install\n')
})

test('partial installs and dangling links are preserved without running the installer', { skip: process.platform === 'win32' }, async t => {
  const f = await guest(t)
  fs.mkdirSync(f.root, { mode: 0o700 })
  f.refused(f.invoke('install'))
  assert.deepEqual(fs.readdirSync(f.root), [])
  fs.rmdirSync(f.root)
  fs.symlinkSync(f.root + '.missing', f.root)
  f.refused(f.invoke('install'))
  assert(fs.lstatSync(f.root).isSymbolicLink())
  assert.equal(fs.readFileSync(f.installs, 'utf8'), '')
})
