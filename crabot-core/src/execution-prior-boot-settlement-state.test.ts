import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { installedExecutionInstanceParents, installedExecutionInstancePlan } from './execution-installed-catalog.js'
import { executionInstanceBinding } from './execution-linux-instance-provisioner.js'
import { ExecutionPlatformState, type ExecutionPlatformStateChange } from './execution-platform-state.js'
import { readExecutionPriorBootSource } from './execution-prior-boot-source.js'
import { executionPriorBootSettlementChanges } from './execution-prior-boot-settlement-state.js'
import { SqliteExecutionResourceLedger } from './sqlite-execution-resource-ledger.js'
import { SqliteExecutionDomainRegistry } from './sqlite-execution-domain-registry.js'
import type { ExecutionInstancePriorBootSettlement } from './execution-platform-state-types.js'
import type { LinuxExecutionInstalledProfile } from './execution-installed-profile.js'

const sourceBoot = '11111111-1111-4111-8111-111111111111', boot = '22222222-2222-4222-8222-222222222222'
const domainId = '33333333-3333-4333-8333-333333333333', coreId = 'a'.repeat(64), node = '/opt/crabot/releases/' + coreId + '/node'
const temporary: string[] = []
afterEach(() => { for (const directory of temporary.splice(0)) fs.rmSync(directory, { recursive: true, force: true }) })

