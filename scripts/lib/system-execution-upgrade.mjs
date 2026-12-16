// Administrator upgrade of the fixed, single installed execution platform.
import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { isDeepStrictEqual } from 'node:util'
import location from './cli-location.cjs'
import product from './product-runtime.cjs'
import { SystemOperationStore } from './system-operation.mjs'
import { systemError } from './system-registry.mjs'
import { verifyRootDirectory, verifyRootExecutable } from './system-user.mjs'
import { readSystemBootId } from './system-context.mjs'
import { coordinatorUnit } from './system-coordinator.mjs'
import { assertExecutionHostMountNamespace, readExecutionHostNamespace } from './execution-host-namespace.mjs'
import { currentExecutionImageArch, parseExecutionImages } from './execution-images.mjs'
import { assertExecutionHostReserve, assertSystemWorkspaceMountSupport } from './system-execution-prepare.mjs'

const state = '/var/lib/crabot-execution'
const startup = '/run/crabot-execution-startup'
const controlUnit = 'crabot-execution.service'
const controlGroup = '/sys/fs/cgroup/crabot.slice/crabot-execution.slice/crabot-execution-infrastructure.slice/' + controlUnit
const env = { PATH: '/usr/sbin:/usr/bin:/sbin:/bin', LANG: 'C.UTF-8', SYSTEMD_PAGER: 'cat', SYSTEMD_COLORS: '0' }
const execute = promisify(execFile)
const digest = bytes => createHash('sha256').update(bytes).digest('hex')
const reject = detail => { throw systemError(detail, 'CRABOT_SYSTEM_PLATFORM_HANDOFF_UNVERIFIED') }
const unverified = () => reject('执行保护交接的原身份或退出结果尚未核实。请先用 sudo crabot system status 查看原作业。')

/** Source Root may finish an original intent; a target that does not understand it may never inherit it. */
export function assertExecutionRetirementHandoff(sourceRoot) {
  const directory=path.join(state,'domain-gc'),module=path.join(sourceRoot,'crabot-core/dist/execution-domain-metadata-owner.js')
  const pending=()=>reject('上次工作的内部记录尚待整理，暂不交接执行保护。请核对 crabot-execution.service 日志，设施恢复后重试原实例的正常停止，再用 sudo crabot system recover 继续原作业；不要手删状态或放宽限额。')
  let supported=false
  try{fs.lstatSync(module);verifyRootExecutable(module);supported=true}catch(error){if(error.code!=='ENOENT')return pending()}
  let info
  try{info=fs.lstatSync(directory)}catch(error){if(error.code==='ENOENT'&&!supported)return;return pending()}
  try{verifyRootDirectory(directory)}catch{return pending()}
  if((info.mode&0o777)!==0o700||fs.readdirSync(directory).length)pending()
}

function readBounded(file, maximum) {
  verifyRootExecutable(file)
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
  try {
    const s = fs.fstatSync(fd)
    if (!s.isFile() || s.uid !== 0 || s.mode & 0o022 || s.nlink !== 1 || s.size > maximum) unverified()
    const bytes = Buffer.alloc(maximum + 1)
    let length = 0, n
    while (length < bytes.length && (n = fs.readSync(fd, bytes, length, bytes.length - length, null))) length += n
    if (length > maximum) unverified()
    return bytes.subarray(0, length)
  } finally { fs.closeSync(fd) }
}

async function systemctl(args, timeout = 5000) {
  return (await execute('/usr/bin/systemctl', ['--system', '--no-pager', '--no-ask-password', ...args],
    { env, cwd: '/', timeout, maxBuffer: 16384 })).stdout.trim()
}

async function fixedUnitFacts(unit) {
  const fields = ['Id','LoadState','ActiveState','SubState','MainPID','InvocationID','Job','ControlGroup','FragmentPath','DropInPaths','NeedDaemonReload']
  const text = await systemctl(['show', unit, ...fields.map(field => '--property=' + field)])
  const facts = Object.fromEntries(text.split('\n').map(line => line.split(/=(.*)/s).slice(0, 2)))
  if (Object.keys(facts).length !== fields.length || facts.Id !== unit || facts.LoadState !== 'loaded'
    || facts.Job || facts.FragmentPath !== '/etc/systemd/system/' + unit || facts.DropInPaths || facts.NeedDaemonReload !== 'no') unverified()
  return facts
}

