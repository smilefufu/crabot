import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ExecutionPlatformState } from './execution-platform-state.js'
import { PrivateExecutionJournal } from './private-execution-journal.js'
import { runLinuxResourceHelper } from './execution-linux-resource-helper-main.js'
import type { ExecutionPlatformStoreLimits } from './execution-platform-state-types.js'
import type { LinuxExecutionManagedCoreRecord } from './execution-managed-core-types.js'
import type { LinuxExecutionControlReclaimRequest } from './execution-control-reclaim-types.js'
import { LinuxExecutionObjectCapacity } from './execution-linux-object-capacity.js'
import type { LinuxExecutionControlPoolRequest, LinuxExecutionControlPoolRecord } from './execution-control-pool-types.js'
import type { LinuxExecutionResourceOperationRequest, LinuxExecutionResourceOperationRecord } from './execution-opensandbox-types.js'
import type { ExecutionWorkPoolLease, ExecutionResourceCommitment } from './execution-resource-types.js'
import type { ExecutionDomainRecord } from './execution-domain-types.js'

const reclaimer = vi.hoisted(() => vi.fn())
const poolTransition = vi.hoisted(() => vi.fn())
const workOperation = vi.hoisted(() => vi.fn())
// These tests exercise real SQLite and private transport. Native kernel reclamation has its own tests and qualification.
vi.mock('./execution-linux-resource-helper.js', () => ({ executeLinuxControlReclaim: reclaimer, executeLinuxResourceOperation: workOperation, executeLinuxControlPoolTransition: poolTransition }))
const directories: string[] = []
const profile: ExecutionPlatformStoreLimits = { database_bytes: 65536, journal_bytes: 131072, record_bytes: 16384,
  records: 20, transaction_bytes: 32768, transaction_records: 10, cache_bytes: 8192, busy_ms: 20 }
afterEach(() => { vi.restoreAllMocks();reclaimer.mockReset();poolTransition.mockReset();workOperation.mockReset();for (const dir of directories.splice(0)) fs.rmSync(dir, { recursive: true, force: true }) })
function fixture() {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'crabot-sqlite-helper-')))
  directories.push(directory);fs.chmodSync(directory, 0o700)
  const baseline_id = 'a0000000-0000-4000-8000-000000000001', operation_id = 'b0000000-0000-4000-8000-000000000001'
  const request: LinuxExecutionControlReclaimRequest = { version: 1, operation_id, kind: 'reclaim_control',
    slot: { baseline_id, instance_id: 'a'.repeat(64), uid: 62001,
      parent: { parent: 'crabot-a.slice', cgroup_path: '/crabot.slice/crabot-a.slice', memory_bytes: 4194304, pids: 4, nano_cpus: 250000000 },
      identity: { boot_id: 'c0000000-0000-4000-8000-000000000001', cgroup_inode: '101', invocation_id: 'd'.repeat(32) } },
    helper: { unit: 'crabot-resource-' + operation_id.replace(/-/g, '') + '.service', cgroup_path: '/crabot-helper.slice/crabot-resource-' + operation_id.replace(/-/g, '') + '.service',
      memory_bytes: 33554432, pids: 8, nano_cpus: 250000000, timeout_ms: 5000 } }
  const core: LinuxExecutionManagedCoreRecord = { version: 1, baseline_id, instance_id: request.slot.instance_id, uid: 62001, phase: 'idle', launch: null, birth: null }
  ExecutionPlatformState.initialize(directory, profile, [
    { kind: 'core', key: baseline_id, before: null, after: core },
    { kind: 'control_slot', key: baseline_id, before: null, after: request.slot },
  ], () => {})
  PrivateExecutionJournal.initialize(directory, 'core-operation-' + baseline_id + '.json', request)
  const pending = { version: 1, operation_id, baseline_id, helper_invocation_id: null, state: 'pending', memory_current_bytes: null }
  const resultName = 'core-result-' + baseline_id + '.json'
  PrivateExecutionJournal.initialize(directory, resultName, pending)
  PrivateExecutionJournal.initialize(directory, 'core-' + baseline_id + '.json', core)
  const lstat = fs.lstatSync, fstat = fs.fstatSync
  const objectChecks=vi.spyOn(LinuxExecutionObjectCapacity.prototype,'verifyInHelper').mockImplementation(()=>{})
  vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');vi.spyOn(process, 'getuid').mockReturnValue(0)
  vi.spyOn(fs, 'lstatSync').mockImplementation(((...args: Parameters<typeof fs.lstatSync>) => Object.assign(lstat(...args)!, { uid: 0 })) as typeof fs.lstatSync)
  vi.spyOn(fs, 'fstatSync').mockImplementation(((...args: Parameters<typeof fs.fstatSync>) => Object.assign(fstat(...args), { uid: 0 })) as typeof fs.fstatSync)
  reclaimer.mockImplementation((input, current) => {
    current()
    return { version: 1, operation_id: input.operation_id, baseline_id: input.slot.baseline_id, helper_invocation_id: 'e'.repeat(32), state: 'ready', memory_current_bytes: 0 }
  })
  return { directory, request, core, file: path.join(directory, 'core-operation-' + baseline_id + '.json'),
    objectChecks,result: () => JSON.parse(fs.readFileSync(path.join(directory, resultName), 'utf8')) }
}

