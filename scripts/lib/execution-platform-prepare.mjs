// Fixed Root installation only. No employee data, shell, command or path is accepted here.
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { createHash, randomBytes } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { isDeepStrictEqual } from 'node:util'
import { SystemRegistry, resolveLinuxAccount } from './system-registry.mjs'
import { SystemOperationStore } from './system-operation.mjs'
import { verifySystemExecutionInstallation } from './system-execution-installation.mjs'
import { verifyExecutionInstallation } from './root-execution-installation.mjs'
import location from './cli-location.cjs'
import product from './product-runtime.cjs'
import { currentExecutionImageArch, parseExecutionImages } from './execution-images.mjs'
import { assertExecutionHostMountNamespace, parseExecutionHostNamespace, readExecutionHostNamespace } from './execution-host-namespace.mjs'
import { proveBootInventory } from './execution-boot-backend.mjs'
import { activeExecutionBootInvocation, executionManagerState } from './execution-systemd-boot.mjs'
import { coordinatorUnit } from './system-coordinator.mjs'
import { readSystemConversionStage } from './system-conversion-platform.mjs'
import { verifySystemConversionRegistry } from './system-conversion.mjs'

const state = '/var/lib/crabot-execution', base = '/crabot.slice/crabot-execution.slice'
const bootInventoryFile = '/run/crabot-execution-domains/boot-inventory.json', bootInventoryMaximum = 1048576
const runtimeDirectories = [['/run/crabot-execution-startup', 0o755], ['/run/crabot-execution-workspaces', 0o700],
  ['/run/crabot-execution-domains', 0o700], ['/run/crabot-execution-engine', 0o700]]
const names = { platform: 'crabot-execution.slice', infrastructure: 'crabot-execution-infrastructure.slice', helpers: 'crabot-execution-helpers.slice' }
const accountName = 'crabot-execution-uplink', execute = promisify(execFile)
const environment = { PATH: '/usr/sbin:/usr/bin:/sbin:/bin', HOME: state, DOCKER_CONFIG: state + '/docker-client',
  LANG: 'C.UTF-8', SYSTEMD_COLORS: '0', SYSTEMD_PAGER: 'cat' }
const digest = bytes => createHash('sha256').update(bytes).digest('hex')
const fail = (reason = 'original_effect_unverified', hostReserveShortfalls) => {
  const error = Object.assign(new Error('固定平台准备前提或原效果无法核验。'), { code: 'CRABOT_EXECUTION_INSTALL_UNVERIFIED', install_reason: reason })
  if (hostReserveShortfalls) Object.defineProperty(error, 'host_reserve_shortfalls', { value: hostReserveShortfalls })
  throw error
}
const unitProperties = name => ['Id', 'ControlGroup', 'InvocationID', 'Job', 'Transient', 'FragmentPath', 'DropInPaths', 'NeedDaemonReload',
  ...(name.endsWith('.slice') ? [] : ['MainPID'])]
export function parseExecutionInstallUnitFacts(name, text) {
  const props = unitProperties(name)
  const facts = Object.fromEntries(text.split('\n').map(row => { const i = row.indexOf('=');return [row.slice(0, i), row.slice(i + 1)] }))
  if (Object.keys(facts).length !== props.length || facts.Id !== name || facts.Job || facts.Transient !== 'no'
    || facts.FragmentPath !== '/etc/systemd/system/' + name || facts.DropInPaths || facts.NeedDaemonReload !== 'no') fail()
  return facts
}
const absent = file => { try { fs.lstatSync(file);return false } catch (error) { if (error.code === 'ENOENT') return true;throw error } }
function directory(file, mode) {
  if (absent(file)) { fs.mkdirSync(file, { mode });fs.chmodSync(file, mode) }
  protectedPath(file, true)
  if ((fs.statSync(file).mode & 0o777) !== mode) fail()
}
function protectedPath(file, dir) {
  if (fs.realpathSync(file) !== file) fail()
  for (let p = file;; p = path.dirname(p)) {
    const s = fs.lstatSync(p)
    if (s.uid !== 0 || s.mode & 0o022 || (p === file && !dir ? !s.isFile() || s.nlink !== 1 : !s.isDirectory())) fail()
    if (p === '/') break
  }
}
function read(file, maximum = 32768, privateFile = true) {
  protectedPath(path.dirname(file), true)
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
  try {
    const s = fs.fstatSync(fd)
    if (!s.isFile() || s.uid !== 0 || s.nlink !== 1 || s.mode & (privateFile ? 0o077 : 0o022) || s.size > maximum) fail()
    const bytes = Buffer.alloc(maximum + 1);let size = 0, n = 0
    while (size < bytes.length && (n = fs.readSync(fd, bytes, size, bytes.length - size, null)) > 0) size += n
    if (size > maximum) fail()
    return bytes.subarray(0, size)
  } finally { fs.closeSync(fd) }
}
function create(file, value, mode = 0o600) {
  protectedPath(path.dirname(file), true)
  const bytes = typeof value === 'string' ? value : JSON.stringify(value) + '\n'
  const fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, mode)
  try { fs.fchmodSync(fd, mode);fs.writeFileSync(fd, bytes);fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
  const parent = fs.openSync(path.dirname(file), fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW)
  try { fs.fsyncSync(parent) } finally { fs.closeSync(parent) }
}
const fingerprint = value => ({ sha256: digest(JSON.stringify(value)) })
export function executionInstallObjectCounts(slots, controls, helpers) {
  const generation = 8 * slots + 4 * controls + helpers + 5
  // One current generation plus the unchanged future reserve; two shared parents persist outside those generations.
  return { platform: 2 * generation + 2, infrastructure: 2 * (slots + 3), helpers: 2 * helpers }
}
export function executionHostCpuCount(list) {
  let count = 0, previous = -1
  for (const value of list.trim().split(',')) {
    const range = /^(0|[1-9][0-9]*)(?:-(0|[1-9][0-9]*))?$/.exec(value)
    const first = Number(range?.[1]), last = Number(range?.[2] ?? range?.[1])
    if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last) || first <= previous || last < first) fail('host_reserve_unverified')
    count += last - first + 1;previous = last
  }
  if (!Number.isSafeInteger(count) || count <= 0) fail('host_reserve_unverified')
  return count
}

export async function waitForExecutionServiceVerification(readFacts, assertOriginal, deadline, {
  now = Date.now, wait = ms => new Promise(resolve => setTimeout(resolve, ms)),
} = {}) {
  for (;;) {
    assertOriginal()
    if (now() >= deadline) fail('service_unverified')
    let facts
    try {
      facts = await readFacts()
    } catch {
      const remaining = deadline - now()
      if (remaining <= 0) fail('service_unverified')
      await wait(Math.min(100, remaining))
      continue
    }
    assertOriginal()
    if (now() > deadline) fail('service_unverified')
    return facts
  }
}

/** Successful systemd activation may precede publication of the authenticated Root socket. */
export async function waitForExecutionControlPublication(open, assertCurrent, {
  now = () => performance.now(), wait = ms => new Promise(resolve => setTimeout(resolve, ms)),
} = {}) {
  const deadline = now() + 45_000
  for (;;) {
    assertCurrent()
    const remaining = Math.floor(deadline - now())
    if (remaining <= 0) fail('service_unverified')
    let client
    try {
      client = await open(Math.min(1000, remaining))
    } catch {
      await wait(Math.min(250, Math.max(0, deadline - now())))
      continue
    }
    try {
      assertCurrent()
      if (now() > deadline) fail('service_unverified')
      return
    } finally { client.close() }
  }
}

