import { writeFileSync, readFileSync, renameSync, unlinkSync, realpathSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import identity from './process-identity.cjs'
import { readPid, writePid, clearPid, isPidAlive } from './pid.mjs'
import runtimeRecord from './instance-runtime-record.cjs'
import { cliLockToken, hasInheritedCliLock } from './cli-lock.mjs'

const filename = 'instance-runtime.json'
const fail = message => { throw Object.assign(new Error(message), { code: 'CRABOT_INSTANCE_UNVERIFIED' }) }

export const readInstanceRuntime = runtimeRecord.readInstanceRuntime
export const INSTANCE_CONTROLLER_LOCK = runtimeRecord.INSTANCE_CONTROLLER_LOCK
export const INSTANCE_MM_LOCK = runtimeRecord.INSTANCE_MM_LOCK
export const acquireInstanceLock = runtimeRecord.acquireInstanceLock
export const releaseInstanceLock = runtimeRecord.releaseInstanceLock
export const probeInstanceLock = runtimeRecord.probeInstanceLock

function save(dataDir, record) {
  const file = join(dataDir, filename), pending = file + '.tmp-' + randomUUID()
  const read = () => {
    try { return readFileSync(file) } catch (error) { if (error.code === 'ENOENT') return null; throw error }
  }
  const original = read(), deadline = Date.now() + 500
  try {
    writeFileSync(pending, JSON.stringify(record) + '\n', { flag: 'wx', mode: 0o600 })
    for (;;) {
      try { renameSync(pending, file); break }
      catch (error) {
        if (process.platform !== 'win32' || !['EPERM', 'EACCES', 'EBUSY'].includes(error.code) || Date.now() >= deadline) throw error
        // Keep the old record continuously readable; never unlink it to bypass sharing locks.
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.min(20, deadline - Date.now()))
        const current = read()
        if (original === null ? current !== null : current === null || !original.equals(current)) fail('启动记录已改变；未覆盖现有代际。')
        if (Date.now() >= deadline) throw error
      }
    }
  } finally { try { unlinkSync(pending) } catch {} }
}

export function createInstanceRuntime({ dataDir, root, controllerPid = process.pid, generation = randomUUID(), mmPort, webPort }) {
  mkdirSync(dataDir, { recursive: true })
  dataDir = realpathSync(dataDir)
  const controller = identity.inspectProcess(controllerPid)
  const self = identity.inspectProcess(process.pid)
  if (!controller || controller.owner !== self.owner) fail('无法确认启动进程属于当前用户。')
  const existing = inspectInstance(dataDir)
  if (existing.state !== 'stopped') fail('实例已运行；不能覆盖现有启动记录。')
  const record = {
    schema_version: 2,
    instance_id: createHash('sha256').update(controller.owner + '\0' + dataDir).digest('hex'),
    generation, data_dir: dataDir, install_root: realpathSync(root),
    controller, mm: null, mm_port: mmPort,
    ...(Number.isInteger(webPort) && webPort >= 1 && webPort <= 65535 ? { web_port: webPort } : {}),
    control_transport: 'pipe',
  }
  save(dataDir, record)
  writePid(dataDir, controller.pid)
  return record
}

export function recordMmProcess(dataDir, generation, pid) {
  const record = readInstanceRuntime(dataDir)
  if (record?.generation !== generation) fail('启动代际已改变。')
  const mm = identity.inspectProcess(pid)
  if (!mm || mm.owner !== record.controller.owner || mm.parent !== record.controller.pid) fail('无法确认 MM 子进程身份。')
  save(dataDir, { ...record, mm })
  return { ...record, mm }
}

export function readOwnStartingRuntime({ root, dataDir, generation, mmPort }) {
  const record = readInstanceRuntime(dataDir)
  if (!record || record.generation !== generation || record.mm !== null || record.mm_port !== mmPort
    || record.install_root !== realpathSync(root)
    || !identity.sameProcess(record.controller, identity.inspectProcess(process.pid))) {
    fail('后台启动登记不属于当前控制进程；未启动 MM。')
  }
  return record
}

