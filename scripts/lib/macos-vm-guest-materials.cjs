'use strict'
const fs = require('node:fs')
const path = require('node:path')
const { createHash } = require('node:crypto')
const { isDeepStrictEqual, promisify } = require('node:util')
const { pipeline } = require('node:stream/promises')
const { createGunzip } = require('node:zlib')

const read = promisify(fs.read)
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const hash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
const positive = value => Number.isSafeInteger(value) && value > 0
const keys = (value, fields) => value !== null && typeof value === 'object' && Object.keys(value).sort().join(',') === fields
const fail = () => { throw Object.assign(Error('私有虚拟机的离线发行材料无法核验。请保留原盘并使用同架构的完整安装包重试。'), { code: 'CRABOT_MAC_VM_INITIALIZATION' }) }
const fixed = { kernel: 'guest-kernel.bin', initrd: 'guest-initrd.bin', template: 'guest-seed.tar.gz' }
const relativeDir = 'crabot-native/build/Release'
const zeros = Buffer.alloc(65536)

function stamp(stat) {
  return [stat.dev, stat.ino, stat.uid, stat.mode, stat.nlink, stat.size, stat.mtimeNs, stat.ctimeNs]
}
function readExactly(fd, bytes, size, position) {
  let count = 0
  while (count < size) {
    const n = fs.readSync(fd, bytes, count, size - count, position + count)
    if (!n) fail()
    count += n
  }
}
function smallData(file) {
  const bytes = Buffer.alloc(file.bytes)
  readExactly(file.fd, bytes, bytes.length, 0)
  file.current()
  return bytes
}
async function fileHash(file) {
  const digest = createHash('sha256')
  for await (const bytes of chunks(file)) digest.update(bytes)
  return digest.digest('hex')
}
async function* chunks(file) {
  for (let pos = 0; pos < file.bytes;) {
    const buffer = Buffer.allocUnsafe(Math.min(65536, file.bytes - pos))
    const { bytesRead } = await read(file.fd, buffer, 0, buffer.length, pos)
    if (!bytesRead) fail()
    pos += bytesRead
    yield buffer.subarray(0, bytesRead)
  }
  file.current()
}
function headerSize(field) {
  if (field[0] === 0x80) {
    let value = 0n
    for (const byte of field.subarray(1)) value = (value << 8n) | BigInt(byte)
    return value
  }
  const text = field.toString('latin1')
  if (!/^[0-7]+[\0 ]*$/.test(text)) fail()
  return BigInt('0o' + text.replace(/[\0 ]+$/, ''))
}
function checkHeader(header, expected) {
  const sum = header.reduce((value, byte, index) => value + (index >= 148 && index < 156 ? 32 : byte), 0)
  if (header.subarray(0, 8).toString('latin1') !== 'disk.raw' || !header.subarray(8, 100).equals(zeros.subarray(0, 92))
    || ![0, 48].includes(header[156]) || !header.subarray(157, 257).equals(zeros.subarray(0, 100))
    || header.subarray(257, 262).toString('latin1') !== 'ustar' || header[262] !== 0 || header.subarray(263, 265).toString('latin1') !== '00'
    || !header.subarray(345, 500).equals(zeros.subarray(0, 155))
    || headerSize(header.subarray(148, 156)) !== BigInt(sum) || headerSize(header.subarray(124, 136)) !== BigInt(expected)) fail()
}

// A resumed job may only extend its existing original after verifying every saved byte.
function extendDisk(raw, part, position, existingSize, scratch) {
  const retained = Math.min(part.length, Math.max(0, existingSize - position))
  readExactly(raw, scratch, retained, position)
  if (!part.subarray(0, retained).equals(scratch.subarray(0, retained))) fail()
  if (part.subarray(retained).equals(zeros.subarray(0, part.length - retained))) return
  for (let pos = retained; pos < part.length;) {
    const count = fs.writeSync(raw, part, pos, part.length - pos, position + pos)
    if (!count) fail()
    pos += count
  }
}

/** A single regular raw member, streamed to a caller-owned staging FD. No archive pathname is opened. */
async function extract(template, expected, raw, current) {
  current()
  const output = fs.fstatSync(raw)
  if (!output.isFile() || output.nlink !== 1 || output.uid !== process.getuid() || (output.mode & 0o7777) !== 0o600 || output.size > expected.bytes) fail()
  const compressed = createHash('sha256'), content = createHash('sha256'), header = Buffer.alloc(512)
  let headerRead = 0, written = 0, tail = 0
  const minTail = (512 - expected.bytes % 512) % 512 + 1024
  const source = async function* () {
    for await (const bytes of chunks(template)) { compressed.update(bytes); yield bytes }
  }
  const scratch = Buffer.alloc(zeros.length)
  function acceptChunk(chunk) {
    let offset = 0
    if (headerRead < 512) {
      offset = chunk.copy(header, headerRead, 0, Math.min(512 - headerRead, chunk.length))
      headerRead += offset
      if (headerRead === 512) checkHeader(header, expected.bytes)
    }
    const count = Math.min(expected.bytes - written, chunk.length - offset)
    if (count) {
      const part = chunk.subarray(offset, offset + count)
      content.update(part)
      extendDisk(raw, part, written, output.size, scratch)
      written += count
      offset += count
    }
    const padding = chunk.subarray(offset)
    tail += padding.length
    // Two zero blocks end the archive; a final 20-block tar record may be zero-padded.
    if (tail > minTail + 9728 || !padding.equals(zeros.subarray(0, padding.length))) fail()
  }
  await pipeline(source, createGunzip({ chunkSize: scratch.length }), async outputStream => {
    for await (const buffer of outputStream) {
      for (let start = 0; start < buffer.length; start += scratch.length) acceptChunk(buffer.subarray(start, start + scratch.length))
    }
  })
  if (compressed.digest('hex') !== template.sha256 || content.digest('hex') !== expected.sha256
    || headerRead !== 512 || written !== expected.bytes || tail < minTail || (tail - minTail) % 512) fail()
  current()
  if (fs.fstatSync(raw).size < written) fs.ftruncateSync(raw, written)
  fs.fsyncSync(raw)
  const synced = fs.fstatSync(raw, { bigint: true })
  if (synced.nlink !== 1n || synced.size !== BigInt(written)) fail()
  const original = stamp(synced)
  const assertStored = () => {
    current()
    if (!isDeepStrictEqual(stamp(fs.fstatSync(raw, { bigint: true })), original)) fail()
  }
  if (await fileHash({ fd: raw, bytes: written, current: assertStored }) !== expected.sha256) fail()
  return assertStored
}

