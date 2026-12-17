// Root conversion wiring only. All employee data/process actions remain behind
// the fixed dropped-UID roles; root reads only code and operational metadata.
import path from 'node:path'
import fs from 'node:fs'
import { isDeepStrictEqual } from 'node:util'
import cliLocation from './cli-location.cjs'
import { hasPendingLegacyConversionPreparation, systemConversionRecoveryOptions } from './system-conversion-recovery.mjs'
import { validateSystemConversionPlan, verifySystemConversionRegistry } from './system-conversion.mjs'
import { LegacySystemEntryFence } from './legacy-system-fence.mjs'
import { LegacySystemCommandLink } from './legacy-system-command.mjs'
import { collectLegacySystemProcesses, assertLegacySystemProcessCoverage } from './legacy-system-processes.mjs'
import { runLegacySystemConversion, runSystemUser, verifyRootDirectory } from './system-user.mjs'
import { installSystemUserService, ensureSystemUserManager, systemdAvailable, renderSystemUserService } from './system-service.mjs'
import { systemError } from './system-registry.mjs'
import { prepareSystemExecutionInstance } from './system-execution-control.mjs'
import { readSystemConversionStage } from './system-conversion-platform.mjs'
import { coordinatorUnit } from './system-coordinator.mjs'
import { assertInitialExecutionHost, assertSystemWorkspaceMountSupport, prepareConvertedExecutionPlatform } from './system-execution-prepare.mjs'
import { readSystemExecutionUpgradeMaterial, verifySelectedExecutionGeneration } from './system-execution-upgrade.mjs'
import { executionInstallDiagnostic } from './execution-install-diagnostics.mjs'
import { readSystemBootId } from './system-context.mjs'
import { SystemOperationStore } from './system-operation.mjs'
import { runBounded } from './run-bounded.mjs'
import { readLegacyConversionHost } from './system-conversion-boot.mjs'
const fail = () => { throw systemError('旧共享转换来源、目标或账号绑定已改变，未派发本次动作。', 'CRABOT_SYSTEM_CONVERSION_UNVERIFIED') }
async function prepareServices(plan) {
  if (!systemdAvailable()) throw systemError('旧共享托管转换需要可用systemd；原部署保持。', 'CRABOT_SYSTEMD_UNAVAILABLE')
  installSystemUserService(plan.install_root)
  for (const { entry } of plan.instances) await ensureSystemUserManager(entry)
}

export async function preflightSystemConversionTarget(root) {
  try {
    const { isQualifiedLinuxExecutionArchitecture } = await import('../../crabot-core/dist/execution-installed-profile.js')
    if (!isQualifiedLinuxExecutionArchitecture(process.arch)) {
      throw Object.assign(new Error('目标执行保护尚未通过本机架构验收。'), { install_reason: 'profile_unqualified' })
    }
    const { profile, images } = await readSystemExecutionUpgradeMaterial(root)
    assertInitialExecutionHost(root, profile, images)
    await assertSystemWorkspaceMountSupport(root)
  } catch (error) {
    throw systemError(executionInstallDiagnostic(error, root, { conversionPreflight: true }), 'CRABOT_SYSTEM_CONVERSION_PLATFORM_UNVERIFIED')
  }
}

function targetPlatform(plan, root, registry, verifySealedSource) {
  const reject = error => {
    throw systemError(executionInstallDiagnostic(error, root, { conversionId: plan.id }),
      'CRABOT_SYSTEM_CONVERSION_PLATFORM_UNVERIFIED')
  }
  const needsTargetBoot = async () => {
    const { ExecutionPlatformInstallJournal, executionInstallFile } = await import('../../crabot-core/dist/execution-platform-install.js')
    const profile = await readSystemExecutionUpgradeMaterial(root)
    const original = new ExecutionPlatformInstallJournal(executionInstallFile, () => {
      if (cliLocation.assertSelectedCli(root)?.id !== plan.target.id) fail()
    }).read()
    return original?.phase === 'prepared' && original.binding.core_id === plan.target.id
      && original.binding.profile_sha256 === profile.digest && original.binding.boot_id !== readSystemBootId()
  }
  return {
    checkTargetPlatform: () => preflightSystemConversionTarget(root),
    prepareTargetPlatform: async () => {
      const assertConversion = () => {
        const { plan: current, record, progress } = readSystemConversionStage(registry, root, 'target_platform_prepare_dispatched')
        if (!isDeepStrictEqual(plan, current) || progress.target_platform !== 'prepare_dispatched' || registry.read().length !== 0
          || fs.readFileSync('/proc/self/cgroup', 'utf8').trim() !== '0::/system.slice/' + coordinatorUnit(record) + '.service') fail()
        return progress
      }
      try {
        await verifySealedSource(assertConversion().source_fence_id)
        await prepareConvertedExecutionPlatform(root, assertConversion)
      } catch (error) { reject(error) }
    },
    verifyTargetPlatform: async () => {
      try { await verifySelectedExecutionGeneration(root, plan.target.id) }
      catch (error) { reject({ code: error?.code, install_step: 'control_start' }) }
    },
    needsTargetBoot,
    recoverTargetBoot: async () => {
      const { record, plan: current } = readSystemConversionStage(registry, root, 'target_platform_boot_recovery')
      if (!record.recovery || !isDeepStrictEqual(current, plan) || !await needsTargetBoot()) fail()
      try {
        await runBounded('/usr/bin/systemctl', ['--system', '--no-pager', '--no-ask-password', 'start', 'crabot-execution-boot.service'],
          { cwd: '/', timeout: 610000, env: { PATH: '/usr/sbin:/usr/bin:/sbin:/bin', LANG: 'C.UTF-8' } })
      } catch {
        throw systemError('本次开机的执行保护恢复尚未核验。请查看 journalctl -u crabot-execution-boot.service -n 80 --no-pager，再继续原转换作业。',
          'CRABOT_SYSTEM_CONVERSION_PLATFORM_UNVERIFIED')
      }
    },
    provisionTarget: entry => prepareSystemExecutionInstance(entry),
  }
}