export function clearInstanceRuntime(dataDir, generation) {
  const record = readInstanceRuntime(dataDir)
  if (record?.generation !== generation) return false
  // Caller holds the bounded lifecycle lock, or is the sole controller of this generation.
  try { if (readPid(dataDir) === record.controller.pid) clearPid(dataDir) }
  catch (error) { if (error.code !== 'ENOENT') throw error }
  try { unlinkSync(join(dataDir, filename)) }
  catch (error) { if (error.code !== 'ENOENT') throw error }
  return true
}

function checkRecordedProcess(dataDir, generation, role, expected) {
  if (!expected) return false
  const lockState = probeInstanceLock(dataDir, role, generation, identity)
  if (lockState === 'released') return false
  let actual
  try {
    actual = identity.inspectProcess(expected.pid)
  } catch (error) {
    const classified = lockState === 'held'
      ? { status: 'same_generation', elevated: identity.isAccessDeniedIdentityError(error) }
      : identity.classifyUnreadableRecordedProcess(expected, error, identity)
    if (classified.status === 'gone') return false
    if (classified.status === 'same_generation' && classified.elevated) {
      throw Object.assign(
        new Error(`同代际高权限进程 PID ${expected.pid} 仍在运行；请先以原权限停止该实例后再重试。`),
        { code: 'CRABOT_INSTANCE_ELEVATED', pid: expected.pid },
      )
    }
    throw Object.assign(
      new Error(`系统无法查询进程 PID ${expected.pid}：${error.message}`),
      { code: error.code || 'CRABOT_PROCESS_IDENTITY', pid: expected.pid },
    )
  }
  // PID reuse proves that the recorded process exited; the replacement is never ours.
  if (actual && expected.started === actual.started && !identity.sameProcess(expected, actual)) {
    fail(`进程 PID ${expected.pid} 的身份已改变；未将仍存活的原进程报告为停止。`)
  }
  return identity.sameProcess(expected, actual)
}

export function inspectInstance(dataDir) {
  const record = readInstanceRuntime(dataDir)
  if (!record) {
    const pid = readPid(dataDir)
    return { state: pid !== null && isPidAlive(pid) ? 'legacy' : 'stopped', record: null }
  }
  const self = identity.inspectProcess(process.pid)
  if (self.owner !== record.controller.owner) fail('实例属于其他系统用户。')
  const controllerAlive = checkRecordedProcess(dataDir, record.generation, 'controller', record.controller)
  const mmAlive = checkRecordedProcess(dataDir, record.generation, 'mm', record.mm)
  return { state: controllerAlive || mmAlive ? (record.mm ? 'running' : 'starting') : 'stopped', record, controllerAlive, mmAlive }
}

export function archiveUnverifiedInstanceRuntime(dataDir) {
  dataDir = realpathSync(dataDir)
  if (!cliLockToken(join(dataDir, 'cli.lock')) && !hasInheritedCliLock(dataDir)) {
    fail('归档失效运行记录需要持有实例操作锁。')
  }
  let current
  try {
    current = inspectInstance(dataDir)
  } catch (error) {
    if (error?.code !== 'CRABOT_PROCESS_IDENTITY') throw error
  }
  if (current) {
    if (current.state === 'stopped') return { archived: false, state: 'stopped' }
    fail('实例仍在运行或需要显式接管；未归档运行记录。')
  }
  const record = readInstanceRuntime(dataDir)
  if (!record) return { archived: false, state: 'stopped' }
  if (probeInstanceLock(dataDir, 'controller', record.generation) === 'held'
    || probeInstanceLock(dataDir, 'mm', record.generation) === 'held') {
    throw Object.assign(new Error('检测到同代际实例活锁仍被占用；未归档运行记录。'), { code: 'CRABOT_INSTANCE_ELEVATED' })
  }
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')
  const archivePath = join(dataDir, `instance-runtime.archived-${stamp}-${randomUUID().slice(0, 8)}.json`)
  renameSync(join(dataDir, filename), archivePath)
  try {
    const pid = readPid(dataDir)
    if (pid === record.controller.pid || (record.mm && pid === record.mm.pid)) clearPid(dataDir)
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
  return { archived: true, archivePath, previousGeneration: record.generation }
}

export { identity }