function poolFixture() {
  const f = fixture(), original = f.request, baseline_id = original.slot.baseline_id
  const request: LinuxExecutionControlPoolRequest = { version: 1, operation_id: original.operation_id, kind: 'activate_control',
    slot: { baseline: { baseline_id, pool_id: 'f0000000-0000-4000-8000-000000000001', slot_id: 1, kind: 'control',
      resources: { memory_bytes: original.slot.parent.memory_bytes, pids: original.slot.parent.pids }, commitment_resources: { memory_bytes: 33554432, pids: 8 } },
      parent: original.slot.parent, identity: original.slot.identity },
    lease: { lease_id: 'e0000000-0000-4000-8000-000000000001', baseline_id, pool_id: 'f0000000-0000-4000-8000-000000000001', slot_id: 1,
      boot_id: original.slot.identity.boot_id, binding_sha256: 'a'.repeat(64), uid: 62001, gid: 62001,
      kind: 'control', instance_id: original.slot.instance_id, startup_id: 'e0000000-0000-4000-8000-000000000002', state: 'committed' }, helper: original.helper }
  const dispatch: LinuxExecutionControlPoolRecord = { version: 1, request, phase: 'dispatching', helper_invocation_id: null, helper_exit: null, observed_result: null }
  const update = (mutate: (store: ExecutionPlatformState) => void) => {
    const store = new ExecutionPlatformState(f.directory, profile, () => {})
    try { mutate(store) } finally { store.close() }
  }
  update(store => store.commit([
    { kind: 'pool_baseline', key: baseline_id, before: null, after: request.slot.baseline },
    { kind: 'pool_slot', key: baseline_id, before: null, after: request.slot },
    { kind: 'pool_lease', key: request.lease.lease_id, before: null, after: request.lease },
    { kind: 'pool_control_dispatch', key: baseline_id, before: null, after: dispatch },
  ]))
  const name = 'pool-core-operation-' + baseline_id + '.json', resultName = 'pool-core-result-' + baseline_id + '.json'
  PrivateExecutionJournal.initialize(f.directory, name, request)
  const pending = { version: 1, operation_id: request.operation_id, baseline_id, lease_id: request.lease.lease_id,
    helper_invocation_id: null, state: 'pending', memory_current_bytes: null }
  PrivateExecutionJournal.initialize(f.directory, resultName, pending)
  poolTransition.mockImplementation((input, current, objects, ready) => {
    current();objects();expect(ready()).toBe(true)
    return { ...pending, helper_invocation_id: 'e'.repeat(32), state: 'active', memory_current_bytes: 0 }
  })
  return { ...f, request, dispatch, pending, update, name, resultName, file: path.join(f.directory, name),
    result: () => JSON.parse(fs.readFileSync(path.join(f.directory, resultName), 'utf8')) }
}

