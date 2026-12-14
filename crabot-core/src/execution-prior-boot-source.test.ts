import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { installedExecutionInstanceParents, installedExecutionInstancePlan } from './execution-installed-catalog.js'
import { executionInstanceBinding } from './execution-linux-instance-provisioner.js'
import { ExecutionPlatformState, type ExecutionPlatformStateChange } from './execution-platform-state.js'
import { readExecutionBootInstance } from './execution-boot-instance-state.js'
import { readExecutionPriorBootSource } from './execution-prior-boot-source.js'
import type { LinuxExecutionInstalledProfile } from './execution-installed-profile.js'

const oldBoot = '11111111-1111-4111-8111-111111111111'
const previousBoot = '33333333-3333-4333-8333-333333333333'
const boot = '44444444-4444-4444-8444-444444444444'
const node = '/opt/crabot/releases/' + 'a'.repeat(64) + '/.product-runtime/node/bin/node'
const domainId = '55555555-5555-4555-8555-555555555555'
const commitmentId = '66666666-6666-4666-8666-666666666666'
const leaseId = '77777777-7777-4777-8777-777777777777'
const directories: string[] = []
afterEach(() => { for (const folder of directories.splice(0)) fs.rmSync(folder, { recursive: true, force: true }) })

function fixture(change?: (rows: ExecutionPlatformStateChange[]) => void, running = false, personal = false) {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'crabot-prior-boot-source-')))
  directories.push(directory);fs.chmodSync(directory, 0o700)
  const profile = { work_parent: { memory_bytes: 800, pids: 128, nano_cpus: 1000000000 },
    core_budget: { memory_bytes: 200, pids: 32, nano_cpus: 500000000 }, work_baseline: { memory_bytes: 16, pids: 1 },
    work_slots_per_instance: 2, core_wait_ms: 1000 } as LinuxExecutionInstalledProfile
  const account = { uid: 62002, gid: 62002, user: 'second', home: '/home/second',
    data_dir: '/home/second/.crabot/data-200', port_offset: 200, enabled: true, autostart: false }
  if (personal) Object.assign(account, { port_offset: 0, data_dir: '/home/second/.crabot/data', registration_binding: 'a'.repeat(64) })
  const plan = installedExecutionInstancePlan(account, profile), parents = installedExecutionInstanceParents(plan, profile)
  const identity = { boot_id: oldBoot, cgroup_inode: '123', invocation_id: 'a'.repeat(32) }
  const owner = { instance_id: plan.instance_id, runtime_id: 'original-runtime' }
  const resources = { memory_bytes: 40, pids: 4 }
  const startup = '88888888-8888-4888-8888-888888888888', unit = 'crabot-core-' + startup.replace(/-/g, '') + '.service'
  const budget = { ...profile.core_budget }
  const launch = { startup_id: startup, unit, parent: parents.control, parent_identity: identity, limits: budget }
  const birth = { instance_id: plan.instance_id, uid: account.uid, startup_id: startup, unit,
    cgroup_path: parents.control.cgroup_path + '/' + unit, identity: { ...identity, cgroup_inode: '500' }, limits: budget,
    controller: { pid: 1729, parent: 1, owner: String(account.uid), executable: node, started: oldBoot + '\n:700' } }
  const core = { version: 1 as const, baseline_id: plan.control_baseline_id, instance_id: plan.instance_id, uid: account.uid,
    phase: running ? 'running' as const : 'idle' as const, launch: running ? launch : null, birth: running ? birth : null }
  const rows: ExecutionPlatformStateChange[] = [
    { kind: 'instance', key: plan.instance_id, before: null, after: { instance_id: plan.instance_id, limit: plan.limit } },
    ...plan.baselines.map(after => ({ kind: 'baseline' as const, key: after.baseline_id, before: null, after })),
    { kind: 'control_slot', key: plan.control_baseline_id, before: null,
      after: { baseline_id: plan.control_baseline_id, instance_id: plan.instance_id, uid: account.uid, parent: parents.control, identity } },
    { kind: 'core', key: plan.control_baseline_id, before: null, after: core },
    ...plan.baselines.filter(row => row.baseline_id !== plan.control_baseline_id).map((row, index) => ({ kind: 'work_slot' as const,
      key: row.baseline_id, before: null, after: { baseline_id: row.baseline_id, instance_id: plan.instance_id, parent: parents.slots[index],
        identity: { ...identity, cgroup_inode: String(124 + index) }, lease: index === 0 ? {
          lease_id: leaseId, domain_id: domainId, owner, execution_id: 'original-git', commitment_id: commitmentId,
          resources, state: 'assigned' as const, resource_floor: null } : null } })),
    { kind: 'provision', key: plan.instance_id, before: null, after: { version: 1, operation_id: '22222222-2222-4222-8222-222222222222',
      uid: account.uid, instance_id: plan.instance_id, binding_sha256: executionInstanceBinding(plan), profile_sha256: plan.profile_sha256, phase: 'prepared' } },
    { kind: 'domain', key: domainId, before: null, after: { domain_id: domainId, owner, execution_id: 'original-git', commitment_id: commitmentId,
      sandbox_id: '99999999-9999-4999-8999-999999999999', state: 'ready', stop_requested: false } },
    { kind: 'commitment', key: commitmentId, before: null, after: { commitment_id: commitmentId, owner, execution_id: 'original-git', resources, state: 'committed' } },
  ]
  change?.(rows)
  const limits = { database_bytes: 1048576, journal_bytes: 2097152, record_bytes: 32768, records: 256,
    transaction_bytes: 262144, transaction_records: 32, cache_bytes: 65536, busy_ms: 100 }
  ExecutionPlatformState.initialize(directory, limits, rows, () => {})
  const store = new ExecutionPlatformState(directory, limits, () => {}, true)
  return { plan, profile, store, directory, file: path.join(directory, 'execution-state.sqlite') }
}

