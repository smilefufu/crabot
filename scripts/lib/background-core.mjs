import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, openSync, closeSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import product from './product-runtime.cjs'
import { isDevelopmentTree } from './development-environment.mjs'
import { createInstanceRuntime, inspectInstance, identity } from './instance-runtime.mjs'
import { probeHealthStatus, probeMmModules } from './mm-probe.mjs'
import { stopInstance } from './instance-controller.mjs'
import { cliLockToken, hasInheritedCliLock } from './cli-lock.mjs'

// Caller owns the lifecycle lock and has completed initialization/migrations.
// The detached controller outlives this caller, including an Electron crash.
export async function launchBackgroundCore({ root, dataDir, env, mmPort, webPort, log = () => {} }) {
  if (!cliLockToken(resolve(dataDir, 'cli.lock')) && !hasInheritedCliLock(dataDir)) {
    throw Object.assign(new Error('Background start requires the held lifecycle lock'), { code: 'CRABOT_START_REQUIRES_LOCK' })
  }
  root = realpathSync(root); dataDir = realpathSync(dataDir)
  const current = inspectInstance(dataDir)
  if (current.state !== 'stopped') throw new Error('Crabot is already running; attach or stop it first')
  const runtime = isDevelopmentTree(root, env) ? null : product.loadProductRuntime(root, { required: env.CRABOT_PRODUCT_REQUIRED === '1' })
  if (process.versions.electron && !runtime) throw new Error('Desktop requires the standalone product Node runtime')
  const node = runtime?.executables.node ?? process.execPath
  const logs = join(dataDir, 'logs'); mkdirSync(logs, { recursive: true })
  const bootLog = join(logs, 'supervisor.boot.log')
  const fd = openSync(bootLog, 'a')
  let child, controller, record
  try {
    let listening
    try {
      child = spawn(node, [join(root, 'scripts', 'supervisor.mjs')], {
        detached: true, windowsHide: true, stdio: ['ignore', fd, fd, 'ipc'], env: {
          ...env, CRABOT_SUPERVISOR_DATA_DIR: dataDir,
          CRABOT_SUPERVISOR_MM_ENTRY: join(root, 'crabot-core', 'dist', 'main.js'),
        },
      })
      listening = once(child, 'message', { signal: AbortSignal.timeout(10_000) })
      void listening.catch(() => {}) // Spawn failure also closes this early listener.
      await once(child, 'spawn')
    } finally { closeSync(fd) }
    controller = identity.inspectProcess(child.pid)
    record = createInstanceRuntime({ root, dataDir, controllerPid: child.pid, mmPort, webPort })
    const [ready] = await listening
    if (ready?.type !== 'crabot-supervisor-awaiting' || Object.keys(ready).length !== 1) throw new Error('Supervisor startup channel is not ready')
    const accepted = once(child, 'message', { signal: AbortSignal.timeout(10_000) })
    const [[frame]] = await Promise.all([accepted, new Promise((resolve, reject) => {
      child.send({ type: 'crabot-supervisor-start', generation: record.generation }, error => error ? reject(error) : resolve())
    })])
    if (frame?.type !== 'crabot-supervisor-claimed' || frame.generation !== record.generation || Object.keys(frame).length !== 2) throw new Error('Supervisor did not claim its registered generation')
  } finally { if (child?.connected) child.disconnect(); child?.unref() }
  const probeHost = env?.CRABOT_ADMIN_WEB_HOST === '::1' ? '[::1]' : env?.CRABOT_ADMIN_WEB_HOST === 'localhost' ? 'localhost' : '127.0.0.1'
  log('Starting in background; waiting for MM and Admin (up to 30s)...')
  const deadline = Date.now() + 30_000
  while (Date.now() < deadline) {
    if (!identity.sameProcess(controller, identity.inspectProcess(child.pid))) {
      throw Object.assign(new Error(`Background controller exited; diagnostics: ${bootLog}`), { code: 'CRABOT_START_FAILED' })
    }
    const state = inspectInstance(dataDir)
    if (state.record?.generation === record.generation && state.record.controller.pid === child.pid && state.record.mm && ['healthy', 'degraded'].includes(await probeHealthStatus(mmPort, undefined, { dataDir }))) {
      try {
        // This existing unauthenticated API response proves the management Web
        // handler is ready, even before Vite/static UI or a model is configured.
        const response = await fetch(`http://${probeHost}:${webPort}/api/auth/me`, { signal: AbortSignal.timeout(1500) })
        if (response.status === 401 && (await response.json()).error === 'Unauthorized') return { record: state.record, ready: true }
      } catch { /* health is a separate observation, never process-ownership proof */ }
      const modules = await probeMmModules(mmPort, undefined, { dataDir })
      const admin = modules?.find(m => (m.module_id ?? m.id) === 'admin-web')
      if (admin && (admin.status === 'error' || admin.status === 'schema_mismatch')) {
        if (inspectInstance(dataDir).record?.generation === record.generation) {
          await stopInstance(dataDir, { log }).catch(error => log(`[controller] cleanup after admin failure failed: ${error?.message ?? error}\n`))
        }
        throw Object.assign(new Error(`Admin module failed to start (status=${admin.status}); diagnostics: ${join(logs, 'admin-web.log')}`), { code: 'CRABOT_START_FAILED' })
      }
    }
    await new Promise(resolve => setTimeout(resolve, 250))
  }
  throw Object.assign(new Error(`Startup health is not ready after 30s; controller ${child.pid} remains discoverable. Diagnostics: ${bootLog}`), { code: 'CRABOT_START_TIMEOUT' })
}
