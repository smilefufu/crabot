// Common process control only: no TTY prompts, GUI state, passwords or business RPCs.
import { promises as fs } from 'node:fs'
import { join, isAbsolute, normalize } from 'node:path'
import { randomUUID } from 'node:crypto'
import { inspectInstance, clearInstanceRuntime, identity } from './instance-runtime.mjs'
import { SUPERVISOR_FORCE_TIMEOUT_MS } from './supervisor-shutdown.mjs'
import { processBirthAtLeast } from './owned-process-tree.cjs'
import { probeProcessStartIdentity, windowsStartIdentityFromFiletime } from './module-process-start.cjs'

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

async function isDepartedModuleRecord(record, owner, error) {
  if (error?.code !== 'CRABOT_PROCESS_IDENTITY') return false
  const startId = record.process_start_identity
  if (process.platform === 'linux' && typeof startId === 'string' && typeof identity.getSystemBootIdentity === 'function') {
    const match = /^linux:([^:]+):(\d+)$/.exec(startId)
    try {
      if (match && match[1].toLowerCase() !== identity.getSystemBootIdentity().trim().toLowerCase()) return true
    } catch { /* Fall through to lightweight birth probe. */ }
  }
  if (typeof identity.inspectProcessBirth === 'function') {
    try {
      const birth = identity.inspectProcessBirth(record.root_pid)
      if (!birth) return true
      if (birth.owner && birth.owner !== owner) return true
      if (process.platform === 'win32') return windowsStartIdentityFromFiletime(birth.started) !== startId
      if (process.platform === 'linux') {
        const parts = String(birth.started).trim().split(':')
        if (parts.length === 2) return `linux:${parts[0].trim()}:${parts[1]}` !== startId
      }
      return await probeProcessStartIdentity(record.root_pid) !== startId
    } catch { /* Fall through to boot identity fallback. */ }
  }
  if (typeof identity.getSystemBootIdentity === 'function' && typeof startId === 'string') {
    try {
      const boot = identity.getSystemBootIdentity()
      if (process.platform === 'win32' && /^win32:\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{7}Z$/.test(startId)) {
        return startId < windowsStartIdentityFromFiletime(boot)
      }
    } catch { /* Preserve failure when boot identity also cannot prove departure. */ }
  }
  return false
}

async function moduleProcesses(dataDir, owner) {
  const directory = join(dataDir, 'module-runtime-registry')
  let instanceId, files
  try {
    instanceId = (await fs.readFile(join(directory, 'instance-id'), 'utf8')).trim()
    files = await fs.readdir(join(directory, 'records'))
  } catch (error) { if (error.code === 'ENOENT') return []; throw error }
  const result = []
  for (const file of files.filter(file => file.endsWith('.json'))) {
    const record = JSON.parse(await fs.readFile(join(directory, 'records', file), 'utf8'))
    if (record.instance_id !== instanceId || !Number.isInteger(record.root_pid) || record.root_pid <= 0) continue
    let process
    try { process = identity.inspectProcess(record.root_pid) }
    catch (error) {
      if (await isDepartedModuleRecord(record, owner, error)) continue
      throw error
    }
    // Module runtime records additionally carry the MM's original start identity.
    // The caller validates this with the same producer before adopting a tree.
    if (process?.owner === owner) result.push({ record, process })
  }
  return result
}

// Read-only activity observation; retained files alone do not grant stop authority.
export async function hasRunningModuleProcesses(dataDir) {
  const owner = identity.inspectProcess(process.pid).owner
  for (const item of await moduleProcesses(dataDir, owner)) {
    if (await probeProcessStartIdentity(item.process.pid) === item.record.process_start_identity
      && identity.sameProcess(item.process, identity.inspectProcess(item.process.pid))) return true
  }
  return false
}

function allObservedProcesses(owner) {
  const processes = []
  for (const pid of identity.listProcessIds()) {
    try {
      const process = identity.inspectProcess(pid)
      if (process?.owner === owner) processes.push(process)
    } catch { /* unrelated inaccessible or already-exited process */ }
  }
  return processes
}

