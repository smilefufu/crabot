import { isDeepStrictEqual } from 'node:util'
import { inspectMacGuestControlParent, listenMacUserGuestWork } from './macos-user-guest-work-authority.js'
import { launchMacGuestOrdinary } from './macos-user-guest-ordinary.js'
import { startMacUserGuestIngress } from './macos-user-guest-ingress.js'
import { macGuestRegisteredControl } from './macos-user-guest-registered-control.js'
import { observeLinuxExecutionWorkspaceAnchor } from './execution-linux-workspace-anchor.js'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { WorkerProcessIdentity } from 'crabot-shared'
import type { ExecutionResourceBaseline, ExecutionResourceVector } from './execution-resource-types.js'
import type { ExecutionControlContext, ExecutionSettingCheck } from './execution-control-dispatch.js'
import type { ExecutionControlStatus } from './execution-control-types.js'
import type { LinuxUserCorePolicy } from './execution-managed-core-types.js'
import type { UserSandboxChange, VerifiedUserSandboxSetting } from 'crabot-shared/dist/user-sandbox-setting.js'
import type { ExecutionControlLimits } from './execution-control-server.js'
import type { LinuxExecutionResourceHelperPolicy, OpenSandboxCreationBinding } from './execution-opensandbox-types.js'
import { DurableExecutionResourceLedger } from './durable-execution-resource-ledger.js'
import { DurableExecutionDomainRegistry } from './durable-execution-domain-registry.js'
import { LinuxExecutionSlots } from './execution-linux-slots.js'
import { LinuxExecutionResourceSupervisor } from './execution-linux-resource-supervisor.js'
import { LinuxExecutionManagedCoreLauncher } from './execution-managed-core-launcher.js'
import { LinuxExecutionManagedCoreAuthority } from './execution-managed-core-authority.js'
import { PrivateExecutionJournal, verifyPrivateExecutionJournalDirectory } from './private-execution-journal.js'
import { ExecutionResourceAdmission } from './execution-resource-admission.js'
import { ExecutionOpenSandboxClient } from './execution-opensandbox-client.js'
import { ExecutionOpenSandboxBackend } from './execution-opensandbox-backend.js'
import { LinuxExecutionResources } from './execution-linux-resources.js'
import { ExecutionDomainCoordinator } from './execution-domain-coordinator.js'
import { ExecutionDomainMetadataOwner } from './execution-domain-metadata-owner.js'
import { ExecutionControlAuthority } from './execution-control-authority.js'
import { ExecutionControlDispatch } from './execution-control-dispatch.js'
import { ExecutionControlServer } from './execution-control-server.js'
import { ExecutionStartupControl, hasUnsettledExecutionWork } from './execution-startup-control.js'
import { ExecutionStartupServer } from './execution-startup-server.js'
import { ExecutionControlError } from './execution-control-protocol.js'
import { LinuxExecutionManagementNetwork } from './execution-linux-network.js'
import { ExecutionPlatformState } from './execution-platform-state.js'
import type { ExecutionPlatformStoreLimits } from './execution-platform-state-types.js'
import { hasExecutionInstanceProvisionShape } from './execution-platform-state-types.js'
import { executionAccountBinding } from './execution-account-binding.js'
import { SqliteExecutionResourceLedger } from './sqlite-execution-resource-ledger.js'
import { SqliteExecutionDomainRegistry } from './sqlite-execution-domain-registry.js'
import { SqliteExecutionRecordJournal } from './sqlite-execution-record-journal.js'
import { LinuxExecutionInstanceProvisioner } from './execution-linux-instance-provisioner.js'
import { ExecutionPoolAccountProvisioner } from './execution-pool-account-provisioner.js'
import { isOriginalExecutionPoolAccount } from './execution-installed-pool-accounts.js'
import type { LinuxExecutionAccount, LinuxExecutionWorkspaceAccount } from './execution-linux-resources.js'
import type { LinuxExecutionSlotPoolConfiguration } from './execution-control-pool-types.js'
import { copyLinuxExecutionPoolSlot } from './execution-resource-pool-slot.js'
import { stageExecutionControlPoolCore } from './execution-control-pool-core-state.js'
import { stageExecutionWorkPoolDomain } from './execution-work-pool-domain-state.js'
import { LinuxExecutionControlPool } from './execution-linux-control-pool.js'
import { LinuxExecutionWorkPool } from './execution-linux-work-pool.js'
import { SystemExecutionTurns } from './execution-system-turns.js'
import { LinuxExecutionWorkCpu } from './execution-linux-work-cpu.js'
import { LinuxExecutionObjectCapacity } from './execution-linux-object-capacity.js'
import type { LinuxExecutionManagedCoreDiagnostic } from './execution-managed-core-types.js'
import { ExecutionManagedCoreDiagnostics } from './execution-managed-core-diagnostics.js'
import type { installedBootInstances } from './execution-installed-boot-instances.js'
import type { installedBootPools } from './execution-installed-boot-pools.js'
import { ExecutionPriorBootInstanceRecovery } from './execution-prior-boot-recovery.js'
import { executionPriorBootSettlementsDirectory } from './execution-prior-boot-settlement-journal.js'
import type { ExecutionPoolBootSlotSource } from './execution-pool-boot-types.js'
import { ExecutionPoolPriorBootInstanceRecovery } from './execution-pool-prior-boot-recovery.js'
import { executionPoolPriorBootSettlementsDirectory } from './execution-pool-prior-boot-settlement-journal.js'
import type { ExecutionPoolInstancePriorBootSource } from './execution-pool-prior-boot-types.js'
import type { ExecutionPoolInstancePriorBootSettlement } from './execution-platform-state-types.js'

