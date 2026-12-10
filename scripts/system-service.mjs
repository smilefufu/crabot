// systemd runs this as the employee UID. Preparation/migration failures keep 64;
// only proved early data checks use 90/91. Unknown migration is never replayed.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createStream } from 'rotating-file-stream'
import { ownSystemEntry, applySystemUserBinding, assertSystemServiceStartAllowed } from './lib/system-context.mjs'
import { prepareCoreEnvironment } from './lib/core-preparation.mjs'
import { acquireStartupLock, releaseCliLock } from './lib/cli-lock.mjs'
import { runCorePreflight } from './lib/core-preflight.mjs'
import { inspectInstance } from './lib/instance-runtime.mjs'
import { runManagedCore } from './lib/managed-core.mjs'
import management from './lib/desktop-management.cjs'
import { prepareSystemStartupData } from './lib/system-startup-data.mjs'
import { assertManagedSystemController, createManagedSystemStartupReleaseCheck } from './lib/system-execution-control.mjs'
import { openSystemUserStartupLog } from './lib/system-user-diagnostics.mjs'
import resilientLog from './lib/resilient-log-stream.cjs'

const root = fileURLToPath(new URL('../', import.meta.url))
let lock, startupLog, failureExit = 64
try {
  const entry = applySystemUserBinding(ownSystemEntry())
  const managedController = await assertManagedSystemController(entry)
  await assertSystemServiceStartAllowed(entry, { root, managedController })
  let dataDir
  try { dataDir = management.requirePrivateDataRoot(entry.data_dir) }
  catch (error) {
    if (managedController?.verified === true) {
      if (error.code === 'CRABOT_DATA_MISSING') failureExit = 90
      if (error.code === 'CRABOT_DATA_NOT_PRIVATE') failureExit = 91
    }
    throw error
  }
  startupLog = openSystemUserStartupLog(entry)
  const assertDiagnostic = () => {
    if (!startupLog.available) throw Object.assign(new Error('本人启动诊断无法写入；请检查 system-control/system-startup.log 的权限和可用空间。'), { code: 'CRABOT_SYSTEM_DIAGNOSTIC_UNAVAILABLE' })
  }
  startupLog.write('[installation]\n');assertDiagnostic()
  lock = await acquireStartupLock(dataDir, 'system-service-start')
  const verifyRelease = createManagedSystemStartupReleaseCheck(root, entry, managedController)
  await verifyRelease(root)
  if (inspectInstance(dataDir).state !== 'stopped') throw new Error('实例已经运行或身份未知，未创建第二个MM。')
  const prepared = prepareCoreEnvironment({ root, dataDir, loadInstallationEnv: false })
  const { readCredentials } = await import(new URL('../crabot-admin/dist/credentials.js', import.meta.url))
  if (!await readCredentials(path.join(dataDir, 'admin'))) throw new Error('浏览器初始凭据缺失，请管理员重新检查开通；未自动初始化。')
  const env = { ...prepared.env, CRABOT_TMP_PAGE_PORT: String(19099 + entry.port_offset), CRABOT_ORPHAN_RECOVERY_INTERACTIVE: '0' }
  startupLog.write('[preflight]\n')
  const preflight = await runCorePreflight({ root, dataDir, node: process.execPath, env })
  startupLog.write(preflight.stdout);startupLog.write(preflight.stderr);assertDiagnostic()
  if (preflight.exitCode !== 0) throw new Error('启动前恢复检查未完成，保留现场。')
  await verifyRelease(root)
  startupLog.write('[migration]\n')
  await prepareSystemStartupData({ root, dataDir, env, verifyRelease, onOutput: (stream, text) => startupLog.write('[' + stream + '] ' + text) })
  assertDiagnostic()
  await verifyRelease(root)
  const logs = path.join(dataDir, 'logs'); fs.mkdirSync(logs, { recursive: true })
  const onDegrade = name => err => {
    try { process.stderr.write(`[system-service] ${name} log degraded (${err?.code || 'ERR'}): ${err?.message || err}\n`) } catch {}
  }
  const stdout = resilientLog.createResilientLogWriter(() => createStream('mm.stdout.log', { path: logs, size: '10M', maxFiles: 5 }), { onDegrade: onDegrade('mm.stdout.log') })
  const stderr = resilientLog.createResilientLogWriter(() => createStream('mm.stderr.log', { path: logs, size: '10M', maxFiles: 5 }), { onDegrade: onDegrade('mm.stderr.log') })
  startupLog.write('[Core launch]\n');assertDiagnostic()
  const { mm } = await runManagedCore({ root, dataDir, mmPort: 19000 + entry.port_offset, env,
    stdio: ['ignore', 'pipe', 'pipe'], log: message => stdout.write(message),
    cleanup: code => { stdout.end(); stderr.end(); process.exit(code) } })
  mm.stdout?.on('data', chunk => stdout.write(chunk))
  mm.stderr?.on('data', chunk => stderr.write(chunk))
  mm.stdout?.on('error', () => {})
  mm.stderr?.on('error', () => {})
} catch (error) {
  for (let failure = error, depth = 0; failure && depth < 3; failure = failure.cause, depth++) {
    startupLog?.write('[failure] ' + String(failure.stack ?? failure.message ?? failure) + '\n')
  }
  console.error('[crabot] ' + error.message);process.exitCode = failureExit
}
finally { startupLog?.close();releaseCliLock(lock) }
