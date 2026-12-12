import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { afterEach, describe, expect, it } from 'vitest'
import { ExecutionPlatformState, type ExecutionPlatformStateChange } from './execution-platform-state.js'
import { installedExecutionInstanceParents, installedExecutionInstancePlan, recoverInstalledExecutionCatalog } from './execution-installed-catalog.js'
import { assertExecutionBootLedgerSettled, executionBootInstanceReplacement, readExecutionBootInstance } from './execution-boot-instance-state.js'
import { readExecutionUpgradeLedger, rebindExecutionUpgradeLedger } from './execution-platform-upgrade.js'
import type { LinuxExecutionInstalledProfile } from './execution-installed-profile.js'

const directories: string[] = []
afterEach(() => { for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true }) })
function fixture(change?: (rows: ExecutionPlatformStateChange[]) => void, personal = false) {
  const state = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'crabot-installed-catalog-')));directories.push(state);fs.chmodSync(state, 0o700)
  const profile = { work_parent: { memory_bytes: 800, pids: 128, nano_cpus: 1000000000 }, core_budget: { memory_bytes: 200, pids: 32, nano_cpus: 500000000 },
    work_baseline: { memory_bytes: 16, pids: 1 }, work_slots_per_instance: 2, core_wait_ms: 1000 } as LinuxExecutionInstalledProfile
  const account = { uid: 62001, gid: 62001, user: 'first', home: '/home/first', data_dir: personal ? '/home/first/.crabot/data' : '/home/first/.crabot/data-100',
    port_offset: personal ? 0 : 100, enabled: true, autostart: false, ...(personal ? { registration_binding: 'a'.repeat(64) } : {}) }
  const plan = installedExecutionInstancePlan(account, profile), parents = installedExecutionInstanceParents(plan, profile)
  const identity = { boot_id: '11111111-1111-4111-8111-111111111111', cgroup_inode: '123', invocation_id: 'a'.repeat(32) }
  const control = { baseline_id: plan.control_baseline_id, instance_id: plan.instance_id, uid: account.uid, parent: parents.control, identity }
  const rows: ExecutionPlatformStateChange[] = [
    { kind: 'instance', key: plan.instance_id, before: null, after: { instance_id: plan.instance_id, limit: plan.limit } },
    ...plan.baselines.map(after => ({ kind: 'baseline' as const, key: after.baseline_id, before: null, after })),
    { kind: 'control_slot', key: control.baseline_id, before: null, after: control },
    ...plan.baselines.filter(b => b.baseline_id !== plan.control_baseline_id).map((b, i) => ({ kind: 'work_slot' as const, key: b.baseline_id, before: null,
      after: { baseline_id: b.baseline_id, instance_id: plan.instance_id, parent: parents.slots[i], identity: { ...identity, cgroup_inode: String(124 + i) }, lease: null } })),
    { kind: 'provision', key: plan.instance_id, before: null, after: { version: 1, operation_id: '22222222-2222-4222-8222-222222222222', uid: account.uid,
      instance_id: plan.instance_id, binding_sha256: createHash('sha256').update(JSON.stringify({ uid: account.uid, gid: account.gid, user: account.user,
        home: account.home, data_dir: account.data_dir, port_offset: account.port_offset,
        ...(account.registration_binding ? { registration_binding: account.registration_binding } : {}) })).digest('hex'), profile_sha256: plan.profile_sha256, phase: 'prepared' } },
  ]
  change?.(rows)
  const limits = { database_bytes: 1048576, journal_bytes: 2097152, record_bytes: 32768, records: 256, transaction_bytes: 131072, transaction_records: 32, cache_bytes: 65536, busy_ms: 100 }
  ExecutionPlatformState.initialize(state, limits, rows, () => {})
  const store = new ExecutionPlatformState(state, limits, () => {}, true)
  return { state, profile, account, plan, identity, store, limits, file: path.join(state, 'execution-state.sqlite') }
}
const digest = (file: string) => createHash('sha256').update(fs.readFileSync(file)).digest('hex')

