import assert from 'node:assert/strict'
import test from 'node:test'
import { execFileSync, spawnSync } from 'node:child_process'
import { promises as fs } from 'node:fs'
import { fileURLToPath } from 'node:url'
import os from 'node:os'
import path from 'node:path'
import { writeCoreRelease } from '../../lib/core-release.mjs'
import { createHash } from 'node:crypto'
import { gunzipSync } from 'node:zlib'
import { readMacCandidateInventory, readMacGuestSource, stageMacGuestPayload } from '../macos-guest-source.mjs'
import materials from '../../lib/macos-vm-guest-materials.cjs'
import { writeMacGuestSeed } from '../../lib/__tests__/macos-vm-guest-seed.fixture.mjs'

const source = fileURLToPath(new URL('../../../', import.meta.url))
const receiver = ['scripts/execution/macos-user-guest-init.sh', 'scripts/lib/macos_user_guest_activation.py',
  'scripts/lib/macos_user_guest_handoff.py', 'scripts/lib/macos_user_guest_session.py',
  'scripts/lib/crabot-mac-guest-vsock.socket', 'scripts/lib/crabot-mac-guest-vsock@.service',
  'scripts/lib/macos_user_guest_boot.py', 'scripts/lib/macos_user_guest_source.py',
  'scripts/lib/macos_user_guest_first_boot.py', 'scripts/lib/macos_user_guest_account.py',
  'scripts/lib/macos_user_guest_prepare.py', 'scripts/lib/crabot-mac-guest-prepare.service']
const installers = ['scripts/lib/macos-user-guest-installation.mjs', 'scripts/lib/macos-user-guest-platform.mjs']
const target = { version: '1.2.3', commit: 'a'.repeat(40), arch: 'arm64' }

async function fixture(t, change, metadata = {}) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'mac-guest-core-')))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const file = name => path.join(root, name)
  for (const name of [...receiver, ...installers]) {
    await fs.mkdir(path.dirname(file(name)), { recursive: true })
    await fs.copyFile(path.join(source, name), file(name))
  }
  for (const name of ['cli.mjs', 'bin/crabot', '.product-runtime/node/bin/node']) {
    await fs.mkdir(path.dirname(file(name)), { recursive: true })
    await fs.writeFile(file(name), 'unexecuted')
    await fs.chmod(file(name), 0o755)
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
    const pin = 'crabot-guest/core-release.sha256'
    assert.deepEqual(archive('-tf', '-').toString().trim().split('\n').map(n => n.replace(/\/$/, '')), ['crabot-guest', ...expected, pin])
    assert.equal(archive('-xOf', '-', pin).toString(), sha(await fs.readFile(path.join(root, 'core-release.json'))) + '\n')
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

for (const name of [...receiver, ...installers]) {
  test('rejects a sealed guest with a stale ' + path.basename(name), async t => {
    const root = await fixture(t, async file => {
      const bytes = await fs.readFile(file(name))
      bytes[0] ^= 1
      await fs.writeFile(file(name), bytes)
    })
    await assert.rejects(readMacGuestSource(root, target), /receiver/)
  })
}

test('rejects a missing or non-executable Linux preparation entry before sealing the guest', { skip: process.platform === 'win32' }, async t => {
  for (const name of ['bin/crabot', '.product-runtime/node/bin/node']) {
    const root = await fixture(t, file => fs.chmod(file(name), 0o644))
    await assert.rejects(readMacGuestSource(root, target))
  }
  const missing = await fixture(t, file => fs.unlink(file('cli.mjs')))
  await assert.rejects(readMacGuestSource(missing, target))
})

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

const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const releaseDir = 'crabot-native/build/Release'

async function staging(t, arch = target.arch, change) {
  const selected = { ...target, arch }
  const linux = await fixture(t, async file => {
    const executables = { node: '.product-runtime/node/bin/node', python: 'runtime/python',
      uv: 'runtime/uv', bash: 'runtime/bash', git: 'runtime/git', rg: 'runtime/rg' }
    const library = 'runtime/lib/os.py', wheel = 'runtime/seed.whl', files = {}
    await fs.mkdir(file('runtime/lib'), { recursive: true })
    for (const name of [...Object.values(executables), library, wheel]) {
      const body = Buffer.from(name)
      await fs.writeFile(file(name), body)
      await fs.chmod(file(name), Object.values(executables).includes(name) ? 0o755 : 0o644)
      files[name] = { size: body.length, sha256: sha(body) }
    }
    const runtime = { schema_version: 1, platform: 'linux', arch, version: selected.version,
      versions: { node: '22.22.3', python: '3.12.12' }, executables, files,
      path_entries: ['runtime'], python_home: 'runtime/lib', memory_packages: 'runtime/lib', seed_wheels: [wheel] }
    await change?.(file, runtime)
    await fs.writeFile(file('product-runtime.json'), JSON.stringify(runtime))
  }, { arch })
  const source = await readMacGuestSource(linux, selected)
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'mac-stage-')))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const output = path.join(root, 'output')
  await fs.mkdir(path.join(output, releaseDir), { recursive: true })
  for (const name of ['package.json', 'product-runtime.json']) await fs.copyFile(path.join(linux, name), path.join(output, name))
  const disk = Buffer.alloc(256 * 1024 + 37)
  disk.write('fresh filesystem')
  disk[disk.length - 1] = 15
  const bytes = { 'guest-kernel.bin': Buffer.from('kernel'), 'guest-initrd.bin': Buffer.from('initramfs'), 'disk.raw': disk }
  const inputs = { linux, base: root, arch, guest_core_id: source.guest_core_id }
  for (const [name, data] of Object.entries(bytes)) {
    await fs.writeFile(path.join(root, name), data, { mode: 0o600 })
    inputs[name] = { bytes: data.length, sha256: sha(data) }
  }
  return { selected, inputs, source, bytes, output, dir: path.join(output, releaseDir) }
}

