import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { executionPriorBootRemovalTargets } from './execution-prior-boot-removal.js'
import { ExecutionPriorBootSettlementJournal, executionPriorBootSettlementProof, type ExecutionPriorBootSettlementAttempt } from './execution-prior-boot-settlement-journal.js'
import { ExecutionPlatformState, type ExecutionPlatformStateChange } from './execution-platform-state.js'
import { executionPriorBootSettlementChanges } from './execution-prior-boot-settlement-state.js'
import { readExecutionPriorBootCompletion, readExecutionPriorBootCompletionSource } from './execution-prior-boot-completion.js'

const domain = '11111111-1111-4111-8111-111111111111', sandbox = '22222222-2222-4222-8222-222222222222'
const oldBoot = '33333333-3333-4333-8333-333333333333', boot = '44444444-4444-4444-8444-444444444444'
const uid = 62179, instanceId = 'a'.repeat(64), coreId = 'b'.repeat(64), workId = 'c'.repeat(64), auxId = 'd'.repeat(64)
const roots: string[] = []
afterEach(() => { vi.restoreAllMocks();for (const directory of roots.splice(0)) fs.rmSync(directory, { recursive: true, force: true }) })

function original(): ExecutionPriorBootSettlementAttempt {
  const owner = { instance_id: instanceId, runtime_id: 'original-runtime' }, planHash = 'e'.repeat(64)
  const role = (name: string) => ({ parent: 'original-' + name + '.slice', cgroup_path: '/crabot.slice/original-' + name + '.slice',
    memory_bytes: 1048576, pids: 24, nano_cpus: 250000000 })
  const limits = { domain: { ...role('domain'), memory_bytes: 2097152, pids: 48, nano_cpus: 500000000 }, work: role('work'), auxiliary: role('auxiliary') }
  const identity = { boot_id: oldBoot, cgroup_inode: '123', invocation_id: 'a'.repeat(32) }
  const core = { version: 1 as const, baseline_id: '55555555-5555-4555-8555-555555555555', instance_id: instanceId, uid,
    phase: 'idle' as const, launch: null, birth: null }
  const resource = { memory_bytes: 2097152, pids: 48 }, binding = { domain_id: domain, owner, execution_id: 'git', commitment_id: 'old-C', plan_sha256: planHash }
  const backend = { boot_id: oldBoot, core_id: coreId, server_pid: 1729, server_start_ticks: '700' }
  const object = (id: string, auxiliary: boolean) => {
    const limit = limits[auxiliary ? 'auxiliary' : 'work']
    return { id, user: auxiliary ? '' : uid + ':' + uid, image: 'sha256:' + (auxiliary ? '2' : '1').repeat(64),
      labels: { 'crabot.domain_id': domain, 'crabot.plan_sha256': planHash, 'crabot.instance_id': instanceId,
        'crabot.runtime_id': owner.runtime_id, 'crabot.commitment_id': 'old-C', [auxiliary ? 'opensandbox.io/egress-sidecar-for' : 'opensandbox.io/id']: sandbox },
      state: { Running: false, Paused: false, Restarting: false, Dead: false, Pid: 0, Status: 'exited' },
      host: { Privileged: false, CgroupParent: limit.parent, Memory: limit.memory_bytes, MemorySwap: limit.memory_bytes,
        NanoCpus: limit.nano_cpus, PidsLimit: limit.pids, RestartPolicy: { Name: 'no', MaximumRetryCount: 0 } } }
  }
  const source = { source_boot_id: oldBoot, provision: { version: 1 as const, operation_id: '66666666-6666-4666-8666-666666666666',
    uid, instance_id: instanceId, binding_sha256: '7'.repeat(64), profile_sha256: '8'.repeat(64), phase: 'prepared' as const }, core,
    control: { baseline_id: core.baseline_id, instance_id: instanceId, uid, parent: role('control'), identity },
    work_slots: [{ baseline_id: '77777777-7777-4777-8777-777777777777', instance_id: instanceId, parent: role('slot'), identity,
      lease: { lease_id: '88888888-8888-4888-8888-888888888888', domain_id: domain, owner, execution_id: 'git', commitment_id: 'old-C',
        resources: resource, state: 'assigned' as const, resource_floor: null } }],
    domains: [{ domain_id: domain, owner, execution_id: 'git', commitment_id: 'old-C', sandbox_id: sandbox, state: 'ready' as const, stop_requested: false }],
    commitments: [{ commitment_id: 'old-C', owner, execution_id: 'git', resources: resource, state: 'committed' as const }], control_dispatch: null, work_dispatches: [] }
  const objects = { boot_inventory_sha256: 'f'.repeat(64), domains: [{ domain_id: domain, plan_sha256: planHash, objects_sha256: '1'.repeat(64),
    creation: { version: 2 as const, ...binding, backend, phase: 'dispatching' as const },
    receipt: { version: 1 as const, ...binding, backend, state: 'created' as const, sandbox_id: sandbox, reason_code: null },
    limits, objects: [object(workId, false), object(auxId, true)] }] }
  const origin = { uid, gid: uid, operation_id: '99999999-9999-4999-8999-999999999999',
    binding: { boot_id: boot, core_id: coreId, profile_sha256: '2'.repeat(64) },
    boot_operation_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', instance_operation_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', source, objects,
    native_exit: { source_boot_id: oldBoot, boot_id: boot, original_core: core, absent_cgroups: ['/sys/fs/cgroup/original-control.slice'],
      absent_runtime: ['/run/crabot-execution-domains/' + domain],
      units: [{ Id: 'original-control.slice', LoadState: 'not-found', ActiveState: 'inactive', FragmentPath: '', ControlGroup: '', InvocationID: '', Job: '' }], mountinfo_sha256: '3'.repeat(64) } }
  const targets = executionPriorBootRemovalTargets({ instance_id: instanceId, uid, gid: uid, source_boot_id: oldBoot, core_id: coreId }, objects)
  return structuredClone({ origin, targets, final_native_exit: null, phase: 'removing' })
}

