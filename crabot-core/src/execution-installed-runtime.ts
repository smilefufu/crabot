import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import type { WorkerProcessIdentity } from 'crabot-shared'
import type { LinuxExecutionObjectCapacityProfile } from './execution-linux-object-types.js'
import type { ExecutionBackendRoleLimit } from './execution-opensandbox-types.js'
import { isQualifiedLinuxExecutionArchitecture, parseLinuxExecutionInstalledProfile, type LinuxExecutionPlatformServiceRole } from './execution-installed-profile.js'
import { executionUnitNames, linuxExecutionControlArgument, renderLinuxExecutionUnits } from './execution-installed-units.js'
import { recoverInstalledExecutionCatalog } from './execution-installed-catalog.js'
import { LinuxExecutionServiceAuthority } from './execution-linux-service-authority.js'
import type { LinuxUserBaseAnchorFacts } from './linux-user-execution-base-anchor.js'
import { LinuxExecutionObjectCapacity } from './execution-linux-object-capacity.js'
import { ExecutionPlatformState } from './execution-platform-state.js'
import { PrivateExecutionJournal } from './private-execution-journal.js'
import { createLinuxExecutionServices, createMacUserGuestExecutionServices } from './execution-linux-service.js'
import { ExecutionOpenSandboxClient } from './execution-opensandbox-client.js'
import { ExecutionControlError } from './execution-control-protocol.js'
import { createLinuxExecutionProviderResolver } from './execution-linux-provider-egress.js'
import { installedExecutionProvisioning } from './execution-installed-provisioning.js'
import { recoverInstalledExecutionPoolCatalog } from './execution-installed-pool-catalog.js'
import { installedExecutionPoolAccountWorkspace } from './execution-installed-pool-account-workspace.js'
import { readExecutionPoolStock } from './execution-pool-stock.js'
import { readInstalledExecutionPoolGeneration,type ExecutionPoolGeneration } from './execution-pool-generation.js'
import { installedBootInstances } from './execution-installed-boot-instances.js'
import { installedBootPools } from './execution-installed-boot-pools.js'
import type { ExecutionBootContext } from './execution-platform-boot.js'
import { ExecutionPlatformBootJournal, executionBootRecoveryFile } from './execution-platform-boot.js'
import type { ExecutionControlStatus } from './execution-control-types.js'
import { isDeepStrictEqual } from 'node:util'

type Dependencies = Parameters<typeof createLinuxExecutionServices>[1]
interface InstalledRuntime {
  deployment_mode?: 'system' | 'user'
  root: string
  core_id: string
  python: string
  programs: Parameters<typeof createLinuxExecutionServices>[0]['programs'] & { helper: string }
  native: Dependencies['native']
  registry: Dependencies['registry']
  captureUserPolicy?: Dependencies['captureUserPolicy']
  readUserSetting?: Dependencies['readUserSetting']
  userOwnerAvailable?: Dependencies['userOwnerAvailable']
  saveUserSetting?: Dependencies['saveUserSetting']
  uplink: { uid: number; gid: number }
  qualifyInstallation: Dependencies['qualifyInstallation']
  personalBase?: { anchor: LinuxUserBaseAnchorFacts; qualify: Dependencies['qualifyInstallation']; backendQualified: boolean }
  assertAvailable: Dependencies['assertAvailable']
  boot?: ExecutionBootContext
}
const state = '/var/lib/crabot-execution', platformGroup = '/crabot.slice/crabot-execution.slice'
const invalid = (): never => { throw new ExecutionControlError('NOT_READY') }
function read(file: string, maximum: number, privateFile: boolean): Buffer {
  if (fs.realpathSync(file) !== file) return invalid()
  for (let parent = path.dirname(file);; parent = path.dirname(parent)) {
    const s = fs.lstatSync(parent)
    if (!s.isDirectory() || s.uid !== 0 || s.mode & 0o022) return invalid()
    if (parent === '/') break
  }
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
  try {
    const s = fs.fstatSync(fd)
    if (!s.isFile() || s.uid !== 0 || s.nlink !== 1 || s.mode & (privateFile ? 0o077 : 0o022) || s.size > maximum) return invalid()
    const bytes = Buffer.alloc(maximum + 1);let size = 0, n = 0
    while (size < bytes.length && (n = fs.readSync(fd, bytes, size, bytes.length - size, null)) > 0) size += n
    if (size > maximum) return invalid()
    return bytes.subarray(0, size)
  } finally { fs.closeSync(fd) }
}
async function digest(file: string): Promise<string> {
  const sha = createHash('sha256')
  for await (const data of fs.createReadStream(file)) sha.update(data)
  return sha.digest('hex')
}