describe('installed catalog recovery from original SQL facts', () => {
  it('reads 200 registered instances without inventing execution facilities and refuses a 201st', () => {
    const f = fixture()
    f.store.close(); f.store = new ExecutionPlatformState(f.state, f.limits, () => {})
    try {
      const changes: ExecutionPlatformStateChange[] = Array.from({ length: 199 }, (_, index) => {
        const instance_id = createHash('sha256').update('registered-instance-' + index).digest('hex')
        return { kind: 'instance', key: instance_id, before: null, after: { instance_id, limit: f.plan.limit } }
      })
      for (let offset = 0; offset < changes.length; offset += 16) f.store.commit(changes.slice(offset, offset + 16))
      const before = digest(f.file), catalog = recoverInstalledExecutionCatalog(f.store, [f.account], f.profile)
      expect(catalog.instance_limits.size).toBe(200)
      expect(catalog.controls).toHaveLength(1); expect(catalog.baselines).toHaveLength(3)
      expect(catalog.resources.size).toBe(1); expect(catalog.work_slots).toHaveLength(2)
      expect(digest(f.file)).toBe(before)
      const instance_id = createHash('sha256').update('overflow-instance').digest('hex')
      f.store.commit([{ kind: 'instance', key: instance_id, before: null, after: { instance_id, limit: f.plan.limit } }])
      const full = digest(f.file)
      expect(() => recoverInstalledExecutionCatalog(f.store, [f.account], f.profile)).toThrow('NOT_READY')
      expect(digest(f.file)).toBe(full)
    } finally { f.store.close() }
  })

  it('cold-recovers only the original personal installation and preserves the ledger after same-UID replacement', () => {
    const f = fixture(appendIdleCore, true), before = digest(f.file)
    try {
      const original = recoverInstalledExecutionCatalog(f.store, [f.account], f.profile, f.identity.boot_id)
      expect(original.controls).toHaveLength(1); expect(original.controls[0].account.port_offset).toBe(0)
      const replacement = { ...f.account, registration_binding: 'b'.repeat(64) }
      const denied = recoverInstalledExecutionCatalog(f.store, [replacement], f.profile, f.identity.boot_id)
      expect(denied.controls).toEqual([]); expect(denied.resources.size).toBe(0)
      expect(denied.baselines).toEqual(original.baselines); expect(denied.instance_limits).toEqual(original.instance_limits)
      expect(denied.work_slots).toEqual(original.work_slots); expect(digest(f.file)).toBe(before)
      expect(() => readExecutionBootInstance(f.store, installedExecutionInstancePlan(replacement, f.profile), f.profile, f.identity.boot_id)).toThrow()
      expect(recoverInstalledExecutionCatalog(f.store, [f.account], f.profile, f.identity.boot_id).controls).toHaveLength(1)
      expect(digest(f.file)).toBe(before)
    } finally { f.store.close() }
  })
  it('preserves original kernel identities and database bytes without adopting current objects', () => {
    const f = fixture(), before = digest(f.file)
    try {
      const result = recoverInstalledExecutionCatalog(f.store, [f.account], f.profile)
      expect(result.controls[0].launch.parent_identity).toEqual(f.identity)
      expect(result.work_slots.map(s => s.identity.cgroup_inode).sort()).toEqual(['124', '125'])
      expect(result.resources.get(f.plan.instance_id)?.workspaces.get('default')).toEqual({
        path: '/run/crabot-execution-workspaces/' + f.plan.instance_id, volume: '/run/crabot-execution-workspaces' })
      expect(result.resources.get(f.plan.instance_id)?.workerRuntimeRoot).toBe(f.account.data_dir + '/agent/worker-runtime')
      expect(digest(f.file)).toBe(before)
    } finally { f.store.close() }
  })
  it('retains every baseline and instance commitment when its account is removed or rebound', () => {
    const f = fixture()
    try {
      for (const accounts of [[], [{ ...f.account, data_dir: '/home/first/other' }]]) {
        const result = recoverInstalledExecutionCatalog(f.store, accounts, f.profile)
        expect(result.controls).toEqual([]);expect(result.resources.size).toBe(0)
        expect(result.baselines).toHaveLength(3);expect(result.instance_limits.get(f.plan.instance_id)).toEqual(f.plan.limit)
        expect(result.work_slots).toHaveLength(2)
      }
    } finally { f.store.close() }
  })
  it('keeps prior-boot allocations while withholding their runtime catalog entries', () => {
    const f = fixture(), before = digest(f.file)
    try {
      const result = recoverInstalledExecutionCatalog(f.store, [f.account], f.profile, '33333333-3333-4333-8333-333333333333')
      expect(result.controls).toEqual([]);expect(result.resources.size).toBe(0)
      expect(result.baselines).toHaveLength(3);expect(result.work_slots).toHaveLength(2)
      expect(digest(f.file)).toBe(before)
    } finally { f.store.close() }
  })
  it.each(['parent', 'provision', 'limit', 'duplicate_slot'])('blocks changed %s without resetting retained state', kind => {
    const f = fixture(rows => {
      if (kind === 'provision') rows.splice(rows.findIndex(r => r.kind === 'provision'), 1)
      if (kind === 'parent') { const row = rows.find(r => r.kind === 'control_slot')!;if (row.kind === 'control_slot') row.after!.parent.cgroup_path = '/other/' + row.after!.parent.parent }
      if (kind === 'limit') { const row = rows.find(r => r.kind === 'instance')!;if (row.kind === 'instance') row.after!.limit.memory_bytes++ }
      if (kind === 'duplicate_slot') {
        const slots = rows.filter((r): r is Extract<ExecutionPlatformStateChange, { kind: 'work_slot' }> => r.kind === 'work_slot')
        slots[1].after!.parent = structuredClone(slots[0].after!.parent)
      }
    }), before = digest(f.file)
    try {
      if (kind === 'duplicate_slot') expect(() => recoverInstalledExecutionCatalog(f.store, [f.account], f.profile)).toThrow()
      else {
        const catalog = recoverInstalledExecutionCatalog(f.store, [f.account], f.profile)
        expect(catalog.controls).toEqual([]);expect(catalog.baselines).toHaveLength(3)
      }
      expect(digest(f.file)).toBe(before)
    }
    finally { f.store.close() }
  })
  it('leaves a malformed per-instance Core to the existing isolated launcher gate', () => {
    const f = fixture(rows => rows.push({ kind: 'core', key: rows.find(r => r.kind === 'control_slot')!.key, before: null,
      after: { baseline_id: rows.find(r => r.kind === 'control_slot')!.key, phase: 'damaged' } as never }))
    try { expect(recoverInstalledExecutionCatalog(f.store, [f.account], f.profile).controls).toHaveLength(1) }
    finally { f.store.close() }
  })
})

