// Native service roles clear the environment/fds and select this exact release.
// Keep this prelude free of native and third-party imports until its fixed material set is verified.
import { fileURLToPath } from 'node:url'
import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { verifyExecutionInstallation, verifyLinuxUserExecutionBaseInstallation } from './lib/root-execution-installation.mjs'
import product from './lib/product-runtime.cjs'
import { executionInstallRetry } from './lib/execution-install-diagnostics.mjs'
import { activeExecutionBootInvocation, executionManagerState } from './lib/execution-systemd-boot.mjs'

const root = path.resolve(fileURLToPath(new URL('../', import.meta.url)))
let stage = 'verify_installation'
try {
  const personalBase = process.argv.length === 3 && process.argv[2] === 'user-base'
  if (process.platform !== 'linux' || process.getuid?.() !== 0 || process.geteuid?.() !== 0 || process.argv.length !== 2 && !personalBase) throw new Error('unverified invocation')
  const installed = personalBase
    ? Object.freeze({ ...await verifyLinuxUserExecutionBaseInstallation(root), deployment_mode: 'user' })
    : await verifyExecutionInstallation(root)
  const qualifyComplete = async () => {
    const current = await verifyExecutionInstallation(root)
    return current.core_id === installed.core_id && current.deployment_mode === installed.deployment_mode
  }
  const runtime = product.loadProductRuntime(root, { required: true })
  if (process.execPath !== installed.programs.node || !runtime.executables.python) throw new Error('unverified runtime')
  const python = fs.realpathSync(path.join(runtime.pythonHome, 'bin/python3.12'))
  stage = 'load_fixed_components'
  const [{ default: native }, { SystemRegistry, resolveLinuxAccount }, { assertExecutionStartupAvailable },
    { listenExecutionServices }, { createInstalledLinuxExecutionServices, createInstalledMacGuestExecutionServices },
    { ExecutionPlatformInstallJournal, executionInstallFile },
    { activeExecutionPlatformInstall, ExecutionPlatformUpgradeJournal, executionPlatformUpgradeFile },
    { ExecutionPlatformBootJournal, executionBootRecoveryFile, assertExecutionBootPrepared }] = await Promise.all([
    import('./lib/process-identity.cjs'), import('./lib/system-registry.mjs'), import('./lib/system-execution-control.mjs'),
    import('../crabot-core/dist/execution-service-listener.js'), import('../crabot-core/dist/execution-installed-runtime.js'),
    import('../crabot-core/dist/execution-platform-install.js'),
    import('../crabot-core/dist/execution-platform-upgrade.js'),
    import('../crabot-core/dist/execution-platform-boot.js'),
  ])
  let registry, assertAvailable, captureUserPolicy, readUserSetting, saveUserSetting
  if (installed.deployment_mode === 'user') {
    stage = 'verify_user_registration'
    const { LinuxUserInstallationRegistry } = await import('../crabot-core/dist/linux-user-installation-registry.js')
    const { captureLinuxUserCorePolicy, readLinuxUserCoreSetting, saveLinuxUserCoreSetting } = await import('../crabot-core/dist/linux-user-installation.js')
    registry = new LinuxUserInstallationRegistry(installed.core_id, (uid, reason) => {
      console.error('[crabot-execution] personal_registration uid=' + uid + ' reason=' + reason + '；请检查原 Root 个人登记、本机账号及所选完整发行，保留原数据和账本。')
    })
    captureUserPolicy = uid => captureLinuxUserCorePolicy(uid, native, registry)
    readUserSetting = (uid, running) => readLinuxUserCoreSetting(uid, running, native, registry)
    saveUserSetting = (uid, running, change, check, current) => saveLinuxUserCoreSetting(uid, running, change, check, current, native, registry)
    assertAvailable = (_peer, uid) => {
      const account = registry.read().find(a => a.uid === uid)
      if (!account) throw new Error('personal registration unavailable')
      registry.verifyAccount(account)
    }
  } else {
    registry = new SystemRegistry()
    assertAvailable = (peer, uid, method) => assertExecutionStartupAvailable(peer, uid, method, { registry, inspect: native.inspectProcess, root })
  }
  stage = 'verify_private_guest'
  const macGuest = installed.deployment_mode === 'user' && fs.existsSync('/run/crabot-mac-guest/init')
    && (await import('../crabot-core/dist/macos-user-guest-ingress.js')).isInstalledMacPrivateGuest(root)
  if (macGuest && !personalBase) throw new Error('unverified guest service invocation')
  const createInstalledServices = macGuest ? createInstalledMacGuestExecutionServices : createInstalledLinuxExecutionServices
  stage = 'verify_fixed_services'
  const uplink = resolveLinuxAccount('crabot-execution-uplink')
  const bootActivation = await activeExecutionBootInvocation()
  stage = 'recover_original_platform'
  const service = await listenExecutionServices(native, async (generation, assertOwner) => {
    stage = 'verify_first_install'
    const first = new ExecutionPlatformInstallJournal(executionInstallFile, assertOwner)
    const handoff = new ExecutionPlatformUpgradeJournal(executionPlatformUpgradeFile, assertOwner)
    const binding = {
      core_id: installed.core_id, profile_sha256: createHash('sha256').update(fs.readFileSync(path.join(root, 'execution-profile.json'))).digest('hex'),
      boot_id: fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim(),
    }
    const upgrading = handoff.read()
    if (upgrading) stage = 'verify_platform_handoff'
    const install = activeExecutionPlatformInstall(first, handoff, binding)
    const initial = personalBase && !upgrading ? first.read() : null
    let personal
    if (initial?.binding.boot_id === binding.boot_id) {
      stage = 'verify_user_base'
      const { linuxUserBaseFile, readLinuxUserBaseAnchor } = await import('../crabot-core/dist/linux-user-execution-base-anchor.js')
      const readAnchor = () => readLinuxUserBaseAnchor(linuxUserBaseFile, () => first.read(), binding, assertOwner)
      const anchor = readAnchor()
      if (anchor) {
        const qualify = async () => {
          assertOwner()
          const qualified = macGuest ? await qualifyComplete()
            : (await verifyLinuxUserExecutionBaseInstallation(root)).core_id === installed.core_id
          assertOwner()
          return qualified && isDeepStrictEqual(readAnchor(), anchor)
        }
        let backendQualified = false
        if (initial.phase === 'prepared') {
          install.read()
          try { backendQualified = await qualifyComplete() } catch { assertOwner() }
        }
        if (!isDeepStrictEqual(readAnchor(), anchor)) throw new Error('original personal base changed')
        personal = { anchor, qualify, backendQualified }
      }
    }
    stage = upgrading ? 'verify_platform_handoff' : 'verify_first_install'
    const original = personal ? initial : install.read()
    let boot
    if (original.binding.boot_id !== binding.boot_id) {
      stage = 'verify_boot_recovery'
      boot = assertExecutionBootPrepared(install, new ExecutionPlatformBootJournal(executionBootRecoveryFile, assertOwner), binding)
    }
    if (macGuest || (personalBase && !personal)) {
      // The private guest has no management-only role. Reuse this startup's full check when available.
      stage = 'verify_backend_material'
      const qualified = personal?.backendQualified ?? await qualifyComplete()
      if (!qualified) throw new Error('unverified backend installation')
    }
    stage = 'recover_original_platform'
    return createInstalledServices({ root, core_id: installed.core_id, deployment_mode: installed.deployment_mode,
      programs: installed.programs, python, native, registry, captureUserPolicy, readUserSetting, saveUserSetting, uplink, boot, personalBase: personal,
      qualifyInstallation: qualifyComplete,
      assertAvailable,
    }, generation, assertOwner)
  })
  const keepAlive = setInterval(() => {}, 1000)
  let closing = false
  const shutdown = async () => {
    const deadline = performance.now() + 89000
    service.suspendAdmission()
    if (await executionManagerState() === 'stopping') {
      let timer
      try {
        const timeout = new Promise(resolve => { timer = setTimeout(() => resolve(null), Math.max(0, deadline - performance.now())) })
        const result = await Promise.race([service.drainForShutdown(deadline), timeout])
        if (!result) throw new Error('Shutdown settlement window expired')
        console.log('[crabot-execution] 关机收口。已确认停止 ' + result.stopped + ' 项，仍待核验 ' + result.unsettled + ' 项。')
      } finally { clearTimeout(timer) }
    }
    await service.close()
  }
  const close = () => {
    if (closing) return
    closing = true
    void shutdown().then(() => clearInterval(keepAlive), () => {
      // Do not force exit and release the writer lock while original callbacks may remain.
      console.error('[crabot-execution] shutdown_unsettled；保留原平台写权，请管理员检查原服务及未收口操作。')
      process.exitCode = 1
    })
  }
  process.once('SIGTERM', close);process.once('SIGINT', close)
  console.log('[crabot-execution] 已发布受保护的本机控制入口；业务仍逐次核验。')
  if (bootActivation) void service.startBootInstances(bootActivation.invocation_id)?.catch(() => {
    console.error('[crabot-execution] 无法核验本次开机自启记录。请管理员通过 sudo crabot system status 核对。')
  })
} catch (error) {
  const repairs = {
    verify_first_install: '检查原 /var/lib/crabot-execution-install.json 是否 prepared 且匹配本 boot/Core/profile；准备不完整时由管理员执行：' + executionInstallRetry(root) + '；不补造 ready。',
    verify_platform_handoff: '通过 sudo crabot system status 核对原升级作业的保护交接阶段，再用 sudo crabot system recover <作业 ID> 核验原效果。',
    verify_boot_recovery: '检查 crabot-execution-boot.service 及本次开机的恢复记录。修复可确认的前提后通过固定 boot unit 复验，保留原设施和账本。',
    verify_platform: '检查 Linux real/effective root 与固定受管入口。',
    verify_user_registration: '检查 /var/lib/crabot-user-sandbox 的原 Root 目录、本机机器标识与本人 installation.json，保留原登记、账本和成果；不要另建空记录代替损坏登记。',
    verify_private_guest: '无法核实 Mac 沙盒的启动程序或服务。请保留原私有盘，用匹配版本修复安装后重试。',
    verify_user_base: '请管理员核对原个人准备记录、user-base.json 和原网络服务的实际身份及限额，在原安装执行修复。此前未核实的工作继续保留。',
    verify_backend_material: '启动底座已核验，现有执行后端仍须核对完整匹配发行；检查 .execution-runtime、.execution-images 及固定程序，保留原账和未确认工作。',
    verify_capacity_profile: '检查当前完整发行的 execution-profile.json、架构及预算覆盖，使用匹配完整安装包修复。',
    read_original_platform_identity: '检查 /var/lib/crabot-execution 内原 object-capacity.json、platform-key.json 和 uplink-account.json 的身份与私有权限；不重建原凭据。',
    verify_fixed_services: '检查固定 control/network/engine/server/uplink 服务定义、原 MainPID/InvocationID 和实际限额；不借接替换进程。',
    verify_object_capacity: '检查 cgroup v2 原硬限额、对象计数及 Root 单元遗留进程；未知原生产者未退出时不要启动第二份。',
    recover_original_sql: '检查原 execution-state.sqlite、权限、空间及匹配 SQLite native；缺失或损坏时保留原库与备份，不建立空库。',
    assemble_control_graph: '检查原账号绑定、control/work 位及未收口记录，按本人阶段诊断修复；不清账或重放业务。',
  }
  const detail = Object.hasOwn(repairs, error?.root_stage) ? error.root_stage : stage
  console.error('[crabot-execution] ' + detail + ' 失败；未放行新业务。' + (repairs[detail] ?? '请检查当前所选完整发行和固定组件。')
    + '只读排查：journalctl -u crabot-execution.service -n 80 --no-pager。修复后显式重试并重新核验，不自动重放。')
  process.exitCode = 1
}