export function assertExecutionHostReserve(profile, reserve) {
  const memory = fs.existsSync('/sys/fs/cgroup/memory.max') ? read('/sys/fs/cgroup/memory.max', 64, false).toString().trim() : 'max'
  const totalMemory = os.totalmem()
  const effectiveMemory = memory === 'max' ? totalMemory : Math.min(totalMemory, Number(memory))
  // The boot helper itself has a CPU quota. Host reserve is measured at the platform root, not in that helper.
  const cpuSet = '/sys/fs/cgroup/cpuset.cpus.effective'
  let effectiveCpu = executionHostCpuCount(read(fs.existsSync(cpuSet) ? cpuSet : '/sys/devices/system/cpu/online', 32768, false).toString()) * 1000000000
  let cpuMeasured = Number.isSafeInteger(effectiveCpu)
  if (fs.existsSync('/sys/fs/cgroup/cpu.max')) {
    const values = read('/sys/fs/cgroup/cpu.max', 128, false).toString().trim().split(' ')
    cpuMeasured = cpuMeasured && values.length === 2 && /^[1-9][0-9]*$/.test(values[1]) && Number.isSafeInteger(Number(values[1]))
    if (values[0] !== 'max') {
      if (values.length !== 2 || !values.every(v => /^[1-9][0-9]*$/.test(v))) fail('host_reserve_unverified')
      cpuMeasured = cpuMeasured && Number.isSafeInteger(Number(values[0]))
      effectiveCpu = Math.min(effectiveCpu, Math.floor(Number(values[0]) / Number(values[1]) * 1000000000))
    }
  }
  const pidMax = read('/proc/sys/kernel/pid_max', 64, false).toString().trim()
  const threadsMax = read('/proc/sys/kernel/threads-max', 64, false).toString().trim()
  const pidLimit = fs.existsSync('/sys/fs/cgroup/pids.max') ? read('/sys/fs/cgroup/pids.max', 64, false).toString().trim() : 'max'
  const effectivePids = Math.min(Number(pidMax), Number(threadsMax), pidLimit === 'max' ? Infinity : Number(pidLimit))
  if (!Number.isSafeInteger(effectiveMemory) || !Number.isSafeInteger(effectiveCpu) || !Number.isSafeInteger(effectivePids)
    || profile.platform.memory_bytes + reserve.memory_bytes > effectiveMemory
    || profile.platform.nano_cpus + reserve.nano_cpus > effectiveCpu || profile.platform.pids + reserve.pids > effectivePids) {
    const isLimit = value => value === 'max' || /^(0|[1-9][0-9]*)$/.test(value)
    const shortfalls = {}
    const record = (field, actual, measured) => {
      const required = profile.platform[field] + reserve[field]
      if (measured && Number.isSafeInteger(actual) && actual >= 0 && Number.isSafeInteger(required) && actual < required) {
        shortfalls[field] = { actual, required }
      }
    }
    record('memory_bytes', effectiveMemory, Number.isSafeInteger(totalMemory) && totalMemory > 0 && isLimit(memory))
    record('nano_cpus', effectiveCpu, cpuMeasured)
    record('pids', effectivePids, /^[1-9][0-9]*$/.test(pidMax) && /^[1-9][0-9]*$/.test(threadsMax) && isLimit(pidLimit))
    fail('host_reserve_insufficient', shortfalls)
  }
}

export function assertInitialExecutionHost(root, profile, images) {
  assertExecutionHostMountNamespace()
  if (!fs.existsSync('/run/systemd/system') || fs.statfsSync('/sys/fs/cgroup', { bigint: true }).type !== 0x63677270n) fail('systemd_cgroup_unavailable')
  assertExecutionHostReserve(profile, images.host_reserve)
  for (const file of ['/usr/bin/systemctl', '/usr/bin/busctl', '/usr/bin/sleep', '/usr/bin/getent', '/usr/bin/mount', '/usr/sbin/useradd', '/usr/sbin/apparmor_parser']) protectedPath(file, false)
  // iproute2 may install the fixed system command as a root-owned symlink.
  protectedPath(fs.realpathSync('/usr/sbin/ip'), false)
  protectedPath(path.join(root, '.execution-runtime/server/opensandbox_server/services/docker/security/apparmor.profile'), false)
  read('/sys/kernel/security/apparmor/profiles', 1048576, false)
  for (const [kind, material] of Object.entries(images.images)) {
    const file = path.join(root, '.execution-images', kind + '.tar')
    protectedPath(file, false)
    if (fs.statSync(file).size !== material.bytes) fail()
  }
}

/** The verified system release supplies both the interpreter and the fixed, private probe. */
export async function assertSystemWorkspaceMountSupport(root) {
  assertExecutionHostMountNamespace()
  try {
    const runtime = product.loadProductRuntime(root, { required: true })
    const python = fs.realpathSync(path.join(runtime.pythonHome, 'bin/python3.12'))
    if (!python.startsWith(root + path.sep) || path.basename(python) !== 'python3.12') fail()
    protectedPath(python, false)
    const { systemWorkspaceBindProbe } = await import('../../crabot-core/dist/execution-linux-workspace-bind.js')
    if (!systemWorkspaceBindProbe) fail()
    await execute(python, ['-ISB', '-c', systemWorkspaceBindProbe], {
      env: { PATH: '/usr/bin:/bin', LANG: 'C' }, cwd: '/', timeout: 5000, maxBuffer: 16384,
    })
  } catch { fail('workspace_mount_unavailable') }
  assertExecutionHostMountNamespace()
}

function stat(file) {
  const s = fs.statSync(file, { bigint: true })
  return { dev: s.dev.toString(), inode: s.ino.toString() }
}

export async function prepareExecutionPlatformForInstallation(root, installed) {
  return prepareFixedExecutionPlatform(root, installed)
}

export async function recoverExecutionPlatformForInstallation(root, installed, recoverInstances) {
  if (typeof recoverInstances?.restore !== 'function' || typeof recoverInstances.verify !== 'function'
    || typeof recoverInstances.armAutostart !== 'function') fail()
  return prepareFixedExecutionPlatform(root, installed, recoverInstances)
}

export async function handoffSystemExecutionPlatform(upgrade) {
  upgrade.assertJob()
  const installed = await verifySystemExecutionInstallation(upgrade.target.root)
  return prepareFixedExecutionPlatform(upgrade.target.root, { ...installed, deployment_mode: 'system' }, undefined, upgrade)
}

export async function prepareConvertedSystemExecutionPlatform(root, assertConversion) {
  assertConversion()
  const installed = await verifySystemExecutionInstallation(root)
  if (process.execPath !== installed.programs.node) fail('maintenance_unverified')
  return prepareFixedExecutionPlatform(root, { ...installed, deployment_mode: 'system' }, undefined, undefined, assertConversion)
}

