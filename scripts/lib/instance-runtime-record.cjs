const { existsSync, readFileSync, realpathSync } = require('node:fs')
const { join } = require('node:path')
const identity = require('./process-identity.cjs')

const INSTANCE_CONTROLLER_LOCK = 'instance-controller.lock'
const INSTANCE_MM_LOCK = 'instance-mm.lock'
const heldLocks = new Map()

const fail = message => { throw Object.assign(new Error(message), { code: 'CRABOT_INSTANCE_UNVERIFIED' }) }

function lockFileForRole(dataDir, role) {
  if (role !== 'controller' && role !== 'mm') throw new Error('Invalid instance lock role')
  return join(dataDir, role === 'controller' ? INSTANCE_CONTROLLER_LOCK : INSTANCE_MM_LOCK)
}

function acquireInstanceLock(dataDir, role, generation) {
  if (typeof generation !== 'string' || !generation) fail('缺少有效的实例运行代际。')
  const file = lockFileForRole(dataDir, role)
  releaseInstanceLock(file)
  const handle = identity.tryFileLock(file, JSON.stringify({
    role,
    generation,
    pid: process.pid,
    acquired_at: new Date().toISOString(),
  }) + '\n')
  if (!handle) fail('无法获取实例运行活锁；可能已有同代际进程正在运行。')
  heldLocks.set(file, { handle, generation, role })
  return file
}

function releaseInstanceLock(file) {
  if (typeof file !== 'string' || !file) return
  const entry = heldLocks.get(file)
  if (!entry) return
  heldLocks.delete(file)
  try { identity.releaseFileLock(entry.handle) } catch {}
}

function probeInstanceLock(dataDir, role, generation, api = identity) {
  if ((role !== 'controller' && role !== 'mm') || typeof generation !== 'string' || !generation) return 'none'
  const file = lockFileForRole(dataDir, role)
  let parsed
  try { parsed = JSON.parse(readFileSync(file, 'utf8')) } catch { return 'none' }
  if (!parsed || parsed.role !== role || parsed.generation !== generation) return 'none'
  if (typeof api?.isFileLockHeld !== 'function') return 'none'
  try { return api.isFileLockHeld(file) ? 'held' : 'released' } catch { return 'none' }
}

// One read schema shared by the ESM lifecycle controller and CommonJS MM entry.
function readInstanceRuntime(dataDir) {
  const file = join(dataDir, 'instance-runtime.json')
  if (!existsSync(file)) return null
  let record
  try { record = JSON.parse(readFileSync(file, 'utf8')) } catch { fail('运行记录损坏；保留现场，请打开诊断。') }
  const validProcess = process => process && Number.isSafeInteger(process.pid) && process.pid > 0
    && ['owner', 'started', 'executable'].every(key => typeof process[key] === 'string' && process[key])
  const validVersion = record?.schema_version === 1 && record.control_transport === undefined
    || record?.schema_version === 2 && record.control_transport === 'pipe'
  if (!validVersion || !/^[a-f0-9]{64}$/.test(record.instance_id)
    || !/^[a-f0-9-]{36}$/.test(record.generation) || typeof record.data_dir !== 'string'
    || typeof record.install_root !== 'string' || !validProcess(record.controller)
    || (record.mm !== null && !validProcess(record.mm))
    || !Number.isInteger(record.mm_port) || record.mm_port < 1 || record.mm_port > 65535
    || (record.web_port !== undefined && (!Number.isInteger(record.web_port) || record.web_port < 1 || record.web_port > 65535))) fail('运行记录格式不兼容；未终止任何进程。')
  if (record.data_dir !== realpathSync(dataDir)) fail('运行记录的数据目录不匹配。')
  return record
}

module.exports = {
  readInstanceRuntime,
  INSTANCE_CONTROLLER_LOCK,
  INSTANCE_MM_LOCK,
  acquireInstanceLock,
  releaseInstanceLock,
  probeInstanceLock,
}