test('refuses an incomplete but correctly sealed Linux runtime before staging any template files', { skip: process.platform === 'win32' }, async t => {
  for (const change of [
    file => fs.unlink(file('runtime/python')),
    file => fs.writeFile(file('runtime/python'), 'runtime/broken'),
    file => fs.chmod(file('runtime/python'), 0o644),
    file => fs.unlink(file('runtime/lib/os.py')),
    (_file, runtime) => { delete runtime.executables.python },
    (_file, runtime) => { runtime.executables.node = runtime.executables.git },
    (_file, runtime) => { delete runtime.files['runtime/seed.whl'] },
    (_file, runtime) => { runtime.python_home = '../other' },
    (_file, runtime) => { runtime.arch = 'x64' },
  ]) {
    const { output, selected, inputs, dir } = await staging(t, 'arm64', change)
    await assert.rejects(stageMacGuestPayload(output, selected, inputs), /Mac guest.*runtime/)
    assert.deepEqual(await fs.readdir(dir), [])
  }
})

test('accepts an original internal Linux runtime link with the declared target bytes', { skip: process.platform === 'win32' }, async t => {
  const { output, selected, inputs } = await staging(t, 'arm64', async (file, runtime) => {
    await fs.rename(file('runtime/python'), file('runtime/python3.12'))
    await fs.symlink('python3.12', file('runtime/python'))
    runtime.files['runtime/python3.12'] = runtime.files['runtime/python']
  })
  await stageMacGuestPayload(output, selected, inputs)
})

for (const arch of ['arm64', 'x64']) {
  test('builds a single-member disk, matching receiver and Core metadata for ' + arch, { skip: process.platform === 'win32' }, async t => {
    const { selected, inputs, source, bytes, output, dir } = await staging(t, arch)
    await stageMacGuestPayload(output, selected, inputs)
    const read = name => fs.readFile(path.join(dir, name))
    assert.deepEqual((await fs.readdir(dir)).sort(), ['guest-initrd.bin', 'guest-kernel.bin', 'guest-release.json', 'guest-seed.tar.gz'])
    const initrd = await read('guest-initrd.bin'), template = await read('guest-seed.tar.gz')
    assert.deepEqual(initrd, Buffer.concat([bytes['guest-initrd.bin'], Buffer.alloc(3), source.receiver]))
    assert.deepEqual(bytes['guest-kernel.bin'], await read('guest-kernel.bin'))
    assert.deepEqual(gunzipSync(template).subarray(512, 512 + bytes['disk.raw'].length), bytes['disk.raw'])
    if (process.platform === 'darwin') {
      assert.deepEqual(execFileSync('/usr/bin/tar', ['-xzOf', '-', 'disk.raw'], { input: template }), bytes['disk.raw'])
    }
    assert.deepEqual(JSON.parse(await read('guest-release.json')), {
      version: 1, arch, source_commit: selected.commit, guest_core_id: source.guest_core_id,
      kernel_sha256: sha(bytes['guest-kernel.bin']), initrd_sha256: sha(initrd), template_sha256: sha(template), disk: inputs['disk.raw'],
    })
    assert.deepEqual(await fs.readFile(path.join(output, 'execution-profile.json')), source.profile)
    assert.deepEqual(await fs.readFile(path.join(output, 'builtin-mcp-catalog.json')), source.catalogue)
    if (process.platform !== 'darwin' || process.arch !== arch) return
    await writeCoreRelease(output, { schema_version: 1, ...selected, platform: 'darwin', source_dirty: false })
    const seal = JSON.parse(await fs.readFile(path.join(output, 'core-release.json'))).inventory_sha256
    const opened = await materials.openMacUserVmGuestMaterials(output, seal)
    try {
      const file = await fs.open(path.join(inputs.base, 'installed.raw'), 'wx+', 0o600)
      try {
        const check = await opened.extractTo(file.fd)
        check()
        assert.deepEqual(await file.readFile(), bytes['disk.raw'])
      } finally { await file.close() }
    } finally { opened.close() }
  })
}