// Dependency overrides are current-UID filesystem fixtures, not CLI/env inputs.
export async function systemConversionOperations(plan, { root, registry,
  fence = new LegacySystemEntryFence(), command = new LegacySystemCommandLink(), processes = collectLegacySystemProcesses,
  legacy = runLegacySystemConversion, target = runSystemUser, prepare = prepareServices, platform, legacyHost = readLegacyConversionHost } = {}) {
  validateSystemConversionPlan(plan); registry.authority()
  root = path.resolve(root)
  const installation = cliLocation.locateCliInstallation(root)
  if (!installation || installation.scope !== 'system' || installation.root !== plan.install_root
    || installation.coreRoot !== root || installation.id !== plan.target.id) fail()
  await command.target(plan)
  if (await command.selected(plan) !== 'legacy') fail()
  for (const { entry } of plan.instances) registry.verifyAccount(entry)
  const checked = (entry, managed = false) => {
    if (!plan.instances.some(item => isDeepStrictEqual(item.entry, entry))) fail()
    registry.verifyAccount(entry)
    if (managed && !registry.read().some(value => value.enabled && isDeepStrictEqual(value, entry))) fail()
  }
  const invokeLegacy = (entry, action) => { checked(entry); return legacy(entry, { root, operationId: plan.id, action }) }
  const invokeTarget = (entry, action) => { checked(entry, true); return target(entry, { root, operationId: plan.id, action }) }
  const coverage = options => assertLegacySystemProcessCoverage(plan, processes(plan.source.installRoot, { trustedTargetRoot: plan.install_root }), options)
  platform ??= targetPlatform(plan, root, registry, async id => {
    const source = await fence.inspect(plan.source.installRoot)
    if (source.id !== id || source.operation_id !== plan.id || source.phase !== 'data_changing'
      || !source.entries_fenced || !isDeepStrictEqual(source.installation, plan.source)
      || await command.selected(plan) !== 'target') fail()
    coverage({ stopped: true })
  })
  return {
    ...platform,
    readLegacyExitIdentity: () => { registry.authority(); return legacyHost() },
    checkTargetPlatform: async () => { await platform.checkTargetPlatform(); await prepare(plan) },
    fence: async () => { coverage({ beforeReboot: true }); return fence.fence(plan.source, plan.id) },
    stop: entry => invokeLegacy(entry, 'stop-legacy'), snapshot: entry => invokeLegacy(entry, 'snapshot'),
    cancelSnapshot: entry => invokeLegacy(entry, 'cancel-preparation'), migrate: entry => invokeLegacy(entry, 'migrate'),
    selected: () => command.selected(plan),
    selectTarget: async () => { coverage({ stopped: true }); return command.select(plan) },
    sealSource: (id, operationId) => { if (operationId !== plan.id) fail(); return fence.seal(plan.source.installRoot, id, plan.id) },
    restoreSource: async (id, operationId) => {
      if (operationId !== plan.id || await command.selected(plan) !== 'legacy') fail()
      coverage({ stopped: true }); return fence.restore(plan.source.installRoot, id, plan.id)
    },
    startSource: async entry => { if (await command.selected(plan) !== 'legacy') fail(); return invokeLegacy(entry, 'start-legacy') },
    register: entry => { checked(entry); return registry.registerConverted(entry, { operationId: plan.id }) },
    configure: entry => invokeTarget(entry, 'configure-service'),
    startTarget: entry => invokeTarget(entry, 'start'), observeTarget: entry => invokeTarget(entry, 'inspect'),
  }
}