async function prepareFixedExecutionPlatform(root, installed, recoverInstances, upgrade, assertConversion) {
  if (process.platform !== 'linux' || process.getuid?.() !== 0 || process.geteuid?.() !== 0) fail()
  const deployment_mode = installed?.deployment_mode
  if (!['system', 'user'].includes(deployment_mode) || deployment_mode === 'user' && (upgrade || assertConversion)) fail()
  if (recoverInstances && (deployment_mode === 'system' ? recoverInstances.kind !== 'pool' : recoverInstances.kind === 'pool')) fail('boot_driver_unverified')
  assertExecutionHostMountNamespace()
  const [{ default: native }, { acquireExecutionPlatformOwner }, { ExecutionPlatformInstallJournal, executionInstallFile, prepareExecutionPlatform },
    { parseLinuxExecutionInstalledProfile }, { renderLinuxExecutionUnits, executionUnitNames, renderLinuxExecutionBootUnit, executionBootUnitName },
    { ExecutionPlatformState }, { LinuxExecutionServiceAuthority }, { sizeLinuxExecutionSlotPools }] = await Promise.all([
    import('./process-identity.cjs'), import('../../crabot-core/dist/execution-platform-owner.js'),
    import('../../crabot-core/dist/execution-platform-install.js'), import('../../crabot-core/dist/execution-installed-profile.js'),
    import('../../crabot-core/dist/execution-installed-units.js'), import('../../crabot-core/dist/execution-platform-state.js'),
    import('../../crabot-core/dist/execution-linux-service-authority.js'),
    import('../../crabot-core/dist/execution-slot-pool-plan.js'),
  ])
  const profileBytes = read(path.join(root, 'execution-profile.json'), 32768, false)
  const profile = parseLinuxExecutionInstalledProfile(JSON.parse(profileBytes.toString('utf8')))
  const imagesPath = path.join(root, '.execution-images')
  const imageBytes = read(path.join(imagesPath, 'manifest.json'), 8192, false)
  const imageSet = parseExecutionImages(JSON.parse(imageBytes.toString('utf8')), profile)
  const runtime = product.loadProductRuntime(root, { required: true })
  const python = fs.realpathSync(path.join(runtime.pythonHome, 'bin/python3.12'))
  const units = renderLinuxExecutionUnits(root, profile, python, deployment_mode)
  const registry = deployment_mode === 'system' ? new SystemRegistry()
    : new (await import('../../crabot-core/dist/linux-user-installation-registry.js')).LinuxUserInstallationRegistry(installed.core_id)
  const binding = { core_id: installed.core_id, profile_sha256: digest(profileBytes), boot_id: read('/proc/sys/kernel/random/boot_id', 64, false).toString().trim() }
  let owner, bootCoordinator, stage = 'preflight'
  const assert = () => {
    owner?.assertOwner()
    assertConversion?.()
    if (bootCoordinator && !isDeepStrictEqual(bootCoordinator, native.inspectProcess(bootCoordinator.pid))) fail('maintenance_unverified')
    assertExecutionHostMountNamespace()
    const selected = location.assertSelectedCli(root)
    if (selected?.id !== binding.core_id || selected.scope !== deployment_mode || selected.coreRoot !== root
      || !read(path.join(root, 'execution-profile.json'), 32768, false).equals(profileBytes)
      || !read(path.join(imagesPath, 'manifest.json'), 8192, false).equals(imageBytes)
      || read('/proc/sys/kernel/random/boot_id', 64, false).toString().trim() !== binding.boot_id) fail()
  }
  const run = async (file, args, timeout = 5000) => {
    assert()
    const result = await execute(file, args, { env: environment, cwd: '/', timeout, maxBuffer: 32768 })
    assert();return result.stdout.trim()
  }
  const show = async name => {
    const props = unitProperties(name)
    const text = await run('/usr/bin/systemctl', ['--system', '--no-pager', '--no-ask-password', 'show', name, ...props.map(p => '--property=' + p)])
    return parseExecutionInstallUnitFacts(name, text)
  }
  const role = kind => ({ parent: names[kind], cgroup_path: kind === 'platform' ? base : base + '/' + names[kind] })
  const objects = () => JSON.parse(read(state + '/object-capacity.json', 8192).toString())
  const account = () => {
    const a = resolveLinuxAccount(accountName), raw = read('/etc/passwd', 1048576, false).toString().split('\n').find(row => row.startsWith(accountName + ':'))?.split(':')
    const shadow = read('/etc/shadow', 1048576, false).toString().split('\n').find(row => row.startsWith(accountName + ':'))?.split(':')
    const group = read('/etc/group', 1048576, false).toString().split('\n').find(row => row.startsWith(accountName + ':'))?.split(':')
    if (a.home !== '/nonexistent' || raw?.[6] !== '/usr/sbin/nologin' || !/^[!*]/.test(shadow?.[1] ?? '')
      || !group || group.length !== 4 || group[2] !== String(a.gid) || group[3] !== '' || a.gid === 0) fail('account_unverified')
    return { uid: a.uid, gid: a.gid }
  }
  const persistentConfig = ['daemon.json', 'server.toml', 'platform.json', 'uplink-etc/resolv.conf']
  const files = [...persistentConfig, 'host-netns.json']
  const diskFacts = list => fingerprint(list.map(name => ({ name, ...stat(state + '/' + name), sha256: digest(read(state + '/' + name, 32768, name !== 'uplink-etc/resolv.conf')) })))
  const budgets = { platform: profile.platform, infrastructure: profile.infrastructure, helpers: profile.helpers }
  const sizing = deployment_mode === 'system' ? sizeLinuxExecutionSlotPools({ capacity: profile.capacity,
    core_peak: { memory_bytes: profile.core_budget.memory_bytes, pids: profile.core_budget.pids }, work_baseline: profile.work_baseline,
    work_commitment: { memory_bytes: profile.workload.work.memory_bytes + profile.workload.auxiliary.memory_bytes,
      pids: profile.workload.work.pids + profile.workload.auxiliary.pids } }) : null
  const controls = sizing?.control_slots ?? 99, slots = sizing?.work_slots ?? controls * profile.work_slots_per_instance
  const counts = executionInstallObjectCounts(slots, controls, profile.helper_concurrency)
  const sliceText = budget => '# Managed by Crabot: fixed execution capacity.\n[Unit]\nDescription=Crabot execution capacity\nDefaultDependencies=no\n\n[Slice]\nMemoryAccounting=yes\nCPUAccounting=yes\nTasksAccounting=yes\nMemoryMax=' + budget.memory_bytes
    + '\nMemorySwapMax=0\nTasksMax=' + budget.pids + '\nCPUQuota=' + budget.nano_cpus / 10000000 + '%\nCPUQuotaPeriodSec=100ms\n';
  const definitions = { 'crabot.slice': sliceText(profile.platform) }
  for (const kind of Object.keys(names)) definitions[names[kind]] = sliceText(budgets[kind])
  for (const [kind, name] of Object.entries(executionUnitNames)) definitions[name] = units[kind]
  definitions[executionBootUnitName] = renderLinuxExecutionBootUnit(root)
  const parentFacts = async kind => {
    const r = role(kind), f = await show(r.parent), directory = '/sys/fs/cgroup' + r.cgroup_path, b = budgets[kind]
    protectedPath(directory, true)
    if (f.ControlGroup !== r.cgroup_path || !/^[a-f0-9]{32}$/.test(f.InvocationID)
      || read(directory + '/memory.max', 64, false).toString().trim() !== String(b.memory_bytes)
      || read(directory + '/memory.swap.max', 64, false).toString().trim() !== '0'
      || read(directory + '/pids.max', 64, false).toString().trim() !== String(b.pids)
      || read(directory + '/cgroup.max.descendants', 64, false).toString().trim() !== String(counts[kind])) fail()
    const cpu = read(directory + '/cpu.max', 128, false).toString().trim().split(' ')
    if (cpu.length !== 2 || !cpu.every(v => /^[0-9]+$/.test(v)) || BigInt(cpu[0]) * 1000000000n !== BigInt(b.nano_cpus) * BigInt(cpu[1])) fail()
    return { boot_id: binding.boot_id, cgroup_inode: stat(directory).inode, invocation_id: f.InvocationID }
  }
  const objectCapacity = async () => {
    const value = { version: 1, producer: 'opensandbox-1.2.1-crabot-v1', max_work_slots: slots, max_control_slots: controls,
      max_helpers: profile.helper_concurrency, work_max_descendants: 16, control_max_descendants: 8 }
    for (const kind of Object.keys(names)) value[kind] = { ...role(kind), identity: await parentFacts(kind), max_descendants: counts[kind] }
    return value
  }
  const replace = (file, data, original, maximum, mode = 0o600) => {
    assert()
    if (!read(file, maximum, mode === 0o600).equals(original)) fail('boot_persistent_state_unverified')
    const temporary = file + '.boot-tmp'
    create(temporary, data, mode)
    assert()
    if (!read(file, maximum, mode === 0o600).equals(original)) fail('boot_persistent_state_unverified')
    fs.renameSync(temporary, file)
    const parent = fs.openSync(path.dirname(file), fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW)
    try { fs.fsyncSync(parent) } finally { fs.closeSync(parent) }
  }
  const daemonConfig = releaseRoot => ({ hosts: ['unix:///run/crabot-execution-engine/engine.sock'], 'data-root': state + '/engine-data',
    'exec-root': '/run/crabot-execution-engine/exec', pidfile: '/run/crabot-execution-engine/engine.pid', 'storage-driver': 'overlay2',
    'exec-opts': ['native.cgroupdriver=systemd'], 'cgroup-parent': names.infrastructure, 'userland-proxy-path': path.join(releaseRoot, '.execution-runtime/bin/docker-proxy'),
    features: { 'containerd-snapshotter': false }, 'log-driver': 'local', 'log-opts': { 'max-size': '10m', 'max-file': '3' } })
  const serverConfig = (images, key) => '[server]\nhost="127.0.0.1"\nport=18011\napi_key=' + JSON.stringify(key)
    + '\n[runtime]\ntype="docker"\nexecd_image=' + JSON.stringify(images.images.execd.id)
    + '\n[docker]\nnetwork_mode="bridge"\npublish_host="127.0.0.1"\nno_new_privileges=true\npids_limit=128\n[storage]\nallowed_host_paths='
    + JSON.stringify(['/run/crabot-execution-workspaces', '/run/crabot-execution-domains']) + '\n[store]\ntype="sqlite"\npath='
    + JSON.stringify(state + '/opensandbox.sqlite') + '\n[log]\nlevel="WARNING"\n[egress]\nimage=' + JSON.stringify(images.images.egress.id) + '\nmode="dns+nft"\n'
  const bindHostNetwork = async originalMetadata => {
    const namespace = fs.openSync('/proc/1/ns/net', fs.constants.O_RDONLY)
    try {
      const original = fs.fstatSync(namespace, { bigint: true }), target = state + '/host-netns'
      if (!originalMetadata) create(target, '')
      else verifyUnboundHostNetwork()
      await run('/usr/bin/mount', ['--bind', '/proc/' + process.pid + '/fd/' + namespace, target])
      await run('/usr/bin/mount', ['-o', 'remount,bind,ro,nosuid,nodev,noexec', target])
      const metadata = { version: 1, ...binding, device: original.dev.toString(), inode: original.ino.toString() }
      if (originalMetadata) replace(state + '/host-netns.json', metadata, originalMetadata, 1024)
      else create(state + '/host-netns.json', metadata)
      readExecutionHostNamespace(binding)
    } finally { fs.closeSync(namespace) }
  }
  const verifyUnboundHostNetwork = () => {
    const target = state + '/host-netns'
    const mounts = read('/proc/' + process.pid + '/mountinfo', 1048576, false).toString().split('\n')
    if (mounts.some(row => row.split(' ')[4] === target) || read(target, 1).length !== 0) fail('host_namespace_unverified')
  }
  const engineStorage = () => {
    const directory = state + '/engine-data'
    protectedPath(directory, true)
    const s = fs.statSync(directory, { bigint: true })
    return { data_dev: s.dev.toString(), data_inode: s.ino.toString(), data_mode: Number(s.mode & 0o7777n) }
  }
  const docker = (args, timeout = 90000) => run(path.join(root, '.execution-runtime/bin/docker'),
    ['--host=unix:///run/crabot-execution-engine/engine.sock', ...args], timeout)
  const verifyEngine = async () => {
    if (await docker(['info', '--format', '{{.CgroupVersion}} {{.CgroupDriver}} {{.DockerRootDir}}']) !== '2 systemd ' + state + '/engine-data') fail('service_unverified')
  }
  const imageFacts = async () => {
    const ids = {}
    for (const [kind, material] of Object.entries(imageSet.images)) {
      const result = JSON.parse(await docker(['image', 'inspect', material.id]))[0]
      if (result.Id !== material.id || result.Os !== 'linux' || result.Architecture !== imageSet.arch) fail()
      ids[kind] = result.Id
    }
    return fingerprint(ids)
  }
  const authorities = new Map()
  let serverDeadline
  const serviceFacts = async kind => {
    const name = executionUnitNames[kind], f = await show(name)
    const expected = kind === 'anchor' ? '/usr/bin/sleep' : kind === 'engine' ? path.join(root, '.execution-runtime/bin/dockerd')
      : kind === 'server' ? python : path.join(root, '.execution-runtime/bin/slirp4netns')
    const a = kind === 'uplink' ? account() : { uid: 0, gid: 0 }, parent = kind === 'anchor' || kind === 'uplink' ? 'platform' : 'infrastructure'
    const start = kind === 'anchor' ? { path: expected, argv: [expected, 'infinity'] }
      : kind === 'engine' ? { path: expected, argv: [expected, '--config-file=' + state + '/daemon.json'] }
        : { path: path.join(root, 'bin/crabot'), argv: [path.join(root, 'bin/crabot'), '_execution-' + kind] }
    if (!authorities.has(kind)) authorities.set(kind, new LinuxExecutionServiceAuthority(native, { unit: name,
      fragment: '/etc/systemd/system/' + name, fragment_sha256: digest(units[kind]), start, executable: expected,
      ...a, limits: profile.services[kind], parent: { ...role(parent), ...budgets[parent] }, parent_identity: objects()[parent].identity }, assert))
    const peer = await authorities.get(kind).claim();assert()
    if (!peer || peer.pid !== Number(f.MainPID) || !/^[a-f0-9]{32}$/.test(f.InvocationID)) fail('service_unverified')
    if (kind === 'engine' && deployment_mode === 'system') {
      const { assertInstalledEngineMountView } = await import('../../crabot-core/dist/execution-linux-network.js')
      try {
        assertInstalledEngineMountView(peer.pid, true, () => {
          if (!isDeepStrictEqual(peer, authorities.get(kind).current())) fail('service_unverified')
        })
      } catch { fail('engine_mount_unverified') }
    }
    const group = '/sys/fs/cgroup' + f.ControlGroup
    return { ...peer, invocation_id: f.InvocationID, cgroup_inode: stat(group).inode, boot_id: binding.boot_id,
      ...(kind === 'engine' ? engineStorage() : {}) }
  }
  const verifyServerManagement = async original => {
    const anchor = await serviceFacts('anchor')
    const anchorNetwork = '/proc/' + anchor.pid + '/ns/net'
    const network = stat(anchorNetwork), serverNetwork = '/proc/' + original.pid + '/ns/net'
    if (!isDeepStrictEqual(network, stat(serverNetwork)) || isDeepStrictEqual(network, stat('/proc/1/ns/net'))) fail('server_management_unavailable')
    const window = Math.min(90000, Math.floor((serverDeadline ?? (Date.now() + 6000)) - Date.now()))
    serverDeadline = undefined
    if (window < 1) fail('server_management_unavailable')
    try {
      await run('/usr/bin/nsenter', ['--net=' + anchorNetwork, '--', installed.programs.node,
        path.join(root, 'scripts/execution-server-ready.mjs'), String(original.pid), String(window)], window)
    } catch { fail('server_management_unavailable') }
    if (!isDeepStrictEqual(original, await serviceFacts('server')) || !isDeepStrictEqual(anchor, await serviceFacts('anchor'))
      || !isDeepStrictEqual(network, stat(anchorNetwork)) || !isDeepStrictEqual(network, stat(serverNetwork))) fail('server_management_unavailable')
    assert()
  }
  const observe = async step => {
    if (step === 'state') {
      const store = new ExecutionPlatformState(state, profile.state_limits, assert, true)
      try { store.assertAvailable();return { database_dev: stat(state + '/execution-state.sqlite').dev, database_inode: stat(state + '/execution-state.sqlite').inode } }
      finally { store.close() }
    }
    if (step === 'account') return account()
    if (step === 'credentials') {
      const key = JSON.parse(read(state + '/platform-key.json', 1024).toString()), a = JSON.parse(read(state + '/uplink-account.json', 1024).toString())
      if (key.version !== 1 || !/^[a-f0-9]{64}$/.test(key.api_key) || a.version !== 1 || !isDeepStrictEqual({ uid: a.uid, gid: a.gid }, account())) fail()
      return diskFacts(['platform-key.json', 'uplink-account.json'])
    }
    if (step === 'configuration') return fingerprint({ files: diskFacts(files), host_namespace: readExecutionHostNamespace(binding) })
    if (step === 'units') {
      for (const [name, text] of Object.entries(definitions)) if (!read('/etc/systemd/system/' + name, 32768, false).equals(Buffer.from(text))) fail()
      const link = '/etc/systemd/system/multi-user.target.wants/' + executionBootUnitName
      protectedPath(path.dirname(link), true)
      const info = fs.lstatSync(link)
      if (!info.isSymbolicLink() || info.uid !== 0 || fs.realpathSync(link) !== '/etc/systemd/system/' + executionBootUnitName) fail('platform_unit_conflict')
      return fingerprint(definitions)
    }
    if (step.endsWith('_parent')) return parentFacts(step.slice(0, -7))
    if (step === 'object_capacity') { for (const kind of Object.keys(names)) if (!isDeepStrictEqual(objects()[kind].identity, await parentFacts(kind))) fail();return diskFacts(['object-capacity.json']) }
    if (step === 'security_policy') {
      const policies = read('/sys/kernel/security/apparmor/profiles', 1048576, false).toString()
      if (!policies.split('\n').includes('crabot-sandbox-v1 (enforce)')) fail()
      return { sha256: digest(read(path.join(root, '.execution-runtime/server/opensandbox_server/services/docker/security/apparmor.profile'), 65536, false)) }
    }
    if (step === 'images') return imageFacts()
    if (step === 'engine') await verifyEngine()
    const facts = await serviceFacts(step)
    if (step === 'server') await verifyServerManagement(facts)
    return facts
  }
  const apply = async step => {
    stage = step;assert()
    if (step === 'state') {
      if (!absent(state)) fail()
      directory(state, 0o700);ExecutionPlatformState.initialize(state, profile.state_limits, [], assert)
    } else if (step === 'account') await run('/usr/sbin/useradd', ['--system', '--user-group', '--no-create-home', '--home-dir', '/nonexistent', '--shell', '/usr/sbin/nologin', accountName])
    else if (step === 'credentials') { create(state + '/platform-key.json', { version: 1, api_key: randomBytes(32).toString('hex') });create(state + '/uplink-account.json', { version: 1, ...account() }) }
    else if (step === 'configuration') {
      for (const name of ['plans', 'provision-results', 'engine-data', 'uplink-etc', 'uplink-run']) directory(state + '/' + name, name === 'uplink-etc' ? 0o755 : name === 'uplink-run' ? 0o555 : 0o700)
      if (deployment_mode === 'system') directory(state + '/pool-account-results', 0o700)
      for (const [target, mode] of runtimeDirectories) directory(target, mode)
      const key = JSON.parse(read(state + '/platform-key.json', 1024).toString()).api_key
      create(state + '/daemon.json', daemonConfig(root))
      create(state + '/platform.json', { version: 1, docker_host: 'unix:///run/crabot-execution-engine/engine.sock', plans_directory: state + '/plans',
        object_capacity_file: state + '/object-capacity.json', infrastructure: { ...role('infrastructure'), ...profile.sandbox_infrastructure } })
      create(state + '/server.toml', serverConfig(imageSet, key))
      create(state + '/uplink-etc/resolv.conf', 'nameserver 10.0.2.3\n', 0o444)
      await bindHostNetwork()
    } else if (step === 'units') {
      for (const [name, text] of Object.entries(definitions)) create('/etc/systemd/system/' + name, text, 0o644)
      await run('/usr/bin/systemctl', ['enable', executionBootUnitName])
    }
    else if (step.endsWith('_parent')) {
      const kind = step.slice(0, -7);await run('/usr/bin/systemctl', ['start', names[kind]])
      fs.writeFileSync('/sys/fs/cgroup' + role(kind).cgroup_path + '/cgroup.max.descendants', String(counts[kind]))
    } else if (step === 'object_capacity') create(state + '/object-capacity.json', await objectCapacity())
    else if (step === 'security_policy') await run('/usr/sbin/apparmor_parser', ['-r', path.join(root, '.execution-runtime/server/opensandbox_server/services/docker/security/apparmor.profile')])
    else if (step === 'images') {
      for (const kind of Object.keys(imageSet.images)) {
        // The full Work archive takes longer to import under the fixed engine CPU budget.
        const timeout = kind === 'work' ? 300000 : 90000
        await docker(['load', '--input', path.join(imagesPath, kind + '.tar')], timeout)
      }
    } else {
      await run('/usr/bin/systemctl', ['start', executionUnitNames[step]])
      const started = await show(executionUnitNames[step]), original = native.inspectProcess(Number(started.MainPID))
      if (!original) fail()
      const deadline = Date.now() + 90000
      if (step === 'server') serverDeadline = deadline
      const facts = await waitForExecutionServiceVerification(async () => {
        if (step === 'engine') await verifyEngine()
        const observed = await serviceFacts(step)
        return observed
      }, () => {
        const current = native.inspectProcess(original.pid)
        if (!current || current.started !== original.started || current.parent !== original.parent) fail()
      }, deadline)
      return structuredClone(facts)
    }
    return observe(step)
  }
  const preflight = async () => {
    assert()
    const current = await verifyExecutionInstallation(root)
    if (current.core_id !== installed.core_id || current.deployment_mode !== deployment_mode || profile.arch !== currentExecutionImageArch()) fail()
    if (deployment_mode === 'system') registry.authority()
    const entries = registry.read()
    if (deployment_mode === 'user') for (const entry of entries) registry.verifyAccount(entry)
    if (deployment_mode === 'system' && !recoverInstances && !upgrade) {
      const store = new SystemOperationStore(registry), m = store.maintenance()
      if (m?.operation === 'conversion') {
        if (!assertConversion) fail('maintenance_unverified')
        assertConversion()
      } else if (entries.length) {
        for (const entry of entries) registry.verifyAccount(entry)
        const job = m && store.read(store.file(m.id), true)
        if (!job || job.plan.kind !== 'upgrade' || job.boot_id !== binding.boot_id
          || job.plan.target.id !== installed.core_id || job.progress?.results.length !== entries.length
          || job.progress.results.some(row => row.stopped !== true || row.state === 'unknown')) fail('maintenance_unverified')
      }
    }
    assertInitialExecutionHost(root, profile, imageSet)
    if (deployment_mode === 'system') await assertSystemWorkspaceMountSupport(root)
    assert();return binding
  }
  const restoreBoot = async first => {
    const { ExecutionPlatformBootJournal, executionBootRecoveryFile, prepareExecutionBoot } = await import('../../crabot-core/dist/execution-platform-boot.js')
    const { activeExecutionPlatformInstall, ExecutionPlatformUpgradeJournal, executionPlatformUpgradeFile } = await import('../../crabot-core/dist/execution-platform-upgrade.js')
    const recovery = new ExecutionPlatformBootJournal(executionBootRecoveryFile, assert)
    const upgrade = new ExecutionPlatformUpgradeJournal(executionPlatformUpgradeFile, assert)
    const install = activeExecutionPlatformInstall(first, upgrade, binding), initial = install.read()
    const sourceBootSha256 = upgrade.read()?.source_boot_sha256
    const progress = recovery.readForGeneration(initial, sourceBootSha256)
    const current = progress?.current.binding.boot_id === binding.boot_id ? progress.current : null
    let interrupted = null
    if (current && progress?.version === 2) interrupted = progress.interrupted
    else if (!current && progress?.version === 1 && progress.current.phase === 'recovering'
      && !(recoverInstances.kind === 'pool' && progress.current.steps.at(-1)?.step === 'instances')) interrupted = progress.current
    const predecessor = current || interrupted ? progress?.previous : progress?.current
    const persistentPredecessor = interrupted ?? predecessor
    const step = (record, name) => record?.steps.find(item => item.step === name)
    const initialFacts = name => step(initial, name)?.facts
    const protectedConfig = () => diskFacts(persistentConfig).sha256
    const hostFile = state + '/host-netns.json', objectFile = state + '/object-capacity.json'
    let priorNetwork, priorCapacity, blockedUids = []
    const blockedAccounts = () => {
      if (deployment_mode === 'user') return []
      const operations = new SystemOperationStore(registry), maintenance = operations.maintenance()
      if (!maintenance || maintenance.phase === 'completed' && maintenance.unsettled.length === 0) return []
      const job = operations.read(operations.file(maintenance.id), true)
      if (maintenance.operation === 'upgrade') {
        if (!bootCoordinator || job?.plan?.kind !== 'upgrade' || job.plan.id !== upgrade.read()?.target.operation_id
          || job.plan.target.id !== binding.core_id || job.progress?.stage !== 'platform_target_boot_recovery'
          || job.boot_id !== binding.boot_id || maintenance.boot_id !== binding.boot_id || maintenance.phase !== 'running'
          || !maintenance.recovery_id || job.recovery?.id !== maintenance.recovery_id) fail('maintenance_unverified')
        return []
      }
      if (maintenance.operation === 'conversion') {
        if (!bootCoordinator) fail('maintenance_unverified')
        const conversion = readSystemConversionStage(registry, root, 'target_platform_boot_recovery')
        if (!conversion.record.recovery || !['prepare_dispatched', 'ready'].includes(conversion.progress.target_platform)) fail('maintenance_unverified')
        return verifySystemConversionRegistry(registry, conversion.plan, conversion.progress).map(entry => entry.uid)
      }
      if (!['start', 'stop', 'restart'].includes(maintenance.operation)) fail('maintenance_unverified')
      const targets = Array.isArray(job?.plan?.items) && job.plan.items.map(item => item.entry?.uid)
      if (job?.plan?.id !== maintenance.id || job?.plan?.action !== maintenance.operation || !Array.isArray(targets) || targets.length > 200
        || !targets.every(uid => Number.isSafeInteger(uid) && uid > 0) || !isDeepStrictEqual(targets, maintenance.targets)) fail('maintenance_unverified')
      return targets
    }
    const bootPreflight = async context => {
      stage = 'boot_preflight';assert()
      if (deployment_mode === 'system') {
        const operations = new SystemOperationStore(registry), maintenance = operations.maintenance()
        if (maintenance?.phase === 'running' && (maintenance.operation === 'upgrade' && maintenance.stage === 'platform_target_boot_recovery'
          || maintenance.operation === 'conversion' && maintenance.stage === 'target_platform_boot_recovery')) {
          const job = operations.read(operations.file(maintenance.id), true)
          if (!job || job.boot_id !== binding.boot_id || job.recovery?.id !== maintenance.recovery_id || !maintenance.recovery_id) fail('maintenance_unverified')
          const pid = Number(await run('/usr/bin/systemctl', ['show', coordinatorUnit(job), '--property=MainPID', '--value']))
          bootCoordinator = Number.isSafeInteger(pid) && pid > 1 ? native.inspectProcess(pid) : null
          if (bootCoordinator?.owner !== '0') fail('maintenance_unverified')
          blockedAccounts()
        }
      }
      for (const name of ['state', 'account', 'credentials', 'units']) {
        let expected=initialFacts(name)
        if(name==='state'&&recoverInstances.kind==='pool') {
          const [{executionPoolGeneration},{copyExecutionPoolBootPlatformRecord}]=await Promise.all([
            import('../../crabot-core/dist/execution-pool-generation.js'),import('../../crabot-core/dist/execution-pool-boot-recovery.js'),
          ])
          const preparation=JSON.parse(read(state+'/pool-preparation.json',524288).toString())
          const physicalFile=state+'/pool-boot.json'
          const physical=absent(physicalFile)?null:copyExecutionPoolBootPlatformRecord(JSON.parse(read(physicalFile,1048576).toString()),
            digest(JSON.stringify(preparation)))
          // Pool provenance is verified separately; the database observation contains only its original identity.
          expected=executionPoolGeneration(first,install,binding,assert).databaseFacts(preparation,physical)
        }
        if (!isDeepStrictEqual(await observe(name), expected)) fail('boot_persistent_state_unverified')
      }
      const engine = engineStorage(), originalEngine = initialFacts('engine')
      if (engine.data_dev !== originalEngine?.data_dev || engine.data_inode !== originalEngine?.data_inode
        || engine.data_mode !== originalEngine?.data_mode) fail('boot_engine_storage_unverified')
      const originalConfig = step(current, 'runtime_directories')?.facts?.persistent_config_sha256
        ?? step(persistentPredecessor, 'runtime_directories')?.facts?.persistent_config_sha256
      if ((persistentPredecessor || step(current, 'host_network')) && originalConfig === undefined
        || originalConfig !== undefined && protectedConfig() !== originalConfig) fail('boot_persistent_state_unverified')
      if (!step(current, 'host_network')) {
        priorNetwork = read(hostFile, 1024)
        const source = { ...binding, boot_id: persistentPredecessor?.binding.boot_id ?? context.source_boot_id }
        const original = parseExecutionHostNamespace(JSON.parse(priorNetwork.toString()), source)
        const recorded = persistentPredecessor ? step(persistentPredecessor, 'host_network')?.facts
          : initialFacts('configuration')
        const actual = persistentPredecessor ? diskFacts(['host-netns.json']) : fingerprint({ files: diskFacts(files), host_namespace: original })
        if (!isDeepStrictEqual(actual, recorded)) fail(persistentPredecessor
          ? 'boot_host_network_record_unverified' : 'boot_persistent_state_unverified')
        verifyUnboundHostNetwork()
      }
      if (!step(current, 'object_capacity')) {
        priorCapacity = read(objectFile, 8192)
        const recorded = persistentPredecessor ? step(persistentPredecessor, 'object_capacity')?.facts : initialFacts('object_capacity')
        if (!isDeepStrictEqual(recorded, diskFacts(['object-capacity.json']))) fail('boot_object_capacity_record_unverified')
      }
      if (!current?.steps.length) {
        const runtime = ['/sys/fs/cgroup' + base, ...runtimeDirectories.map(([target]) => target)]
        if (runtime.some(target => !absent(target))
          || fs.readdirSync('/run/crabot-execution-control').some(name => name !== 'service.lock')) fail('platform_runtime_conflict')
        for (const name of Object.values(executionUnitNames)) if ((await show(name)).MainPID !== '0') fail('platform_runtime_conflict')
      }
      blockedUids = blockedAccounts()
      assert()
    }
    const { OpenSandboxCreationJournal } = await import('../../crabot-core/dist/execution-opensandbox-creation.js')
    const { ExecutionDomainDeletionSource } = await import('../../crabot-core/dist/execution-domain-deletion-source.js')
    const backendFacts = async (context, publish = false) => {
      const pinned = await imageFacts(), listing = await docker(['ps', '--all', '--no-trunc', '--format', '{{.ID}}'])
      const ids = listing ? listing.split('\n') : []
      if (ids.length > slots * 2 || ids.some(id => !/^[a-f0-9]{64}$/.test(id))) fail('boot_backend_unverified')
      const hostFields = ['RestartPolicy', 'Privileged', 'CgroupParent', 'Memory', 'MemorySwap', 'NanoCpus', 'PidsLimit']
      const host = hostFields.map(field => JSON.stringify(field) + ':{{json .HostConfig.' + field + '}}').join(',')
      const template = '{"id":{{json .Id}},"user":{{json .Config.User}},"labels":{{json .Config.Labels}},"state":{{json .State}},"host":{' + host + '},"image":{{json .Image}}}'
      const observed = []
      for (const id of ids) {
        const object = JSON.parse(await docker(['container', 'inspect', '--format', template, id]))
        if (object.id !== id) fail('boot_backend_unverified')
        observed.push(object)
      }
      const store = new ExecutionPlatformState(state, profile.state_limits, assert, true)
      try {
        let originals = store.list('domain')
        if (recoverInstances.kind === 'pool' && observed.length) {
          const { readExecutionPoolBootDomains } = await import('../../crabot-core/dist/execution-pool-prior-boot-objects.js')
          originals = readExecutionPoolBootDomains({ context, plans: state + '/plans', egressImage: imageSet.images.egress.id, assertCurrent: assert },
            new Set(observed.map(object => object.labels?.['crabot.domain_id'])), {
              domains: originals, leases: store.list('pool_lease'), slots: store.list('work_slot'), commitments: store.list('commitment'),
            })
        }
        const domains = new Map(originals.map(row => [row.domain_id, row]))
        const verifiedPlans = new Map()
        const planFor = id => {
          if (verifiedPlans.has(id)) return verifiedPlans.get(id)
          const plan = JSON.parse(read(state + '/plans/domain-' + id + '.json', 65536).toString())
          new OpenSandboxCreationJournal(state + '/plans', plan).verifyOriginalForBoot(domains.get(id), binding.boot_id, binding.core_id)
          verifiedPlans.set(id, plan)
          return plan
        }
        const deletionFor=id=>{
          const plan=planFor(id),domain=domains.get(id),creator=new OpenSandboxCreationJournal(state+'/plans',plan)
          const creation=creator.load(domain).initial
          if(creation.version!==2)fail('boot_backend_unverified')
          return new ExecutionDomainDeletionSource(state+'/plans',domain,plan,creation,creator.receipt(creation)?.initial??null,assert,imageSet.images.egress.id).read()?.objects
        }
        const { retained_object_ids, ...proof } = proveBootInventory(observed, originals, planFor, imageSet.images.egress.id, !!interrupted,deletionFor)
        const inventory = JSON.stringify({ version: 1, binding: context.binding, operation_id: context.operation_id,
          object_ids: retained_object_ids }) + '\n'
        if (Buffer.byteLength(inventory) > bootInventoryMaximum) fail('boot_backend_unverified')
        assert()
        if (publish) create(bootInventoryFile, inventory)
        if (!read(bootInventoryFile, bootInventoryMaximum).equals(Buffer.from(inventory))) fail('boot_backend_unverified')
        return { image_sha256: pinned.sha256, ...proof, inventory_record_sha256: digest(inventory) }
      } finally { store.close() }
    }
    const instanceContext = context => {
      if (!isDeepStrictEqual(blockedAccounts(), blockedUids)) fail('maintenance_unverified')
      return { context, profile, registry, blockedUids: [...blockedUids], objects: objects(), node:installed.programs.node,native,
        assertOwner:()=>{assert();if(!isDeepStrictEqual(blockedAccounts(),blockedUids))fail('maintenance_unverified')} }
    }
    const bootFacts = async (name, context) => {
      assert()
      if (name === 'runtime_directories') {
        const paths = runtimeDirectories.map(([target, mode]) => {
          protectedPath(target, true)
          if ((fs.statSync(target).mode & 0o7777) !== mode) fail('platform_runtime_conflict')
          return { target, mode, ...stat(target) }
        })
        return { ...fingerprint(paths), persistent_config_sha256: protectedConfig() }
      }
      if (name === 'host_network') { readExecutionHostNamespace(binding);return diskFacts(['host-netns.json']) }
      if (name === 'backend_images') return backendFacts(context)
      if (name === 'instances') {
        const { instances, instances_sha256 } = await recoverInstances.verify(instanceContext(context))
        return { instances, instances_sha256 }
      }
      return observe(name)
    }
    await prepareExecutionBoot(install, recovery, binding, {
      preflight: bootPreflight,
      ...(recoverInstances.kind === 'pool' ? {preflightPoolInterrupted:async(context,source)=>{
        assert()
        if (!isDeepStrictEqual(source,predecessor)) fail('boot_persistent_state_unverified')
        recoverInstances.verifyInterruptedSource(instanceContext(context),source)
        assert()
      }} : {}),
      preflightInterrupted: async (context, source) => {
        assert()
        if (deployment_mode === 'system') {
          const operations = new SystemOperationStore(registry), maintenance = operations.maintenance()
          operations.assertIdle()
          if (maintenance) {
            const completed = operations.completion(maintenance.id)
            if (completed?.phase !== 'completed' || !Array.isArray(completed.results)
              || completed.results.some(row => row.state === 'unknown' || row.code === 'CRABOT_SYSTEM_USER_UNKNOWN')) fail('maintenance_unverified')
          }
        }
        if (!isDeepStrictEqual(source.previous, predecessor) || !isDeepStrictEqual(source.interrupted, interrupted)) fail('boot_persistent_state_unverified')
        try { recoverInstances.verifyInterruptedSource(instanceContext(context), source.previous) }
        catch { assert();fail('boot_source_unverified') }
        assert()
      },
      dispatch: async (name, context) => {
        stage = name;assert()
        if (name === 'runtime_directories') {
          for (const [target, mode] of runtimeDirectories) directory(target, mode)
        } else if (name === 'host_network') await bindHostNetwork(priorNetwork)
        else if (name === 'object_capacity') replace(objectFile, await objectCapacity(), priorCapacity, 8192)
        else if (name === 'instances') await recoverInstances.restore(instanceContext(context))
        else if (name === 'backend_images') return backendFacts(context, true)
        else return apply(name)
        return bootFacts(name, context)
      },
      resume: async (name, context) => {
        if (name === 'instances') {
          stage = name
          await recoverInstances.restore(instanceContext(context))
        }
      },
      observe: async (name, context, original) => {
        stage = name
        // Shared effects need the original dispatch receipt. The instance verifier owns its own persisted proof.
        return original === undefined && name !== 'instances' && name !== 'backend_images' ? null : bootFacts(name, context)
      },
    }, assert, sourceBootSha256)
    if (deployment_mode === 'system' && !bootCoordinator && !current && initial.binding.boot_id !== binding.boot_id && await executionManagerState() === 'starting') {
      const bootUnit = await activeExecutionBootInvocation()
      assert()
      if (bootUnit?.pid === process.pid) {
        const { operation_id, binding: target, source_boot_id } = recovery.read().current
        recoverInstances.armAutostart(instanceContext({ operation_id, binding: target, source_boot_id }), bootUnit.invocation_id)
      }
    }
  }
  const prepareUpgrade = async first => {
    const { plan, source, target, assertJob, confirmSourceStopped } = upgrade
    assertJob();await confirmSourceStopped();assert()
    if (target.digest !== binding.profile_sha256 || plan.target.id !== binding.core_id) fail('maintenance_unverified')
    const [{ ExecutionPlatformUpgradeJournal, executionPlatformUpgradeFile, prepareExecutionUpgrade, readExecutionUpgradeLedger,
      rebindExecutionUpgradeLedger }, { ExecutionPlatformBootJournal, executionBootRecoveryFile, assertExecutionBootPrepared, bootDigest },
      { installedExecutionProvisioning },{executionPoolGeneration},{readExecutionPoolStock},{readInstalledExecutionPoolUpgrade},
      {rebindExecutionPoolUpgradeLedger},{LinuxExecutionObjectCapacity}] = await Promise.all([
      import('../../crabot-core/dist/execution-platform-upgrade.js'), import('../../crabot-core/dist/execution-platform-boot.js'),
      import('../../crabot-core/dist/execution-installed-provisioning.js'),
      import('../../crabot-core/dist/execution-pool-generation.js'),import('../../crabot-core/dist/execution-pool-stock.js'),
      import('../../crabot-core/dist/execution-installed-pool-upgrade.js'),import('../../crabot-core/dist/execution-platform-pool-upgrade.js'),
      import('../../crabot-core/dist/execution-linux-object-capacity.js'),
    ])
    const owned = () => { assert();assertJob() }
    const journal = new ExecutionPlatformUpgradeJournal(executionPlatformUpgradeFile, owned)
    const boot = new ExecutionPlatformBootJournal(executionBootRecoveryFile, owned)
    const previous = journal.read(), bootRecord = boot.read(), initial = first.read()
    const continuing = previous?.target.operation_id === plan.id
    const original = continuing ? previous.source : previous?.target ?? initial
    const sourceBinding = { boot_id: binding.boot_id, core_id: plan.source.id, profile_sha256: source.digest }
    if (original?.binding.core_id !== sourceBinding.core_id || original.binding.profile_sha256 !== sourceBinding.profile_sha256
      || continuing && previous.target.binding.boot_id !== binding.boot_id) fail('maintenance_unverified')
    const poolGeneration=deployment_mode==='system'?executionPoolGeneration(first,{read:()=>original},sourceBinding,owned):null
    const poolStock=poolGeneration?readExecutionPoolStock(state,source.profile,sourceBinding,poolGeneration,installed.programs.node,owned):null
    if(poolStock)readExecutionPoolStock(state,profile,sourceBinding,poolGeneration,installed.programs.node,owned)
    const poolFacts=poolStock?poolGeneration.facts(poolStock.first,poolStock.stock):null
    for (const name of ['state', 'account', 'credentials']) {
      let expected=original.steps.find(row => row.step === name)?.facts
      if(name==='state'&&poolFacts&&expected){
        const {pool_preparation_sha256,pool_boot_source_record_sha256,pool_boot_source_attempt_sha256,...database}=expected
        expected=database
      }
      if (!isDeepStrictEqual(await observe(name), expected)) fail('boot_persistent_state_unverified')
    }
    if (!continuing) {
      assertExecutionBootPrepared({ read: () => original }, boot, sourceBinding)
      journal.begin(initial, original, binding, plan.id, bootRecord ? bootDigest(bootRecord) : null)
    }
    const instanceProof = async (store, material, mixed = false) => {
      owned()
      if(fs.readdirSync(state+'/plans').some(name=>name.startsWith('deletion-source-')))fail('maintenance_unverified')
      if (!read('/sys/fs/cgroup' + role('helpers').cgroup_path + '/cgroup.events', 1024, false)
        .toString().split('\n').includes('populated 0')) fail('maintenance_unverified')
      if(poolStock){
        await new LinuxExecutionObjectCapacity(state,owned).verifyProtection();owned()
        return readInstalledExecutionPoolUpgrade(store,material.profile,poolStock,objects(),registry,installed.programs.node,native,owned,
          mixed?target.profile:undefined)
      }
      const observed = readExecutionUpgradeLedger(store, registry.read(), material.profile, binding.boot_id)
      const verifier = installedExecutionProvisioning(material.profile, objects(), registry, owned)
      for (const { plan: account, provision, control, work_slots } of observed) {
        if (!account.account.enabled) continue
        const expected = { control, work_slots }
        const actual = await verifier.observe(account, provision, owned)
        if (!actual || !isDeepStrictEqual(actual.control, expected.control)
          || actual.work_slots.some(slot => !expected.work_slots.some(value => isDeepStrictEqual(slot, value)))
          || actual.work_slots.length !== expected.work_slots.length) fail('maintenance_unverified')
        for (const slot of [control, ...work_slots]) if (!read('/sys/fs/cgroup' + slot.parent.cgroup_path + '/cgroup.events', 1024, false)
          .toString().split('\n').includes('populated 0')) fail('maintenance_unverified')
      }
      owned()
      return observed
    }
    const credentials = JSON.parse(read(state + '/platform-key.json', 1024).toString())
    if (credentials.version !== 1 || !/^[a-f0-9]{64}$/.test(credentials.api_key)) fail()
    const currentConfig = { 'daemon.json': JSON.stringify(daemonConfig(root)) + '\n',
      'server.toml': serverConfig(imageSet, credentials.api_key) }
    const oldConfig = { 'daemon.json': JSON.stringify(daemonConfig(source.root)) + '\n',
      'server.toml': serverConfig(source.images, credentials.api_key) }
    const oldUnits = Object.fromEntries(Object.entries(source.units).map(([kind, text]) => [executionUnitNames[kind], text]))
    oldUnits[executionBootUnitName] = source.boot
    const oldInventory = bootRecord?.current.steps.find(row => row.step === 'backend_images')?.facts?.inventory_record_sha256
    const changeConfig = async () => {
      readExecutionHostNamespace(sourceBinding)
      for (const [name, content] of Object.entries(oldConfig)) {
        if (read(state + '/' + name, 32768).toString() !== content) fail('boot_persistent_state_unverified')
      }
      for (const [name, content] of Object.entries(oldUnits)) {
        if (read('/etc/systemd/system/' + name, 32768, false).toString() !== content) fail('platform_unit_conflict')
      }
      if (await docker(['ps', '--all', '--no-trunc', '--format', '{{.ID}}'])) fail('boot_backend_unverified')
      for (const kind of ['server', 'uplink', 'engine']) {
        const name = executionUnitNames[kind], before = await show(name)
        if (read('/etc/systemd/system/' + name, 32768, false).toString() !== oldUnits[name]
          || !before.ControlGroup || !/^[1-9][0-9]*$/.test(before.MainPID)) fail('service_unverified')
        const originalPeer = native.inspectProcess(Number(before.MainPID))
        if (!originalPeer) fail('service_unverified')
        await run('/usr/bin/systemctl', ['stop', name], 95000)
        const after = await show(name), events = '/sys/fs/cgroup' + before.ControlGroup + '/cgroup.events'
        if (after.MainPID !== '0' || isDeepStrictEqual(originalPeer, native.inspectProcess(originalPeer.pid))
          || !absent(events) && !read(events, 1024, false).toString().split('\n').includes('populated 0')) fail('service_unverified')
      }
      if (!absent(bootInventoryFile)) {
        if (digest(read(bootInventoryFile, bootInventoryMaximum)) !== oldInventory) fail('boot_backend_unverified')
        owned();fs.unlinkSync(bootInventoryFile)
      }
      const metadata = state + '/host-netns.json', originalMetadata = read(metadata, 1024)
      const network = readExecutionHostNamespace(sourceBinding)
      replace(metadata, { ...network, ...binding }, originalMetadata, 1024)
      for (const [name, content] of Object.entries(currentConfig)) {
        if (content !== oldConfig[name]) replace(state + '/' + name, content, Buffer.from(oldConfig[name]), 32768)
      }
    }
    const engineBefore = original.steps.find(row => row.step === 'engine')?.facts
    const checkUpgradeStep = async step => {
      stage = step;owned()
      if (step === 'state') {
        const dispatching=journal.read()?.target.steps.find(row=>row.step==='state')?.status==='dispatching'
        const store = new ExecutionPlatformState(state, profile.state_limits, owned, !(poolStock&&dispatching))
        try {
          if(poolStock&&dispatching)rebindExecutionPoolUpgradeLedger(store,await instanceProof(store,source,true),profile)
          await instanceProof(store,target)
        } finally { store.close() }
      } else if (step === 'configuration') {
        for (const [name, content] of Object.entries(currentConfig)) {
          if (read(state + '/' + name, 32768).toString() !== content) fail('boot_persistent_state_unverified')
        }
      } else if (step === 'engine') {
        const current = engineStorage()
        if (!engineBefore || Object.keys(current).some(key => current[key] !== engineBefore[key])) fail('boot_engine_storage_unverified')
      }
      const facts=await observe(step)
      return step==='state'&&poolFacts?{...facts,...poolFacts}:facts
    }
    await prepareExecutionUpgrade(journal, plan.id, binding, {
      apply: async step => {
        stage = step;owned()
        if (step === 'state') {
          const store = new ExecutionPlatformState(state, source.profile.state_limits, owned)
          try {
            if(poolStock)rebindExecutionPoolUpgradeLedger(store,await instanceProof(store,source,true),profile)
            else rebindExecutionUpgradeLedger(store,await instanceProof(store,source),profile)
          } finally { store.close() }
        } else if (step === 'configuration') {
          await changeConfig()
          // The source Root and all backend trees have exited. Retired cache still counts toward the unchanged object ceiling.
          if (!await new LinuxExecutionObjectCapacity(state, owned).recoverRetiredInfrastructureCache()) {
            console.warn('[crabot-execution] 原基础服务缓存尚未收口；后续启动仍按实际对象容量核验，不放宽限额。')
          }
          owned()
        } else if (step === 'units') {
          for (const [name, content] of Object.entries(oldUnits)) {
            const file = '/etc/systemd/system/' + name
            if (read(file, 32768, false).toString() !== content) fail('platform_unit_conflict')
            if (definitions[name] !== content) replace(file, definitions[name], Buffer.from(content), 32768, 0o644)
          }
          await run('/usr/bin/systemctl', ['daemon-reload'])
        } else if (['security_policy', 'engine', 'images', 'uplink', 'server'].includes(step)) {
          await apply(step)
        }
      },
      observe: checkUpgradeStep,
    }, owned)
  }
  try {
    await preflight()
    directory('/run/crabot-execution-control', 0o755)
    owner = acquireExecutionPlatformOwner(native)
    const journal = new ExecutionPlatformInstallJournal(executionInstallFile, assert)
    if (upgrade) {
      await prepareUpgrade(journal)
      return
    }
    const driver = { preflight, assertFresh: async () => {
      if (!absent(state)) fail('original_state_without_install_record')
      for (const name of Object.keys(definitions)) if (!absent('/etc/systemd/system/' + name)
        || !absent('/run/systemd/transient/' + name) || !absent('/etc/systemd/system/' + name + '.d')) fail('platform_unit_conflict')
      for (const target of ['/sys/fs/cgroup' + base, '/run/crabot-execution-startup', '/run/crabot-execution-engine', '/run/crabot-execution-domains', '/run/crabot-execution-workspaces']) {
        if (!absent(target)) fail('platform_runtime_conflict')
      }
      if (fs.readdirSync('/run/crabot-execution-control').some(name => name !== 'service.lock')) fail('platform_runtime_conflict')
      const accounts = await run('/usr/bin/getent', ['passwd'])
      if (accounts.split('\n').some(row => row.startsWith(accountName + ':'))) fail('account_conflict')
      const groups = await run('/usr/bin/getent', ['group'])
      if (groups.split('\n').some(row => row.startsWith(accountName + ':'))) fail('account_conflict')
    }, apply, verify: async (step, original) => { stage = step;assert();if (!isDeepStrictEqual(await observe(step), original)) fail();assert() } }
    let result
    if (recoverInstances) result = await restoreBoot(journal)
    else {
      if (deployment_mode === 'user') {
        const { prepareLinuxUserExecutionPlatformPrefix } = await import('../../crabot-core/dist/execution-platform-install.js')
        const { linuxUserBaseFile, prepareLinuxUserBaseAnchor } = await import('../../crabot-core/dist/linux-user-execution-base-anchor.js')
        // The full immutable selection was verified immediately before taking this writer.
        await prepareLinuxUserExecutionPlatformPrefix(journal, { ...driver, preflight: async () => { assert();return binding } }, assert)
        stage = 'user_base_anchor'
        const original = await prepareLinuxUserBaseAnchor(linuxUserBaseFile, () => journal.read(), binding, {
          assertIdle: async () => {
            const facts = await show(executionUnitNames.anchor)
            if (facts.MainPID !== '0' || facts.ControlGroup || facts.InvocationID && !/^0{32}$/.test(facts.InvocationID)) fail('user_base_anchor_unverified')
          },
          start: () => apply('anchor'), observe: () => serviceFacts('anchor'),
        }, assert)
        driver.apply = async step => {
          if (step !== 'anchor') return apply(step)
          stage = 'anchor'
          const current = await serviceFacts('anchor')
          if (!isDeepStrictEqual(current, original)) fail('user_base_anchor_unverified')
          return current
        }
      }
      result = await prepareExecutionPlatform(journal, driver, assert)
    }
    if (deployment_mode === 'system' && !recoverInstances) {
      stage = 'pool_preparation';assert()
      const [{ ExecutionSlotPoolPreparationJournal, prepareInstalledExecutionSlotPools }, { installedExecutionSlotPoolNative }] = await Promise.all([
        import('../../crabot-core/dist/execution-slot-pool-preparation.js'), import('../../crabot-core/dist/execution-installed-slot-pool-native.js'),
      ])
      const poolJournal = new ExecutionSlotPoolPreparationJournal(state + '/pool-preparation.json', profile, binding, assert)
      const store = new ExecutionPlatformState(state, profile.state_limits, assert)
      try { await prepareInstalledExecutionSlotPools(poolJournal, profile, binding, store,
        installedExecutionSlotPoolNative(profile, objects(), poolJournal, assert), assert) }
      finally { store.close() }
      assert()
    }
    owner.release();owner = undefined
    // One explicit infrastructure start, never a business replay or an automatic retry loop.
    stage = 'control_start'
    await run('/usr/bin/systemctl', ['start', executionUnitNames.control], 90000)
    const { connectExecutionStartup } = await import('../../crabot-core/dist/execution-startup-client.js')
    await waitForExecutionControlPublication(requestMs => connectExecutionStartup('/run/crabot-execution-startup',
      native.inspectPeerCredentials, { inFlight: 1, frameBytes: 8192, pendingBytes: 16392, requestMs }), assert)
    console.log(recoverInstances
      ? '[crabot-execution] 本次开机恢复收据已核验，正式控制入口已发布。'
      : '[crabot-execution] 平台首次准备已完成，正式控制入口已核验。可以继续开通实例。')
    return result
  } catch (error) {
    if (error && typeof error === 'object' && Object.isExtensible(error)) error.install_step ??= stage
    throw error
  } finally { owner?.release() }
}