// The two sealed predecessors differ only in the personal control entry. Never execute a renderer from the other release.
const sharedMountRenderers = new Set([
  'ac0656b1403ae9555f9ad17dd7d92e4f2bd686779b4b24871e0a11d262daef7a',
  '474c3d13ee0bb603a10fa98b095e4a9fbe5e2667ed50fb00342bee371c959190',
])
export function originalSystemEngineUnit(unit, sourceDigest, currentDigest) {
  if (!/^[a-f0-9]{64}$/.test(currentDigest) || unit.split('\n').filter(row => row.startsWith('PrivateMounts=')).join(',') !== 'PrivateMounts=yes') unverified()
  if (sourceDigest === currentDigest) return unit
  if (!sharedMountRenderers.has(sourceDigest)) reject('尚未核实原发行的专用引擎模板，无法交接。请保留原单元并核对原安装包。')
  return unit.replace('\nPrivateMounts=yes\n', '\nPrivateMounts=no\n')
}

export async function readSystemExecutionUpgradeMaterial(root) {
  const [{ parseLinuxExecutionInstalledProfile }, { renderLinuxExecutionUnits, renderLinuxExecutionBootUnit }] = await Promise.all([
    import('../../crabot-core/dist/execution-installed-profile.js'), import('../../crabot-core/dist/execution-installed-units.js'),
  ])
  const bytes = readBounded(path.join(root, 'execution-profile.json'), 32768)
  const profile = parseLinuxExecutionInstalledProfile(JSON.parse(bytes.toString()))
  const images = parseExecutionImages(JSON.parse(readBounded(path.join(root, '.execution-images/manifest.json'), 8192).toString()), profile)
  if (profile.arch !== currentExecutionImageArch()) reject('目标执行保护的发行架构不匹配。原实例保持运行。')
  const runtime = product.loadProductRuntime(root, { required: true })
  const python = fs.realpathSync(path.join(runtime.pythonHome, 'bin/python3.12'))
  return { root, profile, digest: digest(bytes), images, units: renderLinuxExecutionUnits(root, profile, python),
    boot: renderLinuxExecutionBootUnit(root), node: runtime.executables.node, python }
}

function layout({ image, wire, admission, core_wait_ms, ...unchanged }) { return unchanged }

async function observeControl(material) {
  const [{ default: native }, { connectExecutionStartup }, { readExecutionControlDescriptor }] = await Promise.all([
    import('./process-identity.cjs'), import('../../crabot-core/dist/execution-startup-client.js'),
    import('../../crabot-core/dist/execution-control-listener.js'),
  ])
  const before = await fixedUnitFacts(controlUnit), descriptor = readExecutionControlDescriptor(startup)
  if (before.ActiveState !== 'active' || before.SubState !== 'running' || Number(before.MainPID) !== descriptor.server.pid
    || before.ControlGroup !== controlGroup.slice('/sys/fs/cgroup'.length) || !/^[a-f0-9]{32}$/.test(before.InvocationID)
    || descriptor.server.executable !== material.node || !isDeepStrictEqual(native.inspectProcess(descriptor.server.pid), descriptor.server)
    || readBounded(before.FragmentPath, 32768).toString() !== material.units.control) unverified()
  const client = await connectExecutionStartup(startup, native.inspectPeerCredentials,
    { inFlight: 1, frameBytes: 8192, pendingBytes: 16392, requestMs: 1500 })
  try {
    if (!isDeepStrictEqual(before, await fixedUnitFacts(controlUnit))
      || !isDeepStrictEqual(descriptor, readExecutionControlDescriptor(startup))) unverified()
    return { boot_id: readSystemBootId(), invocation_id: before.InvocationID, peer: descriptor.server }
  } finally { client.close() }
}

