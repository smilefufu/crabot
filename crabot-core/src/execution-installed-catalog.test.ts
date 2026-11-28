import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { afterEach, describe, expect, it } from 'vitest'
import { ExecutionPlatformState, type ExecutionPlatformStateChange } from './execution-platform-state.js'
import { installedExecutionInstanceParents, installedExecutionInstancePlan, recoverInstalledExecutionCatalog } from './execution-installed-catalog.js'
import type { LinuxExecutionInstalledProfile } from './execution-installed-profile.js'

const directories: string[] = []
afterEach(() => { for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true }) })
function fixture(change?: (rows: ExecutionPlatformStateChange[]) => void) {
  const state = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'crabot-installed-catalog-')));directories.push(state);fs.chmodSync(state, 0o700)
  const profile = { work_parent: { memory_bytes: 800, pids: 128, nano_cpus: 1000000000 }, core_budget: { memory_bytes: 200, pids: 32, nano_cpus: 500000000 },
    work_baseline: { memory_bytes: 16, pids: 1 }, work_slots_per_instance: 2, core_wait_ms: 1000 } as LinuxExecutionInstalledProfile
  const account = { uid: 62001, gid: 62001, user: 'first', home: '/home/first', data_dir: '/home/first/.crabot/data-100', port_offset: 100, enabled: true, autostart: false }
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
        home: account.home, data_dir: account.data_dir, port_offset: account.port_offset })).digest('hex'), profile_sha256: plan.profile_sha256, phase: 'prepared' } },
  ]
  change?.(rows)
  const limits = { database_bytes: 1048576, journal_bytes: 2097152, record_bytes: 32768, records: 256, transaction_bytes: 131072, transaction_records: 32, cache_bytes: 65536, busy_ms: 100 }
  ExecutionPlatformState.initialize(state, limits, rows, () => {})
  const store = new ExecutionPlatformState(state, limits, () => {}, true)
  return { state, profile, account, plan, identity, store, file: path.join(state, 'execution-state.sqlite') }
}
const digest = (file: string) => createHash('sha256').update(fs.readFileSync(file)).digest('hex')

describe('installed catalog recovery from original SQL facts', () => {
  it('preserves original kernel identities and database bytes without adopting current objects', () => {
    const f = fixture(), before = digest(f.file)
    try {
      const result = recoverInstalledExecutionCatalog(f.store, [f.account], f.profile)
      expect(result.controls[0].launch.parent_identity).toEqual(f.identity)
      expect(result.work_slots.map(s => s.identity.cgroup_inode).sort()).toEqual(['124', '125'])
      expect(result.resources.get(f.plan.instance_id)?.workspaces.get('default')).toEqual({
        path: '/run/crabot-execution-workspaces/' + f.plan.instance_id, volume: '/run/crabot-execution-workspaces' })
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
