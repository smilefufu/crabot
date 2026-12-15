import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import native from './process-identity.cjs'
import { SystemRegistry, systemError } from './system-registry.mjs'
import { assertSystemControlAvailable, assertSystemServiceStartAllowed, ownSystemEntry, applySystemUserBinding, systemMaintenanceAllowsStart, readSystemBootId } from './system-context.mjs'
import cliLocation from './cli-location.cjs'
import hostExecution from './system-host-execution.cjs'
import createReadinessWait from './execution-readiness.cjs'
import { isSystemExecutionTurnParams, isSystemExecutionTurnResult } from '../../crabot-shared/dist/system-execution-turn.js'
import { ExecutionControlError } from '../../crabot-core/dist/execution-control-error.js'
import { connectExecutionControl } from '../../crabot-core/dist/execution-control-client.js'
import { readSystemUserPermit, verifyRootDirectory } from './system-user.mjs'
import { coordinatorIsRunning, coordinatorOwnsPid } from './system-coordinator.mjs'
import { readSystemConversionStage } from './system-conversion-platform.mjs'
import { connectExecutionStartup } from '../../crabot-core/dist/execution-startup-client.js'
import { isExecutionProtectionStatus } from '../../crabot-shared/dist/execution-protection-status.js'
import { assertManagedController, createManagedStartupReleaseCheck } from './managed-execution-startup.mjs'

const directory = '/run/crabot-execution-startup'
const limits = { inFlight: 1, frameBytes: 8192, pendingBytes: 16392, requestMs: 120_000 }
const instance = entry => createHash('sha256').update(entry.uid + '\0' + entry.data_dir).digest('hex')
const same = (a, b) => b && ['pid','parent','owner','started','executable'].every(key => a[key] === b[key])
const connect = options => connectExecutionStartup(directory, native.inspectPeerCredentials, { ...limits, ...options })
const repairMessages = {
  CAPACITY_WAIT: '当前可分配的资源不足。请先查看自己的任务，等资源释放后再重试原命令。如果仍然失败，请管理员检查本实例和整个平台的资源上限、已分配额度及尚未确认退出的任务。请保持执行保护开启。',
  NOT_READY: '本实例必要保护尚未就绪，具体失败项尚未确定。请管理员先执行 sudo crabot system status 查看原实例状态与执行保护诊断，按实际失败项核对身份、挂载和资源限额；修复并重新核验后再重试原管理命令，不重放业务。',
  INVALID_REQUEST: '控制请求被拒绝。请管理员核对当前所选发行与控制服务的版本，使用匹配发行修复组件并保留原配置、记录与成果；修复后重试原管理命令，重新核验通过才可继续。',
  SERVICE_UNAVAILABLE: '未取得执行保护控制服务的可信回执，原因尚未确定，连接失败不证明工作已停止。请管理员先只读检查：\n  systemctl status crabot-execution.service --no-pager\n  journalctl -u crabot-execution.service -n 80 --no-pager\n按实际失败项修复，先确认影响范围；原管理命令重新核验成功才可继续，不自动重放业务。',
}
const unavailable = reason => {
  const code = typeof reason === 'string' && Object.hasOwn(repairMessages, reason) ? reason : 'SERVICE_UNAVAILABLE'
  return Object.assign(systemError(repairMessages[code], 'CRABOT_EXECUTION_UNAVAILABLE'), { reason_code: code })
}

const waitForReadinessSlot = createReadinessWait(() => unavailable('CAPACITY_WAIT'))

/** Called before MM creates any employee state. A configuration flag or an own PID file is not a birth proof. */
export async function verifyManagedSystemCoreStartup(root, { required, entry, open, waitMs = 15000 } = {}) {
  const installation = cliLocation.assertSelectedCli(root)
  const system = required ?? hostExecution.requiresManagedSystemExecution(installation)
  if (!system) return null
  if (process.platform !== 'linux' || !Number.isSafeInteger(waitMs) || waitMs < 1 || waitMs > 15000) throw unavailable()
  const bound = entry ?? applySystemUserBinding(ownSystemEntry()), deadline = Date.now() + waitMs
  const connectCore = open ?? (options => connectExecutionControl('/run/crabot-execution-control', native.inspectPeerCredentials,
    { ...limits, ...options }))
  for (;;) {
    let client
    try {
      client = await connectCore({ requestMs: Math.min(1000, Math.max(1, deadline - Date.now())) })
      const status = await client.call({ method: 'get_status' })
      if (!status || status.owner?.instance_id !== instance(bound) || !/^[a-f0-9]{64}$/.test(status.owner.runtime_id)
        || !['not_ready','ready','unknown'].includes(status.state)) throw unavailable()
      // This proves managed birth only. Work readiness remains a separate MM/tool admission gate.
      return Object.freeze({ ...status })
    } catch (error) {
      if (error.code !== 'SERVICE_UNAVAILABLE' || Date.now() >= deadline) throw unavailable()
    } finally { client?.close() }
    await new Promise(resolve => setTimeout(resolve, 50))
  }
}

