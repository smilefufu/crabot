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

const reclaimer = vi.hoisted(() => vi.fn())
// These tests exercise real SQLite and private transport. Native kernel reclamation has its own tests and qualification.
vi.mock('./execution-linux-resource-helper.js', () => ({ executeLinuxControlReclaim: reclaimer, executeLinuxResourceOperation: vi.fn() }))
const directories: string[] = []
const profile: ExecutionPlatformStoreLimits = { database_bytes: 65536, journal_bytes: 131072, record_bytes: 16384,
  records: 20, transaction_bytes: 32768, transaction_records: 10, cache_bytes: 8192, busy_ms: 20 }
afterEach(() => { vi.restoreAllMocks();reclaimer.mockReset();for (const dir of directories.splice(0)) fs.rmSync(dir, { recursive: true, force: true }) })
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