type CoreConfiguration = ConstructorParameters<typeof LinuxExecutionManagedCoreLauncher>[0]
type Account = CoreConfiguration['account']
type Native = ConstructorParameters<typeof LinuxExecutionManagedCoreAuthority>[0] & { inspectPeer(fd: number): WorkerProcessIdentity | null }
interface SharedConfiguration {
  deployment_mode?: 'system' | 'user'
  state: string
  plans: string
  boot_id: string
  programs: { node: string; controller: string; core: string }
  capacity: ExecutionResourceVector
  instance_limits: ReadonlyMap<string, ExecutionResourceVector>
  baselines: ReadonlyArray<ExecutionResourceBaseline>
  work_slots: ConstructorParameters<typeof LinuxExecutionSlots>[2]
  controls: ReadonlyArray<Omit<CoreConfiguration, 'node' | 'controller_entry' | 'core_entry'>>
  slot_pool?: LinuxExecutionSlotPoolConfiguration
  work_slots_per_instance?: number
  helper: LinuxExecutionResourceHelperPolicy
  platform: ConstructorParameters<typeof ExecutionOpenSandboxClient>[0]
  resources: { installation: ConstructorParameters<typeof LinuxExecutionResources>[0]; inventory: {
    account(instance_id: string): LinuxExecutionAccount | LinuxExecutionWorkspaceAccount | undefined
    profile: ConstructorParameters<typeof LinuxExecutionResources>[1]['profile']
  } }
  admission: { total: number; per_instance: number; wait_ms: number }
  wire: { control: ExecutionControlLimits; startup: ExecutionControlLimits }
}
export type LinuxExecutionServiceConfiguration = SharedConfiguration & { state_limits: ExecutionPlatformStoreLimits }
type LegacyConfiguration = SharedConfiguration & { records: { ledger_bytes: number; domain_bytes: number; slot_bytes: number } }
type Storage = { kind: 'sqlite'; limits: ExecutionPlatformStoreLimits; coreId: string } | { kind: 'legacy'; records: LegacyConfiguration['records'] }
interface Dependencies {
  native: Native
  registry: { read(): ReadonlyArray<Account>; verifyAccount(account: Account): Pick<Account, 'uid' | 'gid' | 'user' | 'home'> }
  captureUserPolicy?: ConstructorParameters<typeof LinuxExecutionManagedCoreLauncher>[2]['captureUserPolicy']
  readUserSetting?(uid: number, running: LinuxUserCorePolicy): VerifiedUserSandboxSetting
  userOwnerAvailable?(uid: number): boolean
  saveUserSetting?(uid: number, running: LinuxUserCorePolicy, change: Readonly<UserSandboxChange>,
    check: ExecutionSettingCheck, assertCurrent: () => void): Promise<VerifiedUserSandboxSetting>
  network: {
    anchor: WorkerProcessIdentity
    engine?(): WorkerProcessIdentity | null
    backend(): { engine: WorkerProcessIdentity; server: WorkerProcessIdentity; uplink: WorkerProcessIdentity; uid: number; gid: number } | null
  }
  qualifyControl(): Promise<boolean>
  qualifyInstallation(): Promise<boolean>
  checkPolicy(context: ExecutionControlContext): Promise<Omit<ExecutionControlStatus, 'owner'>>
  assertAvailable(peer: WorkerProcessIdentity, uid: number, method: 'start_core' | 'stop_core' | 'prepare_instance' | 'recover_instance'): void | Promise<void>
  diagnose?(value: LinuxExecutionManagedCoreDiagnostic): void
  provisioning?: Pick<ConstructorParameters<typeof LinuxExecutionInstanceProvisioner>[2], 'resolve' | 'prepare' | 'observe' | 'verifyWorkspaceSource'>
  poolAccounts?: Pick<ConstructorParameters<typeof ExecutionPoolAccountProvisioner>[2], 'resolve' | 'prepare' | 'observe'>
  workCpu?: Pick<LinuxExecutionWorkCpu, 'ready' | 'apply'>
  poolBootSource?(store: ExecutionPlatformState, baseline_id: string): ExecutionPoolBootSlotSource
  poolBoot?: ReturnType<typeof installedBootPools.openRepair>
  bootRepair?: ReturnType<typeof installedBootInstances.openRepair>
  priorBootRecovery?: Pick<ConstructorParameters<typeof ExecutionPriorBootInstanceRecovery>[0], 'context' | 'profile' | 'egressImage'>
    & Pick<ConstructorParameters<typeof ExecutionPriorBootInstanceRecovery>[1], 'inventory' | 'qualify' | 'sourceReceipt' | 'assertAvailable'>
  poolPriorBootRecovery?: Pick<ConstructorParameters<typeof ExecutionPoolPriorBootInstanceRecovery>[0], 'context' | 'profile_bytes' | 'egressImage' | 'historicalNode'>
    & Pick<ConstructorParameters<typeof ExecutionPoolPriorBootInstanceRecovery>[1], 'inventory' | 'qualify' | 'assertAvailable'>
  coordinateBootAutostart?(targets: () => readonly number[], assertCurrent: () => void,
    run: (targets: readonly number[]) => Promise<void>): Promise<void>
}
type InstalledDependencies = Dependencies & { installedCoreId: string }

/** The fixed entrypoint calls this only inside listenExecutionServices' OS-lock factory. Recovery loads, never initializes. */
export async function createLinuxExecutionServices(configuration: LinuxExecutionServiceConfiguration, dependencies: InstalledDependencies, generation: string, assertOwner: () => void) {
  if (!/^[a-f0-9]{64}$/.test(dependencies.installedCoreId)) throw new ExecutionControlError('NOT_READY')
  return assembleLinuxExecutionServices(configuration, dependencies, generation, assertOwner, {
    kind: 'sqlite', limits: configuration.state_limits, coreId: dependencies.installedCoreId,
  })
}

/** Called by the fixed private VM guest Root only, separately from the Linux two-surface service. */
export function createMacUserGuestExecutionServices(configuration: LinuxExecutionServiceConfiguration, dependencies: InstalledDependencies,
  generation: string, assertOwner: () => void, python: string, root: string) {
  if (configuration.deployment_mode !== 'user' || configuration.slot_pool || configuration.controls.length > 1
    || configuration.programs.node !== process.execPath
    || !/^[a-f0-9]{64}$/.test(dependencies.installedCoreId)) throw new ExecutionControlError('NOT_READY')
  return assembleLinuxExecutionServices(configuration, dependencies, generation, assertOwner, {
    kind:'sqlite', limits:configuration.state_limits, coreId:dependencies.installedCoreId,
  }, { python, root })
}

/** Explicit old research-fixture composition. The fixed product entrypoint does not select JSON persistence. */
export async function createLegacyLinuxExecutionServices(configuration: LegacyConfiguration, dependencies: Dependencies, generation: string, assertOwner: () => void) {
  return assembleLinuxExecutionServices(configuration, dependencies, generation, assertOwner, { kind: 'legacy', records: configuration.records })
}