function fixture(running = false) {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'crabot-prior-boot-settlement-')))
  temporary.push(directory);fs.chmodSync(directory, 0o700)
  const profile = { work_parent: { memory_bytes: 800, pids: 128, nano_cpus: 1000000000 },
    core_budget: { memory_bytes: 200, pids: 32, nano_cpus: 500000000 }, work_baseline: { memory_bytes: 16, pids: 1 },
    work_slots_per_instance: 2, core_wait_ms: 1000 } as LinuxExecutionInstalledProfile
  const plan = installedExecutionInstancePlan({ uid: 62002, gid: 62002, user: 'second', home: '/home/second',
    data_dir: '/home/second/.crabot/data-200', port_offset: 200, enabled: true, autostart: false }, profile)
  const parents = installedExecutionInstanceParents(plan, profile)
  const identity = { boot_id: sourceBoot, cgroup_inode: '123', invocation_id: 'b'.repeat(32) }
  const owner = { instance_id: plan.instance_id, runtime_id: 'original-runtime' }, resources = { memory_bytes: 40, pids: 4 }
  const startup = '44444444-4444-4444-8444-444444444444', unit = 'crabot-core-' + startup.replace(/-/g, '') + '.service'
  const launch = { startup_id: startup, unit, parent: parents.control, parent_identity: identity, limits: profile.core_budget }
  const birth = { instance_id: plan.instance_id, uid: plan.account.uid, startup_id: startup, unit,
    cgroup_path: parents.control.cgroup_path + '/' + unit, identity: { ...identity, cgroup_inode: '500' }, limits: profile.core_budget,
    controller: { pid: 1729, parent: 1, owner: String(plan.account.uid), executable: node, started: sourceBoot + '\n:700' } }
  const rows: ExecutionPlatformStateChange[] = [
    { kind: 'instance', key: plan.instance_id, before: null, after: { instance_id: plan.instance_id, limit: plan.limit } },
    ...plan.baselines.map(after => ({ kind: 'baseline' as const, key: after.baseline_id, before: null, after })),
    { kind: 'control_slot', key: plan.control_baseline_id, before: null, after: {
      baseline_id: plan.control_baseline_id, instance_id: plan.instance_id, uid: plan.account.uid, parent: parents.control, identity } },
    { kind: 'core', key: plan.control_baseline_id, before: null, after: {
      version: 1, baseline_id: plan.control_baseline_id, instance_id: plan.instance_id, uid: plan.account.uid,
      phase: running ? 'running' : 'idle', launch: running ? launch : null, birth: running ? birth : null } },
    ...plan.baselines.filter(row => row.baseline_id !== plan.control_baseline_id).map((row, index) => ({ kind: 'work_slot' as const,
      key: row.baseline_id, before: null, after: { baseline_id: row.baseline_id, instance_id: plan.instance_id, parent: parents.slots[index],
        identity: { ...identity, cgroup_inode: String(124 + index) }, lease: index === 0 ? {
          lease_id: '55555555-5555-4555-8555-555555555555', domain_id: domainId, owner, execution_id: 'git', commitment_id: 'old-C',
          resources, state: 'assigned' as const, resource_floor: null } : null } })),
    { kind: 'provision', key: plan.instance_id, before: null, after: { version: 1, operation_id: '66666666-6666-4666-8666-666666666666',
      uid: plan.account.uid, instance_id: plan.instance_id, binding_sha256: executionInstanceBinding(plan), profile_sha256: plan.profile_sha256, phase: 'prepared' } },
    { kind: 'domain', key: domainId, before: null, after: { domain_id: domainId, owner, execution_id: 'git', commitment_id: 'old-C',
      sandbox_id: '77777777-7777-4777-8777-777777777777', state: 'ready', stop_requested: false } },
    { kind: 'commitment', key: 'old-C', before: null, after: { commitment_id: 'old-C', owner, execution_id: 'git', resources, state: 'committed' } },
    { kind: 'instance', key: 'c'.repeat(64), before: null, after: { instance_id: 'c'.repeat(64), limit: { memory_bytes: 1000, pids: 200 } } },
    { kind: 'commitment', key: 'sibling-C', before: null, after: { commitment_id: 'sibling-C', owner: { instance_id: 'c'.repeat(64), runtime_id: 'sibling' },
      execution_id: 'sibling-git', resources: { memory_bytes: 43, pids: 7 }, state: 'committed' } },
  ]
  const limits = { database_bytes: 1048576, journal_bytes: 2097152, record_bytes: 32768, records: 256,
    transaction_bytes: 262144, transaction_records: 32, cache_bytes: 65536, busy_ms: 100 }
  ExecutionPlatformState.initialize(directory, limits, rows, () => {})
  const store = new ExecutionPlatformState(directory, limits, () => {}), source = readExecutionPriorBootSource(store, plan, profile, boot, node)
  const proof: ExecutionInstancePriorBootSettlement = { version: 1, operation_id: '88888888-8888-4888-8888-888888888888',
    binding: { core_id: coreId, profile_sha256: 'd'.repeat(64), boot_id: boot }, boot_operation_id: '99999999-9999-4999-8999-999999999999',
    source_boot_id: sourceBoot, source_sha256: createHash('sha256').update(JSON.stringify(source)).digest('hex'),
    intent_sha256: 'e'.repeat(64), native_exit_sha256: 'f'.repeat(64), objects_exit_sha256: '0'.repeat(64), original_core: source.core }
  return { directory, store, source, proof }
}

