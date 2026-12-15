// Build host only. Never use an installed VM's initrd, registrations or disk as an input.
import { createHash } from 'node:crypto'
import { constants, createReadStream, createWriteStream, promises as fs } from 'node:fs'
import { pipeline } from 'node:stream/promises'
import { buffer } from 'node:stream/consumers'
import { createGzip } from 'node:zlib'
import path from 'node:path'
import { verifyCoreRelease } from '../lib/core-release.mjs'
import build from '../lib/native-build.cjs'
import materials from '../lib/macos-vm-guest-materials.cjs'

const receiver = ['scripts/execution/macos-user-guest-init.sh', 'scripts/lib/macos_user_guest_activation.py',
  'scripts/lib/macos_user_guest_handoff.py', 'scripts/lib/macos_user_guest_session.py',
  'scripts/lib/crabot-mac-guest-vsock.socket', 'scripts/lib/crabot-mac-guest-vsock@.service',
  'scripts/lib/macos_user_guest_boot.py', 'scripts/lib/macos_user_guest_source.py',
  'scripts/lib/macos_user_guest_first_boot.py', 'scripts/lib/macos_user_guest_account.py',
  'scripts/lib/macos_user_guest_prepare.py', 'scripts/lib/crabot-mac-guest-prepare.service']
const installers = ['scripts/lib/macos-user-guest-installation.mjs', 'scripts/lib/macos-user-guest-platform.mjs']
const sha = bytes => createHash('sha256').update(bytes).digest('hex')

// Older generic Mac candidates have no guest media. Any single declared member
// of the fixed set requires the same complete selection checked by the installer.
export async function readMacCandidateInventory(root, releaseId) {
  const limit = 64 * 1024 ** 2
  const bytes = await buffer(createReadStream(path.join(root, 'core-files.json'), {
    flags: constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK, end: limit,
  }))
  if (bytes.length > limit || sha(bytes) !== releaseId) throw new Error('Mac candidate Core inventory changed during packaging')
  const index = JSON.parse(bytes)
  const members = ['guest-release.json', 'guest-kernel.bin', 'guest-initrd.bin', 'guest-seed.tar.gz']
  if (members.some(name => Object.hasOwn(index.files, 'crabot-native/build/Release/' + name))) {
    const opened = await materials.openMacUserVmGuestMaterials(root, releaseId)
    opened.close()
  }
  return index
}

// Native output can also contain a developer's old disks or guest media.
// Only the compiler's two receipt sets belong in the shared Core.
export async function stageMacNativeBinaries(root, output, nodeVersion) {
  const source = build.standardDirectory(root), target = build.standardDirectory(output)
  const names = [...build.nativeFiles(), 'native-build.json', 'crabot-user-sandbox-vm', 'macos-user-vm-build.json']
  build.trustedPaths(root, names.map(name => path.join(source, name)))
  const signature = build.nativeSignature(root, nodeVersion)
  const vmSignature = build.macUserSandboxVmSignature(root, signature)
  await fs.mkdir(path.dirname(target), { recursive: true })
  await fs.mkdir(target)
  for (const name of names) {
    const file = path.join(source, name), stat = await fs.lstat(file)
    if (!stat.isFile() || stat.nlink !== 1) throw new Error('Invalid Mac native output ' + name)
    await fs.copyFile(file, path.join(target, name), constants.COPYFILE_EXCL)
  }
  build.inspectMacUserSandboxVm(output)
  const base = JSON.parse(await fs.readFile(path.join(target, 'native-build.json')))
  const vm = JSON.parse(await fs.readFile(path.join(target, 'macos-user-vm-build.json')))
  if (base.node !== nodeVersion || vm.signature !== vmSignature || !build.nativeReady(output, target, signature)) {
    throw new Error('Mac native output does not match the current sources')
  }
}

// Fixed newc members only. https://docs.kernel.org/driver-api/early-userspace/buffer-format.html
function member(ino, name, mode, body = Buffer.alloc(0)) {
  const label = Buffer.from(name + '\0')
  const fields = [ino, mode, 0, 0, 1, 0, body.length, 0, 0, 0, 0, label.length, 0]
  const header = Buffer.from('070701' + fields.map(n => n.toString(16).padStart(8, '0')).join(''))
  return Buffer.concat([header, label, Buffer.alloc(-(header.length + label.length) & 3), body, Buffer.alloc(-body.length & 3)])
}