// Stop authority only needs the managed tree. Walking native child lists keeps
// the same parent/owner semantics as the former all-process scan without
// inspecting every OS process; an unreadable live parent falls back to the scan.
function observedProcesses(owner, roots) {
  try {
    const observed = new Map(), queue = [...roots]
    for (const root of queue) observed.set(root.pid, root)
    for (let index = 0; index < queue.length; index++) {
      const parent = queue[index]
      let children
      try { children = identity.listChildProcessIds(parent.pid) }
      catch (error) { if (alive(parent)) throw error; continue }
      if (!Array.isArray(children)) throw new Error('Child process list is unavailable')
      for (const pid of children) {
        if (observed.has(pid)) continue
        let process
        try { process = identity.inspectProcess(pid) } catch { continue }
        if (!process || process.owner !== owner) continue
        observed.set(pid, process); queue.push(process)
      }
    }
    return [...observed.values()]
  } catch { return allObservedProcesses(owner) }
}

function extendOwned(known, independent, processes) {
  const owned = new Map(known.map(item => [item.pid, item]))
  for (let changed = true; changed;) {
    changed = false
    for (const process of processes) {
      const parent = owned.get(process.parent)
      if (!independent.has(process.pid) && !owned.has(process.pid) && parent && alive(parent) && alive(process)) {
        let notOlderThanParent
        try { notOlderThanParent = processBirthAtLeast(process.started, parent.started) }
        catch { throw Object.assign(new Error('进程创建代际无法比较；未停止实例，保留运行记录。'), { code: 'CRABOT_STOP_UNKNOWN' }) }
        // Windows retains the creator PID after exit. Its reuse is not a new parent relationship.
        if (!notOlderThanParent) continue
        owned.set(process.pid, process); changed = true
      }
    }
  }
  return [...owned.values()]
}

async function collectOwned(record, dataDir) {
  const modules = [], admins = []
  for (const item of await moduleProcesses(dataDir, record.controller.owner)) {
    if (await probeProcessStartIdentity(item.process.pid) === item.record.process_start_identity
      && identity.sameProcess(item.process, identity.inspectProcess(item.process.pid))) {
      modules.push(item.process)
      if (item.record.module_id === 'admin-web' && item.process.parent === record.mm?.pid) admins.push(item.process)
    }
  }
  const roots = [record.controller, record.mm, ...modules].filter(Boolean)
  const processes = observedProcesses(record.controller.owner, roots)
  // The existing UI upgrader is an independent maintenance process. It and
  // its stop CLI must survive Core shutdown; arbitrary detached children do not
  // gain this exemption. Only the registered Admin's exact native entry does.
  const independent = new Set()
  const updater = normalize(join(record.install_root, 'scripts/ui-upgrade.mjs'))
  for (const process of processes) {
    const admin = admins.find(admin => process.parent === admin.pid && process.executable === admin.executable)
    if (!admin || !alive(admin) || !alive(process)) continue
    let args
    try { args = identity.inspectProcessArguments(process.pid) }
    catch (error) {
      if (alive(process)) throw Object.assign(new Error('Admin 子进程入口暂时无法核验；未停止实例。'), { code: 'CRABOT_STOP_UNKNOWN' })
      continue
    }
    if (args.length === 2 && isAbsolute(args[1]) && normalize(args[1]) === updater && alive(process)) independent.add(process.pid)
  }
  return { owned: extendOwned(roots, independent, processes), independent, roots }
}

function processState(process) {
  try {
    const actual = identity.inspectProcess(process.pid)
    if (!actual || actual.started !== process.started) return 'gone'
    // exec replaces an image, not the process generation or its ability to write data.
    return actual.owner === process.owner ? 'alive' : 'unknown'
  }
  catch (error) {
    if (error.code === 'CRABOT_PROCESS_IDENTITY') {
      return identity.classifyUnreadableRecordedProcess(process, error, identity).status === 'gone' ? 'gone' : 'unknown'
    }
    throw error
  }
}
function alive(process) { return processState(process) === 'alive' }
const unsettled = process => processState(process) !== 'gone'

