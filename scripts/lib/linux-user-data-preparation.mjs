// Fixed preparation role after UID drop. Root must separately verify its original work and ledger.
import fs from 'node:fs'
import path from 'node:path'
import { acquireExistingCliLock, releaseCliLock } from './cli-lock.mjs'
import { inspectInstance } from './instance-runtime.mjs'
import start from './module-process-start.cjs'
import management from './desktop-management.cjs'
import { isModuleRuntimeRecord } from '../../crabot-core/dist/module-runtime-registry.js'

const unavailable = () => Object.assign(new Error('本人原实例或模块退出尚未核实。请保留原运行记录，在原安装完成停止／诊断后重试准备。'), { code: 'NOT_READY' })
const sameDirectory = (a, b) => ['dev', 'ino', 'uid', 'gid', 'mode'].every(key => a[key] === b[key])
const version = value => ['dev', 'ino', 'uid', 'gid', 'mode', 'nlink', 'size', 'mtimeNs', 'ctimeNs'].map(key => value[key]).join(':')

function ordinaryDirectory(file, uid, optional = false) {
  let value
  try { value = fs.lstatSync(file, { bigint: true }) }
  catch (error) { if (optional && error.code === 'ENOENT') return null; throw unavailable() }
  if (!value.isDirectory() || value.isSymbolicLink() || value.uid !== BigInt(uid)
    || (value.mode & 0o700n) !== 0o700n || value.mode & 0o022n) throw unavailable()
  return value
}

function readBounded(file, maximum, uid, optional = false) {
  let fd
  try {
    try { fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK) }
    catch (error) { if (optional && error.code === 'ENOENT') return null; throw error }
    const original = fs.fstatSync(fd, { bigint: true })
    if (!original.isFile() || original.uid !== BigInt(uid) || original.nlink !== 1n
      || original.mode & 0o022n || original.size > BigInt(maximum)) throw unavailable()
    const bytes = Buffer.alloc(maximum + 1)
    let count = 0, read
    while (count < bytes.length && (read = fs.readSync(fd, bytes, count, bytes.length - count, null)) > 0) count += read
    if (count > maximum || BigInt(count) !== original.size || version(fs.fstatSync(fd, { bigint: true })) !== version(original)
      || version(fs.lstatSync(file, { bigint: true })) !== version(original)) throw unavailable()
    return { bytes: bytes.subarray(0, count), version: version(original) }
  } catch { throw unavailable() }
  finally { if (fd !== undefined) fs.closeSync(fd) }
}

async function assertStoppedModules(data, uid, assertDirectory) {
  const parent = path.join(data, 'module-runtime-registry'), records = path.join(parent, 'records')
  const original = ordinaryDirectory(parent, uid, true)
  if (!original) return
  const directory = ordinaryDirectory(records, uid, true)
  if (!directory) return
  const cursor = fs.opendirSync(records)
  let entries = 0, total = 0, instance, instanceSource
  try {
    for (let item; (item = cursor.readSync()) !== null;) {
      if (++entries > 4096) throw unavailable()
      if (!item.name.endsWith('.json')) continue
      if (!item.isFile()) throw unavailable()
      if (instance === undefined) {
        instanceSource = readBounded(path.join(parent, 'instance-id'), 1024, uid)
        instance = instanceSource.bytes.toString('utf8').trim()
        if (!instance) throw unavailable()
      }
      const file = path.join(records, item.name), source = readBounded(file, 32768, uid)
      total += source.bytes.length
      if (total > 16 * 1024 * 1024) throw unavailable()
      let record
      try { record = JSON.parse(source.bytes.toString('utf8')) } catch { throw unavailable() }
      if (!isModuleRuntimeRecord(record) || record.instance_id !== instance || item.name !== record.runtime_id + '.json'
        || !/^linux:[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}:[0-9]+$/.test(record.process_start_identity)
        || record.root_pid > 2147483647) throw unavailable()
      let current
      try { current = await start.probeProcessStartIdentity(record.root_pid) } catch { throw unavailable() }
      assertDirectory()
      if (current === record.process_start_identity) throw unavailable()
      if (current === null) {
        // The departed root's POSIX group can still contain a live original child.
        try { process.kill(-record.root_pid, 0); throw unavailable() }
        catch (error) { if (error.code !== 'ESRCH') throw unavailable() }
      }
      if (readBounded(file, 32768, uid).version !== source.version) throw unavailable()
    }
  } finally { cursor.closeSync() }
  if (instanceSource && readBounded(path.join(parent, 'instance-id'), 1024, uid).version !== instanceSource.version
    || version(ordinaryDirectory(parent, uid)) !== version(original)
    || version(ordinaryDirectory(records, uid)) !== version(directory)) throw unavailable()
}