async function* checked(root, name, item, maximum) {
  const file = path.join(root, name)
  if (!Number.isSafeInteger(item?.bytes) || item.bytes < 1 || item.bytes > maximum || await fs.realpath(file) !== file) {
    throw new Error('Invalid Mac guest source ' + name)
  }
  const fd = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = await fd.stat()
    if (!stat.isFile() || stat.nlink !== 1 || stat.mode & 0o022 || stat.size !== item.bytes
      || (item.mode !== undefined && item.mode !== (stat.mode & 0o777))) throw new Error('Invalid Mac guest file ' + name)
    const hash = createHash('sha256')
    let count = 0
    for await (const chunk of fd.createReadStream({ autoClose: false, end: item.bytes - 1 })) {
      count += chunk.length
      hash.update(chunk)
      yield chunk
    }
    if (count !== item.bytes || (await fd.stat()).size !== count || hash.digest('hex') !== item.sha256) {
      throw new Error('Changed Mac guest file ' + name)
    }
  } finally { await fd.close() }
}

// Verify the guest's declared runtime against the Core inventory already hashed by verifyCoreRelease.
// Never execute Linux programs or compare their platform to the build host.
async function verifyTemplateRuntime(root, files, runtime, arch) {
  const fail = part => { throw new Error('Incomplete Mac guest Linux runtime: ' + part) }
  if (runtime.schema_version !== 1 || runtime.platform !== 'linux' || runtime.arch !== arch
    || runtime.executables?.node !== '.product-runtime/node/bin/node'
    || !['node', 'python'].every(name => /^\d+\.\d+\.\d+$/.test(runtime.versions?.[name]))
    || !runtime.files || typeof runtime.files !== 'object' || Array.isArray(runtime.files)
    || !Array.isArray(runtime.path_entries) || !runtime.path_entries.length || !Array.isArray(runtime.seed_wheels)) fail('manifest')
  const validName = name => typeof name === 'string' && !/[\\:\0]/.test(name)
    && name.split('/').every(piece => piece && piece !== '.' && piece !== '..')
  const original = async (name, part) => {
    if (!validName(name)) fail(part)
    const resolved = await fs.realpath(path.join(root, name)).catch(() => fail(part))
    if (!resolved.startsWith(root + path.sep)) fail(part)
    return resolved
  }
  const checked = new Set()
  async function verifyFile(name, part, executable = false) {
    if (!validName(name) || !Object.hasOwn(runtime.files, name)) fail(part)
    const expected = runtime.files[name]
    let item = files[name]
    if (item?.type !== 'file') item = files[path.relative(root, await original(name, part)).split(path.sep).join('/')]
    if (!expected || item?.type !== 'file' || item.size !== expected.size || item.sha256 !== expected.sha256
      || executable && !(item.mode & 0o001)) fail(part)
    checked.add(name)
  }
  for (const name of ['node', 'python', 'uv', 'bash', 'git', 'rg']) await verifyFile(runtime.executables?.[name], name, true)
  for (const name of runtime.seed_wheels) await verifyFile(name, 'seed wheel')
  for (const name of Object.keys(runtime.files)) if (!checked.has(name)) await verifyFile(name, 'inventory')
  for (const name of [...runtime.path_entries, runtime.python_home, runtime.memory_packages]) {
    if (!(await fs.stat(await original(name, 'directory'))).isDirectory()) fail('directory')
  }
}

// Receiver-only qualification does not build a template or assert that the Linux installer can run.
export function readMacGuestSource(directory, selected) {
  return inspectMacGuestSource(directory, selected, false)
}