async function shutdownRpc(record) {
  if (!record.mm || processState(record.mm) === 'gone') return
  if (!alive(record.mm)) throw Object.assign(new Error('MM 身份暂时无法核验；未发送停机请求，保留运行记录。'), { code: 'CRABOT_STOP_UNKNOWN' })
  if (record.control_transport === 'pipe') {
    const { callRuntimeControl } = await import('./runtime-control.cjs')
    await callRuntimeControl(record.data_dir, { target: record.mm_port, source: 'instance-controller', method: 'shutdown',
      params: { expected_generation: record.generation } }, { expectedGeneration: record.generation, timeoutMs: 5000 })
    return
  }
  const response = await fetch(`http://127.0.0.1:${record.mm_port}/shutdown`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: randomUUID(), params: { expected_generation: record.generation } }),
    signal: AbortSignal.timeout(5000),
  })
  const result = await response.json()
  if (!response.ok || result.success !== true) throw new Error('MM 未接受当前代际的停机请求；保留运行记录。')
}

export async function stopInstance(dataDir, { timeoutMs = SUPERVISOR_FORCE_TIMEOUT_MS, pollMs = 100, log = () => {} } = {}) {
  if (timeoutMs < SUPERVISOR_FORCE_TIMEOUT_MS) throw new Error('Cannot shorten the MM graceful shutdown window')
  const current = inspectInstance(dataDir)
  if (current.state === 'legacy') throw Object.assign(new Error('旧实例缺少可验证的启动记录，请使用原版本停止或通过桌面接管流程升级。'), { code: 'CRABOT_LEGACY_INSTANCE' })
  if (current.state === 'starting') throw Object.assign(new Error('服务正在启动，进程登记尚未完成；请稍候重新检查后再停止。'), { code: 'CRABOT_INSTANCE_STARTING' })
  if (!current.record) { log('Stopped.'); return }
  const record = current.record
  const scope = await collectOwned(record, dataDir)
  let owned = scope.owned, shutdownFailed = false
  log(`Stopping generation ${record.generation}...`)
  if (process.platform === 'win32') {
    try { await shutdownRpc(record) }
    catch { shutdownFailed = true; log('Shutdown RPC unavailable; waiting for this generation before native termination.') }
  }
  else if (alive(record.controller)) process.kill(record.controller.pid, 'SIGTERM')
  else if (record.mm && alive(record.mm)) process.kill(record.mm.pid, 'SIGTERM')
  const deadline = Date.now() + timeoutMs
  let lastObservation = 0
  const refresh = () => { owned = extendOwned(owned, scope.independent, observedProcesses(record.controller.owner, scope.roots)); lastObservation = Date.now() }
  while (Date.now() < deadline && owned.some(unsettled)) {
    // A failed RPC leaves Core running; include tools it starts during the grace period.
    if (shutdownFailed && Date.now() - lastObservation >= 1000) refresh()
    await sleep(pollMs)
  }
  if (shutdownFailed) refresh()
  const remaining = owned.filter(alive)
  const signalFailures = []
  if (remaining.length) {
    log('Graceful shutdown window elapsed; terminating only confirmed processes.')
    // Each target is rechecked immediately before signalling; no name/port/global tree fallback.
    for (const target of remaining.reverse()) {
      if (!alive(target)) continue
      try { identity.terminateKnownProcess(target) }
      catch (error) {
        if (processState(target) !== 'gone') signalFailures.push({ target, message: error.message })
      }
    }
    const forceDeadline = Date.now() + 5000
    while (Date.now() < forceDeadline && owned.some(unsettled)) await sleep(pollMs)
  }
  const running = owned.filter(alive)
  if (running.length) {
    const reasons = running.map(item => {
      const failure = signalFailures.find(failure => failure.target.pid === item.pid)
      return `PID ${item.pid}${failure ? `：${failure.message}` : '：终止后仍未退出'}`
    })
    throw Object.assign(new Error(`停止进程失败（${reasons.join('; ')}）；运行记录已保留。`), { code: 'CRABOT_STOP_INCOMPLETE' })
  }
  const unknown = owned.filter(unsettled)
  if (unknown.length) {
    const reasons = unknown.map(item => {
      try { identity.inspectProcess(item.pid); return `PID ${item.pid}` }
      catch (error) { return `PID ${item.pid}：${error.message}` }
    })
    throw Object.assign(new Error(`系统无法查询进程退出状态（${reasons.join('; ')}）；运行记录已保留。`), { code: 'CRABOT_STOP_UNKNOWN' })
  }
  // Retained module files are recovery inputs, not evidence of a live process.
  // Leave them intact for the MM's existing recovery on the next start.
  clearInstanceRuntime(dataDir, record.generation)
  log('Stopped.')
}