/** Only an original installer or owner supplies the already selected immutable Core and inventory digest. */
async function openMacUserVmGuestMaterials(root, releaseId) {
  const pins = []
  let closed = false
  function close() {
    if (closed) return
    closed = true
    for (const p of pins.reverse()) fs.closeSync(p.fd)
  }
  function pin(relative, maximum, item) {
    const name = path.join(root, relative)
    if (fs.realpathSync(name) !== name) fail()
    const fd = fs.openSync(name, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
    const file = { fd }
    pins.push(file)
    const s = fs.fstatSync(fd, { bigint: true })
    if (!s.isFile() || s.nlink !== 1n || (s.uid !== 0n && s.uid !== BigInt(process.getuid())) || s.mode & 0o022n
      || s.size < 1n || s.size > BigInt(maximum)) fail()
    file.bytes = Number(s.size)
    if (item !== undefined && (!keys(item, 'mode,sha256,size,type') || item.type !== 'file' || item.size !== file.bytes
      || item.mode !== Number(s.mode & 0o777n) || !hash(item.sha256))) fail()
    const original = stamp(s)
    file.current = () => {
      if (closed || fs.realpathSync(name) !== name || !isDeepStrictEqual(original, stamp(fs.lstatSync(name, { bigint: true })))
        || !isDeepStrictEqual(original, stamp(fs.fstatSync(fd, { bigint: true })))) fail()
    }
    file.current()
    return file
  }
  try {
    if (process.platform !== 'darwin' || !hash(releaseId) || fs.realpathSync(root) !== root) fail()
    const release = JSON.parse(smallData(pin('core-release.json', 65536)))
    const index = smallData(pin('core-files.json', 64 * 1024 ** 2))
    if (release.schema_version !== 1 || release.platform !== 'darwin' || !['x64', 'arm64'].includes(release.arch) || release.arch !== process.arch
      || release.source_dirty !== false || !/^[a-f0-9]{40}$/.test(release.commit) || release.inventory_sha256 !== releaseId || sha(index) !== releaseId) fail()
    const inventory = JSON.parse(index)
    if (inventory.schema_version !== 1) fail()
    const member = (name, maximum) => {
      const relative = relativeDir + '/' + name, item = inventory.files[relative]
      if (!item) fail()
      return { ...pin(relative, maximum, item), sha256: item.sha256 }
    }
    const receipt = member('guest-release.json', 8192), body = smallData(receipt)
    if (sha(body) !== receipt.sha256) fail()
    const meta = JSON.parse(body)
    if (!keys(meta, 'arch,disk,guest_core_id,initrd_sha256,kernel_sha256,source_commit,template_sha256,version')
      || meta.version !== 1 || meta.arch !== release.arch || meta.source_commit !== release.commit || !hash(meta.guest_core_id)
      || !keys(meta.disk, 'bytes,sha256') || !positive(meta.disk.bytes) || !hash(meta.disk.sha256)) fail()
    const files = {}
    for (const [role, name] of Object.entries(fixed)) {
      const file = files[role] = member(name, role === 'template' ? Number.MAX_SAFE_INTEGER : 512 * 1024 ** 2)
      if (file.sha256 !== meta[role + '_sha256']) fail()
      if (role !== 'template' && await fileHash(file) !== file.sha256) fail()
    }
    const assertCurrent = () => { for (const p of pins) p.current() }
    assertCurrent()
    const disk = Object.freeze({ ...meta.disk })
    return Object.freeze({
      guestCoreId: meta.guest_core_id, kernelSha256: files.kernel.sha256, initrdSha256: files.initrd.sha256,
      kernelFd: files.kernel.fd, initrdFd: files.initrd.fd, disk, assertCurrent, close,
      async extractTo(fd) {
        try {
          const target = fs.fstatSync(fd, { bigint: true })
          for (const pin of pins) {
            const s = fs.fstatSync(pin.fd, { bigint: true })
            if (s.dev === target.dev && s.ino === target.ino) fail()
          }
          return await extract(files.template, disk, fd, assertCurrent)
        } catch (error) { if (error.code === 'ENOSPC') throw error; fail() }
      },
    })
  } catch { close(); return fail() }
}
module.exports = { openMacUserVmGuestMaterials }