/** Read back the original Core's own protection facts using the existing bounded query. */
async function readManagedSystemExecutionStatus(root, original, { entry, open } = {}) {
  // Reserve time before opening a socket so status bursts leave Root capacity for work I/O.
  await waitForReadinessSlot()
  cliLocation.assertSelectedCli(root)
  const bound = entry ?? applySystemUserBinding(ownSystemEntry())
  let client
  try {
    client = await (open ?? (() => connectExecutionControl('/run/crabot-execution-control', native.inspectPeerCredentials,
      { ...limits, requestMs: 2000 })))()
    const status = await client.call({ method: 'get_status' })
    if (original?.owner?.instance_id !== instance(bound) || !/^[a-f0-9]{64}$/.test(original?.owner?.runtime_id)
      || status?.owner?.instance_id !== original.owner.instance_id || status.owner.runtime_id !== original.owner.runtime_id) throw unavailable()
    return status
  } catch { throw unavailable() }
  finally { client?.close() }
}

/** Business readiness is fresh and bound to this exact Core run, independently of its birth proof. */
export async function assertManagedSystemExecutionReady(root, original, options) {
  const status = await readManagedSystemExecutionStatus(root, original, options)
  if (status.state !== 'ready' || !Array.isArray(status.reason_codes) || status.reason_codes.length !== 0) throw unavailable()
}

/** The trusted Core already has its original startup owner. The employee frame contains no owner or business input. */
export async function requestManagedSystemExecutionTurn(root, original, params, current, { entry, open } = {}) {
  if (!isSystemExecutionTurnParams(params)) throw unavailable('INVALID_REQUEST')
  const verifyCore = () => {
    current()
    if (cliLocation.assertSelectedCli(root)?.scope !== 'system') throw unavailable()
  }
  let client
  try {
    verifyCore()
    const bound = entry ?? applySystemUserBinding(ownSystemEntry())
    const expected = original?.owner
    if (!expected || Object.keys(expected).sort().join(',') !== 'instance_id,runtime_id'
      || expected.instance_id !== instance(bound) || typeof expected.runtime_id !== 'string' || !/^[a-f0-9]{64}$/.test(expected.runtime_id)) throw unavailable()
    const { instance_id, runtime_id } = expected
    const connectCore = open ?? (options => connectExecutionControl('/run/crabot-execution-control', native.inspectPeerCredentials,
      { ...limits, ...options }))
    client = await connectCore({ requestMs: 1000 })
    verifyCore()
    let result
    try { result = await client.call({ method: 'system_execution_turn', turn: params }) }
    catch (error) {
      verifyCore()
      if (params.action === 'request' && error instanceof ExecutionControlError && error.code === 'CAPACITY_WAIT') {
        return { state: 'waiting', turn_id: params.turn_id, retry_after_ms: 1000 }
      }
      throw error
    }
    verifyCore()
    if (!result || Object.keys(result).sort().join(',') !== 'owner,turn' || !result.owner
      || Object.keys(result.owner).sort().join(',') !== 'instance_id,runtime_id'
      || result.owner.instance_id !== instance_id || result.owner.runtime_id !== runtime_id
      || !isSystemExecutionTurnResult(result.turn, params)) throw unavailable()
    return result.turn
  } catch (error) {
    throw unavailable(error instanceof ExecutionControlError && error.code === 'NOT_READY' ? 'NOT_READY' : undefined)
  } finally { client?.close() }
}

export async function observeManagedSystemExecutionProtection(root, original, options) {
  let coreVersion = null
  try { coreVersion = cliLocation.readCoreVersion(root) } catch { /* Version details are unavailable. */ }
  const snapshot = (state, reason_codes) => ({
    deployment_mode: 'system', state, reason_codes, core_version: coreVersion, observed_at: new Date().toISOString(),
  })
  try {
    const status = await readManagedSystemExecutionStatus(root, original, options)
    const diagnostic = snapshot(status.state, status.reason_codes)
    if (isExecutionProtectionStatus(diagnostic) && diagnostic.deployment_mode === 'system') return diagnostic
  } catch { /* Treat any failed observation as unknown. */ }
  return snapshot('unknown', [])
}