test('refuses a different sealed Linux Core and changed build inputs before sealing a Mac release', { skip: process.platform === 'win32' }, async t => {
  for (const name of ['guest_core_id', 'arch', 'guest-kernel.bin', 'guest-initrd.bin', 'disk.raw']) {
    const { output, selected, inputs, bytes, dir } = await staging(t)
    if (name === 'guest_core_id') inputs.guest_core_id = 'f'.repeat(64)
    else if (name === 'arch') inputs.arch = 'x64'
    else {
      bytes[name][0] ^= 1
      await fs.writeFile(path.join(inputs.base, name), bytes[name])
    }
    await assert.rejects(stageMacGuestPayload(output, selected, inputs), /Mac guest/)
    await assert.rejects(fs.access(path.join(dir, 'guest-release.json')), { code: 'ENOENT' })
  }
})

test('never follows linked disk inputs or overwrites a stale staged file', { skip: process.platform === 'win32' }, async t => {
  for (const link of [true, false]) {
    const { output, selected, inputs, dir } = await staging(t)
    const file = path.join(dir, 'guest-seed.tar.gz')
    if (link) await fs.link(path.join(inputs.base, 'disk.raw'), path.join(inputs.base, 'copy'))
    else await fs.writeFile(file, 'keep')
    await assert.rejects(stageMacGuestPayload(output, selected, inputs))
    if (!link) assert.equal(await fs.readFile(file, 'utf8'), 'keep')
    await assert.rejects(fs.access(path.join(dir, 'guest-release.json')), { code: 'ENOENT' })
  }
})

test('Mac CLI and App candidate packagers reject incomplete and mismatched guest materials before writing output', { skip: process.platform !== 'darwin' }, async t => {
  await fs.mkdir(path.join(source, '.desktop-build'), { recursive: true })
  const temporary = await fs.mkdtemp(path.join(source, '.desktop-build/mac-guest-candidate-'))
  t.after(() => fs.rm(temporary, { recursive: true, force: true }))
  for (const change of ['guest-release.json', 'guest-kernel.bin', 'arch', 'source']) {
    const core = path.join(temporary, change)
    const seed = await writeMacGuestSeed(core, change)
    for (const name of ['core-files.json', 'core-release.json']) await fs.unlink(path.join(core, name))
    if (change.endsWith('.json') || change.endsWith('.bin')) await fs.unlink(path.join(seed.dir, change))
    for (const name of ['package.json', 'product-runtime.json']) {
      await fs.writeFile(path.join(core, name), JSON.stringify({ version: '1.0.0' }))
    }
    await writeCoreRelease(core, { schema_version: 1, version: '1.0.0', platform: 'darwin', arch: process.arch,
      commit: 'a'.repeat(40), source_dirty: false })
    for (const packer of ['archive-core.mjs', 'package-application.mjs']) {
      const output = path.join(temporary, change + '-' + packer)
      const child = spawnSync(process.execPath, [path.join(source, 'scripts/desktop', packer), '--candidate=true',
        '--core=' + core, '--out=' + output], { encoding: 'utf8' })
      assert.equal(child.status, 1)
      assert.match(child.stderr, /CRABOT_MAC_VM_INITIALIZATION/)
      await assert.rejects(fs.stat(output), { code: 'ENOENT' })
    }
  }
})

test('Mac candidate inventory keeps a complete guest and earlier general-purpose metadata usable', { skip: process.platform !== 'darwin' }, async t => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'mac-guest-candidate-index-')))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const original = await writeMacGuestSeed(root)
  assert.equal(Object.keys((await readMacCandidateInventory(root, original.seal)).files).length, 4)
  const legacy = path.join(root, 'legacy')
  await fs.mkdir(legacy)
  for (const name of ['execution-profile.json', 'builtin-mcp-catalog.json']) await fs.writeFile(path.join(legacy, name), '{}')
  await writeCoreRelease(legacy, { schema_version: 1, version: '1.0.0', platform: 'darwin', arch: process.arch,
    commit: 'a'.repeat(40), source_dirty: false })
  const { inventory_sha256: seal } = JSON.parse(await fs.readFile(path.join(legacy, 'core-release.json')))
  assert.equal(Object.keys((await readMacCandidateInventory(legacy, seal)).files).length, 2)
  await assert.rejects(readMacCandidateInventory(legacy, original.seal), /inventory changed/)
})