async function observeBackendManagement(material) {
  const { default: native } = await import('./process-identity.cjs')
  const { assertInstalledEngineMountView } = await import('../../crabot-core/dist/execution-linux-network.js')
  const expected = {
    anchor: { unit: 'crabot-execution-network.service', executable: '/usr/bin/sleep' },
    server: { unit: 'crabot-execution-server.service', executable: material.python },
    engine: { unit: 'crabot-execution-engine.service', executable: path.join(material.root, '.execution-runtime/bin/dockerd') },
  }
  const readRole = async (kind, { unit, executable }) => {
    const facts = await fixedUnitFacts(unit)
    const peer = native.inspectProcess(Number(facts.MainPID))
    if (facts.ActiveState !== 'active' || facts.SubState !== 'running' || peer?.owner !== '0'
      || peer.executable !== executable || readBounded(facts.FragmentPath, 32768).toString() !== material.units[kind]) unverified()
    return peer
  }
  const [anchor, server, engine] = await Promise.all(Object.entries(expected).map(([kind, role]) => readRole(kind, role)))
  const anchorPath = '/proc/' + anchor.pid + '/ns/net', anchorNetwork = fs.readlinkSync(anchorPath)
  const serverPath = '/proc/' + server.pid + '/ns/net'
  const enginePath = '/proc/' + engine.pid + '/ns/net'
  const checkEngine = () => {
    if (!isDeepStrictEqual(engine, native.inspectProcess(engine.pid)) || anchorNetwork !== fs.readlinkSync(enginePath)) unverified()
  }
  if (anchorNetwork === fs.readlinkSync('/proc/1/ns/net') || anchorNetwork !== fs.readlinkSync(serverPath)) unverified()
  try { assertInstalledEngineMountView(engine.pid, material.units.engine.includes('\nPrivateMounts=yes\n'), checkEngine) }
  catch { reject('无法核实 crabot-execution-engine.service 的原挂载视图。请核对原发行的 PrivateMounts 和原进程，再用 sudo crabot system status 查看作业。') }
  try {
    await execute('/usr/bin/nsenter', ['--net=' + anchorPath, '--', material.node,
      path.join(material.root, 'scripts/execution-server-ready.mjs'), String(server.pid), '5000'],
    { env, cwd: '/', timeout: 6000, maxBuffer: 16384 })
  } catch { reject('专用后端没有返回通过鉴权的管理回执。请先核对 crabot-execution-server.service 及原保护状态。') }
  if (!isDeepStrictEqual(anchor, await readRole('anchor', expected.anchor)) || !isDeepStrictEqual(server, await readRole('server', expected.server))
    || !isDeepStrictEqual(engine, await readRole('engine', expected.engine)) || anchorNetwork !== fs.readlinkSync(enginePath)
    || anchorNetwork !== fs.readlinkSync(anchorPath) || anchorNetwork !== fs.readlinkSync(serverPath)) unverified()
}

async function readGeneration(material, coreId) {
  const [{ ExecutionPlatformInstallJournal, executionInstallFile },
    { ExecutionPlatformUpgradeJournal, executionPlatformUpgradeFile, activeExecutionPlatformInstall },
    { ExecutionPlatformBootJournal, executionBootRecoveryFile, assertExecutionBootPrepared }] = await Promise.all([
    import('../../crabot-core/dist/execution-platform-install.js'), import('../../crabot-core/dist/execution-platform-upgrade.js'),
    import('../../crabot-core/dist/execution-platform-boot.js'),
  ])
  const binding = { boot_id: readSystemBootId(), core_id: coreId, profile_sha256: material.digest }
  const assertCurrent = () => {
    assertExecutionHostMountNamespace()
    if (location.assertSelectedCli(material.root)?.id !== binding.core_id || readSystemBootId() !== binding.boot_id) unverified()
  }
  const initial = new ExecutionPlatformInstallJournal(executionInstallFile, assertCurrent)
  const handoff = new ExecutionPlatformUpgradeJournal(executionPlatformUpgradeFile, assertCurrent)
  const install = activeExecutionPlatformInstall(initial, handoff, binding)
  assertExecutionBootPrepared(install, new ExecutionPlatformBootJournal(executionBootRecoveryFile, assertCurrent), binding)
  readExecutionHostNamespace(binding)
  const original = await observeControl(material)
  await observeBackendManagement(material)
  assertCurrent()
  if (!producerMatch(original, await observeControl(material))) unverified()
  return original
}