/** Fixed request channel only. It never accepts a program, environment or host path. */
export async function requestSystemExecution(entry, request, { open = connect } = {}) {
  let client
  const uid = Number.isSafeInteger(entry.uid) && entry.uid > 0 ? 'UID ' + entry.uid : '本人UID'
  const rootDiagnostic = '管理员可查看 /var/lib/crabot-execution/core-diagnostics.json 中 ' + uid + ' 的最近失败阶段及修复步骤，并核对 startup_id 和时间；没有对应记录时结合执行控制服务日志排查。'
  try {
    client = await open()
    const result = await client.call({ ...request, uid: entry.uid })
    if (result.instance_id !== instance(entry)) throw systemError('执行保护实例绑定已变化，未操作替换实例。', 'CRABOT_SYSTEM_INSTANCE_CHANGED')
    return result
  } catch (error) {
    if (typeof error?.code === 'string' && error.code.startsWith('CRABOT_')) throw error
    if (error?.code === 'OUTCOME_UNKNOWN') {
      if (request.method === 'recover_instance') throw systemError('原实例退出或结算结果尚未确认，原账与退出材料保留，未重放业务。仅凭命令超时或旧容器已消失，不能判断额度是否已归还。'
        + '请管理员运行 sudo crabot system status，核对 /var/lib/crabot-execution/pool-prior-boot-instances/u' + entry.uid
        + '.json（资源位池）或 /var/lib/crabot-execution/prior-boot-instances/u' + entry.uid
        + '.json（旧永久布局）中的原意图与退出材料，并查看 journalctl -u crabot-execution.service -n 80 --no-pager。没有对应材料时保持未知，不重建空账本。'
        + '修复后重试同一 sudo crabot system user recover <user>，由服务核对原结果。仅在重试成功并报告“执行设施已准备”后，才可手动启动该实例。', 'CRABOT_SYSTEM_SERVICE_UNSETTLED')
      if (request.method === 'prepare_instance') throw systemError('本实例执行设施准备结果尚未确认，注册、数据和已记账额度保留，未自动重发准备或启动业务。请管理员先运行 sudo crabot system status，并查看 journalctl -u crabot-execution.service -n 80 --no-pager 核对原开通阶段；修复后重试原 user add 命令只核验原意图，未知副作用未收口时不能另起一份准备。', 'CRABOT_SYSTEM_SERVICE_UNSETTLED')
      const log = JSON.stringify(path.join(entry.data_dir, 'system-control/system-startup.log')).replace(/[\u007f-\u009f]/g, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'))
      const diagnostic = request.method === 'start_core' ? '若已进入实例启动准备，本人诊断文件为 ' + log + '。' : ''
      throw systemError('原执行保护操作结果尚未确认，不证明工作已停止或未执行；请先运行 crabot status，不要重复启动或升级。' + diagnostic + rootDiagnostic + '请管理员核验原运行代及未收口工作；状态查询本身不构成退出证明，不自动重放业务。', 'CRABOT_SYSTEM_SERVICE_UNSETTLED')
    }
    if (error?.code === 'STALE_INSTANCE' || error?.code === 'UNAUTHORIZED') throw systemError('执行保护身份或运行代已失效，未操作替换实例。请管理员核对本人注册绑定和原运行代，确认后重新查询状态；不要通过放宽目录权限或切换他人身份重试。', 'CRABOT_SYSTEM_INSTANCE_CHANGED')
    const failure = unavailable(error?.code)
    if (['start_core', 'stop_core'].includes(request.method)) failure.message += rootDiagnostic
    throw failure
  } finally { client?.close() }
}

/** Administrator registration must not be reported complete before the fixed Root preparation receipt. */
export async function prepareSystemExecutionInstance(entry, options) {
  const result = await requestSystemExecution(entry, { method: 'prepare_instance' }, options)
  if (!result || Object.keys(result).sort().join(',') !== 'instance_id,prepared,uid'
    || result.uid !== entry.uid || result.prepared !== true) throw systemError('未取得本实例执行设施准备完成的可信回执；注册和数据保留，请管理员核验原开通状态后再重试，未启动业务。', 'CRABOT_SYSTEM_SERVICE_UNSETTLED')
  return result
}

/** Explicit administrator settlement; preparation alone never receives old-object cleanup authority. */
export async function recoverSystemExecutionInstance(entry, options) {
  const result = await requestSystemExecution(entry, { method: 'recover_instance' }, options)
  if (!result || Object.keys(result).sort().join(',') !== 'instance_id,prepared,settled,uid'
    || result.uid !== entry.uid || result.settled !== true || typeof result.prepared !== 'boolean') {
    throw systemError('未取得原实例结算的可信完成证明；请管理员检查原账和退出材料后重试同一 user recover，未自动重发或启动业务。', 'CRABOT_SYSTEM_SERVICE_UNSETTLED')
  }
  if (!result.prepared) {
    const user = typeof entry.user === 'string' ? "'" + entry.user.replaceAll("'", "'\\''") + "'" : '<user>'
    throw systemError('旧额度已归还，执行设施待复验；结算证明及本人数据保留，未启动业务。请运行 sudo crabot system status 并查看执行控制服务日志，按本人失败原因修复后执行 sudo crabot system user add ' + user + '。', 'CRABOT_SYSTEM_FACILITIES_PENDING')
  }
  return result
}

export function reconcileManagedCoreState(current, service, uid, inspect = native.inspectProcess) {
  const generation = service.startup_id ? 'execution:' + service.startup_id : null
  if (service.uid !== uid) throw systemError('执行保护实例身份不一致。', 'CRABOT_SYSTEM_INSTANCE_CHANGED')
  if (service.phase === 'idle') {
    if (current.state !== 'stopped') throw systemError('执行保护与原实例记录不一致，未操作替换进程。', 'CRABOT_SYSTEM_INSTANCE_CHANGED')
    if (!service.work_settled) throw systemError('本人旧沙盒工作尚未收口，请运行 crabot stop；确认停止后再启动或升级。', 'CRABOT_SYSTEM_WORK_UNSETTLED')
    return { state: 'stopped', generation: null }
  }
  if (service.phase === 'stopping') throw systemError('本人原执行保护操作仍在停止，请先检查状态与诊断。', 'CRABOT_SYSTEM_SERVICE_UNSETTLED')
  if (service.phase === 'starting') return { state: 'starting', generation }
  const controller = service.controller
  if (service.phase !== 'running' || !controller || controller.owner !== String(uid) || !same(controller, inspect(controller.pid))
    || current.state !== 'stopped' && !same(controller, current.record.controller)) {
    throw systemError('原受管controller身份无法核验，未操作替换进程。请管理员运行 sudo crabot system status 核对原运行代；如为重启前未结算实例，运行 sudo crabot system user recover <user> 后重试。', 'CRABOT_SYSTEM_INSTANCE_CHANGED')
  }
  return { state: current.state === 'stopped' ? 'starting' : current.state, generation }
}

/** Adapter for the existing lifecycle lock/health flow. crabot.service is a fixed compatibility token only. */
export async function invokeManagedCore(entry, args, previous, { request = requestSystemExecution } = {}) {
  if (!Array.isArray(args) || args.length !== 2 || args[1] !== 'crabot.service' || !['start','stop'].includes(args[0])) throw unavailable()
  if (args[0] === 'start') return request(entry, { method: 'start_core' })
  const current = await request(entry, { method: 'get_core' })
  if (current.phase === 'idle') {
    if (current.work_settled) return
    throw systemError('本人旧沙盒工作尚未收口，请运行 crabot stop。', 'CRABOT_SYSTEM_WORK_UNSETTLED')
  }
  if (!current.startup_id || previous?.generation !== 'execution:' + current.startup_id) {
    throw systemError('停止预览后受管实例已替换，未停止新代际。', 'CRABOT_SYSTEM_INSTANCE_CHANGED')
  }
  return request(entry, { method: 'stop_core', startup_id: current.startup_id })
}

/** Controller readback only; system registration and maintenance checks stay in this adapter. */
export async function assertManagedSystemController(entry, { open = connect, waitMs = 15000 } = {}) {
  try { return await assertManagedController(entry, { open, waitMs }) }
  catch { throw unavailable() }
}

export function createManagedSystemStartupReleaseCheck(root, entry, original) {
  return createManagedStartupReleaseCheck(root, { scope: 'system', original,
    checkController: () => assertManagedSystemController(entry),
    assertAllowed: controller => assertSystemServiceStartAllowed(entry, { root, managedController: controller }),
  })
}

/** Root checks only the actual inherited private FD3, not a client-provided permit path/body. */
export async function assertExecutionStartupAvailable(peer, uid, method, { registry = new SystemRegistry(), inspect = native.inspectProcess,
  root = fileURLToPath(new URL('../../', import.meta.url)) } = {}) {
  if (process.platform !== 'linux' || process.getuid?.() !== 0 || !['start_core','stop_core','prepare_instance','recover_instance'].includes(method)
    || ['prepare_instance','recover_instance'].includes(method) && peer?.owner !== '0' || !same(peer, inspect(peer.pid))) throw unavailable()
  const entry = registry.read().find(a => a.uid === uid)
  if (!entry) throw unavailable()
  registry.verifyAccount(entry)
  try { assertSystemControlAvailable(entry);return } catch (error) { if (error.code !== 'CRABOT_SYSTEM_BUSY') throw error }
  if (method === 'recover_instance') throw unavailable()
  if (method === 'prepare_instance') {
    const check = () => {
      const { current, plan, progress } = readSystemConversionStage(registry, root, 'target_provision_dispatched', uid)
      const row = progress.results.find(value => value.uid === uid)
      const planned = plan.instances.find(item => item.entry.uid === uid)?.entry
      if (!entry.enabled || !planned || Object.keys(planned).some(key => planned[key] !== entry[key])
        || progress.target_platform !== 'ready' || row?.migrated !== true || row.registered !== true || row.configured !== true
        || row.provision_dispatched !== true || row.provisioned === true) throw unavailable()
      return current
    }
    const original = check()
    if (peer.executable !== path.join(root, '.product-runtime/node/bin/node') || !await coordinatorOwnsPid(original, peer.pid)
      || !same(peer, inspect(peer.pid))) throw unavailable()
    const current = check()
    if (current.id !== original.id || current.recovery_id !== original.recovery_id) throw unavailable()
    return
  }
  const parent = '/etc/crabot/system/permits', source = '/proc/' + peer.pid + '/fd/3'
  verifyRootDirectory(parent)
  if ((fs.lstatSync(parent).mode & 0o777) !== 0o700) throw unavailable()
  const target = fs.readlinkSync(source), name = path.basename(target)
  if (path.dirname(target) !== parent || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}\.json$/.test(name)) throw unavailable()
  let inherited, original
  try {
    inherited = fs.openSync(source, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK)
    original = fs.openSync(target, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
    const a = fs.fstatSync(inherited), b = fs.fstatSync(original)
    if (a.dev !== b.dev || a.ino !== b.ino || !a.isFile() || a.uid !== 0 || (a.mode & 0o777) !== 0o600 || a.nlink !== 1 || a.size > 65536) throw unavailable()
    const permit = readSystemUserPermit(inherited)
    if (permit.id + '.json' !== name || JSON.stringify(permit.entry) !== JSON.stringify(entry)
      || !['start','stop','restart'].includes(permit.action)
      || method === 'start_core' && !['start','restart'].includes(permit.action)
      || method === 'stop_core' && !['stop','restart'].includes(permit.action) || !same(peer, inspect(peer.pid))) throw unavailable()
    assertSystemControlAvailable(entry, { permit })
    const file = '/etc/crabot/system/maintenance.json', stat = fs.lstatSync(file)
    if (!stat.isFile() || stat.isSymbolicLink() || stat.uid !== 0 || stat.mode & 0o022 || stat.size > 65536) throw unavailable()
    const maintenanceBytes = fs.readFileSync(file, 'utf8'), maintenance = JSON.parse(maintenanceBytes)
    if (maintenance.id !== permit.operation_id || maintenance.current_uid !== uid || maintenance.phase !== 'running'
      || maintenance.boot_id !== readSystemBootId()) throw unavailable()
    if (method === 'start_core' && !systemMaintenanceAllowsStart(maintenance, { entry,
      coreId: cliLocation.assertSelectedCli(root)?.id, bootId: readSystemBootId() })) throw unavailable()
    if (!await coordinatorIsRunning(maintenance) || !same(peer, inspect(peer.pid)) || fs.readFileSync(file, 'utf8') !== maintenanceBytes) throw unavailable()
  } finally { if (inherited !== undefined) fs.closeSync(inherited);if (original !== undefined) fs.closeSync(original) }
}
