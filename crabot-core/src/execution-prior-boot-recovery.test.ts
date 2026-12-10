import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ExecutionPlatformState, type ExecutionPlatformStateChange } from './execution-platform-state.js'
import { installedExecutionInstanceParents, installedExecutionInstancePlan } from './execution-installed-catalog.js'
import { executionInstanceBinding } from './execution-linux-instance-provisioner.js'
import { PrivateExecutionJournal } from './private-execution-journal.js'
import { SqliteExecutionResourceLedger } from './sqlite-execution-resource-ledger.js'
import { SqliteExecutionDomainRegistry } from './sqlite-execution-domain-registry.js'
import { installedBootInstances } from './execution-installed-boot-instances.js'
import { ExecutionPriorBootSettlementJournal } from './execution-prior-boot-settlement-journal.js'
import { ExecutionPriorBootInstanceRecovery } from './execution-prior-boot-recovery.js'
import { ExecutionControlError } from './execution-control-protocol.js'
import type { LinuxExecutionInstalledProfile } from './execution-installed-profile.js'
import type { OpenSandboxExecutionPlan } from './execution-opensandbox-types.js'

const hooks = vi.hoisted(() => ({ bootFile: '', intents: '', state: '', facilities: {} as any, nativeExit: vi.fn() }))
vi.mock('./execution-platform-state.js', async original => {
  const module = await original<typeof import('./execution-platform-state.js')>()
  return { ...module, ExecutionPlatformState: class extends module.ExecutionPlatformState {
    constructor(directory: string, limits: any, owner: () => void, readonly = false) {
      super(directory === '/var/lib/crabot-execution' ? hooks.state : directory, limits, owner, readonly)
    }
  } }
})
vi.mock('./execution-platform-record-file.js', async original => {
  const module = await original<typeof import('./execution-platform-record-file.js')>()
  return { ...module, ExecutionPlatformRecordFile: class extends module.ExecutionPlatformRecordFile<any> {
    constructor(file: string, maximum: number, owner: () => void, decode: any, invalid: any) {
      super(file === '/var/lib/crabot-execution/boot-instances.json' ? hooks.bootFile : file, maximum, owner, decode, invalid)
    }
  } }
})
vi.mock('./execution-prior-boot-settlement-journal.js', async original => {
  const module = await original<typeof import('./execution-prior-boot-settlement-journal.js')>()
  return { ...module, ExecutionPriorBootSettlementJournal: class extends module.ExecutionPriorBootSettlementJournal {
    constructor(directory: string, uid: number, owner: () => void) {
      super(directory === module.executionPriorBootSettlementsDirectory ? hooks.intents : directory, uid, owner)
    }
  } }
})
vi.mock('./execution-installed-provisioning.js', () => ({ installedExecutionProvisioning: () => hooks.facilities }))
vi.mock('./execution-prior-boot-native-exit.js', () => ({ readExecutionPriorBootNativeExit: (input: unknown) => hooks.nativeExit(input) }))

const directories: string[] = [], stores: ExecutionPlatformState[] = []
afterEach(() => { for (const store of stores.splice(0)) store.close();vi.restoreAllMocks();hooks.nativeExit.mockReset();for (const dir of directories.splice(0)) fs.rmSync(dir, { recursive: true, force: true }) })
const oldBoot = '11111111-1111-4111-8111-111111111111', previousBoot = '22222222-2222-4222-8222-222222222222', boot = '33333333-3333-4333-8333-333333333333'
const domainId = '44444444-4444-4444-8444-444444444444', sandboxId = '55555555-5555-4555-8555-555555555555'
const bootOperation = '66666666-6666-4666-8666-666666666666', entryOperation = '77777777-7777-4777-8777-777777777777'
const coreId = 'a'.repeat(64), workId = 'c'.repeat(64), auxiliaryId = 'd'.repeat(64), egressImage = 'sha256:' + '2'.repeat(64)
const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex')

