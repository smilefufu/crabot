// Personal Linux clients only request lifecycle operations. Root owns creation, limits and settlement.
import fs from 'node:fs'
import { join } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import cliLocation from './cli-location.cjs'
import ubuntu from './ubuntu-app-binding.cjs'
import hostExecution from './system-host-execution.cjs'
import management from './desktop-management.cjs'
import { verifyRootOwnedPath } from './root-protected-path.mjs'
import { readInstalledCoreRelease } from './core-release.mjs'
import { inspectInstance, identity } from './instance-runtime.mjs'
import { probeHealthStatus } from './mm-probe.mjs'
import { acquireCliLock, hasInheritedCliLock, releaseCliLock } from './cli-lock.mjs'

const payload = '/opt/crabot-user-sandbox'
const changed = () => Object.assign(new Error('原个人实例或安装身份已变化。请从原安装执行 crabot status，核实当前实例。'), { code: 'CRABOT_INSTANCE_CHANGED' })
const unavailable = () => Object.assign(new Error('未能核实个人启动服务的结果。请运行 crabot status，检查数据目录下的 user-sandbox/startup.log 和 crabot-execution.service，确认原实例状态再重试。'), { code: 'CRABOT_EXECUTION_UNAVAILABLE' })

// An absent base retains the existing management-only path. A partial or lost installation
// must never turn a previously managed controller into a direct signal target.
export async function installedLinuxUserLifecycle(root, dataDir) {
  if (process.platform !== 'linux') return null
  const selected = cliLocation.assertSelectedCli(root)
  if (!['user', 'desktop'].includes(selected?.scope) && !ubuntu.ubuntuAppForCore(root)) return null
  try { fs.lstatSync(payload) } catch (error) {
    if (error.code !== 'ENOENT' || inspectInstance(dataDir).record?.install_root.startsWith(payload + '/')) throw unavailable()
    return null
  }
  return linuxUserLifecycle(root, dataDir)
}

async function selectedId(root, dataDir) {
  const selection = cliLocation.assertSelectedCli(root)
  if (hostExecution.requiresManagedSystemExecution(selection) || management.requireExistingDataRoot(dataDir) !== dataDir) throw changed()
  if (selection?.scope === 'user' && selection.root !== payload) {
    const { readStandaloneCliBinding } = await import('./standalone-cli-install.mjs')
    if ((await readStandaloneCliBinding(dataDir, selection.root))?.data_dir === dataDir) return selection.id
  } else if (selection?.scope === 'desktop' && selection.dataDir === dataDir) {
    return selection.id
  } else if (!selection && ubuntu.ubuntuAppForCore(root) && ubuntu.requireUbuntuAppBinding({ coreRoot: root }).data_dir === dataDir) {
    return (await readInstalledCoreRelease(root)).inventory_sha256
  }
  throw changed()
}

async function webReady(dataDir, record) {
  if (!record.web_port || !['healthy', 'degraded'].includes(await probeHealthStatus(record.mm_port, undefined, { dataDir, expectedServer: record.mm }))) return false
  const host = management.readDesktopManagement(dataDir)?.admin_listen_host === '::1' ? '[::1]' : '127.0.0.1'
  try {
    const result = await fetch('http://' + host + ':' + record.web_port + '/api/auth/me', { signal: AbortSignal.timeout(1500), redirect: 'error' })
    return result.status === 401 && (await result.json()).error === 'Unauthorized'
  } catch { return false }
}