function workPoolFixture(kind: 'activate' | 'reclaim' = 'activate', returned = false) {
  const f = fixture(), id = f.request.slot.baseline_id
  const lease: ExecutionWorkPoolLease = { kind: 'work', lease_id: 'e0000000-0000-4000-8000-000000000001', baseline_id: id,
    pool_id: 'f0000000-0000-4000-8000-000000000001', slot_id: 1, boot_id: f.request.slot.identity.boot_id,
    binding_sha256: 'a'.repeat(64), uid: 62001, gid: 62001, owner: { instance_id: f.request.slot.instance_id, runtime_id: 'one' },
    domain_id: 'd0000000-0000-4000-8000-000000000001', execution_id: 'task', commitment_id: 'c0000000-0000-4000-8000-000000000002' }
  const commitment: ExecutionResourceCommitment = { commitment_id: lease.commitment_id, owner: lease.owner, execution_id: lease.execution_id,
    resources: { memory_bytes: 33554432, pids: 8 }, state: 'committed' }
  const domain: ExecutionDomainRecord = { domain_id: lease.domain_id, owner: lease.owner, execution_id: lease.execution_id,
    commitment_id: lease.commitment_id, sandbox_id: null, state: returned ? 'stopped' : 'preparing', stop_requested: returned }
  const configured = { baseline: { baseline_id: id, pool_id: lease.pool_id, slot_id: 1, kind: 'work' as const,
    resources: { memory_bytes: f.request.slot.parent.memory_bytes, pids: f.request.slot.parent.pids }, commitment_resources: commitment.resources },
    parent: f.request.slot.parent, identity: f.request.slot.identity }
  const request: LinuxExecutionResourceOperationRequest = { version: 1, operation_id: f.request.operation_id, kind, pool_lease: lease,
    helper: f.request.helper, slots_max_bytes: 32768, slot: { baseline_id: id, instance_id: lease.owner.instance_id,
      parent: configured.parent, identity: configured.identity, lease: { lease_id: lease.lease_id, domain_id: lease.domain_id, owner: lease.owner,
        execution_id: lease.execution_id, commitment_id: lease.commitment_id, resources: commitment.resources, state: kind === 'activate' ? 'assigned' : 'reclaiming',
        resource_floor: returned ? { baseline_id: id, lease_id: lease.lease_id, identity: configured.identity, limit: configured.baseline.resources, memory_current_bytes: 0 } : null } } }
  const dispatch: LinuxExecutionResourceOperationRecord = { version: 1, request, phase: 'dispatching', helper_invocation_id: null, helper_exit: null, observed_result: null }
  const update = (mutate: (store: ExecutionPlatformState) => void) => {
    const store = new ExecutionPlatformState(f.directory, profile, () => {})
    try { mutate(store) } finally { store.close() }
  }
  update(store => store.commit([
    { kind: 'pool_slot', key: id, before: null, after: configured },
    { kind: 'pool_baseline', key: id, before: null, after: configured.baseline },
    ...returned ? [] : [{ kind: 'pool_lease' as const, key: lease.lease_id, before: null, after: lease },
      { kind: 'commitment' as const, key: commitment.commitment_id, before: null, after: commitment }],
    { kind: 'domain', key: domain.domain_id, before: null, after: domain },
    { kind: 'work_slot', key: id, before: null, after: request.slot },
    { kind: 'work_dispatch', key: id, before: null, after: dispatch },
  ]))
  const name = 'slot-operation-' + id + '.json', resultName = 'slot-result-' + id + '.json'
  const pending = { version: 1, operation_id: request.operation_id, baseline_id: id, lease_id: lease.lease_id,
    helper_invocation_id: null, state: 'pending', memory_current_bytes: null, resource_floor: null }
  PrivateExecutionJournal.initialize(f.directory, name, request);PrivateExecutionJournal.initialize(f.directory, resultName, pending)
  workOperation.mockImplementation((input, current, objects) => { current();objects();return { ...pending, state: kind === 'activate' ? 'active' : 'sealed', helper_invocation_id: 'e'.repeat(32) } })
  return { ...f, request, lease, commitment, domain, configured, dispatch, update, name, resultName, pending,
    file: path.join(f.directory, name), result: () => JSON.parse(fs.readFileSync(path.join(f.directory, resultName), 'utf8')) }
}