function fixture() {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'crabot-prior-boot-intent-')))
  roots.push(directory);fs.chmodSync(directory, 0o700)
  const journal = new ExecutionPriorBootSettlementJournal(directory, uid, () => {})
  return { directory, sql: path.join(directory, 'sql'), journal, file: path.join(directory, 'u' + uid + '.json'), record: { version: 1 as const, current: original(), previous: null } }
}
function complete(f: ReturnType<typeof fixture>, committed = true) {
  for (const target of f.record.current.targets) {
    target.state = 'dispatching';f.journal.write(f.record)
    target.state = 'absent';f.journal.write(f.record)
  }
  f.record.current.final_native_exit = structuredClone(f.record.current.origin.native_exit)
  f.record.current.phase = 'ready';f.journal.write(f.record)
  f.record.current.phase = 'committing';f.journal.write(f.record)
  if (committed) { f.record.current.phase = 'committed';f.journal.write(f.record) }
}
function database(f: ReturnType<typeof fixture>) {
  const source = f.record.current.origin.source
  const rows: ExecutionPlatformStateChange[] = [
    { kind: 'provision', key: instanceId, before: null, after: source.provision },
    { kind: 'control_slot', key: source.control.baseline_id, before: null, after: source.control },
    { kind: 'core', key: source.core.baseline_id, before: null, after: source.core },
    ...source.work_slots.map(after => ({ kind: 'work_slot' as const, key: after.baseline_id, before: null, after })),
    ...source.domains.map(after => ({ kind: 'domain' as const, key: after.domain_id, before: null, after })),
    ...source.commitments.map(after => ({ kind: 'commitment' as const, key: after.commitment_id, before: null, after })),
  ]
  const limits = { database_bytes: 1048576, journal_bytes: 2097152, record_bytes: 32768, records: 256,
    transaction_bytes: 262144, transaction_records: 32, cache_bytes: 65536, busy_ms: 100 }
  fs.mkdirSync(f.sql, { mode: 0o700 })
  ExecutionPlatformState.initialize(f.sql, limits, rows, () => {})
  return new ExecutionPlatformState(f.sql, limits, () => {})
}