export async function verifySelectedExecutionGeneration(root, coreId) {
  return readGeneration(await readSystemExecutionUpgradeMaterial(root), coreId)
}

export async function previewSystemExecutionUpgrade(deployment) {
  assertExecutionHostMountNamespace()
  const material = await loadSystemExecutionUpgradeMaterials(deployment)
  await readGeneration(material.source, deployment.source.id)
  return { source_profile_sha256: material.source.digest, target_profile_sha256: material.target.digest }
}

async function loadSystemExecutionUpgradeMaterials(deployment) {
  const sourceRoot = path.join(deployment.install_root, 'releases', deployment.source.id)
  const targetRoot = path.join(deployment.install_root, 'releases', deployment.target.id)
  const [source, target] = await Promise.all([readSystemExecutionUpgradeMaterial(sourceRoot), readSystemExecutionUpgradeMaterial(targetRoot)])
  const renderer = 'crabot-core/dist/execution-installed-units.js'
  source.units.engine = originalSystemEngineUnit(source.units.engine, digest(readBounded(path.join(sourceRoot, renderer), 65536)),
    digest(fs.readFileSync(new URL('../../' + renderer, import.meta.url))))
  if (!isDeepStrictEqual(layout(source.profile), layout(target.profile))) {
    reject('目标发行需要不同的保护资源布局。升级在停机前中止，请核对当前和目标的容量 profile。')
  }
  assertExecutionHostReserve(target.profile, target.images.host_reserve)
  try { await assertSystemWorkspaceMountSupport(target.root) }
  catch (error) {
    if (error.install_reason !== 'workspace_mount_unavailable') throw error
    reject('目标版本无法安全接入工作区。请核对 Linux 内核的 open_tree、mount_setattr、move_mount 和服务挂载权限。修复后从原升级入口继续，已有作业请用 sudo crabot system status 核对。')
  }
  return { source, target }
}

const producerMatch = (a, b) => a?.boot_id === b?.boot_id && a?.invocation_id === b?.invocation_id && isDeepStrictEqual(a?.peer, b?.peer)