function verifyRecoveryService(plan) {
  const directory = verifyRootDirectory('/etc/systemd/user'), fd = fs.openSync(path.join(directory, 'crabot.service'), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW)
  try {
    const stat = fs.fstatSync(fd)
    if (!stat.isFile() || stat.uid !== 0 || stat.mode & 0o022 || stat.nlink !== 1 || stat.size > 65536
      || fs.readFileSync(fd, 'utf8') !== renderSystemUserService(plan.install_root)) fail()
  } finally { fs.closeSync(fd) }
}

export async function systemConversionRecoveryOperations(plan, { root, registry, prior,
  fence = new LegacySystemEntryFence(), command = new LegacySystemCommandLink(), processes = collectLegacySystemProcesses,
  target = runSystemUser, legacy = runLegacySystemConversion, verifyService = verifyRecoveryService, platform,
  legacyHost = readLegacyConversionHost } = {}) {
  systemConversionRecoveryOptions(plan, prior); root = path.resolve(root)
  const preparationPending=hasPendingLegacyConversionPreparation(prior)
  const protectedTarget = prior.target_platform !== undefined||preparationPending
  const checked = (entry, registered = true) => {
    if (!plan.instances.some(item => isDeepStrictEqual(item.entry, entry))
      || registered && !registry.read().some(value => value.enabled && isDeepStrictEqual(value, entry))) fail()
    registry.verifyAccount(entry)
  }
  const verifySource = async (id, { allowFenced = false, allowLegacy = false, verifyExit = true } = {}) => {
    registry.authority()
    const installation = cliLocation.assertSelectedCli(root)
    if (!installation || installation.scope !== 'system' || installation.root !== plan.install_root
      || installation.coreRoot !== root || installation.id !== plan.target.id) fail()
    const original = await fence.inspect(plan.source.installRoot)
    if (original.id !== id || original.operation_id !== plan.id
      || !(original.phase === 'data_changing' || allowFenced && original.phase === 'fenced')
      || !original.entries_fenced || !isDeepStrictEqual(original.installation, plan.source)) fail()
    const selected = await command.selected(plan)
    if (selected !== 'target' && !(allowLegacy && selected === 'legacy' && original.phase === 'fenced')) fail()
    await verifyService(plan)
    if(verifyExit)assertLegacySystemProcessCoverage(plan, processes(plan.source.installRoot, { trustedTargetRoot: plan.install_root }), { stopped: true })
    return original
  }
  const verify = async (verifyExit=true) => {
    if (protectedTarget) {
      const store = new SystemOperationStore(registry), record = store.read(store.file(plan.id), true)
      const progress = record?.phase === 'running' && record.recovery ? record.progress : prior
      if (!progress || progress.id !== plan.id || progress.source_fence_id !== prior.source_fence_id) fail()
      const pending = progress.target_platform === 'pending'||preparationPending&&progress.target_platform===undefined
      await verifySource(prior.source_fence_id, { allowFenced: pending, allowLegacy: pending,verifyExit })
      verifySystemConversionRegistry(registry, plan, progress)
    } else {
      await verifySource(prior.source_fence_id,{verifyExit})
      for (const { entry } of plan.instances) checked(entry)
    }
  }
  await verify(!preparationPending)
  const invoke = (entry, action, previous) => { checked(entry); return target(entry, { root, operationId: plan.id, action, ...(previous ? { previous } : {}) }) }
  const operations = { verify:()=>verify(),verifyLegacyExitSource:()=>verify(false),
    readLegacyExitIdentity:()=>{registry.authority();return legacyHost()},verifyTargetData: entry => {
    checked(entry, !protectedTarget)
    return legacy(entry, { root, operationId: plan.id, action: 'check-migration' })
  }, observeTarget: entry => invoke(entry, 'inspect'), startTarget: (entry, previous) => invoke(entry, 'start', previous) }
  if (!protectedTarget) return operations
  platform ??= targetPlatform(plan, root, registry, verifySource)
  return {
    ...platform,
    ...operations,
    selected: () => command.selected(plan),
    selectTarget: async () => {
      await verifySource(prior.source_fence_id, { allowFenced: true, allowLegacy: true })
      return command.select(plan)
    },
    sealSource: async id => {
      if ((await verifySource(id, { allowFenced: true })).phase === 'fenced') await fence.seal(plan.source.installRoot, id, plan.id)
      await verifySource(id)
    },
    snapshot:entry=>{checked(entry,false);return legacy(entry,{root,operationId:plan.id,action:'snapshot'})},
    migrate: entry => { checked(entry, false); return legacy(entry, { root, operationId: plan.id, action: 'migrate' }) },
    register: entry => { checked(entry, false); return registry.registerConverted(entry, { operationId: plan.id }) },
    configure: entry => invoke(entry, 'configure-service'),
  }
}
