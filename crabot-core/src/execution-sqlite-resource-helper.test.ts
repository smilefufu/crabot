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

const reclaimer = vi.hoisted(() => vi.fn())
const poolTransition = vi.hoisted(() => vi.fn())
// These tests exercise real SQLite and private transport. Native kernel reclamation has its own tests and qualification.
vi.mock('./execution-linux-resource-helper.js', () => ({ executeLinuxControlReclaim: reclaimer, executeLinuxResourceOperation: vi.fn(), executeLinuxControlPoolTransition: poolTransition }))
const directories: string[] = []
const profile: ExecutionPlatformStoreLimits = { database_bytes: 65536, journal_bytes: 131072, record_bytes: 16384,
  records: 20, transaction_bytes: 32768, transaction_records: 10, cache_bytes: 8192, busy_ms: 20 }
afterEach(() => { vi.restoreAllMocks();reclaimer.mockReset();poolTransition.mockReset();for (const dir of directories.splice(0)) fs.rmSync(dir, { recursive: true, force: true }) })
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
