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
// Populate only from the complete native workload qualification for the listed host class, largest supported concurrency first.
const qualifiedMacBudgets = Object.freeze([])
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

function loadedBudgetModule() {
  try { return qualifiedMacBudgets.length ? sha(readOriginal(__filename, 65536)) : null }
  catch { return null }
}
const loadedBudgetSha = loadedBudgetModule()

function eligibleMac() {
  const darwinMajor = Number(os.release().split('.')[0])
  return process.platform === 'darwin' && process.arch === 'arm64' && Number.isInteger(darwinMajor) && darwinMajor >= 24
}

function originalMacInputs(coreRoot, selectedId) {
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
  return { root, meta, manifest }
}

// A budget is release evidence, independent of available headroom, execution authority and the live pressure check.
function originalMacBudget({ root, meta, manifest }, selectedId) {
  if (!loadedBudgetSha || selectedId !== meta.inventory_sha256) return null
  try {
    const relative = 'scripts/lib/macos-seatbelt-material.cjs', file = path.join(root, relative), member = manifest.files?.[relative]
    if (meta.source_dirty || file !== __filename || member?.type !== 'file' || !Number.isSafeInteger(member.mode)) return null
    trustedPaths(root, [file])
    const bytes = readOriginal(file, 65536, member.mode)
    if (bytes.length !== member.size || sha(bytes) !== member.sha256 || loadedBudgetSha !== member.sha256) return null
    // A budget cannot include its own declaration in its digest. The release inventory authenticates that file above.
    const payload = createHash('sha256')
    for (const name of Object.keys(manifest.files).sort()) {
      if (name !== relative) payload.update(JSON.stringify([name, manifest.files[name]]) + '\n')
    }
    const measuredPayload = payload.digest('hex')
    const cpus = os.availableParallelism(), memory = os.totalmem(), kernel = os.release()
    const positive = n => Number.isSafeInteger(n) && n > 0
    if (!positive(memory) || !positive(cpus) || !Number.isSafeInteger(cpus * 1_000_000_000)) return null
    for (const { payload_sha256, host, fixed, work, work_slots, shell } of qualifiedMacBudgets) {
      if (payload_sha256 !== measuredPayload || host.arch !== process.arch || host.kernel !== kernel
        || host.visible_cpus !== cpus || host.memory_bytes !== memory) continue
      if (!positive(work_slots) || !['memory_bytes', 'pids', 'nano_cpus'].every(key => positive(work[key]) && positive(fixed[key]))
        || !['cpu_seconds', 'file_descriptors', 'timeout_ms'].every(key => positive(shell[key]) && shell[key] <= 0x7fffffff)
        || !positive(shell.file_bytes) || shell.file_bytes < 1024) return null
      const capacity = { memory_bytes: work.memory_bytes * work_slots, pids: work.pids * work_slots, nano_cpus: work.nano_cpus * work_slots }
      if (!Object.keys(capacity).every(key => Number.isSafeInteger(capacity[key] + fixed[key]))) return null
      if (capacity.memory_bytes + fixed.memory_bytes <= Math.floor(memory / 2)
        && capacity.nano_cpus + fixed.nano_cpus <= cpus * 750_000_000) {
        return structuredClone({ fixed, work, work_slots, shell, capacity })
      }
    }
  } catch { /* A changed release or unknown host cannot supply a native budget. */ }
  return null
}

function inspectMacSeatbeltInstallation(coreRoot, selectedId) {
  if (!eligibleMac()) return { reason: 'PROFILE_UNQUALIFIED', budget: null }
  try {
    const budget = originalMacBudget(originalMacInputs(coreRoot, selectedId), selectedId)
    return { reason: budget ? 'CONTROL_UNVERIFIED' : 'RESOURCE_UNVERIFIED', budget }
  } catch { return { reason: 'BACKEND_UNAVAILABLE', budget: null } }
}

// Only evidence for the management page. A valid installer does not grant work.
function unpreparedMacReason(coreRoot, selectedId) {
  return inspectMacSeatbeltInstallation(coreRoot, selectedId).reason
}

// Capture fixed work programs before the complete release scan. Recheck the same originals before dispatch.
function originalMacPrograms(root, manifest) {
  const member = manifest.files['product-runtime.json']
  const bytes = readOriginal(path.join(root, 'product-runtime.json'), 64 * 1024 * 1024)
  if (member?.type !== 'file' || bytes.length !== member.size || sha(bytes) !== member.sha256) invalid()
  const runtime = JSON.parse(bytes), relative = runtime.executables?.python
  if (typeof relative !== 'string' || !relative || path.isAbsolute(relative) || path.normalize(relative) !== relative
    || relative.split('/').includes('..') || !runtime.files?.[relative]) invalid()
  const declared = path.join(root, relative), python = fs.realpathSync(declared)
  const files = [python, ...['custodian', 'owner', 'resources'].map(name => path.join(root, 'scripts/lib/macos_seatbelt_' + name + '.py'))]
  const entries = files.map(file => manifest.files[path.relative(root, file)])
  const inspect = () => {
    trustedPaths(root, files)
    if (fs.realpathSync(declared) !== python) invalid()
    return files.map((file, index) => {
      const expected = entries[index], stat = fs.lstatSync(file, { bigint: true })
      if (expected?.type !== 'file' || !stat.isFile() || stat.nlink !== 1n || stat.mode & 0o7022n
        || Number(stat.size) !== expected.size || Number(stat.mode & 0o777n) !== expected.mode) invalid()
      return stat
    })
  }
  const originals = inspect()
  return { coreRoot: root, python, assertCurrent() {
    if (!inspect().every((stat, index) => sameFile(stat, originals[index]))) invalid()
  } }
}

// Called after the ordinary controller has published this Core. A budget alone cannot open work.
async function readMacWorkInstallation(coreRoot, dataDir, generation) {
  if (!eligibleMac() || !qualifiedMacBudgets.length) return undefined
  const { macCorePaths, originalMacCore } = require('../../crabot-core/dist/macos-managed-core.js')
  const paths = macCorePaths(coreRoot, dataDir)
  if (!paths || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(generation)
    || generation === '00000000-0000-0000-0000-000000000000' || process.env.CRABOT_INSTANCE_GENERATION !== generation) invalid()
  const { root, meta, manifest } = originalMacInputs(coreRoot, paths.cli?.id)
  const budget = originalMacBudget({ root, meta, manifest }, paths.cli?.id ?? meta.inventory_sha256)
  if (!budget) return undefined
  const programs = originalMacPrograms(root, manifest)
  const selected = await originalMacCore(paths)
  if (selected.coreGeneration !== generation || selected.releaseId !== meta.inventory_sha256
    || require('./instance-runtime-record.cjs').readInstanceRuntime(dataDir)?.control_transport !== 'pipe') invalid()
  selected.assertCurrent()
  programs.assertCurrent()
  return { selected, budget, programs }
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

module.exports = { directory, binaries, unpreparedMacReason, hasCurrentMacCliData, inspectMacSeatbeltInstallation, readMacWorkInstallation }
