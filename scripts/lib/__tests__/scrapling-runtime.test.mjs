import { test } from 'node:test'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import runtime from '../scrapling-runtime.cjs'
import host from '../system-host-execution.cjs'
import { prepareRuntime, runBounded } from '../scrapling-prepare.mjs'
const repo = new URL('../../../', import.meta.url)
async function fixture() {
  const root = await fs.mkdtemp(join(tmpdir(), 'scrapling-runtime-'))
  await fs.cp(new URL('scripts/scrapling/', repo), join(root, 'scripts/scrapling'), { recursive: true })
  await fs.mkdir(join(root, 'scripts/lib'), { recursive: true })
  for (const name of ['scrapling-runtime.cjs', 'scrapling-prepare.mjs', 'scrapling-python-cache.mjs']) await fs.copyFile(new URL(`scripts/lib/${name}`, repo), join(root, 'scripts/lib', name))
  return root
}
async function builder(root, directory) {
  const files = {}
  await fs.mkdir(join(directory, 'packages'))
  for (const name of ['python-launcher', 'node-launcher', 'chromium-launcher', 'server.py', 'packages/crabot_managed_display.py', 'packages/crabot_managed_desktop_stdio.py']) {
    const body = Buffer.from(name)
    await fs.writeFile(join(directory, name), body)
    files[name] = { size: body.length, sha256: createHash('sha256').update(body).digest('hex') }
  }
  await fs.writeFile(join(directory, 'inventory.json'), JSON.stringify({ files, command: 'python-launcher', node: 'node-launcher', browser: 'chromium-launcher' }))
}
const entry = { name: 'scrapling', is_builtin: true, enabled: true, command: 'scrapling', args: ['mcp'] }
test('sealed runtime relocates; custom commands and nonbuiltin names preserve their exact config', async t => {
  const root = await fixture()
  const moved = root + '-moved'
  try {
    await prepareRuntime(root, { builder })
    await fs.rename(root, moved)
    const config = { id: 'preserved-id', name: 'scrapling', command: 'scrapling', args: ['mcp'], env: { CUSTOM: 'kept' } }
    const parsed = runtime.resolveScraplingConfig(moved, join(moved, 'instance'), entry, config)
    assert.ok(parsed.command.startsWith(moved))
    assert.deepEqual(parsed.args.slice(0, 2), ['-I', '-B'])
    assert.equal(parsed.id, config.id)
    assert.equal(parsed.env.CUSTOM, 'kept')
    const selection = t.mock.method(host, 'requiresManagedPersonalWork', () => true)
    const personal = runtime.resolveScraplingConfig(moved, join(moved, 'instance'), entry, config)
    assert.equal(personal.env.CRABOT_SCRAPLING_SYSTEM, '1')
    assert.equal(personal.command, parsed.command)
    selection.mock.restore()
    assert.equal(parsed.env.BROWSER_CDP_URL, undefined)
    assert.equal(runtime.resolveScraplingConfig(moved, '', { ...entry, is_builtin: false }, config), config)
    assert.equal(runtime.resolveScraplingConfig(moved, '', { ...entry, args: ['mcp', '--http'] }, config), config)
    const warm = await prepareRuntime(moved, { builder: () => { throw Error('must not download') } })
    const display = join(warm.directory, 'packages/crabot_managed_display.py')
    const source = await fs.readFile(display)
    await fs.writeFile(display, Buffer.alloc(source.length))
    assert.throws(() => runtime.loadRuntime(moved), /checksum.*crabot_managed_display/)
    await fs.writeFile(display, source)
    await fs.writeFile(join(warm.directory, 'node-launcher'), 'damaged')
    assert.throws(() => runtime.loadRuntime(moved, { full: true }), /damaged|checksum/)
  } finally { await fs.rm(root, { recursive: true, force: true }); await fs.rm(moved, { recursive: true, force: true }) }
})
test('failed preparation has no pointer or ready environment; retry succeeds and preserves old versions', async () => {
  const root = await fixture()
  try {
    await fs.mkdir(join(root, '.scrapling-runtime-old'))
    await assert.rejects(prepareRuntime(root, { builder: async () => { throw Error('download failed') } }), /download failed/)
    assert.deepEqual((await fs.readdir(root)).sort(), ['.scrapling-runtime-old', 'scripts'])
    await prepareRuntime(root, { builder })
    assert.ok((await fs.readdir(root)).includes('.scrapling-runtime-old'))
  } finally { await fs.rm(root, { recursive: true, force: true }) }
})
test('bounded lock contention and interrupted-owner recovery', async () => {
  const root = await fixture()
  try {
    const lock = join(root, '.scrapling-prepare.lock')
    await fs.mkdir(lock); await fs.writeFile(join(lock, 'pid'), String(process.pid))
    await assert.rejects(prepareRuntime(root, { builder, lockTimeout: 1 }), /lock timed out/)
    await fs.unlink(join(lock, 'pid'))
    const old = new Date(Date.now() - 10000)
    await fs.utimes(lock, old, old)
    await prepareRuntime(root, { builder })
  } finally { await fs.rm(root, { recursive: true, force: true }) }
})
test('closed/custom registry does not require product dependencies; absent new registry does', async () => {
  const root = await fs.mkdtemp(join(tmpdir(), 'scrapling-registry-'))
  try {
    assert.equal(runtime.runtimeRequired(root), true)
    await fs.mkdir(join(root, 'admin'))
    for (const value of [{ ...entry, enabled: false }, { ...entry, args: ['custom'] }, { ...entry, is_builtin: false }]) {
      await fs.writeFile(join(root, 'admin/mcp-servers.json'), JSON.stringify([value]))
      assert.equal(runtime.runtimeRequired(root), false)
    }
    await fs.writeFile(join(root, 'admin/mcp-servers.json'), JSON.stringify([entry]))
    assert.equal(runtime.runtimeRequired(root), true)
  } finally { await fs.rm(root, { recursive: true, force: true }) }
})
test('preparation subprocess failure, timeout and cancellation fail explicitly', async () => {
  await assert.rejects(runBounded(process.execPath, ['-e', 'process.exit(3)']), /code 3/)
  await assert.rejects(runBounded(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { timeout: 30 }), /timed out/)
  const abort = new AbortController()
  setTimeout(() => abort.abort(), 30)
  await assert.rejects(runBounded(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { signal: abort.signal }), /cancelled/)
})
test('failed subprocess terminates its owned grandchildren', async () => {
  if (process.platform === 'win32') return
  const dir = await fs.mkdtemp(join(tmpdir(), 'scrapling-process-'))
  const pidFile = join(dir, 'pid')
  try {
    const source = `const {spawn}=require('node:child_process');const fs=require('node:fs');const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});fs.writeFileSync(process.argv[1],String(child.pid));setTimeout(()=>process.exit(4),100)`
    await assert.rejects(runBounded(process.execPath, ['-e', source, pidFile]), /code 4/)
    const pid = Number(await fs.readFile(pidFile, 'utf8'))
    await new Promise(resolve => setTimeout(resolve, 100))
    assert.throws(() => process.kill(pid, 0), /ESRCH/)
  } finally { await fs.rm(dir, { recursive: true, force: true }) }
})

