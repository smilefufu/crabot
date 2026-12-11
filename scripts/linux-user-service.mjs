// Root launches this fixed controller as the registered personal UID, after charging real limits.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createStream } from 'rotating-file-stream'
import { bindLinuxUserController } from './lib/linux-user-controller.mjs'
import { openLinuxUserStartupLog } from './lib/linux-user-startup-log.mjs'
import { prepareCoreEnvironment } from './lib/core-preparation.mjs'
import { acquireStartupLock, releaseCliLock } from './lib/cli-lock.mjs'
import { runCorePreflight } from './lib/core-preflight.mjs'
import { prepareManagedStartupData } from './lib/managed-startup-data.mjs'
import { inspectInstance } from './lib/instance-runtime.mjs'
import { runManagedCore } from './lib/managed-core.mjs'
import management from './lib/desktop-management.cjs'
import { resolveWebPort } from './lib/web-port.mjs'
import resilientLog from './lib/resilient-log-stream.cjs'

const root = fileURLToPath(new URL('../', import.meta.url))
let lock, diagnostic
try {
  if (process.argv.length !== 2) throw new Error('个人受管入口不接受启动参数。')
  const { entry, verifyRelease } = await bindLinuxUserController(root)
  const dataDir = management.requireExistingDataRoot(entry.data_dir)
  diagnostic = openLinuxUserStartupLog(entry)
  const assertDiagnostic = () => {
    if (!diagnostic.available) throw new Error('个人启动诊断无法写入；请检查 user-sandbox/startup.log 的权限和可用空间。')
  }
  diagnostic.write('[installation]\n'); assertDiagnostic()
  lock = await acquireStartupLock(dataDir, 'personal-service-start')
  await verifyRelease(root)
  if (inspectInstance(dataDir).state !== 'stopped') throw new Error('原实例仍运行或身份未知，请先核实原运行代。')
  const prepared = prepareCoreEnvironment({ root, dataDir, loadInstallationEnv: false })
  if (!prepared.managed) {
    const { readCredentials } = await import(new URL('../crabot-admin/dist/credentials.js', import.meta.url))
    if (!await readCredentials(path.join(dataDir, 'admin'))) throw new Error('本人管理登录尚未初始化，请从原安装入口先完成初始化。')
  }
  const env = { ...prepared.env, CRABOT_TMP_PAGE_PORT: '19099', CRABOT_ORPHAN_RECOVERY_INTERACTIVE: '0' }
  const web = await resolveWebPort({ host: env.CRABOT_ADMIN_WEB_HOST || '127.0.0.1', defaultPort: 3000, allowFallback: Boolean(prepared.managed) })
  env.CRABOT_ADMIN_WEB_PORT = String(web.port)
  diagnostic.write('[preflight]\n')
  const preflight = await runCorePreflight({ root, dataDir, node: process.execPath, env })
  diagnostic.write(preflight.stdout); diagnostic.write(preflight.stderr); assertDiagnostic()
  if (preflight.exitCode !== 0) throw new Error('原实例启动前恢复检查未完成，保留现场。')
  await verifyRelease(root)
  diagnostic.write('[migration]\n')
  await prepareManagedStartupData({ root, dataDir, env, verifyRelease, onOutput: (stream, value) => diagnostic.write('[' + stream + '] ' + value) })
  assertDiagnostic(); await verifyRelease(root)
  const logs = path.join(dataDir, 'logs'); fs.mkdirSync(logs, { recursive: true })
  const onDegrade = name => error => {
    try { process.stderr.write('[personal-service] ' + name + ' log degraded (' + (error?.code || 'ERR') + ')\n') } catch {}
  }
  const stdout = resilientLog.createResilientLogWriter(() => createStream('mm.stdout.log', { path: logs, size: '10M', maxFiles: 5 }), { onDegrade: onDegrade('stdout') })
  const stderr = resilientLog.createResilientLogWriter(() => createStream('mm.stderr.log', { path: logs, size: '10M', maxFiles: 5 }), { onDegrade: onDegrade('stderr') })
  diagnostic.write('[Core launch]\n'); assertDiagnostic()
  const { mm } = await runManagedCore({ root, dataDir, mmPort: 19000, webPort: web.port, env, stdio: ['ignore', 'pipe', 'pipe'],
    log: message => stdout.write(message), cleanup: code => { stdout.end(); stderr.end(); process.exit(code) } })
  mm.stdout?.on('data', bytes => stdout.write(bytes)); mm.stderr?.on('data', bytes => stderr.write(bytes))
  mm.stdout?.on('error', () => {}); mm.stderr?.on('error', () => {})
} catch (error) {
  diagnostic?.write('[failure] ' + String(error.stack ?? error.message ?? error) + '\n')
  console.error('[crabot] ' + error.message); process.exitCode = 64
} finally { diagnostic?.close(); releaseCliLock(lock) }