export async function systemExecutionUpgradeOperations(plan, { registry, checkSnapshots, prepareTarget }) {
  const { source, target } = await loadSystemExecutionUpgradeMaterials(plan)
  const executionHandoff = { source_profile_sha256: source.digest, target_profile_sha256: target.digest }
  if (plan.execution_handoff && !isDeepStrictEqual(plan.execution_handoff, executionHandoff)) unverified()
  plan = { ...plan, execution_handoff: executionHandoff }
  const store = new SystemOperationStore(registry)
  const assertJob = () => {
    assertExecutionHostMountNamespace()
    const maintenance = store.maintenance(), job = store.read(store.file(plan.id), true)
    if (!isDeepStrictEqual(job?.plan, plan) || job.phase !== 'running' || maintenance?.phase !== 'running'
      || job.boot_id !== readSystemBootId() || maintenance.boot_id !== job.boot_id || maintenance.id !== plan.id
      || fs.readFileSync('/proc/self/cgroup', 'utf8').trim() !== '0::/system.slice/' + coordinatorUnit(job) + '.service') unverified()
    return job.progress
  }
  const checkSource = async () => {
    assertJob()
    return readGeneration(source, plan.source.id)
  }
  const confirmSourceStopped = async original => {
    assertJob()
    const [{ default: native }, facts] = await Promise.all([import('./process-identity.cjs'), fixedUnitFacts(controlUnit)])
    if (!original?.peer || original.peer.owner !== '0' || !['inactive','failed'].includes(facts.ActiveState)
      || facts.MainPID !== '0' || fs.existsSync(controlGroup + '/cgroup.events')
      && !readBounded(controlGroup + '/cgroup.events', 1024).toString().split('\n').includes('populated 0')) unverified()
    if (original.boot_id === readSystemBootId() && isDeepStrictEqual(native.inspectProcess(original.peer.pid), original.peer)) unverified()
    assertExecutionRetirementHandoff(source.root)
    assertJob()
  }
  const prepare = async original => {
    await confirmSourceStopped(original)
    try {
      await prepareTarget({ plan, source, target, assertJob, confirmSourceStopped: () => confirmSourceStopped(original) })
    } catch (error) {
      const stage = typeof error.install_step === 'string' && /^[a-z_]{1,48}$/.test(error.install_step) ? error.install_step : 'preflight'
      reject('目标保护准备尚未核实，失败阶段为 ' + stage + '。检查 sudo crabot system status，再用 sudo crabot system recover '
        + plan.id + ' 核对同一作业的可恢复步骤。')
    }
  }
  const needsTargetBoot = async () => {
    const progress = assertJob(), maintenance = store.maintenance()
    if (!maintenance.recovery_id || !['platform_target_prepare_dispatched', 'platform_target_prepared',
      'platform_target_start_dispatched', 'platform_target_ready'].includes(progress.platform_handoff)) return false
    const { ExecutionPlatformUpgradeJournal, executionPlatformUpgradeFile } = await import('../../crabot-core/dist/execution-platform-upgrade.js')
    const record = new ExecutionPlatformUpgradeJournal(executionPlatformUpgradeFile, assertJob).read()
    return record?.target.phase === 'prepared' && record.target.operation_id === plan.id
      && record.target.binding.core_id === plan.target.id && record.target.binding.profile_sha256 === target.digest
      && record.target.binding.boot_id !== readSystemBootId()
  }
  return {
    executionHandoff,
    checkSource,
    checkSnapshots: async rows => {
      await checkSnapshots(rows)
      const original = await checkSource()
      const { ExecutionPlatformState } = await import('../../crabot-core/dist/execution-platform-state.js')
      const ledger = new ExecutionPlatformState(state, source.profile.state_limits, assertJob, true)
      try {
        if (ledger.list('core').some(row => row.phase !== 'idle' || row.birth !== null || row.launch !== null)
          || ledger.list('domain').some(row => row.state !== 'stopped') || ledger.list('commitment').length
          || ledger.list('work_slot').some(row => row.lease !== null)) unverified()
      } finally { ledger.close() }
      assertExecutionRetirementHandoff(source.root)
      if (!producerMatch(original, await checkSource())) unverified()
      return original
    },
    stopSource: async original => {
      if (!producerMatch(original, await checkSource())) unverified()
      assertJob()
      await systemctl(['stop', controlUnit], 95000)
    },
    confirmSourceStopped,
    prepareTarget: prepare,
    resumeTargetPreparation: prepare,
    needsTargetBoot,
    recoverTargetBoot: async () => {
      if (assertJob().stage !== 'platform_target_boot_recovery' || !await needsTargetBoot()) unverified()
      await systemctl(['start', 'crabot-execution-boot.service'], 610000)
    },
    startTargetControl: async original => {
      await confirmSourceStopped(original)
      if (assertJob().platform_handoff !== 'platform_target_start_dispatched') unverified()
      await systemctl(['start', controlUnit], 90000)
      const [{ waitForExecutionControlPublication }, { default: native }, { connectExecutionStartup }] = await Promise.all([
        import('./system-execution-prepare.mjs'), import('./process-identity.cjs'),
        import('../../crabot-core/dist/execution-startup-client.js'),
      ])
      await waitForExecutionControlPublication(requestMs => connectExecutionStartup(startup, native.inspectPeerCredentials,
        { inFlight: 1, frameBytes: 8192, pendingBytes: 16392, requestMs }), assertJob)
    },
    confirmTarget: () => readGeneration(target, plan.target.id),
  }
}