describe.skipIf(process.platform === 'win32')('original work pool helper; actual SQL and transport, Native operation seam', () => {
  it('checks the complete original assignment before Native work without changing SQL', () => {
    const f = workPoolFixture(), database = path.join(f.directory, 'execution-state.sqlite'), before = fs.readFileSync(database)
    runLinuxResourceHelper(f.file)
    expect(workOperation).toHaveBeenCalledOnce();expect(f.result().state).toBe('active')
    expect(f.objectChecks.mock.calls).toEqual([['work', f.request.slot]])
    expect(fs.readFileSync(database)).toEqual(before)
  })

  it.each(['dispatch', 'slot', 'baseline', 'lease', 'uid', 'gid', 'binding', 'domain', 'reserved', 'resources'] as const)(
    'rejects changed %s before Native work', issue => {
      const f = workPoolFixture(), id = f.lease.baseline_id
      f.update(store => {
        if (issue === 'dispatch') store.commit([{ kind: 'work_dispatch', key: id, before: f.dispatch, after: { ...f.dispatch, phase: 'prepared' } }])
        if (issue === 'slot') store.commit([{ kind: 'pool_slot', key: id, before: f.configured, after: { ...f.configured, identity: { ...f.configured.identity, cgroup_inode: '102' } } }])
        if (issue === 'baseline') store.commit([{ kind: 'pool_baseline', key: id, before: f.configured.baseline, after: { ...f.configured.baseline, slot_id: 2 } }])
        if (['lease', 'uid', 'gid', 'binding'].includes(issue)) store.commit([{ kind: 'pool_lease', key: f.lease.lease_id, before: f.lease,
          after: issue === 'lease' ? null : { ...f.lease, ...issue === 'binding' ? { binding_sha256: 'b'.repeat(64) } : { [issue]: 62002 } } }])
        if (issue === 'domain') store.commit([{ kind: 'domain', key: f.domain.domain_id, before: f.domain, after: { ...f.domain, owner: { ...f.domain.owner, runtime_id: 'another' } } }])
        if (issue === 'reserved' || issue === 'resources') store.commit([{ kind: 'commitment', key: f.commitment.commitment_id, before: f.commitment,
          after: issue === 'reserved' ? { ...f.commitment, state: 'reserved' } : { ...f.commitment, resources: { ...f.commitment.resources, pids: 9 } } }])
      })
      expect(() => runLinuxResourceHelper(f.file)).toThrow('Resource operation outcome is unknown')
      expect(workOperation).not.toHaveBeenCalled();expect(f.result().state).toBe('unknown')
    })

  it('allows observation of the same issued operation after its C becomes unknown', () => {
    const f = workPoolFixture()
    workOperation.mockImplementation((input, current) => {
      current();f.update(store => store.commit([{ kind: 'commitment', key: f.commitment.commitment_id, before: f.commitment, after: { ...f.commitment, state: 'unknown' } }]))
      current();return { ...f.pending, state: 'active' }
    })
    runLinuxResourceHelper(f.file);expect(f.result().state).toBe('active')
  })

  it('allows only bounded reclaim of original sealed metadata after C and pool lease returned', () => {
    const f = workPoolFixture('reclaim', true)
    runLinuxResourceHelper(f.file);expect(workOperation).toHaveBeenCalledOnce();expect(f.result().state).toBe('sealed')
  })

  it.each(['activate', 'not_stopped', 'missing_floor', 'replacement'] as const)('denies returned-C cache cleanup with %s', issue => {
    const f = workPoolFixture(issue === 'activate' ? 'activate' : 'reclaim', true)
    f.update(store => {
      if (issue === 'not_stopped') store.commit([{ kind: 'domain', key: f.domain.domain_id, before: f.domain, after: { ...f.domain, state: 'unknown' } }])
      if (issue === 'missing_floor') {
        const before = store.read('work_slot', f.lease.baseline_id)
        const slot = { ...f.request.slot, lease: { ...f.request.slot.lease!, resource_floor: null } }
        f.request.slot = slot
        store.commit([{ kind: 'work_slot', key: f.lease.baseline_id, before, after: slot },
          { kind: 'work_dispatch', key: f.lease.baseline_id, before: store.read('work_dispatch', f.lease.baseline_id), after: { ...f.dispatch, request: f.request } }])
        new PrivateExecutionJournal(f.directory, f.name, 8192).write(f.request)
      }
      if (issue === 'replacement') store.commit([{ kind: 'pool_lease', key: 'e0000000-0000-4000-8000-000000000002', before: null,
        after: { ...f.lease, lease_id: 'e0000000-0000-4000-8000-000000000002', uid: 62002 } }])
    })
    expect(() => runLinuxResourceHelper(f.file)).toThrow('Resource operation outcome is unknown');expect(workOperation).not.toHaveBeenCalled()
  })

  it('rejects removing pool_lease even when the transport and current dispatch both omit it', () => {
    const f = workPoolFixture();delete f.request.pool_lease
    f.update(store => store.commit([{ kind: 'work_dispatch', key: f.lease.baseline_id,
      before: store.read('work_dispatch', f.lease.baseline_id), after: { ...f.dispatch, request: f.request } }]))
    new PrivateExecutionJournal(f.directory, f.name, 8192).write(f.request)
    expect(() => runLinuxResourceHelper(f.file)).toThrow('Resource operation outcome is unknown')
    expect(workOperation).not.toHaveBeenCalled()
  })

  it('never overwrites replacement transport/result when a late helper fails', () => {
    const f = workPoolFixture(), operation_id = 'a0000000-0000-4000-8000-000000000009'
    workOperation.mockImplementation((input, current) => {
      new PrivateExecutionJournal(f.directory, f.name, 8192).write({ ...f.request, operation_id })
      new PrivateExecutionJournal(f.directory, f.resultName, 8192).write({ ...f.pending, operation_id });current()
    })
    expect(() => runLinuxResourceHelper(f.file)).toThrow('Resource operation outcome is unknown')
    expect(f.result()).toEqual({ ...f.pending, operation_id })
  })
})

