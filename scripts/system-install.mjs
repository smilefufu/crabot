// Fresh bundled installation only. Existing legacy inventory requires S5 takeover.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { SystemRegistry, systemError } from './lib/system-registry.mjs'
import { installSystemUserService, systemdAvailable } from './lib/system-service.mjs'
import cliLocation from './lib/cli-location.cjs'
import { verifySystemExecutionInstallation } from './lib/system-execution-installation.mjs'
import { runBounded } from './lib/run-bounded.mjs'
import { SystemOperationStore } from './lib/system-operation.mjs'
import { verifySelectedExecutionGeneration } from './lib/system-execution-upgrade.mjs'
try {
  const root = path.resolve(fileURLToPath(new URL('../', import.meta.url))), registry = new SystemRegistry()
  registry.authority()
  const installation = cliLocation.assertSelectedCli(root)
  if (!installation || installation.scope !== 'system') throw systemError('只接受已选中的完整system发行。')
  await verifySystemExecutionInstallation(root)
  if (!systemdAvailable()) throw systemError('system mode 必须使用 systemd/cgroup v2 的受限执行平台，请管理员修复运行前提后重试安装。')
  if (!fs.existsSync('/etc/crabot')) { fs.mkdirSync('/etc/crabot', { mode: 0o755 }); fs.chmodSync('/etc/crabot', 0o755) }
  if (!fs.existsSync(path.join(registry.directory, 'instances.json'))) {
    const old = '/etc/crabot/registry/ports.json'
    if (fs.existsSync(old)) {
      const stat = fs.lstatSync(old)
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 1024 * 1024) throw systemError('发现无法核实的旧注册表，请先完成兼容转换。')
      const legacy = JSON.parse(fs.readFileSync(old, 'utf8'))
      if (!Array.isArray(legacy) || legacy.length) throw systemError('发现旧system用户，未创建空注册表覆盖；请先完成兼容转换。')
    }
    await registry.update(() => [], { create: true })
  } else registry.read()
  installSystemUserService(installation.root)
  const store = new SystemOperationStore(registry), maintenance = store.maintenance()
  const conversion = maintenance?.operation === 'conversion' ? store.read(store.file(maintenance.id), true) : null
  if (conversion?.plan.target.id === installation.id) {
    if (conversion.phase !== 'completed' || conversion.progress?.target_platform !== 'ready'
      || maintenance.phase !== 'completed' || maintenance.unsettled.length) {
      throw systemError('旧发行转换尚未完成。请用 sudo crabot system status 核对并继续原转换作业。')
    }
    await verifySelectedExecutionGeneration(root, installation.id)
  } else {
    await runBounded(path.join(root, 'bin/crabot'), ['_execution-install'], { cwd: '/', timeout: 600000,
      env: { PATH: '/usr/sbin:/usr/bin:/sbin:/bin', LANG: 'C.UTF-8' } })
  }
} catch (error) { console.error('[crabot] ' + error.message); process.exitCode = 1 }