function fixture(running = false) {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'crabot-prior-boot-root-')))
  fs.chmodSync(directory, 0o700);directories.push(directory)
  const sql = path.join(directory, 'sql'), plans = path.join(directory, 'plans'), intents = path.join(directory, 'intents')
  for (const dir of [sql, plans]) fs.mkdirSync(dir, { mode: 0o700 })
  const limits = { database_bytes: 1048576, journal_bytes: 2097152, record_bytes: 32768, records: 256,
    transaction_bytes: 262144, transaction_records: 32, cache_bytes: 65536, busy_ms: 100 }
  const profile = { work_parent: { memory_bytes: 800, pids: 128, nano_cpus: 1000000000 }, core_budget: { memory_bytes: 200, pids: 32, nano_cpus: 500000000 },
    work_baseline: { memory_bytes: 16, pids: 1 }, work_slots_per_instance: 2, core_wait_ms: 1000, state_limits: limits } as LinuxExecutionInstalledProfile
  const account = { uid: 62002, gid: 62002, user: 'second', home: '/home/second', data_dir: '/home/second/.crabot/data-200', port_offset: 200, enabled: true, autostart: false }
  const plan = installedExecutionInstancePlan(account, profile), parents = installedExecutionInstanceParents(plan, profile)
  const node = '/opt/crabot/releases/' + coreId + '/.product-runtime/node/bin/node'
  const identity = { boot_id: oldBoot, cgroup_inode: '123', invocation_id: 'b'.repeat(32) }, owner = { instance_id: plan.instance_id, runtime_id: 'original-runtime' }
  const control = { baseline_id: plan.control_baseline_id, instance_id: plan.instance_id, uid: account.uid, parent: parents.control, identity }
  const work = plan.baselines.filter(row => row.baseline_id !== control.baseline_id).map((row, index) => ({ baseline_id: row.baseline_id,
    instance_id: plan.instance_id, parent: parents.slots[index], identity: { ...identity, cgroup_inode: String(124 + index) }, lease: index === 0 ? {
      lease_id: '88888888-8888-4888-8888-888888888888', domain_id: domainId, owner, execution_id: 'git', commitment_id: 'old-C',
      resources: { memory_bytes: 40, pids: 4 }, state: 'assigned' as const, resource_floor: null } : null }))
  const startup = '99999999-9999-4999-8999-999999999999', unit = 'crabot-core-' + startup.replace(/-/g, '') + '.service'
  const core = { version: 1 as const, baseline_id: control.baseline_id, instance_id: plan.instance_id, uid: account.uid,
    phase: running ? 'running' as const : 'idle' as const, launch: running ? { startup_id: startup, unit, parent: control.parent, parent_identity: identity, limits: profile.core_budget } : null,
    birth: running ? { instance_id: plan.instance_id, uid: account.uid, startup_id: startup, unit, cgroup_path: control.parent.cgroup_path + '/' + unit,
      identity: { ...identity, cgroup_inode: '500' }, limits: profile.core_budget,
      controller: { pid: 1729, parent: 1, owner: String(account.uid), executable: node, started: oldBoot + '\n:700' } } : null }
  const domain = { domain_id: domainId, owner, execution_id: 'git', commitment_id: 'old-C', sandbox_id: sandboxId, state: 'ready' as const, stop_requested: false }
  const provision = { version: 1 as const, operation_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', uid: account.uid, instance_id: plan.instance_id,
    binding_sha256: executionInstanceBinding(plan), profile_sha256: plan.profile_sha256, phase: 'prepared' as const }
  const rows: ExecutionPlatformStateChange[] = [
    { kind: 'instance', key: plan.instance_id, before: null, after: { instance_id: plan.instance_id, limit: plan.limit } },
    ...plan.baselines.map(after => ({ kind: 'baseline' as const, key: after.baseline_id, before: null, after })),
    { kind: 'control_slot', key: control.baseline_id, before: null, after: control }, { kind: 'core', key: core.baseline_id, before: null, after: core },
    ...work.map(after => ({ kind: 'work_slot' as const, key: after.baseline_id, before: null, after })),
    { kind: 'provision', key: plan.instance_id, before: null, after: provision }, { kind: 'domain', key: domainId, before: null, after: domain },
    { kind: 'commitment', key: 'old-C', before: null, after: { commitment_id: 'old-C', owner, execution_id: 'git', resources: { memory_bytes: 40, pids: 4 }, state: 'committed' } },
    { kind: 'instance', key: 'e'.repeat(64), before: null, after: { instance_id: 'e'.repeat(64), limit: { memory_bytes: 1000, pids: 200 } } },
    { kind: 'commitment', key: 'sibling-C', before: null, after: { commitment_id: 'sibling-C', owner: { instance_id: 'e'.repeat(64), runtime_id: 'healthy' }, execution_id: 'other-git', resources: { memory_bytes: 43, pids: 7 }, state: 'committed' } },
  ]
  ExecutionPlatformState.initialize(sql, limits, rows, () => {});const store = new ExecutionPlatformState(sql, limits, () => {});stores.push(store)
  const ledger = new SqliteExecutionResourceLedger(store, { memory_bytes: 3000, pids: 1000 }, new Map(store.list('instance').map(row => [row.instance_id, row.limit])), plan.baselines)
  const domains = new SqliteExecutionDomainRegistry(store, ledger)
  const domainUnit = parents.slots[0].parent.slice(0, -6) + '-' + domainId.replace(/-/g, ''), domainGroup = parents.slots[0].cgroup_path + '/' + domainUnit + '.slice'
  const role = (name: string) => ({ parent: domainUnit + '-' + name + '.slice', cgroup_path: domainGroup + '/' + domainUnit + '-' + name + '.slice', memory_bytes: 20, pids: 2, nano_cpus: 25000000 })
  const workPlan: OpenSandboxExecutionPlan = { version: 1, domain_id: domainId, owner, execution_id: 'git', commitment_id: 'old-C', workload_uid: account.uid, workload_gid: account.gid,
    roles: { work: role('work'), auxiliary: role('auxiliary') }, request_json: JSON.stringify({ image: { uri: 'sha256:' + '1'.repeat(64) }, env: { TOKEN: 'private-original' } }) }
  const planHash = hash(JSON.stringify(workPlan) + '\n'), backend = { boot_id: oldBoot, core_id: coreId, server_pid: 1701, server_start_ticks: '900' }
  const creation = { version: 2, domain_id: domainId, owner, execution_id: 'git', commitment_id: 'old-C', plan_sha256: planHash, backend, phase: 'dispatching' }
  for (const [name, value] of [['domain-' + domainId + '.json', workPlan], ['creation-' + domainId + '.json', creation],
    ['create-receipt-' + domainId + '.json', { ...creation, version: 1, phase: undefined, state: 'created', sandbox_id: sandboxId, reason_code: null }]] as const) PrivateExecutionJournal.initialize(plans, name, value)
  const object = (id: string, auxiliary: boolean) => {
    const limit = workPlan.roles[auxiliary ? 'auxiliary' : 'work']
    return { Id: id, Image: auxiliary ? egressImage : 'sha256:' + '1'.repeat(64), Config: { User: auxiliary ? '' : account.uid + ':' + account.gid,
      Labels: { 'crabot.domain_id': domainId, 'crabot.plan_sha256': planHash, 'crabot.instance_id': plan.instance_id, 'crabot.runtime_id': owner.runtime_id,
        'crabot.commitment_id': 'old-C', [auxiliary ? 'opensandbox.io/egress-sidecar-for' : 'opensandbox.io/id']: sandboxId } },
      State: { Running: false, Paused: false, Restarting: false, Dead: false, Pid: 0, Status: 'exited' },
      HostConfig: { Privileged: false, CgroupParent: limit.parent, Memory: limit.memory_bytes, MemorySwap: limit.memory_bytes, NanoCpus: limit.nano_cpus,
        PidsLimit: limit.pids, RestartPolicy: { Name: 'no', MaximumRetryCount: 0 } } }
  }
  const actual = new Map([[workId, object(workId, false)], [auxiliaryId, object(auxiliaryId, true)]]), removed: string[] = []
  const platform = { containers: vi.fn(async (id: string) => [...actual.values()].filter(row => row.Config.Labels['crabot.domain_id'] === id).map(row => ({ Id: row.Id }))),
    sandboxContainers: vi.fn(async (id: string) => [...actual.values()].filter(row => (row.Config.Labels['opensandbox.io/egress-sidecar-for'] ?? row.Config.Labels['opensandbox.io/id']) === id).map(row => ({ Id: row.Id }))),
    container: vi.fn(async (id: string) => actual.has(id) ? structuredClone(actual.get(id)!) : null),
    removeStoppedContainer: vi.fn(async (id: string) => {
      const saved = new ExecutionPriorBootSettlementJournal(intents, account.uid, () => {}).read()!
      expect(saved.current.targets.find(row => row.container_id === id)?.state).toBe('dispatching');removed.push(id);actual.delete(id)
    }) }
  const context = { operation_id: bootOperation, source_boot_id: previousBoot, binding: { core_id: coreId, profile_sha256: 'f'.repeat(64), boot_id: boot } }
  const inventory = Buffer.from(JSON.stringify({ version: 1, binding: context.binding, operation_id: bootOperation, object_ids: [workId, auxiliaryId] }) + '\n')
  hooks.bootFile = path.join(directory, 'boot.json');hooks.intents = intents;hooks.state = sql
  fs.writeFileSync(hooks.bootFile, JSON.stringify({ version: 1, previous: null, current: { boot_id: boot, source_boot_id: previousBoot, operation_id: bootOperation,
    autostart_invocation_id: null, entries: [{ uid: account.uid, instance_id: plan.instance_id, operation_id: entryOperation, phase: 'blocked', reason: 'SOURCE_UNSETTLED',
      autostart: 'off', before_sha256: null, after_sha256: null, retirement_proofs: [] }] } }) + '\n', { mode: 0o600 })
  const prepared = { control: { ...control, identity: { ...identity, boot_id: boot, cgroup_inode: '456' } },
    work_slots: work.map((slot, index) => ({ ...slot, lease: null, identity: { ...slot.identity, boot_id: boot, cgroup_inode: String(457 + index) } })) }
  hooks.facilities = { resolve: () => plan, boot: { source: vi.fn(() => ({ control, work_slots: work.map(slot => ({ ...slot, lease: null })) })),
    verifySource: vi.fn((_plan, current) => current()), prepare: vi.fn(async (_plan, _operation, current) => { current();return structuredClone(prepared) }),
    observe: vi.fn(async (_plan, _operation, current) => { current();return structuredClone(prepared) }) } }
  const repair = installedBootInstances.openRepair({ context, profile, objects: {} as any, registry: {} as any, assertOwner: () => {}, blockedUids: [] })
  const publish = vi.fn(), stage = vi.fn((_plan, value) => () => { expect(store.read('control_slot', control.baseline_id)).toEqual(value.control);publish() })
  hooks.nativeExit.mockImplementation(async input => {
    input.assertCurrent()
    const groups = [input.source.control.parent.cgroup_path, ...input.source.work_slots.map(row => row.parent.cgroup_path),
      ...input.domains.flatMap(row => [row.limits.domain.cgroup_path, row.limits.work.cgroup_path, row.limits.auxiliary.cgroup_path]),
      ...(input.source.core.launch ? [input.source.core.launch.parent.cgroup_path + '/' + input.source.core.launch.unit] : [])].sort()
    return { source_boot_id: input.source.source_boot_id, boot_id: input.binding.boot_id, original_core: structuredClone(input.source.core), absent_cgroups: groups.map(group => '/sys/fs/cgroup' + group),
      absent_runtime: ['/run/crabot-execution-domains/' + domainId], mountinfo_sha256: 'b'.repeat(64),
      units: groups.map(group => ({ Id: path.posix.basename(group), LoadState: 'not-found', ActiveState: 'inactive', FragmentPath: '', ControlGroup: '', InvocationID: '', Job: '' })).sort((a,b) => a.Id.localeCompare(b.Id)) }
  })
  const config = { directory: intents, plans, node, context, profile, egressImage, helpers_parent: '/crabot.slice/crabot-execution.slice/crabot-execution-helpers.slice' }
  const dependencies = { store, ledger, domains, platform, native: { inspectProcess: vi.fn(() => null) }, assertOwner: vi.fn(() => {}),
    resolve: vi.fn(() => plan), assertAvailable: vi.fn(() => {}), target: (value: typeof plan) => repair.settlementTarget(value),
    qualify: vi.fn(async () => true), inventory: vi.fn(() => ({ inventory: Buffer.from(inventory), inventory_sha256: hash(inventory) })),
    sourceReceipt: (value, source) => hooks.facilities.boot.source(value, source), notifyCapacityChanged: vi.fn(),
    prepare: vi.fn(async (uid: number, current: () => void) => { await repair.repair(store, plan, current, stage);return { uid, instance_id: plan.instance_id, prepared: true as const } }) }
  const recovery = () => new ExecutionPriorBootInstanceRecovery(config, dependencies)
  const journal = () => new ExecutionPriorBootSettlementJournal(intents, account.uid, () => {})
  return { directory, store, ledger, domains, plan, config, dependencies, recovery, journal, platform, actual, removed, repair, publish, stage, workPlan, sourceCore: core }
}

