import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { gzipSync } from 'node:zlib'
import { writeCoreRelease } from '../core-release.mjs'

const sha = value => createHash('sha256').update(value).digest('hex')
function header({ name = 'disk.raw', type = '0', size, binary = false }) {
  const h = Buffer.alloc(512)
  h.write(name, 0); h.write('0000600', 100); h.write('0000000', 108); h.write('0000000', 116)
  if (binary) { h[124] = 0x80; h.writeBigUInt64BE(BigInt(size), 128) }
  else h.write(size.toString(8).padStart(11, '0'), 124)
  h.write('00000000000', 136); h.fill(32, 148, 156); h.write(type, 156)
  h.write('ustar\0', 257); h.write('00', 263)
  h.write([...h].reduce((a, b) => a + b, 0).toString(8).padStart(6, '0') + '\0 ', 148)
  return h
}
export async function writeMacGuestSeed(core, change = '') {
  const dir = path.join(core, 'crabot-native/build/Release')
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const disk = change === 'large' ? Buffer.alloc(3 * 1024 ** 2 + 23) : Buffer.from('synthetic original disk\n')
  if (change === 'large') { disk[0] = 55; disk[196735] = 71; disk[disk.length - 1] = 9 }
  const h = header({ name: change === 'wrong-name' ? 'elsewhere' : 'disk.raw', type: { symlink: '2', hardlink: '1' }[change] ?? '0',
    size: change === 'huge-header' ? 9 * 1024 ** 3 : disk.length, binary: ['binary', 'huge-header'].includes(change) })
  const blocks = [h, disk, Buffer.alloc((512 - disk.length % 512) % 512)]
  if (change === 'second') blocks.push(header({ name: 'extra', size: 0 }))
  blocks.push(Buffer.alloc(1024))
  const compressed = gzipSync(Buffer.concat(blocks)), kernel = Buffer.from('kernel'), initrd = Buffer.from('initrd')
  const descriptor = { version: 1, arch: process.arch, source_commit: 'a'.repeat(40), guest_core_id: 'b'.repeat(64),
    kernel_sha256: sha(kernel), initrd_sha256: sha(initrd), template_sha256: sha(compressed), disk: { bytes: disk.length, sha256: sha(disk) } }
  if (change === 'arch') descriptor.arch = process.arch === 'arm64' ? 'x64' : 'arm64'
  if (change === 'source') descriptor.source_commit = 'f'.repeat(40)
  if (change === 'compressed') descriptor.template_sha256 = 'f'.repeat(64)
  if (change === 'raw-digest') descriptor.disk.sha256 = 'f'.repeat(64)
  const files = { 'guest-release.json': JSON.stringify(descriptor), 'guest-kernel.bin': kernel, 'guest-initrd.bin': initrd, 'guest-seed.tar.gz': compressed }
  for (const [name, data] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), data, { mode: 0o644 })
  const index = await writeCoreRelease(core, { schema_version: 1, version: '1.0.0', platform: 'darwin', arch: process.arch,
    commit: 'a'.repeat(40), source_dirty: change === 'dirty' })
  const seal = JSON.parse(fs.readFileSync(path.join(core, 'core-release.json'))).inventory_sha256
  assert.equal(index.files, 4)
  return { dir, disk, seal }
}