function appendIdleCore(rows: ExecutionPlatformStateChange[]): void {
  const definition = rows.find(row => row.kind === 'control_slot')!
  if (definition.kind !== 'control_slot') throw new Error('missing synthetic control slot')
  const { baseline_id, instance_id, uid } = definition.after!
  rows.push({ kind: 'core', key: baseline_id, before: null, after: { version: 1, baseline_id, instance_id, uid, phase: 'idle', birth: null, launch: null } })
}

describe('boot replacement of a proved idle instance', () => {
  const boot = '33333333-3333-4333-8333-333333333333'

  it('checks the whole idle source ledger without changing database bytes', () => {
    const f = fixture(appendIdleCore), before = digest(f.file)
    try { expect(() => assertExecutionBootLedgerSettled(f.store)).not.toThrow();expect(digest(f.file)).toBe(before) }
    finally { f.store.close() }
  })

  it.each(['core', 'lease', 'dispatch'] as const)('keeps an unresolved %s while refusing shared interrupted-boot eligibility', kind => {
    const f = fixture(rows => {
      appendIdleCore(rows)
      if (kind === 'core') {
        const row = rows.find(value => value.kind === 'core')!
        ;(row.after as any).phase = 'starting'
      } else if (kind === 'lease') {
        const row = rows.find(value => value.kind === 'work_slot')!
        ;(row.after as any).lease = { lease_id: '44444444-4444-4444-8444-444444444444' }
      } else {
        const control = rows.find(value => value.kind === 'control_slot')!
        rows.push({ kind: 'control_dispatch', key: control.key, before: null, after: {
          version: 1, phase: 'pending', request: { version: 1, kind: 'reclaim_control', slot: control.after!,
            operation_id: '44444444-4444-4444-8444-444444444444' }, helper_invocation_id: null, helper_exit: null, observed_result: null,
        } as any })
      }
    }), before = digest(f.file)
    try { expect(() => assertExecutionBootLedgerSettled(f.store)).toThrow();expect(digest(f.file)).toBe(before) }
    finally { f.store.close() }
  })

  it('keeps the initial provision receipt binding across successive work image upgrades', () => {
    const f = fixture(appendIdleCore)
    f.store.close()
    const store = new ExecutionPlatformState(f.state, f.limits, () => {})
    try {
      const read = (profile: LinuxExecutionInstalledProfile) => readExecutionUpgradeLedger(store, [f.account], profile, f.identity.boot_id)
      const [original] = read(f.profile)
      let source = f.profile
      for (const image of ['sha256:' + 'a'.repeat(64), 'sha256:' + 'b'.repeat(64)]) {
        const target = { ...source, image }
        rebindExecutionUpgradeLedger(store, read(source), target)
        const [{ plan, provision, ...effects }] = read(target)
        const { plan: _plan, provision: _provision, ...originalEffects } = original
        expect(provision).toEqual({ ...original.provision, profile_sha256: plan.profile_sha256,
          prepared_profile_sha256: original.provision.profile_sha256 })
        expect(effects).toEqual(originalEffects)
        expect(recoverInstalledExecutionCatalog(store, [f.account], target, f.identity.boot_id).controls).toHaveLength(1)
        source = target
      }
    } finally { store.close() }
  })

  it('updates just the original slot records and retires the recorded source helper in the same transaction', () => {
    const f = fixture(rows => {
      appendIdleCore(rows)
      const original = rows.find(row => row.kind === 'control_slot')!
      if (original.kind !== 'control_slot') throw new Error('missing synthetic control slot')
      rows.push({ kind: 'control_dispatch', key: original.key, before: null, after: {
        version: 1, request: { version: 1, kind: 'reclaim_control', slot: original.after!,
          operation_id: '44444444-4444-4444-8444-444444444444', helper: {
            unit: 'synthetic.service', cgroup_path: '/synthetic', memory_bytes: 10, nano_cpus: 1000000, pids: 1, timeout_ms: 1000 } },
        phase: 'retired', helper_invocation_id: null, helper_exit: null, observed_result: null,
      } })
    })
    f.store.close()
    const store = new ExecutionPlatformState(f.state, f.limits, () => {})
    try {
      const original = readExecutionBootInstance(store, f.plan, f.profile, f.identity.boot_id)
      expect(() => assertExecutionBootLedgerSettled(store)).not.toThrow()
      const baselines = store.list('baseline')
      const next = (identity: typeof f.identity, inode: string) => ({ ...identity, boot_id: boot, cgroup_inode: inode })
      const replacement = executionBootInstanceReplacement(original, {
        control: { ...original.control, identity: next(original.control.identity, '500') },
        work_slots: original.work_slots.map((slot, i) => ({ ...slot, identity: next(slot.identity, String(501 + i)) })),
      }, boot)
      expect(replacement.retirement_proofs).toMatchObject([{ kind: 'control_dispatch', key: original.control.baseline_id, helper_invocation_id: null }])
      expect(replacement.changes.map(change => change.kind)).toEqual(['control_slot', 'work_slot', 'work_slot', 'control_dispatch'])
      expect(replacement.before_sha256).not.toBe(replacement.after_sha256)
      store.commit(replacement.changes)
      const current = readExecutionBootInstance(store, f.plan, f.profile, boot)
      expect(current.retired).toEqual([])
      expect(current.provision).toEqual(original.provision);expect(current.core).toEqual(original.core)
      expect(store.list('baseline')).toEqual(baselines)
      expect(recoverInstalledExecutionCatalog(store, [f.account], f.profile, boot).controls).toHaveLength(1)
      const withheld = recoverInstalledExecutionCatalog(store, [f.account], f.profile, boot, new Set([f.plan.instance_id]))
      expect(withheld.controls).toEqual([])
      expect(withheld.resources.size).toBe(0)
      expect(withheld.baselines).toHaveLength(f.plan.baselines.length)
    } finally { store.close() }
  })

  it('retains an unknown commitment without replacing any source identity', () => {
    const f = fixture(rows => {
      appendIdleCore(rows)
      const original = rows.find(row => row.kind === 'instance')!
      rows.push({ kind: 'commitment', key: '55555555-5555-4555-8555-555555555555', before: null, after: {
        commitment_id: '55555555-5555-4555-8555-555555555555', owner: { instance_id: original.key, runtime_id: '66666666-6666-4666-8666-666666666666' },
        execution_id: '77777777-7777-4777-8777-777777777777', resources: { memory_bytes: 32, pids: 1 }, state: 'unknown',
      } })
    }), before = digest(f.file)
    try {
      expect(() => readExecutionBootInstance(f.store, f.plan, f.profile, f.identity.boot_id)).toThrow('OUTCOME_UNKNOWN')
      expect(() => assertExecutionBootLedgerSettled(f.store)).toThrow('OUTCOME_UNKNOWN')
      expect(f.store.list('commitment')).toHaveLength(1);expect(digest(f.file)).toBe(before)
    } finally { f.store.close() }
  })
})