describe('exact prior-boot settlement SQL change plan', () => {
  it.each([false, true])('settles only the captured instance in one actual SQLite transaction, original Core running=%s', running => {
    const f = fixture(running), original = structuredClone(f.source), bytes = fs.readFileSync(path.join(f.directory, 'execution-state.sqlite'))
    try {
      const changes = executionPriorBootSettlementChanges(f.source, f.proof)
      f.store.validateChanges(changes)
      expect(fs.readFileSync(path.join(f.directory, 'execution-state.sqlite'))).toEqual(bytes)
      expect(f.source).toEqual(original)
      const sibling = f.store.read('commitment', 'sibling-C')
      f.store.commitAndConfirm(changes)
      expect(f.store.read('core', f.source.core.baseline_id)).toEqual({ ...original.core, phase: 'idle', launch: null, birth: null })
      expect(f.store.read('provision', f.source.control.instance_id)).toEqual({ ...original.provision, prior_boot_settlement: f.proof })
      expect(f.store.read('domain', domainId)).toEqual({ ...original.domains[0], state: 'stopped', stop_requested: true })
      expect(f.store.list('work_slot').every(row => row.lease === null)).toBe(true)
      expect(f.store.read('control_slot', f.source.control.baseline_id)).toEqual(original.control)
      expect(f.store.read('commitment', 'old-C')).toBeNull();expect(f.store.read('commitment', 'sibling-C')).toEqual(sibling)
      expect(() => f.store.validateChanges(changes)).toThrow()
      expect(f.store.persistenceBlocked).toBe(false)
    } finally { f.store.close() }
  })

  it.each(['source_hash', 'source_boot', 'core', 'operation', 'binding', 'extra', 'native_hash', 'object_hash'] as const)(
    'rejects an unbound proof before producing a write plan: %s', fault => {
      const f = fixture(), bytes = fs.readFileSync(path.join(f.directory, 'execution-state.sqlite'))
      try {
        if (fault === 'source_hash') f.proof.source_sha256 = '1'.repeat(64)
        if (fault === 'source_boot') f.proof.source_boot_id = boot
        if (fault === 'core') f.proof.original_core = { ...f.proof.original_core, uid: 62003 }
        if (fault === 'operation') f.proof.operation_id = f.proof.boot_operation_id
        if (fault === 'binding') f.proof.binding.core_id = 'invalid'
        if (fault === 'extra') Object.assign(f.proof, { inferred_exit: true })
        if (fault === 'native_hash') f.proof.native_exit_sha256 = ''
        if (fault === 'object_hash') f.proof.objects_exit_sha256 = ''
        expect(() => executionPriorBootSettlementChanges(f.source, f.proof)).toThrow('OUTCOME_UNKNOWN')
        expect(fs.readFileSync(path.join(f.directory, 'execution-state.sqlite'))).toEqual(bytes)
      } finally { f.store.close() }
    })

  it('keeps the original commitment if a captured row changes before the transaction', () => {
    const f = fixture()
    try {
      const changes = executionPriorBootSettlementChanges(f.source, f.proof), before = f.store.read('commitment', 'old-C')!
      f.store.commit([{ kind: 'commitment', key: 'old-C', before, after: { ...before, resources: { ...before.resources, memory_bytes: 41 } } }])
      expect(() => f.store.validateChanges(changes)).toThrow()
      expect(f.store.read('commitment', 'old-C')?.resources.memory_bytes).toBe(41)
      expect(f.store.read('provision', f.source.control.instance_id)).toEqual(f.source.provision)
      expect(f.store.persistenceBlocked).toBe(false)
    } finally { f.store.close() }
  })

  function memory(f: ReturnType<typeof fixture>) {
    const instances = new Map(f.store.list('instance').map(row => [row.instance_id, row.limit]))
    const ledger = new SqliteExecutionResourceLedger(f.store, { memory_bytes: 3000, pids: 1000 }, instances, f.store.list('baseline'))
    const domains = new SqliteExecutionDomainRegistry(f.store, ledger)
    return { ledger, domains }
  }

  it('publishes the exact restored memory projection only after the proof transaction, with no second SQL write', () => {
    const f = fixture(true)
    try {
      const { ledger, domains } = memory(f), before = ledger.used(f.source.control.instance_id), sibling = ledger.snapshot().commitments.find(row => row.commitment_id === 'sibling-C')
      expect(ledger.snapshot().commitments.find(row => row.commitment_id === 'old-C')?.state).toBe('unknown')
      expect(domains.snapshot().domains[0].state).toBe('unknown')
      const publish = domains.stagePriorBootSettlement(f.source, f.proof)
      expect(() => publish()).toThrow();expect(ledger.used(f.source.control.instance_id)).toEqual(before)
      expect(domains.snapshot().domains[0].state).toBe('unknown')
      f.store.commitAndConfirm(executionPriorBootSettlementChanges(f.source, f.proof))
      const commit = vi.spyOn(f.store, 'commit'), confirmed = vi.spyOn(f.store, 'commitAndConfirm')
      publish()
      expect(ledger.used(f.source.control.instance_id)).toEqual({ memory_bytes: before.memory_bytes - 40, pids: before.pids - 4 })
      expect(domains.snapshot().domains[0]).toEqual({ ...f.source.domains[0], state: 'stopped', stop_requested: true })
      expect(ledger.snapshot().commitments).toEqual([sibling])
      expect(commit).not.toHaveBeenCalled();expect(confirmed).not.toHaveBeenCalled()
      expect(() => publish()).toThrow()
      const reserved = ledger.reserve(f.source.domains[0].owner, 'new-git', { memory_bytes: 40, pids: 4 })
      expect(reserved.status).toBe('reserved')
      expect(f.store.read('commitment', 'old-C')).toBeNull()
      if (reserved.status === 'reserved') expect(f.store.read('commitment', reserved.commitment.commitment_id)).toEqual(reserved.commitment)
    } finally { f.store.close() }
  })

  it.each(['ledger', 'domain'] as const)('does not partially publish after the captured %s memory changes', changed => {
    const f = fixture()
    try {
      const { ledger, domains } = memory(f), publish = domains.stagePriorBootSettlement(f.source, f.proof)
      if (changed === 'ledger') ledger.release(f.source.commitments[0], 'stopped')
      else domains.requestStop(f.source.domains[0])
      const beforeLedger = ledger.snapshot(), beforeDomains = domains.snapshot()
      // Restore the same original SQL rows to isolate an independently stale memory projection.
      for (const change of executionPriorBootSettlementChanges(f.source, f.proof)) {
        const actual = f.store.read(change.kind, change.key)
        if (JSON.stringify(actual) !== JSON.stringify(change.before)) f.store.commit([{ ...change, before: actual, after: change.before } as ExecutionPlatformStateChange])
      }
      f.store.commitAndConfirm(executionPriorBootSettlementChanges(f.source, f.proof))
      expect(() => publish()).toThrow()
      expect(ledger.snapshot()).toEqual(beforeLedger);expect(domains.snapshot()).toEqual(beforeDomains)
    } finally { f.store.close() }
  })

  it('does not treat missing SQL commitments alone as a completed settlement proof', () => {
    const f = fixture()
    try {
      const { ledger, domains } = memory(f), beforeLedger = ledger.snapshot(), beforeDomains = domains.snapshot()
      const publish = domains.stagePriorBootSettlement(f.source, f.proof)
      f.store.commit([{ kind: 'commitment', key: 'old-C', before: f.source.commitments[0], after: null }])
      expect(() => publish()).toThrow()
      expect(ledger.snapshot()).toEqual(beforeLedger);expect(domains.snapshot()).toEqual(beforeDomains)
    } finally { f.store.close() }
  })

  it('can finish the same still-charged memory publication after the exact original SQL was already confirmed', () => {
    const f = fixture()
    try {
      const { ledger, domains } = memory(f)
      f.store.commitAndConfirm(executionPriorBootSettlementChanges(f.source, f.proof))
      expect(ledger.snapshot().commitments.some(row => row.commitment_id === 'old-C')).toBe(true)
      const commit = vi.spyOn(f.store, 'commit'), confirm = vi.spyOn(f.store, 'commitAndConfirm')
      domains.stagePriorBootSettlement(f.source, f.proof)()
      expect(ledger.snapshot().commitments.some(row => row.commitment_id === 'old-C')).toBe(false)
      expect(domains.snapshot().domains[0].state).toBe('stopped')
      expect(commit).not.toHaveBeenCalled();expect(confirm).not.toHaveBeenCalled()
    } finally { f.store.close() }
  })
})