export function isInstalledDomainCreationProfile(id: string): boolean {
  return ['mcp-stdio-v1', 'schedule-script-v1', 'builtin-shell-v1', 'builtin-file-v1', 'workspace-git-v1'].includes(id)
}

/** Actual installed Root composition, called only under the two-surface listener's original OS lock. */
export function createInstalledLinuxExecutionServices(input: InstalledRuntime, generation: string, assertOwner: () => void) {
  return assembleInstalledServices(input,generation,assertOwner,createLinuxExecutionServices)
}

/** The private guest uses the same original local Root writer and keeps its administrator recovery publication. */
export function createInstalledMacGuestExecutionServices(input: InstalledRuntime, generation: string, assertOwner: () => void) {
  if (input.deployment_mode !== 'user' || process.platform !== 'linux' || process.getuid?.() !== 0 || process.geteuid?.() !== 0) return invalid()
  return assembleInstalledServices(input,generation,assertOwner,(configuration,dependencies,id,current) =>
    createMacUserGuestExecutionServices(configuration,dependencies,id,current,input.python,input.root),true)
}

async function assembleInstalledServices(input: InstalledRuntime, generation: string, assertOwner: () => void, createServices: typeof createLinuxExecutionServices, retainGuestUnknown = false) {
  assertOwner()
  let stage = 'verify_platform'
  try {
    if (process.platform !== 'linux' || process.getuid?.() !== 0 || process.geteuid?.() !== 0) return invalid()
    if (input.personalBase && (input.deployment_mode !== 'user' || input.boot)) return invalid()
    const { root, programs, native, registry } = input
    stage = 'verify_capacity_profile'
    const profileBytes = read(path.join(root, 'execution-profile.json'), 32768, false)
    const profile = parseLinuxExecutionInstalledProfile(JSON.parse(profileBytes.toString('utf8')))
    if (profile.arch !== (process.arch === 'x64' ? 'amd64' : process.arch)) return invalid()
    const units = renderLinuxExecutionUnits(root, profile, input.python, input.deployment_mode)
    stage = 'read_original_platform_identity'
    const objects = new PrivateExecutionJournal<LinuxExecutionObjectCapacityProfile>(state, 'object-capacity.json', 8192).initial
    const names = { platform: 'crabot-execution.slice', infrastructure: 'crabot-execution-infrastructure.slice', helpers: 'crabot-execution-helpers.slice' }
    for (const name of Object.keys(names) as (keyof typeof names)[]) {
      const scope = objects[name], group = name === 'platform' ? platformGroup : platformGroup + '/' + names[name]
      if (!scope || scope.parent !== names[name] || scope.cgroup_path !== group) return invalid()
    }
    const key = new PrivateExecutionJournal<{ version: 1; api_key: string }>(state, 'platform-key.json', 1024).initial
    if (!key || Object.keys(key).sort().join(',') !== 'api_key,version' || key.version !== 1 || !/^[a-f0-9]{64}$/.test(key.api_key)) return invalid()
    const uplinkAccount = new PrivateExecutionJournal<{ version: 1; uid: number; gid: number }>(state, 'uplink-account.json', 1024).initial
    if (!uplinkAccount || Object.keys(uplinkAccount).sort().join(',') !== 'gid,uid,version' || uplinkAccount.version !== 1
      || uplinkAccount.uid !== input.uplink.uid || uplinkAccount.gid !== input.uplink.gid) return invalid()
    const role = (kind: keyof typeof names): ExecutionBackendRoleLimit => ({ parent: objects[kind].parent,
      cgroup_path: objects[kind].cgroup_path, ...(kind === 'platform' ? profile.platform : profile[kind]) })
    const commands = {
      control: { path: path.join(root, 'bin/crabot'), argv: [path.join(root, 'bin/crabot'), linuxExecutionControlArgument(input.deployment_mode)], executable: programs.node },
      anchor: { path: '/usr/bin/sleep', argv: ['/usr/bin/sleep', 'infinity'], executable: '/usr/bin/sleep' },
      engine: { path: path.join(root, '.execution-runtime/bin/dockerd'), argv: [path.join(root, '.execution-runtime/bin/dockerd'), '--config-file=' + state + '/daemon.json'], executable: path.join(root, '.execution-runtime/bin/dockerd') },
      server: { path: path.join(root, 'bin/crabot'), argv: [path.join(root, 'bin/crabot'), '_execution-server'], executable: fs.realpathSync(input.python) },
      uplink: { path: path.join(root, 'bin/crabot'), argv: [path.join(root, 'bin/crabot'), '_execution-uplink'], executable: path.join(root, '.execution-runtime/bin/slirp4netns') },
    }
    const authorities = new Map<LinuxExecutionPlatformServiceRole, LinuxExecutionServiceAuthority>()
    stage = 'verify_fixed_services'
    for (const name of Object.keys(units) as LinuxExecutionPlatformServiceRole[]) {
      const parent = name === 'anchor' || name === 'uplink' ? 'platform' : 'infrastructure', command = commands[name]
      authorities.set(name, new LinuxExecutionServiceAuthority(native, { unit: executionUnitNames[name], fragment: '/etc/systemd/system/' + executionUnitNames[name],
        fragment_sha256: createHash('sha256').update(units[name]).digest('hex'), start: { path: command.path, argv: command.argv }, executable: command.executable,
        uid: name === 'uplink' ? input.uplink.uid : 0, gid: name === 'uplink' ? input.uplink.gid : 0, limits: profile.services[name],
        parent: role(parent), parent_identity: objects[parent].identity }, assertOwner))
    }
    const control = await authorities.get('control')!.claim(), anchor = await authorities.get('anchor')!.claim();assertOwner()
    if (!control || control.pid !== process.pid || !anchor) return invalid()
    // A warm restart can receive a stop before any work admission. Mount cleanup reads only
    // the original engine identity. A missing engine must not block the management surface.
    if (input.deployment_mode === 'system') {
      await authorities.get('engine')!.claim()
      assertOwner()
    }
    if (input.personalBase && !isDeepStrictEqual(authorities.get('anchor')!.currentResourceFacts(), input.personalBase.anchor)) return invalid()
    stage = 'verify_object_capacity'
    const capacity = new LinuxExecutionObjectCapacity(state, assertOwner)
    await capacity.verifyProtection();assertOwner()
    // A replacement MainPID is not proof that an old root producer in this unit has exited.
    const group = objects.infrastructure.cgroup_path + '/' + executionUnitNames.control
    const members = read('/sys/fs/cgroup' + group + '/cgroup.procs', 32768, false).toString('utf8').trim()
    if (members !== String(process.pid) || !read('/sys/fs/cgroup' + group + '/cgroup.stat', 8192, false).toString('utf8').split('\n').includes('nr_descendants 0')) return invalid()
    stage = 'recover_original_sql'
    const pooled = input.deployment_mode === 'system'
    const bootRepair = !pooled && input.boot ? installedBootInstances.openRepair({
      context: input.boot, profile, objects, registry, assertOwner, blockedUids: [],
    }) : undefined
    const poolBoot = pooled && input.boot ? installedBootPools.openRepair({context:input.boot,profile,objects,registry,assertOwner,blockedUids:[],
      node:programs.node,native}) : undefined
    const store = new ExecutionPlatformState(state, profile.state_limits, assertOwner, true)
    let catalog,poolWorkspaceBoot:ExecutionBootContext|undefined
    let poolGeneration:ExecutionPoolGeneration|undefined
    try {
      if (pooled) {
        const binding={core_id:input.core_id,profile_sha256:createHash('sha256').update(profileBytes).digest('hex'),boot_id:objects.platform.identity.boot_id}
        poolGeneration=readInstalledExecutionPoolGeneration(state,binding,assertOwner)
        const provenance=readExecutionPoolStock(state,profile,binding,poolGeneration,programs.node,assertOwner)
        if(input.boot&&!isDeepStrictEqual(provenance.boot?.context,input.boot))return invalid()
        poolWorkspaceBoot=provenance.boot?.context
        catalog=recoverInstalledExecutionPoolCatalog(provenance.journal,store,registry.read(),profile,objects,binding.boot_id,provenance.boot)
      } else catalog = { ...recoverInstalledExecutionCatalog(store, registry.read(), profile, objects.platform.identity.boot_id, bootRepair?.blocked()),
        slot_pool:undefined,poolBootSource:undefined }
    }
    finally { store.close() }
    const platform = { port: 18011, apiKey: key.api_key, engineSocket: '/run/crabot-execution-engine/engine.sock',
      timeoutMs: 5000, maxResponseBytes: 1048576, maxRequests: profile.admission.total }
    const inspection = new ExecutionOpenSandboxClient(platform)
    const peer = (name: LinuxExecutionPlatformServiceRole): WorkerProcessIdentity | null => authorities.get(name)!.current()
    const providerNetworkBinding = { boot_id: objects.platform.identity.boot_id, core_id: input.core_id,
      profile_sha256: createHash('sha256').update(profileBytes).digest('hex') }
    const { readExecutionHostNamespace } = require('../../scripts/lib/execution-host-namespace.mjs')
    const resolveProvider = createLinuxExecutionProviderResolver(input.uplink.uid, () => {
      assertOwner()
      readExecutionHostNamespace(providerNetworkBinding)
    })
    const checkBackendProtection = async (): Promise<Omit<ExecutionControlStatus, 'owner'>> => {
      assertOwner()
      if (input.personalBase?.backendQualified === false) return { state: 'not_ready', reason_codes: ['BACKEND_UNAVAILABLE'] }
      if (!isQualifiedLinuxExecutionArchitecture(process.arch)) return { state: 'not_ready', reason_codes: ['PROFILE_UNQUALIFIED'] }
      await Promise.all(['engine', 'server', 'uplink'].map(name => authorities.get(name as LinuxExecutionPlatformServiceRole)!.claim()));assertOwner()
      if (!peer('engine') || !peer('server') || !peer('uplink')) return { state: 'not_ready', reason_codes: ['BACKEND_UNAVAILABLE'] }
      try {
        const info = await inspection.engineInfo() as { CgroupVersion?: unknown; CgroupDriver?: unknown };assertOwner()
        if (info?.CgroupVersion !== '2' || info.CgroupDriver !== 'systemd') return { state: 'not_ready', reason_codes: ['BACKEND_UNAVAILABLE'] }
      } catch { assertOwner();return { state: 'not_ready', reason_codes: ['BACKEND_UNAVAILABLE'] } }
      return { state: 'ready', reason_codes: [] }
    }
    stage = 'assemble_control_graph'
    try {
      const provisioning = pooled ? undefined : installedExecutionProvisioning(profile, objects, registry, assertOwner)
      const bootJournal = input.boot ? new ExecutionPlatformBootJournal(executionBootRecoveryFile, assertOwner) : null
      const { parseExecutionImages } = require('../../scripts/lib/execution-images.mjs')
      const images = input.boot ? parseExecutionImages(JSON.parse(read(path.join(root, '.execution-images/manifest.json'), 8192, false).toString('utf8')), profile) : null
      const recoveryMaterial = input.boot ? {
        context: input.boot, profile_bytes: profileBytes, egressImage: images.images.egress.id,
        inventory: () => {
          assertOwner()
          const current = bootJournal!.read()?.current
          if (!current || current.phase !== 'prepared' || current.operation_id !== input.boot!.operation_id
            || current.source_boot_id !== input.boot!.source_boot_id || !isDeepStrictEqual(current.binding, input.boot!.binding)) return invalid()
          const step = current.steps.find(row => row.step === 'backend_images')
          const inventory = read('/run/crabot-execution-domains/boot-inventory.json', 1048576, true)
          const inventory_sha256 = createHash('sha256').update(inventory).digest('hex')
          if (step?.status !== 'completed' || step.facts?.inventory_record_sha256 !== inventory_sha256) return invalid()
          return { inventory, inventory_sha256 }
        },
        qualify: async () => {
          if (await input.qualifyInstallation() !== true) return false
          assertOwner()
          if (!read(path.join(root, 'execution-profile.json'), 32768, false).equals(profileBytes)
            || (await checkBackendProtection()).state !== 'ready') return false
          await inspection.verifyManagement();assertOwner()
          return read(path.join(root, 'execution-profile.json'), 32768, false).equals(profileBytes)
        },
        assertAvailable: (plan: { account: ReturnType<Dependencies['registry']['read']>[number] }) => {
          assertOwner()
          if (input.deployment_mode === 'user') registry.verifyAccount(plan.account)
          else {
            const { assertSystemControlAvailable } = require('../../scripts/lib/system-context.mjs')
            assertSystemControlAvailable(plan.account)
          }
        },
      } : undefined
      const priorBootRecovery: Dependencies['priorBootRecovery'] = !pooled && recoveryMaterial ? {
        ...recoveryMaterial, profile, sourceReceipt: (plan, original) => provisioning!.boot.source(plan, original),
      } : undefined
      const poolPriorBootRecovery: Dependencies['poolPriorBootRecovery'] = pooled&&recoveryMaterial ? {...recoveryMaterial,
        historicalNode:source=>poolGeneration!.historicalNode(programs.node,source)} : undefined
      const services = await createServices({ state, plans: state + '/plans', boot_id: objects.platform.identity.boot_id,
        deployment_mode: input.deployment_mode,
        programs, capacity: profile.capacity, instance_limits: catalog.instance_limits, baselines: catalog.baselines,
        work_slots: catalog.work_slots, controls: catalog.controls, slot_pool: catalog.slot_pool,work_slots_per_instance:profile.work_slots_per_instance,
        helper: { parent: role('helpers'), budget: profile.helper_budget, max_in_flight: profile.helper_concurrency,
          slots_max_bytes: profile.slots_max_bytes, node_path: programs.node, node_sha256: await digest(programs.node),
          program_path: programs.helper, program_sha256: await digest(programs.helper) },
        platform, resources: { installation: { runtime_directory: '/run/crabot-execution-domains', image: profile.image, arch: profile.arch, resolveProvider },
          inventory: { account: id => catalog.resources.get(id),
            profile: id => isInstalledDomainCreationProfile(id) ? profile.workload : undefined } },
        admission: profile.admission, wire: profile.wire, state_limits: profile.state_limits }, {
        native, registry, captureUserPolicy: input.captureUserPolicy, readUserSetting: input.readUserSetting,
        saveUserSetting: input.saveUserSetting, userOwnerAvailable: input.userOwnerAvailable, network: { anchor, engine: () => peer('engine'), backend: () => {
          if (input.personalBase?.backendQualified === false) return null
          const engine = peer('engine'), server = peer('server'), uplink = peer('uplink')
          return engine && server && uplink ? { engine, server, uplink, ...input.uplink } : null
        } },
        qualifyControl: async () => { assertOwner();return peer('control')?.pid === process.pid && !!peer('anchor') },
        qualifyInstallation: async () => {
          // This gate is used by the Core launcher and account provisioner. Work admission checks the backend separately.
          const result = await (input.personalBase?.qualify ?? input.qualifyInstallation)();assertOwner()
          return result === true && read(path.join(root, 'execution-profile.json'), 32768, false).equals(profileBytes)
        },
        checkPolicy: checkBackendProtection,
        assertAvailable: input.assertAvailable,
        coordinateBootAutostart: input.deployment_mode === 'user' ? undefined : (targets, current, run) => {
          const { coordinateSystemBootAutostart } = require('../../scripts/lib/system-boot-autostart.mjs')
          return coordinateSystemBootAutostart(objects.platform.identity.boot_id, targets, current, run)
        },
        provisioning, priorBootRecovery, poolPriorBootRecovery, bootRepair, poolBoot, poolBootSource:catalog.poolBootSource,
        poolAccounts: pooled ? installedExecutionPoolAccountWorkspace(profile, registry, assertOwner,poolWorkspaceBoot ? {
          context:poolWorkspaceBoot,node:programs.node,native,timeout_ms:profile.helper_budget.timeout_ms,
        } : undefined) : undefined, installedCoreId: input.core_id,
      }, generation, assertOwner)
      return { ...services, close: async () => { try { await services.close() } finally { inspection.close() } } }
    } catch (error) { inspection.close();throw error }
  } catch (error) {
    if (retainGuestUnknown && error instanceof ExecutionControlError && error.code === 'OUTCOME_UNKNOWN') throw error
    throw Object.assign(new ExecutionControlError('NOT_READY'), { root_stage: stage })
  }
}