describe('fixed bounded single-instance prior-boot settlement intent', () => {
  it('retains the exact original source and dispatch phases across actual private-file reopen', () => {
    const f = fixture();expect(f.journal.read()).toBeNull();f.journal.write(f.record)
    f.record.current.targets[0].state = 'dispatching';f.journal.write(f.record)
    const reopened = new ExecutionPriorBootSettlementJournal(f.directory, uid, () => {})
    expect(reopened.read()).toEqual(f.record)
    expect(fs.statSync(f.file).mode & 0o777).toBe(0o600)
    expect(fs.readdirSync(f.directory)).toEqual(['u' + uid + '.json'])
    expect(() => executionPriorBootSettlementProof(f.record.current)).toThrow('OUTCOME_UNKNOWN')
  })

  it('produces the approved proof only after all saved exact targets and final native observation', () => {
    const f = fixture();f.journal.write(f.record);complete(f)
    const proof = executionPriorBootSettlementProof(f.record.current)
    expect(proof.source_boot_id).toBe(oldBoot);expect(proof.original_core).toEqual(f.record.current.origin.source.core)
    expect(proof.operation_id).toBe(f.record.current.origin.operation_id)
    for (const value of [proof.source_sha256, proof.intent_sha256, proof.native_exit_sha256, proof.objects_exit_sha256]) expect(value).toMatch(/^[a-f0-9]{64}$/)
    const reloaded = new ExecutionPriorBootSettlementJournal(f.directory, uid, () => {}).read()!
    expect(executionPriorBootSettlementProof(reloaded.current)).toEqual(proof)
  })

  it('reopens the original observed loaded and inactive slice facts without rewriting them as not-found', () => {
    const f = fixture()
    f.record.current.origin.native_exit.units[0].LoadState = 'loaded'
    f.journal.write(f.record);complete(f)
    const reloaded = new ExecutionPriorBootSettlementJournal(f.directory, uid, () => {}).read()!
    expect(reloaded.current.origin.native_exit.units[0].LoadState).toBe('loaded')
    expect(reloaded.current.final_native_exit!.units[0].LoadState).toBe('loaded')
    expect(executionPriorBootSettlementProof(reloaded.current)).toEqual(executionPriorBootSettlementProof(f.record.current))
  })

  it.each(['service', 'active', 'fragment', 'group', 'invocation', 'job', 'missing_field'] as const)(
    'rejects incomplete or live loaded unit evidence before persisting: %s', issue => {
      const f = fixture(), fact = f.record.current.origin.native_exit.units[0]
      fact.LoadState = 'loaded'
      if (issue === 'service') { fact.Id = 'original-control.service';f.record.current.origin.native_exit.absent_cgroups = ['/sys/fs/cgroup/' + fact.Id] }
      if (issue === 'active') fact.ActiveState = 'active'
      if (issue === 'fragment') fact.FragmentPath = '/etc/systemd/system/' + fact.Id
      if (issue === 'group') fact.ControlGroup = '/crabot.slice/' + fact.Id
      if (issue === 'invocation') fact.InvocationID = 'a'.repeat(32)
      if (issue === 'job') fact.Job = '1'
      if (issue === 'missing_field') delete (fact as Partial<typeof fact>).Job
      expect(() => f.journal.write(f.record)).toThrow('OUTCOME_UNKNOWN')
      expect(fs.existsSync(f.file)).toBe(false)
    })

  it.each(['pending_absent', 'backward', 'changed_source', 'changed_original', 'wrong_uid', 'wrong_boot', 'extra_target', 'changed_id', 'changed_native'] as const)(
    'preserves the durable original on invalid progression: %s', fault => {
      const f = fixture();f.journal.write(f.record);const before = fs.readFileSync(f.file)
      if (fault === 'pending_absent') f.record.current.targets[0].state = 'absent'
      if (fault === 'backward') { f.record.current.targets[0].state = 'dispatching';f.journal.write(f.record);f.record.current.targets[0].state = 'pending' }
      const durable = fault === 'backward' ? fs.readFileSync(f.file) : before
      if (fault === 'changed_source') f.record.current.origin.source.commitments[0].resources.memory_bytes++
      if (fault === 'changed_original') f.record.current.origin.objects.domains[0].objects[0].user = '0:0'
      if (fault === 'wrong_uid') f.record.current.origin.uid++
      if (fault === 'wrong_boot') f.record.current.origin.binding.boot_id = oldBoot
      if (fault === 'extra_target') f.record.current.targets.push({ ...f.record.current.targets[0], container_id: '9'.repeat(64) })
      if (fault === 'changed_id') f.record.current.targets[0].container_id = '9'.repeat(64)
      if (fault === 'changed_native') f.record.current.origin.native_exit.original_core.uid++
      expect(() => f.journal.write(f.record)).toThrow('OUTCOME_UNKNOWN')
      expect(fs.readFileSync(f.file)).toEqual(durable)
    })

  it('refuses a new operation while an original settlement is still in progress', () => {
    const f = fixture();f.journal.write(f.record);const before = fs.readFileSync(f.file)
    f.record.current.origin.operation_id = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
    expect(() => f.journal.write(f.record)).toThrow('OUTCOME_UNKNOWN');expect(fs.readFileSync(f.file)).toEqual(before)
  })

  it('rotates only a completed original matched by the next source SQL proof, retaining one bounded predecessor', () => {
    const f = fixture();f.journal.write(f.record);complete(f)
    const previous = structuredClone(f.record.current), current = original()
    current.origin.operation_id = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
    current.origin.source.provision.prior_boot_settlement = executionPriorBootSettlementProof(previous)
    const next = { version: 1 as const, current, previous }
    f.journal.write(next)
    expect(f.journal.read()).toEqual(next)
    expect(() => f.journal.write({ ...next, previous: null })).toThrow('OUTCOME_UNKNOWN')
  })

  it('keeps a failed post-rename directory sync unknown to the original writer, with original dispatch recoverable on reopen', () => {
    const f = fixture();f.journal.write(f.record)
    const sync = fs.fsyncSync, spy = vi.spyOn(fs, 'fsyncSync');let calls = 0
    spy.mockImplementation(fd => { if (++calls === 2) throw new Error('controlled directory sync failure');return sync(fd) })
    f.record.current.targets[0].state = 'dispatching'
    expect(() => f.journal.write(f.record)).toThrow()
    spy.mockRestore()
    expect(() => f.journal.read()).toThrow('OUTCOME_UNKNOWN')
    const nextOwner = new ExecutionPriorBootSettlementJournal(f.directory, uid, () => {})
    expect(nextOwner.read()?.current.targets[0].state).toBe('dispatching')
  })

  it('refuses a preexisting interrupted temporary file without removing it or advancing the intent', () => {
    const f = fixture();f.journal.write(f.record);const before = fs.readFileSync(f.file)
    fs.writeFileSync(f.file + '.tmp', 'preserved unknown write', { mode: 0o600 })
    f.record.current.targets[0].state = 'dispatching'
    expect(() => f.journal.write(f.record)).toThrow()
    expect(fs.readFileSync(f.file)).toEqual(before);expect(fs.readFileSync(f.file + '.tmp', 'utf8')).toBe('preserved unknown write')
  })

  it('rejects an oversized original or a completion without its original dispatch before creating any record', () => {
    const f = fixture();f.record.current.origin.source.domains[0].execution_id = 'x'.repeat(1048576)
    expect(() => f.journal.write(f.record)).toThrow('OUTCOME_UNKNOWN');expect(fs.readdirSync(f.directory)).toEqual([])
    f.record.current = original();f.record.current.phase = 'ready'
    f.record.current.final_native_exit = structuredClone(f.record.current.origin.native_exit)
    for (const target of f.record.current.targets) target.state = 'absent'
    expect(() => f.journal.write(f.record)).toThrow('OUTCOME_UNKNOWN');expect(fs.readdirSync(f.directory)).toEqual([])
  })

  it.each(['core', 'profile', 'same_boot', 'changed_target', 'sql_dispatched'] as const)('does not extend original authority on invalid boot continuation: %s', fault => {
    const f = fixture();f.journal.write(f.record)
    if (fault === 'sql_dispatched') complete(f, false)
    const bytes = fs.readFileSync(f.file)
    f.record.current.continuation = { binding: { ...f.record.current.origin.binding, boot_id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc' },
      boot_operation_id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', instance_operation_id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee' }
    f.record.current.phase = 'removing';f.record.current.final_native_exit = null
    if (fault === 'core') f.record.current.continuation.binding.core_id = '9'.repeat(64)
    if (fault === 'profile') f.record.current.continuation.binding.profile_sha256 = '9'.repeat(64)
    if (fault === 'same_boot') f.record.current.continuation.binding.boot_id = f.record.current.origin.binding.boot_id
    if (fault === 'changed_target') f.record.current.targets[0].state = 'dispatching'
    expect(() => f.journal.write(f.record)).toThrow('OUTCOME_UNKNOWN');expect(fs.readFileSync(f.file)).toEqual(bytes)
  })

  it('rejects source mutation outside the sole writer and a nonprivate directory', () => {
    const f = fixture();f.journal.write(f.record)
    fs.appendFileSync(f.file, ' ')
    expect(() => f.journal.read()).toThrow('OUTCOME_UNKNOWN')
    fs.chmodSync(f.directory, 0o755)
    expect(() => new ExecutionPriorBootSettlementJournal(f.directory, uid, () => {})).toThrow('OUTCOME_UNKNOWN')
  })

  it('requires the exact completed SQL proof and captured result, including after a lost committed-file checkpoint', () => {
    const f = fixture();f.journal.write(f.record);const store = database(f)
    try {
      expect(readExecutionPriorBootCompletion(store, uid, instanceId, f.journal, f.record.current.origin.source.provision.profile_sha256)).toBeNull()
      complete(f, false)
      expect(readExecutionPriorBootCompletion(store, uid, instanceId, f.journal, f.record.current.origin.source.provision.profile_sha256)).toBeNull()
      const proof = executionPriorBootSettlementProof(f.record.current)
      store.commitAndConfirm(executionPriorBootSettlementChanges(f.record.current.origin.source, proof))
      expect(readExecutionPriorBootCompletion(store, uid, instanceId, f.journal, f.record.current.origin.source.provision.profile_sha256)?.proof).toEqual(proof)
      expect(readExecutionPriorBootCompletionSource(store, uid, instanceId, f.journal, f.record.current.origin.source.provision.profile_sha256)).toBe(oldBoot)
      const bytes = fs.readFileSync(path.join(f.sql, 'execution-state.sqlite'))
      expect(readExecutionPriorBootCompletion(store, uid, instanceId, f.journal, f.record.current.origin.source.provision.profile_sha256)?.attempt.origin.source.core).toEqual(f.record.current.origin.source.core)
      expect(fs.readFileSync(path.join(f.sql, 'execution-state.sqlite'))).toEqual(bytes)
    } finally { store.close() }
  })

  it('verifies original completion against the current trusted profile after an upgrade without rewriting history', () => {
    const f = fixture();f.journal.write(f.record);const store = database(f)
    try {
      complete(f);const proof = executionPriorBootSettlementProof(f.record.current)
      store.commitAndConfirm(executionPriorBootSettlementChanges(f.record.current.origin.source, proof))
      const before = store.read('provision', instanceId)!, profile = '9'.repeat(64)
      expect(before.profile_sha256).not.toBe(profile)
      store.commit([{ kind: 'provision', key: instanceId, before, after: { ...before, profile_sha256: profile } }])
      const bytes = fs.readFileSync(path.join(f.sql, 'execution-state.sqlite')), original = fs.readFileSync(f.file)
      expect(readExecutionPriorBootCompletion(store, uid, instanceId, f.journal, profile)?.proof).toEqual(proof)
      expect(readExecutionPriorBootCompletionSource(store, uid, instanceId, f.journal, profile)).toBe(oldBoot)
      expect(fs.readFileSync(path.join(f.sql, 'execution-state.sqlite'))).toEqual(bytes)
      expect(fs.readFileSync(f.file)).toEqual(original)
    } finally { store.close() }
  })

  it.each(['7'.repeat(64), 'invalid', ''] as const)('rejects an unverified current profile for completed history: %s', profile => {
    const f = fixture();f.journal.write(f.record);const store = database(f)
    try {
      complete(f);store.commitAndConfirm(executionPriorBootSettlementChanges(f.record.current.origin.source, executionPriorBootSettlementProof(f.record.current)))
      const bytes = fs.readFileSync(path.join(f.sql, 'execution-state.sqlite'))
      expect(() => readExecutionPriorBootCompletion(store, uid, instanceId, f.journal, profile)).toThrow('OUTCOME_UNKNOWN')
      expect(fs.readFileSync(path.join(f.sql, 'execution-state.sqlite'))).toEqual(bytes)
    } finally { store.close() }
  })

  it('still rejects changed original proof after the current profile has been verified', () => {
    const f = fixture();f.journal.write(f.record);const store = database(f)
    try {
      complete(f);store.commitAndConfirm(executionPriorBootSettlementChanges(f.record.current.origin.source, executionPriorBootSettlementProof(f.record.current)))
      const before = store.read('provision', instanceId)!, profile = '9'.repeat(64)
      store.commit([{ kind: 'provision', key: instanceId, before, after: { ...before, profile_sha256: profile,
        prior_boot_settlement: { ...before.prior_boot_settlement!, intent_sha256: '4'.repeat(64) } } }])
      const bytes = fs.readFileSync(path.join(f.sql, 'execution-state.sqlite'))
      expect(() => readExecutionPriorBootCompletion(store, uid, instanceId, f.journal, profile)).toThrow('OUTCOME_UNKNOWN')
      expect(fs.readFileSync(path.join(f.sql, 'execution-state.sqlite'))).toEqual(bytes)
    } finally { store.close() }
  })

  it.each(['proof_hash', 'old_commitment', 'old_domain', 'old_lease', 'binding', 'operation', 'profile'] as const)('retains unknown for inconsistent completed SQL: %s', fault => {
    const f = fixture();f.journal.write(f.record);const store = database(f)
    try {
      complete(f);store.commitAndConfirm(executionPriorBootSettlementChanges(f.record.current.origin.source, executionPriorBootSettlementProof(f.record.current)))
      if (fault === 'proof_hash') {
        const before = store.read('provision', instanceId)!
        store.commit([{ kind: 'provision', key: instanceId, before, after: { ...before,
          prior_boot_settlement: { ...before.prior_boot_settlement!, intent_sha256: '4'.repeat(64) } } }])
      }
      if (fault === 'old_commitment') store.commit([{ kind: 'commitment', key: 'old-C', before: null, after: f.record.current.origin.source.commitments[0] }])
      if (fault === 'old_domain') {
        const before = store.read('domain', domain)!
        store.commit([{ kind: 'domain', key: domain, before, after: { ...before, state: 'unknown' } }])
      }
      if (fault === 'old_lease') {
        const original = f.record.current.origin.source.work_slots[0], before = store.read('work_slot', original.baseline_id)!
        store.commit([{ kind: 'work_slot', key: before.baseline_id, before, after: { ...before, lease: original.lease } }])
      }
      if (fault === 'binding' || fault === 'operation' || fault === 'profile') {
        const before = store.read('provision', instanceId)!
        const changed = fault === 'binding' ? { binding_sha256: '4'.repeat(64) }
          : fault === 'operation' ? { operation_id: '44444444-4444-4444-8444-444444444444' } : { profile_sha256: '4'.repeat(64) }
        store.commit([{ kind: 'provision', key: instanceId, before, after: { ...before, ...changed } }])
      }
      expect(() => readExecutionPriorBootCompletion(store, uid, instanceId, f.journal, f.record.current.origin.source.provision.profile_sha256)).toThrow('OUTCOME_UNKNOWN')
    } finally { store.close() }
  })

  it('verifies completed history without changing a later Core, work lease or new commitment', () => {
    const f = fixture();f.journal.write(f.record);const store = database(f)
    try {
      complete(f);store.commitAndConfirm(executionPriorBootSettlementChanges(f.record.current.origin.source, executionPriorBootSettlementProof(f.record.current)))
      const control = store.read('control_slot', f.record.current.origin.source.control.baseline_id)!, slot = store.list('work_slot')[0]
      const nextIdentity = { boot_id: boot, cgroup_inode: '456', invocation_id: 'b'.repeat(32) }
      const startup = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', unit = 'crabot-core-' + startup.replace(/-/g, '') + '.service'
      const beforeCore = store.read('core', control.baseline_id)!, newLease = { ...f.record.current.origin.source.work_slots[0].lease!,
        lease_id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', domain_id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', commitment_id: 'new-C', execution_id: 'new-git' }
      const beforeProvision = store.read('provision', instanceId)!, profile = '9'.repeat(64)
      expect(beforeProvision.profile_sha256).not.toBe(profile)
      store.commit([
        { kind: 'provision', key: instanceId, before: beforeProvision, after: { ...beforeProvision, profile_sha256: profile } },
        { kind: 'control_slot', key: control.baseline_id, before: control, after: { ...control, identity: nextIdentity } },
        { kind: 'work_slot', key: slot.baseline_id, before: slot, after: { ...slot, identity: nextIdentity, lease: newLease } },
        { kind: 'core', key: beforeCore.baseline_id, before: beforeCore, after: { ...beforeCore, phase: 'starting', launch: {
          startup_id: startup, unit, parent: control.parent, parent_identity: nextIdentity,
          limits: { memory_bytes: control.parent.memory_bytes, pids: control.parent.pids, nano_cpus: control.parent.nano_cpus } } } },
        { kind: 'commitment', key: 'new-C', before: null, after: { ...f.record.current.origin.source.commitments[0], commitment_id: 'new-C', execution_id: 'new-git' } },
      ])
      const bytes = fs.readFileSync(path.join(f.sql, 'execution-state.sqlite'))
      expect(readExecutionPriorBootCompletion(store, uid, instanceId, f.journal, profile)?.proof.operation_id).toBe(f.record.current.origin.operation_id)
      expect(() => readExecutionPriorBootCompletionSource(store, uid, instanceId, f.journal, profile)).toThrow('OUTCOME_UNKNOWN')
      expect(fs.readFileSync(path.join(f.sql, 'execution-state.sqlite'))).toEqual(bytes)
    } finally { store.close() }
  })
})