describe.skipIf(process.platform === 'win32')('fixed product helper SQLite observation', () => {
  it('reads current Core from SQLite even when an old JSON fixture disagrees', () => {
    const f = fixture(), database = path.join(f.directory, 'execution-state.sqlite'), before = fs.readFileSync(database)
    fs.writeFileSync(path.join(f.directory, 'core-' + f.core.baseline_id + '.json'), JSON.stringify({ ...f.core, phase: 'starting' }))
    runLinuxResourceHelper(f.file)
    expect(reclaimer).toHaveBeenCalledOnce()
    const original=reclaimer.mock.calls[0]
    original[2]();expect(original[3]()).toBe(true)
    expect(f.objectChecks.mock.calls).toEqual([['helper'],['control',f.request.slot]])
    expect(f.result().state).toBe('ready')
    expect(fs.readFileSync(database)).toEqual(before)
  })

  it.each(['missing', 'wide', 'changed_core', 'missing_slot', 'replaced_slot'] as const)('records unknown on %s SQLite state, with no JSON fallback or native operation', failure => {
    const f = fixture(), database = path.join(f.directory, 'execution-state.sqlite')
    if (failure === 'missing') fs.unlinkSync(database)
    if (failure === 'wide') fs.chmodSync(database, 0o644)
    if (failure === 'changed_core') {
      const store = new ExecutionPlatformState(f.directory, profile, () => {})
      try { store.commit([{ kind: 'core', key: f.core.baseline_id, before: f.core, after: { ...f.core, phase: 'starting' } }]) } finally { store.close() }
    }
    if (failure === 'missing_slot' || failure === 'replaced_slot') {
      const store = new ExecutionPlatformState(f.directory, profile, () => {})
      try { store.commit([{ kind: 'control_slot', key: f.core.baseline_id, before: f.request.slot,
        after: failure === 'missing_slot' ? null : { ...f.request.slot, identity: { ...f.request.slot.identity, cgroup_inode: 'replacement' } } }]) } finally { store.close() }
    }
    expect(() => runLinuxResourceHelper(f.file)).toThrow('Control operation outcome is unknown')
    expect(reclaimer).not.toHaveBeenCalled()
    expect(f.result().state).toBe('unknown')
    if (failure === 'missing') expect(fs.existsSync(database)).toBe(false)
  })
})