/** Holds only original data/lifecycle facts; never initializes, signals, migrates or authorizes Root work. */
export async function withLinuxUserStoppedData(input, use) {
  if (process.platform !== 'linux' || !input || Array.isArray(input) || !Number.isSafeInteger(input.uid) || input.uid <= 0 || input.uid > 0xfffffffe
    || process.getuid?.() !== input.uid || process.geteuid?.() !== input.uid || typeof use !== 'function'
    || Object.keys(input).sort().join(',') !== 'data_dir,directory,uid'
    || typeof input.data_dir !== 'string' || input.data_dir === '/' || input.data_dir !== path.resolve(input.data_dir)
    || Buffer.byteLength(input.data_dir) > 4096 || /[\u0000-\u001f\u007f]/.test(input.data_dir)
    || !input.directory || Array.isArray(input.directory) || Object.keys(input.directory).sort().join(',') !== 'device,inode'
    || ![input.directory.device, input.directory.inode].every(value => typeof value === 'string' && /^(?:0|[1-9][0-9]{0,19})$/.test(value))) throw unavailable()
  const { uid, data_dir: data } = input
  const original = ordinaryDirectory(data, uid)
  if (original.dev.toString() !== input.directory.device || original.ino.toString() !== input.directory.inode
    || fs.realpathSync(data) !== data) throw unavailable()
  const fd = fs.openSync(data, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW)
  let active = true, lock, sourceScope, sourceVersion
  const assertDirectory = () => {
    if (!active || process.getuid?.() !== uid || process.geteuid?.() !== uid || fs.realpathSync(data) !== data
      || !sameDirectory(original, ordinaryDirectory(data, uid)) || !sameDirectory(original, fs.fstatSync(fd, { bigint: true }))) throw unavailable()
  }
  const assertCurrent = async () => {
    assertDirectory()
    const runtime = readBounded(path.join(data, 'instance-runtime.json'), 32768, uid, true)
    readBounded(path.join(data, 'mm.pid'), 128, uid, true)
    if (inspectInstance(data).state !== 'stopped') throw unavailable()
    if (readBounded(path.join(data, 'instance-runtime.json'), 32768, uid, true)?.version !== runtime?.version) throw unavailable()
    await assertStoppedModules(data, uid, assertDirectory)
    const marker = readBounded(path.join(data, 'desktop-managed.json'), 4096, uid, true)
    let scope = 'user'
    if (marker) {
      try { management.decodeDesktopManagement(JSON.parse(marker.bytes.toString('utf8'))); scope = 'desktop' }
      catch { throw unavailable() }
    }
    if (sourceScope !== undefined && (sourceScope !== scope || marker?.version !== sourceVersion)) throw unavailable()
    sourceScope = scope; sourceVersion = marker?.version
    assertDirectory()
  }
  try {
    assertDirectory()
    lock = await acquireExistingCliLock(data, 'prepare-user-sandbox')
    await assertCurrent()
    const result = await use(assertCurrent, sourceScope)
    await assertCurrent()
    return result
  } finally {
    active = false
    try { if (lock) releaseCliLock(lock) }
    finally { fs.closeSync(fd) }
  }
}