async function assembleLinuxExecutionServices(configuration: SharedConfiguration, dependencies: Dependencies, generation: string, assertOwner: () => void, storage: Storage, guest?: { python: string; root: string }) {
  assertOwner()
  if (process.platform !== 'linux' || process.getuid?.() !== 0 || await dependencies.qualifyControl() !== true) throw new ExecutionControlError('NOT_READY')
  assertOwner()
  const c = configuration, d = dependencies
  if (c.slot_pool !== undefined && (!c.slot_pool || Object.keys(c.slot_pool).sort().join(',') !== 'core_wait_ms,slots'
    || !Array.isArray(c.slot_pool.slots))) throw new ExecutionControlError('NOT_READY')
  const poolSlots = c.slot_pool?.slots.map(copyLinuxExecutionPoolSlot), controlSlots = poolSlots?.filter(slot => slot.baseline.kind === 'control'),
    workSlots = poolSlots?.filter(slot => slot.baseline.kind === 'work')
  if (c.slot_pool && (storage.kind !== 'sqlite' || c.deployment_mode === 'user' || c.baselines.length || c.controls.length || c.work_slots.length
    || !Number.isSafeInteger(c.work_slots_per_instance) || c.work_slots_per_instance! < 1 || c.work_slots_per_instance! > 64
    || !d.poolAccounts || d.provisioning || d.bootRepair || d.priorBootRecovery || !controlSlots?.length || controlSlots.length > 200
    || workSlots?.length !== controlSlots.length + 1 || poolSlots!.some(slot => slot.identity.boot_id !== c.boot_id)
    || !Number.isSafeInteger(c.slot_pool.core_wait_ms) || c.slot_pool.core_wait_ms < 1 || c.slot_pool.core_wait_ms > 90000)) throw new ExecutionControlError('NOT_READY')
  if ((d.poolAccounts || d.poolBootSource || d.poolBoot || d.poolPriorBootRecovery || d.workCpu) && !c.slot_pool) throw new ExecutionControlError('NOT_READY')
  if (d.poolBoot && typeof d.poolBoot.repairWorkspace !== 'function') throw new ExecutionControlError('NOT_READY')
  if (d.poolPriorBootRecovery && (!d.poolBoot || !Buffer.isBuffer(d.poolPriorBootRecovery.profile_bytes)
    || d.poolPriorBootRecovery.context.binding.boot_id !== c.boot_id
    || ['source','observeStock','settlementTarget','completeSettlement'].some(key=>typeof d.poolBoot![key as keyof typeof d.poolBoot] !== 'function'))) throw new ExecutionControlError('NOT_READY')
  if (c.slot_pool && (typeof d.poolAccounts!.resolve !== 'function' || typeof d.poolAccounts!.prepare !== 'function'
    || typeof d.poolAccounts!.observe !== 'function')) throw new ExecutionControlError('NOT_READY')
  if (!d.network || typeof d.network.backend !== 'function' || c.slot_pool && typeof d.network.engine !== 'function') throw new ExecutionControlError('NOT_READY')
  const control = d.native.inspectProcess(process.pid)
  if (!control) throw new ExecutionControlError('NOT_READY')
  const network = new LinuxExecutionManagementNetwork(d.native, control, d.network.anchor, assertOwner, c.slot_pool ? d.network.engine : undefined)
  const assertControlProtection = () => {
    assertOwner()
    if (network.verifyControl() !== true) throw Object.assign(new ExecutionControlError('NOT_READY'), {
      stage: 'management_network', reason: network.lastFailure,
    })
    assertOwner()
  }
  assertControlProtection()
  const accounts = () => { assertOwner();return d.registry.read() }
  const verifyIdentity = (expected: Account): boolean => {
    try {
      assertOwner()
      const current = accounts().find(a => a.uid === expected.uid)
      if (!current || !['uid','gid','user','home','data_dir','port_offset','registration_binding'].every(key => current[key as keyof Account] === expected[key as keyof Account])) return false
      const actual = d.registry.verifyAccount(current)
      return ['uid','gid','user','home'].every(key => actual[key as keyof typeof actual] === expected[key as keyof Account])
    } catch { return false }
  }
  const verifyAccount = (expected: Account): boolean => verifyIdentity(expected) && accounts().some(a => a.uid === expected.uid && a.enabled)
  const store = storage.kind === 'sqlite' ? new ExecutionPlatformState(c.state, storage.limits, assertOwner) : undefined
  const diagnostics = store ? new ExecutionManagedCoreDiagnostics(c.state, assertOwner) : undefined
  let guestWork: Awaited<ReturnType<typeof listenMacUserGuestWork>> | undefined
  let ordinary: Awaited<ReturnType<typeof launchMacGuestOrdinary>> | undefined
  let ingress: ReturnType<typeof startMacUserGuestIngress> | undefined, guestPreparation: Promise<void> | undefined
  let guestFailure: unknown
  const closeGuest = async () => {
    if (ingress) await ingress.close()
    await guestPreparation
    await guestWork?.close()
    await ordinary?.close()
    if (guestFailure instanceof ExecutionControlError && guestFailure.code === 'OUTCOME_UNKNOWN') throw guestFailure
  }
  let admission: ExecutionResourceAdmission | undefined, platform: ExecutionOpenSandboxClient | undefined, backend: ExecutionOpenSandboxBackend | undefined
  try {
    const ledger = storage.kind === 'sqlite' ? new SqliteExecutionResourceLedger(store!, c.capacity, c.instance_limits, c.baselines, poolSlots?.map(slot => slot.baseline),
      poolSlots ? (before, after) => stageExecutionControlPoolCore(store!, controlSlots!.find(slot => slot.baseline.baseline_id === (after || before)!.baseline_id)!, c.programs.node, before, after) : undefined,
      poolSlots ? (before, after, commitment) => stageExecutionWorkPoolDomain(store!, workSlots!.find(slot => slot.baseline.baseline_id === (after || before)!.baseline_id)!, before, after, commitment) : undefined)
      : new DurableExecutionResourceLedger(c.state, c.capacity, c.instance_limits, storage.records.ledger_bytes, c.baselines)
    const domains = storage.kind === 'sqlite' ? new SqliteExecutionDomainRegistry(store!, ledger)
      : new DurableExecutionDomainRegistry(c.state, ledger, storage.records.domain_bytes)
    const poolSource = d.poolBootSource ? (id: string)=>d.poolBootSource!(store!,id) : undefined
    const slots = new LinuxExecutionSlots(c.state, ledger, c.work_slots, storage.kind === 'sqlite' ? c.helper.slots_max_bytes : storage.records.slot_bytes,
      store, store ? c.boot_id : undefined, d.bootRepair?.blocked(), workSlots, poolSource)
    const controls = c.controls.map(item => ({ baseline_id: item.baseline_id, instance_id: item.instance_id, uid: item.account.uid,
      parent: item.launch.parent, identity: item.launch.parent_identity }))
    const objects=store?new LinuxExecutionObjectCapacity(c.state,assertOwner):undefined
    const supervisor = new LinuxExecutionResourceSupervisor(c.state, slots, c.helper, controls, store,objects,
      poolSlots ? { slots: controlSlots!, ledger } : undefined)
    const launchers = new Map<number, LinuxExecutionManagedCoreLauncher>()
    const bindings = new Map<number, SharedConfiguration['controls'][number]>()
    const unavailable = new Map<number, 'OWNER_UNVERIFIED' | 'CONTROL_UNVERIFIED'>()
    const qualifyFixedInstallation = async () => {
      assertControlProtection();store?.assertAvailable();const qualified = await d.qualifyInstallation()
      assertControlProtection();store?.assertAvailable();return qualified
    }
    const instanceId = (a: Account) => createHash('sha256').update(String(a.uid) + '\0' + a.data_dir).digest('hex')
    const pool = poolSlots && ledger instanceof SqliteExecutionResourceLedger ? new LinuxExecutionControlPool(controlSlots!, c.programs.node, store!, ledger, {
      assertOwner, account: uid => {
        const entries = accounts().filter(a => a.uid === uid)
        if (entries.length !== 1) throw new ExecutionControlError('STALE_INSTANCE')
        return entries[0]
      }, verifyAccount: verifyIdentity,
      create: (account, slot, lease) => {
        const limits = { memory_bytes: slot.baseline.resources.memory_bytes + slot.baseline.commitment_resources.memory_bytes,
          pids: slot.baseline.resources.pids + slot.baseline.commitment_resources.pids, nano_cpus: slot.parent.nano_cpus }
        const launch = { parent: { ...slot.parent, ...limits }, parent_identity: slot.identity, limits }
        const core = new LinuxExecutionManagedCoreLauncher({ baseline_id: slot.baseline.baseline_id, instance_id: lease.instance_id,
          account: { ...account, enabled: true }, deployment_mode: 'system', wait_ms: c.slot_pool!.core_wait_ms, launch, pool_lease: lease,
          node: c.programs.node, controller_entry: c.programs.controller, core_entry: c.programs.core },
          new SqliteExecutionRecordJournal(store!, 'core', slot.baseline.baseline_id), {
            native: d.native, ledger, assertOwner, verifyAccount: verifyIdentity, objects,
            qualifyInstallation: qualifyFixedInstallation, diagnose: value => { diagnostics?.report(value);return d.diagnose?.(value) },
            prepareParent: async (record, original, assertCurrent) => {
              assertControlProtection()
              if (record.baseline_id !== slot.baseline.baseline_id || !isDeepStrictEqual(original, launch)) throw new ExecutionControlError('NOT_READY')
              const result = await supervisor.runControlPool(lease, 'activate_control', assertCurrent)
              assertControlProtection();return result.state === 'active'
            },
          })
        launchers.set(account.uid, core);return core
      }, assertWorkSettled: id => {
        if (domains.snapshot().domains.some(row => row.owner.instance_id === id && row.state !== 'stopped')
          || ledger.snapshot().commitments.some(row => row.owner.instance_id === id)
          || slots.snapshot().slots.some(row => row.lease?.owner.instance_id === id)) throw new ExecutionControlError('OUTCOME_UNKNOWN')
      }, supervisor, source: poolSource,
    }) : undefined
    for (const item of c.controls) {
      if (bindings.has(item.account.uid)) throw new ExecutionControlError('NOT_READY')
      bindings.set(item.account.uid, item)
    }
    const resolveLauncher = (uid: number): LinuxExecutionManagedCoreLauncher | undefined => {
      if (guest) return undefined
      assertOwner()
      if (pool) {
        accounts() // Shared registry failure must not become a per-position error.
        try {
          const core = pool.get(uid)
          unavailable.delete(uid);if (!core) launchers.delete(uid)
          return core
        } catch (error) {
          assertOwner();store!.assertAvailable()
          if (ledger.persistenceBlocked) throw new ExecutionControlError('SERVICE_UNAVAILABLE')
          unavailable.set(uid, error instanceof ExecutionControlError && error.code === 'STALE_INSTANCE' ? 'OWNER_UNVERIFIED' : 'CONTROL_UNVERIFIED');return undefined
        }
      }
      const item = bindings.get(uid)
      if (!item) return undefined
      // A shared registry read/owner failure must propagate, not become a slot failure.
      const entries = accounts().filter(a => a.uid === uid), current = entries[0]
      if (entries.length !== 1 || !['uid','gid','user','home','data_dir','port_offset','registration_binding'].every(key => current[key as keyof Account] === item.account[key as keyof Account])) {
        unavailable.set(uid, 'OWNER_UNVERIFIED');return undefined
      }
      try {
        if (store && !isDeepStrictEqual(store.read('control_slot', item.baseline_id), {
          baseline_id: item.baseline_id, instance_id: item.instance_id, uid: item.account.uid,
          parent: item.launch.parent, identity: item.launch.parent_identity,
        })) throw new Error('Original control slot differs from trusted binding')
        const existing = launchers.get(uid)
        if (existing) { unavailable.delete(uid);return existing }
        const journal = storage.kind === 'sqlite' ? new SqliteExecutionRecordJournal(store!, 'core', item.baseline_id)
          : new PrivateExecutionJournal<ReturnType<LinuxExecutionManagedCoreLauncher['snapshot']>>(c.state, 'core-' + item.baseline_id + '.json', 16384)
        // Retry only excluded original records; never replace an active in-memory owner.
        const launcher = new LinuxExecutionManagedCoreLauncher({ ...item, deployment_mode: c.deployment_mode, account: { ...item.account, enabled: true }, node: c.programs.node,
          controller_entry: c.programs.controller, core_entry: c.programs.core }, journal, {
          native: d.native, ledger, assertOwner, qualifyInstallation: qualifyFixedInstallation,
          captureUserPolicy: c.deployment_mode === 'user' ? d.captureUserPolicy : undefined,
          verifyAccount,objects, diagnose: value => { diagnostics?.report(value);return d.diagnose?.(value) },
          prepareParent: async (record, launch) => {
            assertControlProtection()
            if (record.baseline_id !== item.baseline_id || !isDeepStrictEqual(launch, item.launch)) throw new ExecutionControlError('NOT_READY')
            await supervisor.prepareControl(record.baseline_id);assertControlProtection();return true
          },
        })
        assertOwner();launchers.set(uid, launcher);unavailable.delete(uid);return launcher
      } catch {
        assertOwner()
        if (store?.persistenceBlocked) throw new ExecutionControlError('SERVICE_UNAVAILABLE')
        unavailable.set(uid, 'CONTROL_UNVERIFIED');return undefined
      }
    }
    for (const uid of bindings.keys()) resolveLauncher(uid)
    if (pool) for (const row of ledger.snapshot().leases) if (row.kind === 'control') resolveLauncher(row.uid)
    const workCpu = pool ? d.workCpu ?? new LinuxExecutionWorkCpu(() => {
      assertOwner();store!.assertAvailable()
      for (const slot of workSlots!) if (!isDeepStrictEqual(store!.read('pool_slot', slot.baseline.baseline_id), slot)
        || !isDeepStrictEqual(store!.read('pool_baseline', slot.baseline.baseline_id), slot.baseline)) throw new ExecutionControlError('NOT_READY')
      const leases = ledger.snapshot().leases.filter(row => row.kind === 'work')
      const actual = store!.list('pool_lease').filter(row => row.kind === 'work')
      const sorted = (rows: typeof leases) => [...rows].sort((a, b) => a.lease_id.localeCompare(b.lease_id))
      if (!isDeepStrictEqual(sorted(leases), sorted(actual))) throw new ExecutionControlError('NOT_READY')
      return { slots: workSlots!, leases }
    }, assertOwner) : undefined
    const balanceWorkCpu = () => {
      try { workCpu?.apply() } catch {
        const stage = workCpu instanceof LinuxExecutionWorkCpu ? workCpu.lastFailure : 'unknown'
        console.warn('[crabot-execution] CPU_WEIGHT_UNVERIFIED stage='+stage+': 工作 CPU 分配未核实，暂停新执行；原硬限额和退出／结算规则保持。请查看本服务日志并排除实际原因，重启控制服务后复验。')
        throw new ExecutionControlError('NOT_READY')
      }
    }
    try { balanceWorkCpu() } catch { /* Management remains available while new work stays closed. */ }
    const workPool = pool && ledger instanceof SqliteExecutionResourceLedger ? new LinuxExecutionWorkPool(slots, ledger, store!, {
      assertOwner, account: id => {
        const entries = accounts().filter(a => instanceId(a) === id)
        return entries.length === 1 ? entries[0] : undefined
      }, verifyAccount: verifyIdentity, assertCurrent: (owner, account) => {
        assertControlProtection()
        if (!workCpu!.ready) throw new ExecutionControlError('NOT_READY')
        const core = resolveLauncher(account.uid), record = core?.snapshot()
        const held = ledger.snapshot().leases.find(row => row.kind === 'control' && row.instance_id === owner.instance_id)
        const original = held && store!.read('pool_lease', held.lease_id)
        if (!record || record.phase !== 'running' || record.instance_id !== owner.instance_id || held?.kind !== 'control'
          || original?.kind !== 'control' || original.state !== 'committed' || !isDeepStrictEqual({ ...held, state: 'committed' }, original)
          || record.launch?.startup_id !== held.startup_id || !core!.lookup(owner.instance_id)) throw new ExecutionControlError('STALE_INSTANCE')
      },
    }) : undefined
    admission = new ExecutionResourceAdmission(pool ? { reserve: () => { throw new ExecutionControlError('NOT_READY') } } : ledger,
      c.admission.total, c.admission.per_instance)
    const stateAvailable = () => {
      assertOwner()
      try { store?.assertAvailable();return true } catch { assertOwner();return false }
    }
    const provisionedAccounts = new Map<string, LinuxExecutionAccount | LinuxExecutionWorkspaceAccount>()
    const resourceAccount = (id: string) => provisionedAccounts.get(id) ?? c.resources.inventory.account(id)
    platform = new ExecutionOpenSandboxClient(c.platform)
    const resources = new LinuxExecutionResources(c.resources.installation, {
      account: resourceAccount,
      profile: id => c.resources.inventory.profile(id),
    }, platform, d.native, slots, supervisor, workPool, workCpu ? { apply: balanceWorkCpu } : undefined, c.slot_pool ? network : undefined)
    const captureServer = (): OpenSandboxCreationBinding => {
      const roles = d.network.backend()
      assertOwner()
      if (!roles || storage.kind !== 'sqlite' || !network.verifyBackend(roles.engine, roles.server, c.platform.port)) throw new ExecutionControlError('NOT_READY')
      const start = roles.server.started.split(':')
      // Native process identity retains the kernel boot_id file's trailing newline.
      if (start.length !== 2 || start[0].replace(/\n$/, '') !== c.boot_id) throw new ExecutionControlError('NOT_READY')
      assertOwner()
      return { boot_id: c.boot_id, core_id: storage.coreId, server_pid: roles.server.pid, server_start_ticks: start[1] }
    }
    backend = new ExecutionOpenSandboxBackend(c.plans, platform, resources, record => {
      assertOwner()
      const actual = domains.snapshot().domains.find(r => r.domain_id === record.domain_id)
      if (!actual || actual.state === 'stopped') return
      domains.markUnknown(actual)
      const held = ledger.snapshot().commitments.find(commitment => commitment.commitment_id === actual.commitment_id)
      if (held && held.state !== 'reserved') ledger.markUnknown(actual)
    }, storage.kind === 'sqlite' ? captureServer : undefined, record => {
      assertOwner()
      store?.assertAvailable()
      const original=store?store.read('domain',record.domain_id):domains.snapshot().domains.find(row=>row.domain_id===record.domain_id)
      if(!record.stop_requested||!isDeepStrictEqual(original,record))
        throw new ExecutionControlError('OUTCOME_UNKNOWN')
    })
    const personalHistory = storage.kind === 'sqlite' && c.deployment_mode === 'user' && !guest
    const trackHistory = !!pool || personalHistory
    const perInstance = trackHistory ? 2 * c.work_slots_per_instance! : 0
    let metadata: ExecutionDomainMetadataOwner | undefined
    function metadataOwner(): ExecutionDomainMetadataOwner {
      if (metadata) return metadata
      if (!trackHistory || !store || !(domains instanceof SqliteExecutionDomainRegistry)
        || storage.kind !== 'sqlite' || !backend) throw new ExecutionControlError('NOT_READY')
      const directory = path.join(c.state, 'domain-gc')
      assertControlProtection();store.assertAvailable();verifyPrivateExecutionJournalDirectory(c.state)
      try { fs.mkdirSync(directory, { mode: 0o700 }) }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error }
      const positions = personalHistory ? { personal: true as const } : { control_slots: controlSlots!.length, work_slots: workSlots!.length }
      metadata = new ExecutionDomainMetadataOwner({ directory, plans: c.plans, per_instance: perInstance,
        maximum_records: storage.limits.records, ...positions }, { store, ledger, domains, slots, backend,
        assertOwner: () => { assertOwner();return true }, assertQuiescent: record => coordinator.assertMetadataQuiescent(record) })
      return metadata
    }
    const coordinator = new ExecutionDomainCoordinator(ledger, domains, admission, backend, async context => {
      assertOwner()
      if (!stateAvailable() || personalHistory && !metadata) return { state: 'not_ready', reason_codes: ['STORAGE_UNAVAILABLE'] }
      if (workCpu && !workCpu.ready) return { state: 'not_ready', reason_codes: ['CONTROL_UNVERIFIED'] }
      if (network.verifyControl() !== true) return { state: 'not_ready', reason_codes: ['CONTROL_UNVERIFIED'] }
      if (c.deployment_mode === 'user' && hasUnsettledExecutionWork({ domains, ledger, slots },
        context.owner.instance_id, context.owner.runtime_id)) return { state: 'not_ready', reason_codes: ['PRIOR_RUNTIME_UNSETTLED'] }
      if (personalSettings && currentPolicy(context).policy !== 'enabled') throw new ExecutionControlError('NOT_READY')
      const status = await d.checkPolicy(context);assertOwner()
      if (!stateAvailable()) return { state: 'not_ready', reason_codes: ['STORAGE_UNAVAILABLE'] }
      if (workCpu && !workCpu.ready) return { state: 'not_ready', reason_codes: ['CONTROL_UNVERIFIED'] }
      if (network.verifyControl() !== true) return { state: 'not_ready', reason_codes: ['CONTROL_UNVERIFIED'] }
      if (status.state !== 'ready') return status
      if(objects) {
        try{await objects.verifyProtection()}catch{assertOwner();store?.assertAvailable();return {state:'not_ready',reason_codes:['BACKEND_UNAVAILABLE']}}
        assertOwner();store?.assertAvailable()
      }
      const roles = d.network.backend()
      assertOwner()
      if (!roles || network.verifyBackend(roles.engine, roles.server, c.platform.port) !== true
        || network.verifyUplink(roles.uplink, roles.uid, roles.gid) !== true) {
        return { state: 'not_ready', reason_codes: ['BACKEND_UNAVAILABLE'] }
      }
      assertOwner();return status
    }, c.admission.wait_ms,trackHistory?{per_instance:perInstance,personal:personalHistory,pending:id=>metadataOwner().pending(id)}:undefined,
      trackHistory?{pending:id=>metadataOwner().pending(id),retire:(context,id)=>metadataOwner().retire(context,id),beforeCreate:id=>metadataOwner().beforeCreate(id),resume:id=>metadataOwner().resume(id)}:undefined,
      workCpu ? balanceWorkCpu : undefined)
    if (trackHistory && store) {
      try { metadataOwner() }
      catch (error) {
        if (!personalHistory) throw error
        assertControlProtection();store.assertAvailable();verifyPrivateExecutionJournalDirectory(c.state)
        console.warn('[crabot-execution] 无法核实个人工作记录。保留原件，暂停新工作。请核对 crabot-execution.service，修复后重试正常停止。')
      }
      for (const {instance_id} of store.list('instance')) {
        if (!metadata) break
        try{await metadata.beforeCreate(instance_id)}catch{
          assertControlProtection();store.assertAvailable()
          console.warn('[execution metadata] original intent remains pending for instance '+instance_id)
        }
      }
    }
    const births = new LinuxExecutionManagedCoreAuthority(d.native, id => {
      for (const launcher of launchers.values()) { const birth = launcher.lookup(id);if (birth) return birth }
      return undefined
    }, c.programs.node, c.programs.controller, c.programs.core)
    const authority = new ExecutionControlAuthority(d.native, accounts, c.programs.node, c.programs.core, c.boot_id, births.verify)
    const provisioner = store && d.provisioning && ledger instanceof SqliteExecutionResourceLedger
      ? new LinuxExecutionInstanceProvisioner(store, ledger, { assertOwner,
        verifyWorkspaceSource: d.provisioning.verifyWorkspaceSource,
        prepare: (plan, original, current) => d.provisioning!.prepare(plan, original, current),
        observe: (plan, original, current) => d.provisioning!.observe(plan, original, current),
        repairBoot: d.bootRepair ? (plan, current, stage) => d.bootRepair!.repair(store, plan, current, stage) : undefined,
        resolve: uid => {
          const plan = d.provisioning!.resolve(uid)
          if (!verifyAccount(plan.account)) throw new ExecutionControlError('NOT_READY')
          const controls=new Set([...bindings.values()].map(c=>c.instance_id))
          for(const row of store.list('provision'))controls.add(row.instance_id)
          for(const row of store.list('control_slot'))controls.add(row.instance_id)
          controls.add(plan.instance_id)
          const baselines=new Set(store.list('baseline').map(b=>b.baseline_id))
          for(const row of plan.baselines)baselines.add(row.baseline_id)
          objects?.inventory(baselines.size-controls.size,controls.size,c.helper.max_in_flight)
          return plan
        },
        qualify: async () => {
          assertControlProtection();const ok=await d.qualifyInstallation();assertControlProtection()
          if(ok===true)await objects?.verify('provision')
          assertControlProtection();return ok
        },
        stage: (plan, prepared) => {
          if (!verifyAccount(plan.account)) throw new ExecutionControlError('NOT_READY')
          const parent = plan.resources.parent.cgroup_path
          const roots = [c.helper.parent.cgroup_path, prepared.control.parent.cgroup_path]
          for (const item of bindings.values()) {
            if (item.instance_id === plan.instance_id) continue
            roots.push(item.launch.parent.cgroup_path)
            const resourceAccount = provisionedAccounts.get(item.instance_id) ?? c.resources.inventory.account(item.instance_id)
            if (!resourceAccount) throw new ExecutionControlError('NOT_READY')
            const parent = 'parent' in resourceAccount ? resourceAccount.parent : null
            if (!parent || typeof parent !== 'object' || !('cgroup_path' in parent) || typeof parent.cgroup_path !== 'string') throw new ExecutionControlError('NOT_READY')
            roots.push(parent.cgroup_path)
          }
          if (roots.some(other => parent === other || parent.startsWith(other + '/') || other.startsWith(parent + '/'))) throw new ExecutionControlError('NOT_READY')
          const control = prepared.control
          const candidate = { baseline_id: control.baseline_id, instance_id: plan.instance_id, account: structuredClone(plan.account), wait_ms: plan.wait_ms,
            launch: { parent: control.parent, parent_identity: control.identity,
              limits: { memory_bytes: control.parent.memory_bytes, pids: control.parent.pids, nano_cpus: control.parent.nano_cpus } } }
          const existing = bindings.get(plan.account.uid)
          if (existing) {
            const original = { ...existing, account: { ...existing.account, enabled: plan.account.enabled, autostart: plan.account.autostart } }
            if (!isDeepStrictEqual(original, candidate) || !isDeepStrictEqual(provisionedAccounts.get(plan.instance_id)
              ?? c.resources.inventory.account(plan.instance_id), plan.resources)) throw new ExecutionControlError('NOT_READY')
          } else if (bindings.size >= 200) throw new ExecutionControlError('NOT_READY')
          const publishSlots = slots.stageProvision(prepared.work_slots), publishControl = supervisor.stageControl(control, prepared.work_slots)
          return () => {
            assertOwner();store.assertAvailable()
            publishSlots();publishControl()
            if (!existing) {
              provisionedAccounts.set(plan.instance_id, structuredClone(plan.resources));bindings.set(plan.account.uid, candidate)
            }
          }
        },
      }) : undefined
    const poolAccountProvisioner = pool && store && d.poolAccounts && ledger instanceof SqliteExecutionResourceLedger
      ? new ExecutionPoolAccountProvisioner(store, ledger, {
        assertOwner, resolve: uid => {
          const plan = d.poolAccounts!.resolve(uid)
          if (!verifyAccount(plan.account)) throw new ExecutionControlError('NOT_READY')
          return plan
        },
        qualify: async () => {
          const qualified = await qualifyFixedInstallation()
          if (qualified === true) await objects?.verifyProtection()
          assertControlProtection();store.assertAvailable();return qualified
        },
        prepare: (plan, original, current) => d.poolAccounts!.prepare(plan, original, current),
        observe: (plan, original, current) => d.poolAccounts!.observe(plan, original, current),
        repairWorkspace: d.poolBoot ? (plan, original, current) => d.poolBoot!.repairWorkspace(store, plan, original, current) : undefined,
        stage: plan => {
          if (!verifyAccount(plan.account)) throw new ExecutionControlError('NOT_READY')
          const previous = provisionedAccounts.get(plan.instance_id) ?? c.resources.inventory.account(plan.instance_id)
          if (previous && !isDeepStrictEqual(previous, plan.resources)) throw new ExecutionControlError('NOT_READY')
          return () => {
            assertOwner();store.assertAvailable()
            if (!verifyAccount(plan.account)) throw new ExecutionControlError('NOT_READY')
            provisionedAccounts.set(plan.instance_id, structuredClone(plan.resources))
          }
        },
      }) : undefined
    const verifyPreparedPoolAccount = async (uid: number) => {
      const plan = d.poolAccounts!.resolve(uid), original = store!.read('provision', plan.instance_id)
      const current = () => {
        assertControlProtection();store!.assertAvailable()
        if (!verifyAccount(plan.account) || !isDeepStrictEqual(d.poolAccounts!.resolve(uid), plan)
          || !isOriginalExecutionPoolAccount(plan, original) || original.phase !== 'prepared'
          || !isDeepStrictEqual(store!.read('provision', plan.instance_id), original)
          || !isDeepStrictEqual(store!.read('instance', plan.instance_id), { instance_id: plan.instance_id, limit: plan.limit })
          || !isDeepStrictEqual(provisionedAccounts.get(plan.instance_id) ?? c.resources.inventory.account(plan.instance_id), plan.resources)) {
          throw new ExecutionControlError('NOT_READY')
        }
      }
      current()
      if (await d.poolAccounts!.observe(structuredClone(plan), structuredClone(original!), current) !== true) throw new ExecutionControlError('NOT_READY')
      current()
    }
    const recovery = store && provisioner && d.bootRepair && d.priorBootRecovery
      && ledger instanceof SqliteExecutionResourceLedger && domains instanceof SqliteExecutionDomainRegistry
      ? new ExecutionPriorBootInstanceRecovery({ directory: executionPriorBootSettlementsDirectory, plans: c.plans, node: c.programs.node,
        helpers_parent: c.helper.parent.cgroup_path, context: d.priorBootRecovery.context, profile: d.priorBootRecovery.profile,
        egressImage: d.priorBootRecovery.egressImage }, {
        store, ledger, domains, platform, native: d.native, assertOwner,
        resolve: uid => {
          const plan = d.provisioning!.resolve(uid)
          if (!verifyAccount(plan.account)) throw new ExecutionControlError('NOT_READY')
          return plan
        },
        assertAvailable: plan => {
          assertControlProtection()
          const roles = d.network.backend()
          if (!roles || !network.verifyBackend(roles.engine, roles.server, c.platform.port)
            || !network.verifyUplink(roles.uplink, roles.uid, roles.gid)) throw new ExecutionControlError('NOT_READY')
          d.priorBootRecovery!.assertAvailable(plan)
        },
        target: plan => d.bootRepair!.settlementTarget(plan),
        qualify: async () => {
          assertControlProtection();const ready = await d.priorBootRecovery!.qualify();assertControlProtection()
          if (ready === true) await objects!.verify('provision')
          assertControlProtection();return ready
        },
        inventory: () => d.priorBootRecovery!.inventory(),
        sourceReceipt: (plan, original) => d.priorBootRecovery!.sourceReceipt(plan, original),
        prepare: (uid, current) => provisioner.prepare(uid, current), notifyCapacityChanged: () => admission!.notifyCapacityChanged(),
      }) : undefined
    const retirePoolControl = (source: ExecutionPoolInstancePriorBootSource) => {
      for (const row of source.slots) if (row.source.lease?.kind === 'control') {
        const retired = pool!.retireSettledOwner(row.source.lease)
        if (retired && launchers.get(source.uid) === retired) launchers.delete(source.uid)
      }
    }
    const assertPoolMountsRemoved = (source: ExecutionPoolInstancePriorBootSource) => {
      // Original boot exit is proven separately. A new engine's empty view alone never settles old work.
      for (const { source: row } of source.slots) if (row.domain) resources.assertDomainRemoved(row.domain)
    }
    const stagePoolSettlement = (source: ExecutionPoolInstancePriorBootSource, proof: ExecutionPoolInstancePriorBootSettlement) => {
      if (!(domains instanceof SqliteExecutionDomainRegistry)) throw new ExecutionControlError('NOT_READY')
      assertPoolMountsRemoved(source)
      const publish = slots.stagePoolPriorBootSettlement(source, domains.stagePoolPriorBootSettlement(source, proof))
      return () => { publish();retirePoolControl(source) }
    }
    const poolRecovery = pool && store && poolAccountProvisioner && d.poolBoot && d.poolPriorBootRecovery
      && ledger instanceof SqliteExecutionResourceLedger && domains instanceof SqliteExecutionDomainRegistry
      ? new ExecutionPoolPriorBootInstanceRecovery({ directory: executionPoolPriorBootSettlementsDirectory, plans: c.plans,
        node: c.programs.node, helper: c.helper, context: d.poolPriorBootRecovery.context,
        profile_bytes: d.poolPriorBootRecovery.profile_bytes, egressImage: d.poolPriorBootRecovery.egressImage,historicalNode:d.poolPriorBootRecovery.historicalNode }, {
        store, platform, native: d.native, assertOwner, resolve: uid => {
          const plan = d.poolAccounts!.resolve(uid)
          if (!verifyIdentity(plan.account)) throw new ExecutionControlError('NOT_READY')
          return plan
        }, assertAvailable: plan => {
          assertControlProtection()
          const roles = d.network.backend()
          if (!roles || !network.verifyBackend(roles.engine, roles.server, c.platform.port)
            || !network.verifyUplink(roles.uplink, roles.uid, roles.gid)) throw new ExecutionControlError('NOT_READY')
          d.poolPriorBootRecovery!.assertAvailable(plan)
        }, target: plan => d.poolBoot!.settlementTarget(store, plan), source: id => d.poolBoot!.source(store, id),
        observeStock: (stock, current) => d.poolBoot!.observeStock(store, stock, current), qualify: async () => {
          assertControlProtection();const ready = await d.poolPriorBootRecovery!.qualify();assertControlProtection()
          if (ready === true) await objects!.verifyProtection()
          assertControlProtection();return ready
        }, inventory: () => d.poolPriorBootRecovery!.inventory(), stage: stagePoolSettlement,
        publishCompleted: (source, proof) => {
          assertPoolMountsRemoved(source)
          const snapshot = ledger.snapshot(), leases = new Set(source.slots.flatMap(row=>row.source.lease ? [row.source.lease.lease_id] : []))
          const commitments = new Set(source.slots.flatMap(row=>row.source.commitment ? [row.source.commitment.commitment_id] : []))
          if (snapshot.leases.some(row=>leases.has(row.lease_id)) || snapshot.commitments.some(row=>commitments.has(row.commitment_id))) {
            stagePoolSettlement(source, proof)();return
          }
          const currentDomains = domains.snapshot().domains
          if (source.slots.some(row=>row.source.domain && !isDeepStrictEqual(currentDomains.find(d=>d.domain_id===row.source.domain!.domain_id),
            { ...row.source.domain, state: 'stopped', stop_requested: true }))) throw new ExecutionControlError('OUTCOME_UNKNOWN')
          slots.retireCompletedPoolSettlement(source, proof);retirePoolControl(source)
        }, complete: (source, proof) => d.poolBoot!.completeSettlement(store, source, proof),
        retireOriginal: async (source, current, receipts) => {
          const originalBackend = backend
          if (!originalBackend) throw new ExecutionControlError('NOT_READY')
          for (const row of source.slots) {
            const original = row.source.domain
            if (!original) continue
            current();store.assertAvailable()
            const record = store.read('domain', original.domain_id)
            if (!record) continue
            if (!isDeepStrictEqual(record, { ...original, state: 'stopped', stop_requested: true })
              || store.read('commitment', record.commitment_id) !== null
              || ledger.snapshot().commitments.some(value => value.commitment_id === record.commitment_id)
              || row.source.lease && store.read('pool_lease', row.source.lease.lease_id) !== null
              || store.list('work_slot').some(value => value.lease?.domain_id === record.domain_id)
              || slots.lookup(record)) throw new ExecutionControlError('OUTCOME_UNKNOWN')
            originalBackend.assertRetirementQuiescent(record)
            const late = record.sandbox_id === null ? receipts.find(receipt => receipt.domain_id === record.domain_id) : undefined
            await originalBackend.retire(record, late);current()
          }
        },
        prepare: (uid, current) => poolAccountProvisioner.prepare(uid, current), notifyCapacityChanged: () => admission!.notifyCapacityChanged(),
      }) : undefined
    const assertCurrentPoolBoot = (uid: number) => {
      if (!pool) return
      assertOwner();store!.assertAvailable()
      const account = accounts().find(account=>account.uid === uid), id = account && instanceId(account)
      if (ledger.snapshot().leases.some(lease=>lease.boot_id !== c.boot_id
        && (lease.kind === 'control' ? lease.uid === uid : lease.owner.instance_id === id))) throw new ExecutionControlError('OUTCOME_UNKNOWN')
    }
    const retireMetadata = trackHistory && objects && store ? (uid: number, current: () => void) => {
      const account = accounts().find(account => account.uid === uid)
      if (!account) throw new ExecutionControlError('UNAUTHORIZED')
      const id = instanceId(account)
      const idle = (): true => {
        current();store.assertAvailable()
        if (!verifyIdentity(account) || coordinator.hasWork(id) || store.list('core').some(row => row.uid === uid
          && (row.instance_id !== id || row.phase !== 'idle' || row.launch !== null || row.birth !== null))) {
          throw new ExecutionControlError('NOT_READY')
        }
        return true
      }
      const history = metadataOwner()
      if (!domains.snapshot().domains.some(row => row.owner.instance_id === id) && !history.pending(id).length) return Promise.resolve()
      if (!personalHistory) {
        const targets = controlSlots!.map(slot => ({ parent: slot.parent, identity: slot.identity }))
        return objects.qualifyCoreExit(targets, uid, d.native, idle).then(verify => history.afterCoreExit(id, verify))
      }
      const binding = bindings.get(uid)
      const provision = store.read('provision', id)
      if (!binding || binding.instance_id !== id || !provision || !hasExecutionInstanceProvisionShape(provision)
        || provision.uid !== uid || provision.instance_id !== id || provision.phase !== 'prepared'
        || provision.binding_sha256 !== executionAccountBinding(account)) throw new ExecutionControlError('NOT_READY')
      const target = { parent: binding.launch.parent, identity: binding.launch.parent_identity }
      const verifyPersonal = (): true => {
        idle()
        const controls = store.list('control_slot').filter(row => row.uid === uid || row.instance_id === id)
        const cores = store.list('core').filter(row => row.uid === uid || row.instance_id === id)
        if (!verifyAccount(binding.account) || target.identity.boot_id !== c.boot_id
          || !isDeepStrictEqual(provision, store.read('provision', id))
          || !isDeepStrictEqual(controls, [{ ...target, uid, instance_id: id, baseline_id: binding.baseline_id }])
          || cores.length !== 1 || cores[0].baseline_id !== binding.baseline_id || cores[0].uid !== uid
          || hasUnsettledExecutionWork({ domains, ledger, slots }, id)) throw new ExecutionControlError('NOT_READY')
        return true
      }
      verifyPersonal()
      const { parent, cgroup_path } = target.parent
      return objects.qualifyPersonalCoreExit({ parent: { parent, cgroup_path }, identity: target.identity }, uid, d.native, verifyPersonal)
        .then(verify => history.afterCoreExit(id, verify))
    } : undefined
    const startup = new ExecutionStartupControl({ native: d.native, accounts, launchers: { get size() { return pool ? accounts().length : bindings.size }, get: resolveLauncher }, controlPool: pool,
      deployment_mode: c.deployment_mode, domains, ledger, slots, coordinator, assertOwner, assertControlProtection,
      acquireStartGuard: c.deployment_mode === 'user'
        ? () => require('../../scripts/lib/linux-user-preparation-owner.mjs').acquireLinuxUserPreparationOwner() : undefined,
      retireMetadata,
      prepareInstance: poolAccountProvisioner ? (uid, current) => poolAccountProvisioner.prepare(uid, current)
        : provisioner ? (uid, current) => {
          const prepared = provisioner.prepare(uid, current)
          if (!guest || c.controls.length) return prepared
          return prepared.then(result => {
            startGuestIngress(uid, result.instance_id, current)
            return result
          })
        } : undefined,
      recoverInstance: poolRecovery ? (uid, current) => poolRecovery.recover(uid, current)
        : recovery ? (uid, current) => recovery.recover(uid, current) : undefined,
      assertAvailable: async (peer, uid, method) => {
        if (guest && (method === 'start_core' || method === 'stop_core')) throw new ExecutionControlError('UNAUTHORIZED')
        if (method !== 'stop_core' && diagnostics && !diagnostics.available) throw new ExecutionControlError('NOT_READY')
        await d.assertAvailable(peer, uid, method)
        if (personalHistory && method === 'start_core') store!.assertAvailable()
        if (method === 'start_core' || method === 'stop_core') assertCurrentPoolBoot(uid)
        if (method === 'start_core' && pool) await verifyPreparedPoolAccount(uid)
      } })
    const personalSettings = c.deployment_mode === 'user' && !guest
    const currentPolicy = (context: ExecutionControlContext) => {
      assertControlProtection()
      const record = launchers.get(context.uid)?.snapshot()
      if (!record || record.phase !== 'running' || record.uid !== context.uid || record.instance_id !== context.owner.instance_id
        || record.birth?.controller.pid !== context.peer.parent || context.peer.owner !== String(record.uid)) {
        throw new ExecutionControlError('STALE_INSTANCE')
      }
      if (!record.launch?.user_sandbox) throw new ExecutionControlError('NOT_READY')
      return record.launch.user_sandbox
    }
    const readSetting = personalSettings ? (context: ExecutionControlContext) => {
      if (!d.readUserSetting) throw new ExecutionControlError('NOT_READY')
      const setting = d.readUserSetting(context.uid, currentPolicy(context))
      assertControlProtection()
      return setting
    } : undefined
    const saveSetting = personalSettings ? (context: ExecutionControlContext, change: Readonly<UserSandboxChange>, check: ExecutionSettingCheck) => {
      if (!d.saveUserSetting) throw new ExecutionControlError('NOT_READY')
      const policy = currentPolicy(context)
      return d.saveUserSetting(context.uid, policy, change, check, () => {
        if (!context.isCurrent() || !isDeepStrictEqual(policy, currentPolicy(context))) throw new ExecutionControlError('STALE_INSTANCE')
      })
    } : undefined
    const ownerAvailable = personalSettings && d.saveUserSetting && d.userOwnerAvailable ? (context: ExecutionControlContext) => {
      currentPolicy(context)
      try { return d.userOwnerAvailable!(context.uid) === true } catch { return false }
    } : undefined
    const turns = workPool && !guest && c.deployment_mode !== 'user' ? new SystemExecutionTurns(workPool) : undefined
    const controlServer = new ExecutionControlServer(generation, authority, fd => d.native.inspectPeer(fd),
      new ExecutionControlDispatch(coordinator, readSetting, saveSetting, ownerAvailable, turns?.turn.bind(turns)), c.wire.control)
    const startupServer = new ExecutionStartupServer(generation, startup, fd => {
      const peer = d.native.inspectPeer(fd)
      return guest && peer?.owner !== '0' ? null : peer
    }, c.wire.startup)
    let admissionSuspended = false, bootStarts: Promise<void> | undefined
    const runBootStarts = async (invocationId: string) => {
      const repair = d.bootRepair ?? d.poolBoot
      if (!repair) return
      const current = () => {
        assertOwner()
        if (admissionSuspended) throw new ExecutionControlError('NOT_READY')
      }
      const pending = () => { current();return repair.autostartTargets(invocationId) }
      if (!pending().length) return
      if (!d.coordinateBootAutostart) throw new ExecutionControlError('NOT_READY')
      await d.coordinateBootAutostart(pending, current, async targets => {
        current()
        const own = d.native.inspectProcess(process.pid)
        if (!own || own.owner !== '0') throw new ExecutionControlError('NOT_READY')
        const context = { ...startup.authorize(own), isCurrent: () => { current();return true } }
        let next = 0
        const start = async () => {
          while (!admissionSuspended && next < targets.length) {
            current()
            const uid = targets[next++]
            if (!repair.claimAutostart(invocationId, uid)) continue
            try {
              await startup.call(context, { version: 1, generation, id: next, method: 'start_core', uid })
              console.log('[crabot-execution] 开机自启已通过受管 Core 身份核验，uid=' + uid)
            } catch { console.error('[crabot-execution] 开机自启尚未确认，uid=' + uid + '。请通过 sudo crabot system status 查看本人诊断。') }
          }
        }
        const results = await Promise.allSettled(Array.from({ length: Math.min(targets.length, c.helper.max_in_flight) }, start))
        const failed = results.find(result => result.status === 'rejected')
        if (failed?.status === 'rejected') throw failed.reason
      })
    }
    const suspendAdmission = () => {
      assertOwner();admissionSuspended = true;coordinator.suspendAdmission();startup.suspendStarts()
    }
    function startGuestIngress(uid: number, id: string, current: () => void) {
      if (!guest || guestPreparation || admissionSuspended) return
      // Keep the one attempt for this Root even when revalidation or the connection fails.
      guestPreparation = Promise.resolve().then(async () => {
        current()
        const control = bindings.get(uid)
        if (!control || control.instance_id !== id) throw new ExecutionControlError('NOT_READY')
        const ready = () => {
          if (admissionSuspended || bindings.size !== 1 || bindings.get(uid) !== control) throw new ExecutionControlError('NOT_READY')
          assertControlProtection();store!.assertAvailable()
        }
        const role = { uid:control.account.uid, gid:control.account.gid, dataDir:control.account.data_dir,
          guestBoot:c.boot_id, limits:control.launch.limits }
        const source = macGuestRegisteredControl(control,role,{
          current:ready, accounts, verify:verifyAccount,
          slot: () => {
            const slots = store!.list('control_slot')
            return slots.length === 1 ? slots[0] : null
          },
          baseline: () => ledger.getBaseline(control.baseline_id),
          provision: () => {
            const rows = store!.list('provision')
            return rows.length === 1 ? rows[0] : null
          },
          core: () => store!.read('core',control.baseline_id),
          workspace: () => resourceAccount(id)?.workspaces.get('default'),
          observeWorkspace:observeLinuxExecutionWorkspaceAnchor, inspectParent:inspectMacGuestControlParent,
        },0)
        const service = startMacUserGuestIngress(guest.root,assertOwner)
        ingress = service
        const connection = await service.connection
        if (connection.guestBoot !== c.boot_id) throw new ExecutionControlError('NOT_READY')
        source.requireCurrent(0)
        ordinary = await launchMacGuestOrdinary(guest.python,control,connection,source.requireCurrent,assertOwner)
        ready()
        guestWork = await listenMacUserGuestWork(ordinary.role,coordinator,c.wire.control,source.group)
        source.requireCurrent(1)
        ordinary.attach()
      }).catch(async error => {
        guestFailure = error
        try { await ingress?.close(); await guestWork?.close(); await ordinary?.close() }
        catch { guestFailure = new ExecutionControlError('OUTCOME_UNKNOWN') }
        if (!admissionSuspended) console.error('[crabot-execution] mac_guest_work_unavailable：原客体连接、普通服务或控制额度未核实。请保留原盘，在管理后台查看故障并显式重试。')
      })
    }
    if (guest && c.controls.length === 1) startGuestIngress(c.controls[0].account.uid, c.controls[0].instance_id, assertOwner)
    return { control: controlServer, startup: startupServer,
      startBootInstances: (invocationId: string) => bootStarts ??= guest ? Promise.resolve() : runBootStarts(invocationId),
      suspendAdmission,
      drainForShutdown: (deadline: number) => startup.drainForShutdown(deadline, c.helper.max_in_flight, assertCurrentPoolBoot),
      get diagnostics_available() { assertOwner();return diagnostics?.available ?? true },
      get management_network_failure(): LinuxExecutionManagementNetwork['lastFailure'] { return network.lastFailure },
      get unavailable_instances() { assertOwner();return [...unavailable].map(([uid, reason_code]) => ({ uid, reason_code })) }, close: async () => {
      try {
        assertOwner();admissionSuspended = true
        await bootStarts?.catch(() => {})
        await closeGuest()
        admission!.close();backend!.close();assertOwner()
      } finally { store?.close() }
    } }
  } catch (error) {
    try { await closeGuest();admission?.close();if (backend) backend.close();else platform?.close() } finally { store?.close() }
    throw error
  }
}