describe('prior-boot settlement source is read-only ownership evidence', () => {
  it.each(['personal', 'changed', 'system'])('checks the %s binding of the original personal startup', mode => {
    const policy = { registration_binding: (mode === 'changed' ? 'b' : 'a').repeat(64), policy: 'disabled', settings_revision: 5 }
    const f = fixture(rows => {
      const row = rows.find(row => row.kind === 'core')!
      if (row.kind === 'core') Object.assign(row.after!.launch!, { user_sandbox: policy })
    }, true, mode !== 'system')
    const bytes = fs.readFileSync(f.file)
    try {
      const read = () => readExecutionPriorBootSource(f.store, f.plan, f.profile, boot, node)
      if (mode === 'personal') expect(read().core.launch?.user_sandbox).toEqual(policy)
      else expect(read).toThrow()
      expect(fs.readFileSync(f.file)).toEqual(bytes)
    } finally { f.store.close() }
  })

  it.each([false, true])('retains original active work with Core running=%s, without granting exit', running => {
    const f = fixture(undefined, running), bytes = fs.readFileSync(f.file)
    try {
      expect(() => readExecutionBootInstance(f.store, f.plan, f.profile, previousBoot)).toThrow()
      const original = readExecutionPriorBootSource(f.store, f.plan, f.profile, boot, node)
      expect(original.source_boot_id).toBe(oldBoot)
      expect(original.core.phase).toBe(running ? 'running' : 'idle')
      expect(original.domains[0].state).toBe('ready')
      expect(original.commitments[0].state).toBe('committed')
      expect(original.work_slots[0].lease?.lease_id).toBe(leaseId)
      expect(original).not.toHaveProperty('settled')
      expect(original).not.toHaveProperty('prepared')
      expect(fs.readFileSync(f.file)).toEqual(bytes)
      original.commitments[0].resources.memory_bytes++
      expect(f.store.read('commitment', commitmentId)?.resources.memory_bytes).toBe(40)
    } finally { f.store.close() }
  })

  it('refuses current-boot work instead of treating it as abandoned', () => {
    const f = fixture()
    try { expect(() => readExecutionPriorBootSource(f.store, f.plan, f.profile, oldBoot, node)).toThrow() }
    finally { f.store.close() }
  })

  it.each(['uid', 'provision', 'control', 'work_boot', 'lease_owner', 'lease_amount', 'commitment', 'reserved_after_dispatch', 'domain', 'extra_slot', 'extra_control', 'extra_baseline'] as const)(
    'refuses conflicting %s and preserves the original SQL', issue => {
      const f = fixture(rows => {
        const control = rows.find(row => row.kind === 'control_slot')!
        const provision = rows.find(row => row.kind === 'provision')!
        const work = rows.find(row => row.kind === 'work_slot')!
        const commitment = rows.find(row => row.kind === 'commitment')!
        const domain = rows.find(row => row.kind === 'domain')!
        if (issue === 'uid' && control.kind === 'control_slot') control.after!.uid++
        if (issue === 'provision' && provision.kind === 'provision') provision.after!.binding_sha256 = '0'.repeat(64)
        if (issue === 'control' && control.kind === 'control_slot') control.after!.parent.memory_bytes++
        if (issue === 'work_boot' && work.kind === 'work_slot') work.after!.identity.boot_id = previousBoot
        if (issue === 'lease_owner' && work.kind === 'work_slot') work.after!.lease!.owner = { ...work.after!.lease!.owner, runtime_id: 'different' }
        if (issue === 'lease_amount' && work.kind === 'work_slot') work.after!.lease!.resources = { memory_bytes: 41, pids: 4 }
        if (issue === 'commitment') rows.splice(rows.indexOf(commitment), 1)
        if (issue === 'reserved_after_dispatch' && commitment.kind === 'commitment') commitment.after!.state = 'reserved'
        if (issue === 'domain' && domain.kind === 'domain') domain.after!.owner = { ...domain.after!.owner, instance_id: 'b'.repeat(64) }
        if (issue === 'extra_slot' && work.kind === 'work_slot') rows.push({ ...structuredClone(work), key: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
          after: { ...structuredClone(work.after!), baseline_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' } })
        if (issue === 'extra_control' && control.kind === 'control_slot') rows.push({ ...structuredClone(control), key: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
          after: { ...structuredClone(control.after!), baseline_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', uid: control.after!.uid + 1 } })
        if (issue === 'extra_baseline') {
          const baseline = rows.find(row => row.kind === 'baseline')!
          if (baseline.kind === 'baseline') rows.push({ ...structuredClone(baseline), key: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
            after: { ...structuredClone(baseline.after!), baseline_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' } })
        }
      }), bytes = fs.readFileSync(f.file)
      try {
        expect(() => readExecutionPriorBootSource(f.store, f.plan, f.profile, boot, node)).toThrow()
        expect(fs.readFileSync(f.file)).toEqual(bytes)
      } finally { f.store.close() }
    })

  it('refuses a mismatched retained Core birth without rewriting it to idle', () => {
    const f = fixture(rows => {
      const core = rows.find(row => row.kind === 'core')!
      if (core.kind === 'core') core.after!.birth!.controller.owner = '62003'
    }, true), bytes = fs.readFileSync(f.file)
    try { expect(() => readExecutionPriorBootSource(f.store, f.plan, f.profile, boot, node)).toThrow();expect(fs.readFileSync(f.file)).toEqual(bytes) }
    finally { f.store.close() }
  })

  it('keeps an already sealed lease when its original commitment has been returned', () => {
    const f = fixture(rows => {
      rows.splice(rows.findIndex(row => row.kind === 'commitment'), 1)
      const domain = rows.find(row => row.kind === 'domain')!, work = rows.find(row => row.kind === 'work_slot')!
      if (domain.kind !== 'domain' || work.kind !== 'work_slot') throw new Error('Synthetic source missing')
      domain.after!.state = 'stopped'
      const slot = work.after!
      slot.lease!.state = 'sealed'
      slot.lease!.resource_floor = { baseline_id: slot.baseline_id, lease_id: leaseId, identity: slot.identity,
        limit: { memory_bytes: 16, pids: 1 }, memory_current_bytes: 0 }
    }), bytes = fs.readFileSync(f.file)
    try {
      const original = readExecutionPriorBootSource(f.store, f.plan, f.profile, boot, node)
      expect(original.commitments).toEqual([])
      expect(original.work_slots[0].lease?.state).toBe('sealed')
      expect(original.domains[0].state).toBe('stopped')
      expect(fs.readFileSync(f.file)).toEqual(bytes)
    } finally { f.store.close() }
  })

  function helper(rows: ExecutionPlatformStateChange[], changedOwner = false) {
    const source = rows.find(row => row.kind === 'work_slot')!
    if (source.kind !== 'work_slot') throw new Error('Synthetic source missing')
    const slot = structuredClone(source.after!)
    if (changedOwner) slot.lease!.owner.runtime_id = 'unrelated-runtime'
    const operation = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    rows.push({ kind: 'work_dispatch', key: slot.baseline_id, before: null, after: {
      version: 1, request: { version: 1, operation_id: operation, kind: 'activate', slot,
        helper: { unit: 'crabot-resource-' + operation.replace(/-/g, '') + '.service', cgroup_path: '/helpers/old.service',
          memory_bytes: 4096, pids: 8, nano_cpus: 250000000, timeout_ms: 1000 }, slots_max_bytes: 65536 },
      phase: 'dispatching', helper_invocation_id: null, helper_exit: null, observed_result: null,
    } })
    return source.after!
  }

  it('retains an unsettled original helper while allowing only the same immutable lease binding', () => {
    const f = fixture(rows => { const slot = helper(rows);slot.lease!.state = 'reclaiming' }), bytes = fs.readFileSync(f.file)
    try {
      const original = readExecutionPriorBootSource(f.store, f.plan, f.profile, boot, node)
      expect(original.work_dispatches[0].phase).toBe('dispatching')
      expect(original.work_dispatches[0].request.slot.lease?.state).toBe('assigned')
      expect(original.work_slots[0].lease?.state).toBe('reclaiming')
      expect(fs.readFileSync(f.file)).toEqual(bytes)
    } finally { f.store.close() }
  })

  it('refuses an original helper that names another runtime', () => {
    const f = fixture(rows => { helper(rows, true) })
    try { expect(() => readExecutionPriorBootSource(f.store, f.plan, f.profile, boot, node)).toThrow() }
    finally { f.store.close() }
  })

  it('refuses an unsupported original helper format', () => {
    const f = fixture(rows => {
      helper(rows)
      const operation = rows.find(row => row.kind === 'work_dispatch')!
      if (operation.kind === 'work_dispatch') Object.assign(operation.after!, { version: 2 })
    })
    try { expect(() => readExecutionPriorBootSource(f.store, f.plan, f.profile, boot, node)).toThrow() }
    finally { f.store.close() }
  })

  it('omits and preserves a sibling commitment', () => {
    const f = fixture(rows => {
      rows.push({ kind: 'commitment', key: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', before: null, after: {
        commitment_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', owner: { instance_id: 'c'.repeat(64), runtime_id: 'healthy-sibling' },
        execution_id: 'sibling-git', resources: { memory_bytes: 41, pids: 5 }, state: 'committed',
      } })
    }), before = f.store.list('commitment'), bytes = fs.readFileSync(f.file)
    try {
      const original = readExecutionPriorBootSource(f.store, f.plan, f.profile, boot, node)
      expect(original.commitments.map(row => row.commitment_id)).toEqual([commitmentId])
      expect(f.store.list('commitment')).toEqual(before)
      expect(fs.readFileSync(f.file)).toEqual(bytes)
    } finally { f.store.close() }
  })
})
