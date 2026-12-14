#!/usr/bin/env node

import './_preflight.mjs'

import { existsSync } from 'node:fs'
import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { homedir } from 'node:os'
import { hasInstance, readInstance, resolveCliDataDir } from './lib/instance.mjs'
import { probeMmModules } from './lib/mm-probe.mjs'
import { inspectInstance } from './lib/instance-runtime.mjs'
import { describeInstalledUserSandbox } from './lib/user-sandbox-readback.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(__dirname, '..')
const HOME_DIR = resolve(homedir(), '.crabot')
// OFFSET 和 DATA_DIR 都走 resolveCliDataDir 入口，保证 status 显示与 start/stop 一致
const DATA_DIR = resolveCliDataDir({ homeDir: HOME_DIR })
const OFFSET = parseInt(process.env.CRABOT_PORT_OFFSET || '0', 10)
const ARGS = process.argv.slice(2)
const JSON_OUT = ARGS.includes('--json')

const c = {
  green: (s) => `\x1b[32m${s}\x1b[0m`,
  red:   (s) => `\x1b[31m${s}\x1b[0m`,
  bold:  (s) => `\x1b[1m${s}\x1b[0m`,
  dim:   (s) => `\x1b[2m${s}\x1b[0m`,
}

const inst = hasInstance(HOME_DIR) ? readInstance(HOME_DIR) : {
  mode: 'unknown', port_offset: OFFSET, data_dir: DATA_DIR, crabot_home: ROOT,
}

const ENDPOINTS = {
  admin_ui:  { url: `http://localhost:${Number(process.env.CRABOT_ADMIN_WEB_PORT || 3000 + OFFSET)}`,  label: 'Admin UI' },
  mm:        { url: `http://localhost:${19000 + OFFSET}`, label: 'Module Manager' },
  admin_rpc: { url: `http://localhost:${19001 + OFFSET}`, label: 'Admin RPC' },
}

// 受管实例以真实运行身份判定；模块 RPC 可达性单独报告，不能把暂时不可达当成停机。
let modules = null, running = false, privateControl = false, liveGeneration, observedState
try {
  const personal = process.platform === 'linux' && existsSync(resolve(ROOT, 'core-release.json'))
    ? await (await import('./lib/linux-user-lifecycle.mjs')).installedLinuxUserLifecycle(ROOT, DATA_DIR) : null
  const observe = () => personal ? personal.current() : inspectInstance(DATA_DIR)
  const instance = await observe()
  observedState = instance.state
  if (instance.state === 'legacy') {
    // Read-only compatibility; this is not an ownership proof and cannot authorize takeover/stop.
    modules = await probeMmModules(19000 + OFFSET)
    running = modules !== null
  } else if (instance.state === 'running' && instance.record.mm) {
    privateControl = instance.record.control_transport === 'pipe'
    ENDPOINTS.mm.url = privateControl ? null : `http://localhost:${instance.record.mm_port}`
    if (privateControl) { ENDPOINTS.mm.transport = 'pipe'; ENDPOINTS.admin_rpc.url = null; ENDPOINTS.admin_rpc.transport = 'ipc' }
    const snapshot = await probeMmModules(instance.record.mm_port, undefined, { dataDir: DATA_DIR, expectedServer: personal ? instance.record.mm : undefined })
    const latest = await observe()
    if (latest.state === 'running' && latest.record.generation === instance.record.generation && latest.startupId === instance.startupId) {
      running = true; modules = snapshot; liveGeneration = latest.record.generation
      if (Number.isInteger(latest.record.web_port)) ENDPOINTS.admin_ui.url = `http://localhost:${latest.record.web_port}`
    }
  }
} catch (error) { console.error(`[crabot] Cannot verify instance identity: ${error.message}`) }
const adminModule = modules?.find((m) => (m.module_id ?? m.id) === 'admin-web')
const adminAlive = adminModule?.status === 'running'
if (!privateControl && typeof adminModule?.port === 'number') ENDPOINTS.admin_rpc.url = `http://localhost:${adminModule.port}`

const health = {
  mm: modules !== null,
  admin_ui: adminAlive,
  admin_rpc: adminAlive,
}

const logsStdout = resolve(DATA_DIR, 'logs/mm.stdout.log')
const logsStderr = resolve(DATA_DIR, 'logs/mm.stderr.log')
const hasLogs = existsSync(logsStdout) || existsSync(logsStderr)

if (JSON_OUT) {
  console.log(JSON.stringify({
    mode: inst.mode,
    port_offset: inst.port_offset ?? OFFSET,
    data_dir: DATA_DIR,
    crabot_home: inst.crabot_home ?? ROOT,
    instance_init: inst.applied_at ?? null,
    running,
    endpoints: Object.fromEntries(
      Object.entries(ENDPOINTS).map(([k, v]) => [k, { url: v.url, healthy: health[k], ...(v.transport ? { transport: v.transport } : {}) }])
    ),
    modules,
    logs: hasLogs ? { stdout: logsStdout, stderr: logsStderr } : null,
  }, null, 2))
  process.exit(0)
}

// 人类视图
const dot = (ok) => ok ? c.green('●') : c.red('●')
console.log()
console.log('  ' + c.bold('Crabot Instance'))
console.log('  ' + '─'.repeat(54))
console.log(`  Mode              ${inst.mode}`)
console.log(`  Port Offset       ${inst.port_offset ?? OFFSET}`)
console.log(`  DATA_DIR          ${DATA_DIR}`)
console.log(`  CRABOT_HOME       ${inst.crabot_home ?? ROOT}`)
if (inst.applied_at) console.log(`  Instance Init     ${inst.applied_at}`)
if (running) {
  const message = await describeInstalledUserSandbox(ROOT, DATA_DIR, liveGeneration)
  if (message) console.log('  ' + message)
}
console.log()
console.log('  ' + c.bold('Endpoints'))
console.log('  ' + '─'.repeat(54))
for (const [k, v] of Object.entries(ENDPOINTS)) {
  console.log(`  ${v.label.padEnd(17)} ${(v.url ?? v.transport).padEnd(25)} ${dot(health[k])}`)
}
console.log()
if (running && modules) {
  console.log('  ' + c.bold(`Modules (${modules.length})`))
  console.log('  ' + '─'.repeat(54))
  for (const m of modules) {
    const status = m.status || 'unknown'
    const pidStr = m.pid ? `pid ${m.pid}` : ''
    console.log(`  ${(m.id ?? m.module_id ?? '?').padEnd(17)} ${status.padEnd(10)} ${pidStr}`)
  }
} else if (running) {
  console.log('  ' + c.dim('Modules: instance is running; module status is temporarily unavailable'))
} else if (observedState === 'stopped') {
  console.log('  ' + c.dim('Modules: instance not running'))
} else if (observedState === 'starting') {
  console.log('  实例正在启动，沙盒状态暂时无法核验。请稍后运行 crabot status。')
} else {
  console.log('  无法核验实例是否在运行，也无法确认沙盒状态。请保留运行记录，从原安装重试 crabot status。')
}
console.log()
if (hasLogs) {
  console.log('  ' + c.bold('Logs'))
  console.log('  ' + '─'.repeat(54))
  if (existsSync(logsStdout)) console.log(`  MM stdout         ${logsStdout}`)
  if (existsSync(logsStderr)) console.log(`  MM stderr         ${logsStderr}`)
  console.log('  ' + c.dim('  Tail with: tail -f $LOG_PATH'))
  console.log()
}