test('preparation parent SIGTERM terminates its owned child', { skip: process.platform === 'win32' }, async () => {
  const root = await fs.mkdtemp(join(tmpdir(), 'prepare-interrupt-'))
  const marker = join(root, 'child-pid')
  const script = join(root, 'parent.mjs')
  const childCode = "require('node:fs').writeFileSync(process.argv[1],String(process.pid));setInterval(()=>{},1000)"
  await fs.writeFile(script, `import { runBounded } from ${JSON.stringify(new URL('../scrapling-prepare.mjs', import.meta.url).href)};try{await runBounded(process.execPath,['-e',${JSON.stringify(childCode)},${JSON.stringify(marker)}])}catch{process.exitCode=1}`)
  const parent = spawn(process.execPath, [script], { stdio: 'ignore' })
  const exited = once(parent, 'exit')
  let childPid
  try {
    for (let n = 0; n < 100; n++) {
      try { childPid = Number(await fs.readFile(marker, 'utf8')); break } catch { await new Promise(resolve => setTimeout(resolve, 20)) }
    }
    assert.ok(childPid, 'owned child did not start')
    parent.kill('SIGTERM')
    await exited
    await new Promise(resolve => setTimeout(resolve, 100))
    assert.throws(() => process.kill(childPid, 0), /ESRCH/)
  } finally {
    if (childPid) { try { process.kill(childPid, 'SIGKILL') } catch {} }
    parent.kill('SIGKILL')
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('sealed Core shares only its verified product Node, relocates and never falls back when damaged', async () => {
  const root = await fixture(), moved = root + '-shared-moved'
  try {
    await fs.copyFile(new URL('scripts/lib/product-runtime.cjs', repo), join(root, 'scripts/lib/product-runtime.cjs'))
    const browser = await prepareRuntime(root, { builder })
    const relative = '.product-runtime/node/' + (process.platform === 'win32' ? 'node.exe' : 'bin/node')
    const node = join(root, relative), bytes = Buffer.from('fixed product Node')
    await fs.mkdir(join(node, '..'), { recursive: true }); await fs.writeFile(node, bytes, { mode: 0o755 })
    const manifest = { schema_version: 1, version: 'test', platform: process.platform, arch: process.arch,
      versions: { node: '22.22.3', python: '3.12.12' },
      files: { [relative]: { size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') } },
      executables: Object.fromEntries(['node', 'python', 'uv', 'bash', 'git', 'rg'].map(name => [name, relative])),
      path_entries: ['.product-runtime/node'], python_home: '.product-runtime/node', memory_packages: '.product-runtime/node', seed_wheels: [] }
    await fs.writeFile(join(root, 'product-runtime.json'), JSON.stringify(manifest))
    const readyFile = join(browser.directory, 'ready.json'), ready = JSON.parse(await fs.readFile(readyFile, 'utf8'))
    await fs.unlink(join(browser.directory, ready.node)); delete ready.files[ready.node]
    ready.node = '../' + relative; await fs.writeFile(readyFile, JSON.stringify(ready))
    runtime.loadRuntime(root, { full: true })
    await fs.rename(root, moved); runtime.loadRuntime(moved, { full: true })
    const relocatedReady = join(moved, browser.directory.slice(root.length), 'ready.json')
    ready.node = '../outside-node'; await fs.writeFile(relocatedReady, JSON.stringify(ready))
    assert.throws(() => runtime.loadRuntime(moved), /inventory|path/)
    ready.node = '../' + relative; await fs.writeFile(relocatedReady, JSON.stringify(ready))
    await fs.writeFile(join(moved, relative), Buffer.alloc(bytes.length, 0))
    assert.throws(() => runtime.loadRuntime(moved), /integrity/)
  } finally { await fs.rm(root, { recursive: true, force: true }); await fs.rm(moved, { recursive: true, force: true }) }
})