async function nextBoot(f: ReturnType<typeof fixture>, bootId: string, operation: string) {
  const control = f.store.read('control_slot', f.plan.control_baseline_id)!, work = f.store.list('work_slot')
  f.store.close()
  const context = { operation_id: operation, source_boot_id: f.config.context.binding.boot_id,
    binding: { ...f.config.context.binding, boot_id: bootId } }
  const prepared = { control: { ...control, identity: { ...control.identity, boot_id: bootId, cgroup_inode: '600' } },
    work_slots: work.map((slot, index) => ({ ...slot, lease: null, identity: { ...slot.identity, boot_id: bootId, cgroup_inode: String(601 + index) } })) }
  hooks.facilities.boot.prepare.mockResolvedValue(prepared);hooks.facilities.boot.observe.mockResolvedValue(prepared)
  const input = { context, profile: f.config.profile, objects: {} as any,
    registry: { read: () => [f.plan.account] } as any, assertOwner: () => {}, blockedUids: [] }
  await installedBootInstances.restore(input)
  const store = new ExecutionPlatformState(path.join(f.directory, 'sql'), f.config.profile.state_limits, () => {});stores.push(store)
  const ledger = new SqliteExecutionResourceLedger(store, { memory_bytes: 3000, pids: 1000 }, new Map(store.list('instance').map(row => [row.instance_id, row.limit])), f.plan.baselines)
  const domains = new SqliteExecutionDomainRegistry(store, ledger), repair = installedBootInstances.openRepair(input)
  const stage = vi.fn((_plan, value) => () => { expect(store.read('control_slot', control.baseline_id)).toEqual(value.control);f.publish() })
  const inventory = Buffer.from(JSON.stringify({ version: 1, binding: context.binding, operation_id: operation, object_ids: [...f.actual.keys()].sort() }) + '\n')
  const dependencies = { ...f.dependencies, store, ledger, domains, target: plan => repair.settlementTarget(plan),
    inventory: vi.fn(() => ({ inventory: Buffer.from(inventory), inventory_sha256: hash(inventory) })),
    prepare: vi.fn(async (uid: number, current: () => void) => { await repair.repair(store, f.plan, current, stage);return { uid, instance_id: f.plan.instance_id, prepared: true as const } }) }
  const config = { ...f.config, context }
  return { ...f, store, ledger, domains, repair, stage, dependencies, config, recovery: () => new ExecutionPriorBootInstanceRecovery(config, dependencies) }
}