export async function linuxUserLifecycle(root, dataDir) {
  const uid = process.getuid?.(), id = await selectedId(root, dataDir)
  const protectedRoot = join(payload, 'releases', id)
  const instance = createHash('sha256').update(uid + '\0' + dataDir).digest('hex')
  async function verify() {
    if (process.platform !== 'linux' || !Number.isSafeInteger(uid) || uid <= 0 || uid !== process.getuid() || uid !== process.geteuid()
      || (process.env.CRABOT_PORT_OFFSET || '0') !== '0' || await selectedId(root, dataDir) !== id) throw changed()
    try {
      verifyRootOwnedPath(protectedRoot, true)
      for (const file of ['cli-installation.json', 'current-core', 'releases/' + id + '/core-release.json']) verifyRootOwnedPath(join(payload, file), false)
    } catch (error) {
      if (error.code === 'ENOENT') {
        error.message = '缺少配套的个人沙盒安装文件。请保留原安装和工作区，联系管理员用同版本完整安装包核对并修复。修复后从原安装运行 crabot status 重新核验。\n' + error.message
      }
      throw error
    }
    const installed = cliLocation.assertSelectedCli(protectedRoot)
    if (installed?.scope !== 'user' || installed.root !== payload || installed.coreRoot !== protectedRoot || installed.id !== id) throw changed()
  }
  await verify()

  async function request(method, startupId) {
    await verify()
    const { connectExecutionStartup } = await import('../../crabot-core/dist/execution-startup-client.js')
    let client, result
    try {
      client = await connectExecutionStartup('/run/crabot-execution-startup', identity.inspectPeerCredentials,
        { inFlight: 1, frameBytes: 8192, pendingBytes: 16392, requestMs: 120_000 })
      result = await client.call({ method, uid, ...(startupId ? { startup_id: startupId } : {}) })
    } catch (error) {
      if (error.code === 'STALE_INSTANCE') throw changed()
      if (error.code === 'CAPACITY_WAIT') throw new Error('个人实例可用额度不足。请先释放资源，再从原安装重试。')
      throw unavailable()
    } finally { client?.close() }
    if (result.uid !== uid || result.instance_id !== instance) throw changed()
    await verify()
    return result
  }

  function observe(service) {
    const local = inspectInstance(dataDir)
    if (service.phase === 'idle') {
      if (local.state !== 'stopped') throw changed()
      return { state: 'stopped', startupId: null, settled: service.work_settled }
    }
    const controller = service.controller
    if (service.phase !== 'running' || !controller) throw unavailable()
    const original = identity.inspectProcess(controller.pid)
    if (controller.owner !== String(uid) || !identity.sameProcess(controller, original) || original.parent !== 1) throw changed()
    if (local.state === 'stopped') return { state: 'starting', startupId: service.startup_id }
    const record = local.record
    if (record?.instance_id !== instance || record.data_dir !== dataDir || record.install_root !== protectedRoot
      || record.control_transport !== 'pipe' || record.mm_port !== 19000 || !identity.sameProcess(controller, record.controller)) throw changed()
    if (record.mm) {
      const mm = identity.inspectProcess(record.mm.pid)
      if (!identity.sameProcess(record.mm, mm) || mm.parent !== controller.pid || mm.owner !== controller.owner) throw changed()
    }
    return { state: local.state, record, startupId: service.startup_id }
  }

  const current = async () => observe(await request('get_core'))

  async function start({ signal } = {}) {
    if ((await current()).state !== 'stopped') throw changed()
    signal?.throwIfAborted()
    const started = await request('start_core')
    const deadline = Date.now() + 30_000
    do {
      if (signal?.aborted) {
        await stop(started.startup_id)
        signal.throwIfAborted()
      }
      const observed = observe(started)
      if (observed.state === 'running' && await webReady(dataDir, observed.record)) {
        const latest = await current()
        if (latest.state !== 'running' || latest.startupId !== started.startup_id || latest.record.generation !== observed.record.generation
          || !identity.sameProcess(observed.record.mm, latest.record.mm)) throw changed()
        return latest
      }
      await sleep(250)
    } while (Date.now() < deadline)
    throw new Error('个人实例启动后 30 秒内未核实管理后台。请执行 crabot status，查看 user-sandbox/startup.log 和 logs/admin-web.log。')
  }

  async function stop(expected) {
    const before = await current()
    if (expected !== undefined && before.startupId !== expected) throw changed()
    if (before.state === 'stopped' && before.settled) return
    // An idle controller can still own outstanding work. A fresh ID cannot stop a concurrent new startup.
    const stopped = observe(await request('stop_core', before.startupId ?? randomUUID()))
    if (stopped.state !== 'stopped' || !stopped.settled) throw unavailable()
  }

  async function lock(command) {
    await verify()
    const directory = management.ensurePrivateDataRoot(join(dataDir, 'user-sandbox'))
    if (hasInheritedCliLock(directory)) return
    return acquireCliLock(directory, command)
  }

  // The terminal owns only this startup ID. No control requests while waiting for a signal.
  async function foreground(operation, ready) {
    const abort = new AbortController()
    const interrupt = () => abort.abort()
    process.on('SIGINT', interrupt).on('SIGTERM', interrupt)
    try {
      const started = await start({ signal: abort.signal })
      releaseCliLock(operation)
      operation = undefined
      await ready(started.record)
      while (!abort.signal.aborted) {
        const local = inspectInstance(dataDir)
        if (local.state !== 'running' || local.record.generation !== started.record.generation
          || !identity.sameProcess(started.record.controller, local.record.controller)) return
        await sleep(250)
      }
      const guard = await lock('foreground-stop')
      try { await stop(started.startupId) } finally { releaseCliLock(guard) }
    } catch (error) {
      if (error !== abort.signal.reason) throw error
    } finally {
      releaseCliLock(operation)
      process.off('SIGINT', interrupt).off('SIGTERM', interrupt)
    }
  }

  return { current, start, stop, lock, foreground, protectedRoot }
}