async function inspectMacGuestSource(directory, { version, arch, commit }, forTemplate) {
  const root = await fs.realpath(directory)
  const release = await verifyCoreRelease(root, { version, platform: 'linux', arch })
  if (!['arm64', 'x64'].includes(arch) || release.version !== version || release.commit !== commit || release.source_dirty) {
    throw new Error('Mac guest requires a clean Linux Core from the same source, version and architecture')
  }
  const index = await fs.readFile(path.join(root, 'core-files.json'))
  if (sha(index) !== release.inventory_sha256) throw new Error('Linux Core inventory changed while assembling Mac guest')
  const { files } = JSON.parse(index)
  for (const name of ['cli.mjs', 'bin/crabot', '.product-runtime/node/bin/node']) {
    const entry = files[name]
    if (entry?.type !== 'file' || entry.size < 1 || (name !== 'cli.mjs' && !(entry.mode & 0o001))) {
      throw new Error('Missing or invalid Mac guest preparation entry ' + name)
    }
  }
  async function read(name, maximum) {
    const item = files[name]
    if (item?.type !== 'file') throw new Error('Missing or invalid Mac guest input ' + name)
    const chunks = []
    for await (const part of checked(root, name, { ...item, bytes: item.size }, maximum)) chunks.push(part)
    return Buffer.concat(chunks)
  }
  if (forTemplate) {
    const runtime = await read('product-runtime.json', files['product-runtime.json'].size)
    await verifyTemplateRuntime(root, files, JSON.parse(runtime), arch)
  }
  const parts = [member(1, 'crabot-guest', 0o040755)]
  for (const name of [...receiver, ...installers]) {
    const body = await read(name, 65536)
    if (!body.equals(await fs.readFile(new URL('../../' + name, import.meta.url)))) throw new Error('Stale Mac guest receiver ' + name)
    if (receiver.includes(name)) parts.push(member(parts.length + 1, 'crabot-guest/' + path.basename(name), 0o100644, body))
  }
  // Pin exactly the bytes written by writeCoreRelease, independently of the disk's inventory.
  const metadata = Buffer.from(JSON.stringify(release, null, 2) + '\n')
  const pin = sha(metadata)
  for await (const _ of checked(root, 'core-release.json', { bytes: metadata.length, sha256: pin }, 65536)) {}
  parts.push(member(parts.length + 1, 'crabot-guest/core-release.sha256', 0o100644, Buffer.from(pin + '\n')))
  parts.push(member(0, 'TRAILER!!!', 0))
  const profile = await read('execution-profile.json', 32768)
  if (JSON.parse(profile).arch !== (arch === 'x64' ? 'amd64' : 'arm64')) throw new Error('Wrong Mac guest profile architecture')
  const catalogue = await read('builtin-mcp-catalog.json', 256 * 1024)
  return { guest_core_id: release.inventory_sha256, receiver: Buffer.concat(parts), profile, catalogue }
}

// Stream the complete logical disk. The fixed header uses base-256 beyond the
// 11 octal digits supported by ustar, including for sparse disks over 8 GiB.
function diskHeader(size) {
  const block = Buffer.alloc(512)
  block.write('disk.raw')
  block.write('0000600\0' + '0000000\0' + '0000000\0', 100)
  if (size < 8 * 1024 ** 3) block.write(size.toString(8).padStart(11, '0'), 124)
  else { block[124] = 0x80; block.writeBigUInt64BE(BigInt(size), 128) }
  block.write('00000000000', 136)
  block.fill(32, 148, 156)
  block.write('0', 156)
  block.write('ustar\0' + '00', 257)
  const sum = block.reduce((total, byte) => total + byte, 0)
  block.write(sum.toString(8).padStart(6, '0') + '\0 ', 148)
  return block
}

// Only the clean-image builder supplies expected identities. Never infer them
// from the input directory. The caller owns the entire unpublished candidate.
export async function stageMacGuestPayload(output, selected, inputs) {
  const guest = await inspectMacGuestSource(inputs.linux, selected, true)
  const dir = path.join(output, 'crabot-native/build/Release')
  if (inputs.arch !== selected.arch || guest.guest_core_id !== inputs.guest_core_id || await fs.realpath(dir) !== dir) throw new Error('Wrong Mac guest build selection')
  const input = (name, limit) => checked(inputs.base, name, inputs[name], limit)
  const stage = async (name, source, ...filters) => {
    const hash = createHash('sha256')
    async function* digest(stream) {
      for await (const chunk of stream) { hash.update(chunk); yield chunk }
    }
    await pipeline(source, ...filters, digest, createWriteStream(path.join(dir, name), { flags: 'wx', mode: 0o644 }))
    return hash.digest('hex')
  }
  const limit = 512 * 1024 ** 2
  const kernel = await stage('guest-kernel.bin', input('guest-kernel.bin', limit))
  const initrd = await stage('guest-initrd.bin', async function* () {
    const padding = -inputs['guest-initrd.bin'].bytes & 3
    yield* input('guest-initrd.bin', limit - padding - guest.receiver.length)
    yield Buffer.alloc(padding)
    yield guest.receiver
  })
  const { bytes, sha256 } = inputs['disk.raw']
  const template = await stage('guest-seed.tar.gz', async function* () {
    yield diskHeader(bytes)
    yield* input('disk.raw', Number.MAX_SAFE_INTEGER)
    yield Buffer.alloc((512 - bytes % 512) % 512 + 1024)
  }, createGzip())
  const descriptor = { version: 1, arch: selected.arch, source_commit: selected.commit, guest_core_id: guest.guest_core_id,
    kernel_sha256: kernel, initrd_sha256: initrd, template_sha256: template, disk: { bytes, sha256 } }
  const write = (file, data) => fs.writeFile(file, data, { flag: 'wx', mode: 0o644 })
  await write(path.join(output, 'execution-profile.json'), guest.profile)
  await write(path.join(output, 'builtin-mcp-catalog.json'), guest.catalogue)
  await write(path.join(dir, 'guest-release.json'), JSON.stringify(descriptor))
}
