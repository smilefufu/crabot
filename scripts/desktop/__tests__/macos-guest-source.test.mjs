import assert from 'node:assert/strict'
import test from 'node:test'
import { execFileSync } from 'node:child_process'
import { promises as fs } from 'node:fs'
import { fileURLToPath } from 'node:url'
import os from 'node:os'
import path from 'node:path'
import { writeCoreRelease } from '../../lib/core-release.mjs'
import { readMacGuestSource } from '../macos-guest-source.mjs'

const source = fileURLToPath(new URL('../../../', import.meta.url))
const receiver = ['scripts/execution/macos-user-guest-init.sh', 'scripts/lib/macos_user_guest_activation.py',
  'scripts/lib/macos_user_guest_handoff.py', 'scripts/lib/macos_user_guest_session.py',
  'scripts/lib/crabot-mac-guest-vsock.socket', 'scripts/lib/crabot-mac-guest-vsock@.service']
const target = { version: '1.2.3', commit: 'a'.repeat(40), arch: 'arm64' }

async function fixture(t, change, metadata = {}) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'mac-guest-core-')))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const file = name => path.join(root, name)
  for (const name of receiver) {
    await fs.mkdir(path.dirname(file(name)), { recursive: true })
    await fs.copyFile(path.join(source, name), file(name))
  }
  for (const name of ['package.json', 'product-runtime.json']) await fs.writeFile(file(name), JSON.stringify({ version: target.version }))
  await fs.writeFile(file('builtin-mcp-catalog.json'), '{"git":[]}')
  await fs.writeFile(file('execution-profile.json'), JSON.stringify({ arch: metadata.arch === 'x64' ? 'amd64' : 'arm64' }))
  await change?.(file)
  await writeCoreRelease(root, { schema_version: 1, ...target, platform: 'linux', source_dirty: false, ...metadata })
  return root
}

for (const arch of ['arm64', 'x64']) {
  test('only the fixed receiver for ' + arch + ' enters the boot archive and matching agent metadata', { skip: process.platform !== 'darwin' }, async t => {
    const root = await fixture(t, file => fs.writeFile(file('qa-observer.py'), 'excluded'), { arch })
    const result = await readMacGuestSource(root, { ...target, arch })
    const inventory = JSON.parse(await fs.readFile(path.join(root, 'core-release.json')))
    assert.equal(result.guest_core_id, inventory.inventory_sha256)
    assert.deepEqual(result.catalogue, await fs.readFile(path.join(root, 'builtin-mcp-catalog.json')))
    assert.deepEqual(result.profile, await fs.readFile(path.join(root, 'execution-profile.json')))
    const archive = (...args) => execFileSync('/usr/bin/tar', args, { input: result.receiver })
    const expected = receiver.map(name => 'crabot-guest/' + path.basename(name))
    assert.deepEqual(archive('-tf', '-').toString().trim().split('\n').map(n => n.replace(/\/$/, '')), ['crabot-guest', ...expected])
    for (const [i, name] of expected.entries()) {
      assert.deepEqual(archive('-xOf', '-', name), await fs.readFile(path.join(source, receiver[i])))
    }
  })
}

test('rejects a different release identity or architecture even with a valid inventory', async t => {
  for (const change of [{ commit: 'b'.repeat(40) }, { source_dirty: true }, { arch: 'x64' }, { platform: 'darwin' }]) {
    await assert.rejects(readMacGuestSource(await fixture(t, undefined, change), target))
  }
  await assert.rejects(readMacGuestSource(await fixture(t), { ...target, version: '1.2.4' }))
})

for (const name of receiver) {
  test('rejects a sealed guest with a stale ' + path.basename(name), async t => {
    const root = await fixture(t, async file => {
      const bytes = await fs.readFile(file(name))
      bytes[0] ^= 1
      await fs.writeFile(file(name), bytes)
    })
    await assert.rejects(readMacGuestSource(root, target), /receiver/)
  })
}

test('rejects the wrong profile architecture even when the Core architecture matches', async t => {
  const root = await fixture(t, file => fs.writeFile(file('execution-profile.json'), '{"arch":"amd64"}'))
  await assert.rejects(readMacGuestSource(root, target), /profile architecture/)
})

test('rejects missing and linked inputs and checks the entire original release', { skip: process.platform === 'win32' }, async t => {
  const missing = await fixture(t, file => fs.unlink(file('execution-profile.json')))
  await assert.rejects(readMacGuestSource(missing, target))
  const link = await fixture(t, async file => {
    await fs.rename(file(receiver[0]), file('original'))
    await fs.symlink('../../original', file(receiver[0]))
  })
  await assert.rejects(readMacGuestSource(link, target))
  const corrupt = await fixture(t)
  await fs.appendFile(path.join(corrupt, 'product-runtime.json'), ' ')
  await assert.rejects(readMacGuestSource(corrupt, target), { code: 'CRABOT_CORE_INTEGRITY' })
})