describe('Root explicit original-instance recovery integration', () => {
  it('qualifies a freshly published backend before requiring its claimed native peers', async () => {
    const f = fixture(true), sibling = f.store.read('commitment', 'sibling-C')
    let peersClaimed = false
    f.dependencies.assertAvailable.mockImplementation(() => {
      if (!peersClaimed) throw new ExecutionControlError('NOT_READY')
    })
    f.dependencies.qualify.mockImplementation(async () => { peersClaimed = true;return true })
    await expect(f.recovery().recover(f.plan.account.uid, () => {})).resolves.toEqual({
      uid: f.plan.account.uid, instance_id: f.plan.instance_id, settled: true, prepared: true,
    })
    expect(f.dependencies.assertAvailable).toHaveBeenCalled()
    expect(f.store.read('commitment', 'old-C')).toBeNull()
    expect(f.store.read('commitment', 'sibling-C')).toEqual(sibling)
    expect(f.journal().read()?.current.phase).toBe('committed')
  })

  it('does not qualify the backend or mutate old work for an already expired request', async () => {
    const f = fixture(true)
    await expect(f.recovery().recover(f.plan.account.uid, () => { throw new ExecutionControlError('STALE_INSTANCE') })).rejects.toThrow('STALE_INSTANCE')
    expect(f.dependencies.qualify).not.toHaveBeenCalled()
    expect(f.removed).toEqual([])
    expect(f.store.read('commitment', 'old-C')).not.toBeNull()
    expect(fs.existsSync(path.join(f.config.directory, 'u' + f.plan.account.uid + '.json'))).toBe(false)
  })

  it.each([false, true])('settles old work and repairs facilities across the older source boot, original Core running=%s', async running => {
    const f = fixture(running), sibling = f.store.read('commitment', 'sibling-C')
    await expect(f.repair.repair(f.store, f.plan, () => {}, f.stage)).rejects.toThrow('OUTCOME_UNKNOWN')
    expect(f.store.read('commitment', 'old-C')).not.toBeNull();expect(f.removed).toEqual([])
    const result = await f.recovery().recover(f.plan.account.uid, () => {})
    expect(result).toEqual({ uid: f.plan.account.uid, instance_id: f.plan.instance_id, settled: true, prepared: true })
    expect(f.store.read('commitment', 'old-C')).toBeNull();expect(f.store.read('commitment', 'sibling-C')).toEqual(sibling)
    expect(f.ledger.snapshot().commitments.map(row => row.commitment_id)).toEqual(['sibling-C'])
    expect(f.domains.snapshot().domains[0].state).toBe('stopped');expect(f.store.list('work_slot').every(row => row.lease === null && row.identity.boot_id === boot)).toBe(true)
    expect(f.journal().read()?.current.phase).toBe('committed');expect(f.journal().read()?.current.origin.source.core).toEqual(f.sourceCore)
    expect(f.removed).toEqual([workId, auxiliaryId]);expect(f.dependencies.notifyCapacityChanged).toHaveBeenCalledOnce();expect(f.publish).toHaveBeenCalledOnce()
    expect(hooks.facilities.boot.prepare).toHaveBeenCalledOnce()
  })

  it('resumes only the same original targets after partial removal and a new recovery owner', async () => {
    const f = fixture();f.platform.removeStoppedContainer.mockImplementationOnce(async id => { f.removed.push(id);f.actual.delete(id) }).mockRejectedValueOnce(new Error('controlled remove failure'))
    await expect(f.recovery().recover(f.plan.account.uid, () => {})).rejects.toThrow('OUTCOME_UNKNOWN')
    expect(f.store.read('commitment', 'old-C')).not.toBeNull();expect(f.ledger.snapshot().commitments.some(row => row.commitment_id === 'old-C')).toBe(true)
    expect(f.journal().read()?.current.targets.map(row => row.state)).toEqual(['absent', 'dispatching'])
    await f.recovery().recover(f.plan.account.uid, () => {})
    expect(f.removed).toEqual([workId, auxiliaryId]);expect(f.dependencies.notifyCapacityChanged).toHaveBeenCalledOnce()
  })

  it.each(['one_removed', 'all_removed'] as const)('continues original cleanup across a new boot with %s and binds completion to that actual boot', async state => {
    const f = fixture(), observe = hooks.nativeExit.getMockImplementation()!
    if (state === 'one_removed') f.platform.removeStoppedContainer.mockImplementationOnce(async id => { f.removed.push(id);f.actual.delete(id) }).mockRejectedValueOnce(new Error('controlled interrupted removal'))
    else hooks.nativeExit.mockImplementationOnce(observe).mockImplementationOnce(observe).mockRejectedValueOnce(new Error('controlled native interruption'))
    await expect(f.recovery().recover(f.plan.account.uid, () => {})).rejects.toThrow('OUTCOME_UNKNOWN')
    const original = f.journal().read()!.current.origin
    const newer = await nextBoot(f, 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', 'dddddddd-dddd-4ddd-8ddd-dddddddddddd')
    expect(newer.store.read('commitment', 'old-C')).not.toBeNull()
    await newer.recovery().recover(newer.plan.account.uid, () => {})
    expect(newer.journal().read()?.current.origin).toEqual(original)
    expect(newer.store.read('provision', newer.plan.instance_id)?.prior_boot_settlement?.binding).toEqual(newer.config.context.binding)
    expect(newer.removed).toEqual([workId, auxiliaryId]);expect(newer.dependencies.notifyCapacityChanged).toHaveBeenCalledOnce()
    expect(newer.store.read('commitment', 'old-C')).toBeNull();expect(newer.store.read('commitment', 'sibling-C')).not.toBeNull()
  })

  it('keeps a present original object unknown when the new trusted inventory does not retain its exact ID', async () => {
    const f = fixture();f.platform.removeStoppedContainer.mockRejectedValueOnce(new Error('controlled original interruption'))
    await expect(f.recovery().recover(f.plan.account.uid, () => {})).rejects.toThrow('OUTCOME_UNKNOWN')
    const newer = await nextBoot(f, 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', 'dddddddd-dddd-4ddd-8ddd-dddddddddddd')
    const bytes = Buffer.from(JSON.stringify({ version: 1, binding: newer.config.context.binding,
      operation_id: newer.config.context.operation_id, object_ids: [] }) + '\n')
    newer.dependencies.inventory.mockImplementation(() => ({ inventory: bytes, inventory_sha256: hash(bytes) }))
    await expect(newer.recovery().recover(newer.plan.account.uid, () => {})).rejects.toThrow('OUTCOME_UNKNOWN')
    expect(newer.removed).toEqual([]);expect(newer.store.read('commitment', 'old-C')).not.toBeNull()
  })

  it('keeps one bounded original intent through two interrupted boot continuations without repeating a removed target', async () => {
    const f = fixture();f.platform.removeStoppedContainer.mockImplementationOnce(async id => { f.removed.push(id);f.actual.delete(id) }).mockRejectedValueOnce(new Error('controlled first interruption'))
    await expect(f.recovery().recover(f.plan.account.uid, () => {})).rejects.toThrow('OUTCOME_UNKNOWN')
    const origin = f.journal().read()!.current.origin
    const next = await nextBoot(f, 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', 'dddddddd-dddd-4ddd-8ddd-dddddddddddd')
    next.platform.removeStoppedContainer.mockRejectedValueOnce(new Error('controlled second interruption'))
    await expect(next.recovery().recover(next.plan.account.uid, () => {})).rejects.toThrow('OUTCOME_UNKNOWN')
    const last = await nextBoot(next, 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', 'ffffffff-ffff-4fff-8fff-ffffffffffff')
    await last.recovery().recover(last.plan.account.uid, () => {})
    expect(last.journal().read()?.current.origin).toEqual(origin);expect(last.journal().read()?.previous).toBeNull()
    expect(last.store.read('provision', last.plan.instance_id)?.prior_boot_settlement?.binding).toEqual(last.config.context.binding)
    expect(last.removed).toEqual([workId, auxiliaryId]);expect(last.dependencies.notifyCapacityChanged).toHaveBeenCalledOnce()
    expect(fs.statSync(path.join(last.config.directory, 'u' + last.plan.account.uid + '.json')).size).toBeLessThan(1048576)
  })

  it('does not redispatch an unconfirmed SQL attempt after a new boot', async () => {
    const f = fixture();vi.spyOn(f.store, 'commitAndConfirm').mockImplementationOnce(() => { throw new Error('controlled SQL interruption') })
    await expect(f.recovery().recover(f.plan.account.uid, () => {})).rejects.toThrow('OUTCOME_UNKNOWN')
    const next = await nextBoot(f, 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', 'dddddddd-dddd-4ddd-8ddd-dddddddddddd')
    const commit = vi.spyOn(next.store, 'commitAndConfirm')
    await expect(next.recovery().recover(next.plan.account.uid, () => {})).rejects.toThrow('OUTCOME_UNKNOWN')
    expect(commit).not.toHaveBeenCalled();expect(next.store.read('commitment', 'old-C')).not.toBeNull()
    expect(next.journal().read()?.current.phase).toBe('committing');expect(next.dependencies.notifyCapacityChanged).not.toHaveBeenCalled()
  })

  it('finishes memory from the exact SQL proof after the original commit reply was lost, without another transaction', async () => {
    const f = fixture(), commit = f.store.commitAndConfirm.bind(f.store)
    const calls = vi.spyOn(f.store, 'commitAndConfirm').mockImplementationOnce(changes => { commit(changes);throw new Error('controlled lost acknowledgement') })
    await expect(f.recovery().recover(f.plan.account.uid, () => {})).rejects.toThrow('OUTCOME_UNKNOWN')
    expect(f.journal().read()?.current.phase).toBe('committing');expect(f.store.read('commitment', 'old-C')).toBeNull()
    expect(f.ledger.snapshot().commitments.some(row => row.commitment_id === 'old-C')).toBe(true)
    await f.recovery().recover(f.plan.account.uid, () => {})
    expect(calls).toHaveBeenCalledOnce();expect(f.removed).toEqual([workId, auxiliaryId]);expect(f.dependencies.notifyCapacityChanged).toHaveBeenCalledOnce()
  })

  it('does not redispatch a saved SQL attempt whose committed result cannot be confirmed', async () => {
    const f = fixture(), calls = vi.spyOn(f.store, 'commitAndConfirm').mockImplementationOnce(() => { throw new Error('controlled SQL interruption') })
    await expect(f.recovery().recover(f.plan.account.uid, () => {})).rejects.toThrow('OUTCOME_UNKNOWN')
    expect(f.journal().read()?.current.phase).toBe('committing')
    await expect(f.recovery().recover(f.plan.account.uid, () => {})).rejects.toThrow('OUTCOME_UNKNOWN')
    expect(calls).toHaveBeenCalledOnce();expect(f.store.read('commitment', 'old-C')).not.toBeNull();expect(f.dependencies.notifyCapacityChanged).not.toHaveBeenCalled()
  })

  it('keeps a completed settlement when ordinary facility preparation fails and permits its later ordinary retry', async () => {
    const f = fixture();f.dependencies.prepare.mockRejectedValueOnce(new Error('controlled workspace verification failure'))
    await expect(f.recovery().recover(f.plan.account.uid, () => {})).resolves.toEqual({ uid: f.plan.account.uid, instance_id: f.plan.instance_id, settled: true, prepared: false })
    expect(f.store.read('commitment', 'old-C')).toBeNull();expect(f.journal().read()?.current.phase).toBe('committed')
    await f.dependencies.prepare(f.plan.account.uid, () => {})
    expect(f.publish).toHaveBeenCalledOnce();expect(f.removed).toEqual([workId, auxiliaryId]);expect(f.dependencies.notifyCapacityChanged).toHaveBeenCalledOnce()
  })

  it('retains accounting until a final native observation succeeds, even after all original containers are gone', async () => {
    const f = fixture(), observe = hooks.nativeExit.getMockImplementation()!
    hooks.nativeExit.mockImplementationOnce(observe).mockImplementationOnce(observe).mockRejectedValueOnce(new Error('controlled final native uncertainty'))
    await expect(f.recovery().recover(f.plan.account.uid, () => {})).rejects.toThrow('OUTCOME_UNKNOWN')
    expect(f.actual.size).toBe(0);expect(f.store.read('commitment', 'old-C')).not.toBeNull();expect(f.dependencies.notifyCapacityChanged).not.toHaveBeenCalled()
    await f.recovery().recover(f.plan.account.uid, () => {})
    expect(f.removed).toEqual([workId, auxiliaryId]);expect(f.dependencies.notifyCapacityChanged).toHaveBeenCalledOnce()
  })

  it('finishes confirmed memory before an expired response and does not prepare facilities until a new valid request', async () => {
    const f = fixture(), commit = f.store.commitAndConfirm.bind(f.store);let allowed = true
    vi.spyOn(f.store, 'commitAndConfirm').mockImplementationOnce(changes => { commit(changes);allowed = false })
    await expect(f.recovery().recover(f.plan.account.uid, () => { if (!allowed) throw new ExecutionControlError('STALE_INSTANCE') })).rejects.toThrow('STALE_INSTANCE')
    expect(f.store.read('commitment', 'old-C')).toBeNull();expect(f.ledger.snapshot().commitments.some(row => row.commitment_id === 'old-C')).toBe(false)
    expect(f.journal().read()?.current.phase).toBe('committed');expect(f.dependencies.prepare).not.toHaveBeenCalled()
    await f.recovery().recover(f.plan.account.uid, () => {})
    expect(f.dependencies.notifyCapacityChanged).toHaveBeenCalledOnce();expect(f.publish).toHaveBeenCalledOnce()
  })

  it('only verifies old completion when the same instance already owns a later Core and a new commitment', async () => {
    const f = fixture();await f.recovery().recover(f.plan.account.uid, () => {})
    const control = f.store.read('control_slot', f.plan.control_baseline_id)!, before = f.store.read('core', f.plan.control_baseline_id)!
    const startup = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', unit = 'crabot-core-' + startup.replace(/-/g, '') + '.service'
    f.store.commit([{ kind: 'core', key: before.baseline_id, before, after: { ...before, phase: 'starting', launch: {
      startup_id: startup, unit, parent: control.parent, parent_identity: control.identity, limits: f.config.profile.core_budget } } }])
    const reserve = f.ledger.reserve({ instance_id: f.plan.instance_id, runtime_id: 'new-runtime' }, 'new-git', { memory_bytes: 40, pids: 4 })
    expect(reserve.status).toBe('reserved')
    const bytes = fs.readFileSync(path.join(f.directory, 'sql/execution-state.sqlite')), memory = f.ledger.snapshot()
    const nativeCalls = hooks.nativeExit.mock.calls.length
    await f.recovery().recover(f.plan.account.uid, () => {})
    expect(fs.readFileSync(path.join(f.directory, 'sql/execution-state.sqlite'))).toEqual(bytes);expect(f.ledger.snapshot()).toEqual(memory)
    expect(hooks.nativeExit).toHaveBeenCalledTimes(nativeCalls);expect(f.removed).toEqual([workId, auxiliaryId])
    expect(hooks.facilities.boot.prepare).toHaveBeenCalledOnce();expect(f.dependencies.notifyCapacityChanged).toHaveBeenCalledOnce()
  })

  it('preserves completed proof through the next ordinary boot restoration and a repeated recovery request', async () => {
    const f = fixture();await f.recovery().recover(f.plan.account.uid, () => {})
    const proof = f.store.read('provision', f.plan.instance_id)!.prior_boot_settlement
    const file = path.join(f.config.directory, 'u' + f.plan.account.uid + '.json'), journalBytes = fs.readFileSync(file)
    const next = await nextBoot(f, 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', 'dddddddd-dddd-4ddd-8ddd-dddddddddddd')
    expect(next.store.read('provision', next.plan.instance_id)?.prior_boot_settlement).toEqual(proof)
    expect(next.store.read('core', next.plan.control_baseline_id)?.phase).toBe('idle')
    expect(next.store.list('work_slot').every(slot => slot.identity.boot_id === next.config.context.binding.boot_id && slot.lease === null)).toBe(true)
    const nativeCalls = hooks.nativeExit.mock.calls.length
    await expect(next.recovery().recover(next.plan.account.uid, () => {})).resolves.toEqual({ uid: next.plan.account.uid, instance_id: next.plan.instance_id, settled: true, prepared: true })
    expect(hooks.nativeExit).toHaveBeenCalledTimes(nativeCalls);expect(next.removed).toEqual([workId, auxiliaryId])
    expect(fs.readFileSync(file)).toEqual(journalBytes)
    expect(next.ledger.snapshot().commitments.map(row => row.commitment_id)).toEqual(['sibling-C'])
  })

  it('preserves completed history through a compatible profile upgrade and the next boot', async () => {
    const f = fixture();await f.recovery().recover(f.plan.account.uid, () => {})
    const before = f.store.read('provision', f.plan.instance_id)!, proof = before.prior_boot_settlement
    const file = path.join(f.config.directory, 'u' + f.plan.account.uid + '.json'), journalBytes = fs.readFileSync(file)
    f.config.profile.core_wait_ms++
    Object.assign(f.plan, installedExecutionInstancePlan(f.plan.account, f.config.profile))
    f.store.commit([{ kind: 'provision', key: f.plan.instance_id, before, after: { ...before, profile_sha256: f.plan.profile_sha256 } }])
    const calls = hooks.nativeExit.mock.calls.length
    await expect(f.recovery().recover(f.plan.account.uid, () => {})).resolves.toEqual({ uid: f.plan.account.uid,
      instance_id: f.plan.instance_id, settled: true, prepared: true })
    const next = await nextBoot(f, 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', 'dddddddd-dddd-4ddd-8ddd-dddddddddddd')
    await expect(next.recovery().recover(next.plan.account.uid, () => {})).resolves.toEqual({ uid: next.plan.account.uid,
      instance_id: next.plan.instance_id, settled: true, prepared: true })
    expect(next.store.read('provision', next.plan.instance_id)?.prior_boot_settlement).toEqual(proof)
    expect(fs.readFileSync(file)).toEqual(journalBytes)
    expect(hooks.nativeExit).toHaveBeenCalledTimes(calls)
    expect(next.removed).toEqual([workId, auxiliaryId])
    expect(next.ledger.snapshot().commitments.map(row => row.commitment_id)).toEqual(['sibling-C'])
  })

  it.each(['object_user', 'native_exit', 'maintenance', 'expired'] as const)('preserves charged work and performs no removal for unverified %s', async fault => {
    const f = fixture();let current = true
    if (fault === 'object_user') f.actual.get(workId)!.Config.User = '0:0'
    if (fault === 'native_exit') hooks.nativeExit.mockRejectedValueOnce(new Error('controlled native uncertainty'))
    if (fault === 'maintenance') f.dependencies.assertAvailable.mockImplementation(() => { throw new ExecutionControlError('NOT_READY') })
    if (fault === 'expired') f.dependencies.qualify.mockImplementationOnce(async () => { current = false;return true })
    await expect(f.recovery().recover(f.plan.account.uid, () => { if (!current) throw new ExecutionControlError('STALE_INSTANCE') })).rejects.toThrow()
    expect(f.removed).toEqual([]);expect(f.store.read('commitment', 'old-C')).not.toBeNull();expect(f.dependencies.notifyCapacityChanged).not.toHaveBeenCalled()
  })
})
