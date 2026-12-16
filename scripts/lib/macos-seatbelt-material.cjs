'use strict'
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { createHash } = require('node:crypto')
const { trustedPaths } = require('./native-build.cjs')

const directory = 'crabot-native/vendor/mxc/1.2.0/darwin-arm64'
const binaries = Object.freeze([
  Object.freeze({
    name: 'mxc-exec-mac', size: 4780928, mode: 0o755,
    sha256: '6151d6c9ef6d690d7d0602009c14a21ff0316e4feb7cdb595c89fdd03cce1af9',
  }),
  Object.freeze({
    name: 'libmxc_ffi.dylib', size: 5884944, mode: 0o644,
    sha256: '023649578b4ad08b60e76eccc84aa0c9c35e742540c67317b2c97deb94df6f12',
  }),
])
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const invalid = () => { throw new Error('Invalid macOS Seatbelt material') }

function sameFile(a, b) {
  return a.dev === b.dev && a.ino === b.ino && a.ctimeNs === b.ctimeNs
    && a.size === b.size && a.nlink === b.nlink && a.mode === b.mode
}

function readOriginal(file, maximum, mode) {
  const original = fs.lstatSync(file, { bigint: true })
  if (!original.isFile() || original.nlink !== 1n || original.size <= 0n || original.size > BigInt(maximum)
    || original.mode & 0o7022n || mode !== undefined && Number(original.mode & 0o777n) !== mode) invalid()
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
  try {
    if (!sameFile(original, fs.fstatSync(fd, { bigint: true }))) invalid()
    const bytes = Buffer.allocUnsafe(Number(original.size))
    for (let pos = 0; pos < bytes.length;) {
      const count = fs.readSync(fd, bytes, pos, bytes.length - pos, pos)
      if (!count) invalid()
      pos += count
    }
    if (!sameFile(original, fs.fstatSync(fd, { bigint: true })) || !sameFile(original, fs.lstatSync(file, { bigint: true }))) invalid()
    return bytes
  } finally { fs.closeSync(fd) }
}

// Only evidence for the management page. A valid installer does not grant work.
function unpreparedMacReason(coreRoot, selectedId) {
  const darwinMajor = Number(os.release().split('.')[0])
  if (process.platform !== 'darwin' || process.arch !== 'arm64' || !Number.isInteger(darwinMajor) || darwinMajor < 24) {
    return 'PROFILE_UNQUALIFIED'
  }
  try {
    const root = fs.realpathSync(coreRoot)
    const release = path.join(root, 'core-release.json'), inventory = path.join(root, 'core-files.json')
    trustedPaths(root, [release, inventory, ...binaries.map(file => path.join(root, directory, file.name))])
    const meta = JSON.parse(readOriginal(release, 65536))
    if (meta.schema_version !== 1 || meta.platform !== 'darwin' || meta.arch !== 'arm64'
      || !/^[a-f0-9]{40}$/.test(meta.commit) || typeof meta.source_dirty !== 'boolean'
      || !/^[a-f0-9]{64}$/.test(meta.inventory_sha256) || selectedId !== undefined && selectedId !== meta.inventory_sha256) invalid()
    const body = readOriginal(inventory, 64 * 1024 * 1024)
    if (sha(body) !== meta.inventory_sha256) invalid()
    const manifest = JSON.parse(body)
    if (manifest.schema_version !== 1) invalid()
    for (const binary of binaries) {
      const relative = directory + '/' + binary.name
      const member = manifest.files?.[relative]
      if (member?.type !== 'file' || member.size !== binary.size || member.mode !== binary.mode || member.sha256 !== binary.sha256) invalid()
      const original = readOriginal(path.join(root, relative), binary.size, binary.mode)
      if (original.length !== binary.size || sha(original) !== binary.sha256) invalid()
    }
    return 'RESOURCE_UNVERIFIED'
  } catch {
    return 'BACKEND_UNAVAILABLE'
  }
}

// Read the binding written by the ordinary installer. No native work is admitted by this diagnostic.
async function hasCurrentMacCliData(coreRoot, selection, dataDir) {
  try {
    if (require('./desktop-management.cjs').requireExistingDataRoot(dataDir) !== dataDir) return false
    const { readStandaloneCliBinding } = await import('./standalone-cli-install.mjs')
    const binding = await readStandaloneCliBinding(dataDir, selection.root)
    const current = require('./cli-location.cjs').assertSelectedCli(coreRoot)
    return binding?.data_dir === dataDir && current?.scope === 'user' && current.root === selection.root && current.id === selection.id
  } catch {
    return false
  }
}

module.exports = { directory, binaries, unpreparedMacReason, hasCurrentMacCliData }