describe.skipIf(process.platform === 'win32')('original pool helper SQL/transport observation; native limits are mocked', () => {
  it('compares the original dispatch, physical slot, budget, charged lease and Core without writing the database', () => {
    const f = poolFixture(), database = path.join(f.directory, 'execution-state.sqlite'), before = fs.readFileSync(database)
    runLinuxResourceHelper(f.file)
    expect(poolTransition).toHaveBeenCalledOnce()
    expect(f.objectChecks.mock.calls).toEqual([['helper'], ['control', f.request.slot]])
    expect(f.result()).toMatchObject({ operation_id: f.request.operation_id, lease_id: f.request.lease.lease_id, state: 'active' })
    expect(fs.readFileSync(database)).toEqual(before)
  })

  it.each(['dispatch', 'request', 'slot', 'baseline', 'lease', 'reserved', 'owner', 'core'] as const)(
    'refuses changed %s before native work and records only the original unknown result', issue => {
      const f = poolFixture(), id = f.request.lease.baseline_id
      f.update(store => {
        if (issue === 'dispatch' || issue === 'request') store.commit([{ kind: 'pool_control_dispatch', key: id, before: f.dispatch,
          after: issue === 'dispatch' ? { ...f.dispatch, phase: 'prepared' } : { ...f.dispatch, request: { ...f.request, operation_id: 'a0000000-0000-4000-8000-000000000009' } } }])
        if (issue === 'slot') store.commit([{ kind: 'pool_slot', key: id, before: f.request.slot, after: { ...f.request.slot, identity: { ...f.request.slot.identity, cgroup_inode: '102' } } }])
        if (issue === 'baseline') store.commit([{ kind: 'pool_baseline', key: id, before: f.request.slot.baseline,
          after: { ...f.request.slot.baseline, commitment_resources: { ...f.request.slot.baseline.commitment_resources, pids: 9 } } }])
        if (['lease', 'reserved', 'owner'].includes(issue)) store.commit([{ kind: 'pool_lease', key: f.request.lease.lease_id, before: f.request.lease,
          after: issue === 'lease' ? null : issue === 'reserved' ? { ...f.request.lease, state: 'reserved' } : { ...f.request.lease, uid: 62002 } }])
        if (issue === 'core') store.commit([{ kind: 'core', key: id, before: f.core, after: { ...f.core, phase: 'starting' } }])
      })
      expect(() => runLinuxResourceHelper(f.file)).toThrow('Pool control operation outcome is unknown')
      expect(poolTransition).not.toHaveBeenCalled(); expect(f.result().state).toBe('unknown')
    })

  it('allows an already dispatched original attempt to finish when only its charged state changes to unknown', () => {
    const f = poolFixture()
    poolTransition.mockImplementation((input, current) => {
      current()
      f.update(store => store.commit([{ kind: 'pool_lease', key: f.request.lease.lease_id, before: f.request.lease, after: { ...f.request.lease, state: 'unknown' } }]))
      current()
      return { ...f.pending, helper_invocation_id: 'e'.repeat(32), state: 'active', memory_current_bytes: 0 }
    })
    runLinuxResourceHelper(f.file)
    expect(f.result().state).toBe('active')
  })

  it('does not overwrite a replacement operation result after original transport ownership changes', () => {
    const f = poolFixture(), operation_id = 'a0000000-0000-4000-8000-000000000009'
    poolTransition.mockImplementation((input, current) => {
      new PrivateExecutionJournal(f.directory, f.name, 8192).write({ ...f.request, operation_id })
      new PrivateExecutionJournal(f.directory, f.resultName, 8192).write({ ...f.pending, operation_id })
      current()
    })
    expect(() => runLinuxResourceHelper(f.file)).toThrow('Pool control operation outcome is unknown')
    expect(f.result()).toEqual({ ...f.pending, operation_id })
  })
})
