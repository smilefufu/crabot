import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { afterEach, expect, it, vi } from 'vitest'
import { ExecutionPlatformState } from './execution-platform-state.js'
import { installedExecutionInstanceParents, installedExecutionInstancePlan } from './execution-installed-catalog.js'
import { executionBootInstanceDigest, readExecutionBootInstance } from './execution-boot-instance-state.js'
import { installedBootInstances } from './execution-installed-boot-instances.js'

const storage = vi.hoisted(() => ({ directory: '', receiptFile: '', limits: {} as any, facilities: {} as any, factoryFailure: false }))
vi.mock('./execution-platform-state.js', async importOriginal => {
  const original = await importOriginal<typeof import('./execution-platform-state.js')>()
  return { ...original, ExecutionPlatformState: class extends original.ExecutionPlatformState {
    constructor(directory: string, limits: any, owner: () => void, readonly = false) {
      super(directory === '/var/lib/crabot-execution' ? storage.directory : directory,
        directory === '/var/lib/crabot-execution' ? storage.limits : limits, owner, readonly)
    }
  } }
})
vi.mock('./execution-platform-record-file.js', async importOriginal => {
  const original = await importOriginal<typeof import('./execution-platform-record-file.js')>()
  return { ...original, ExecutionPlatformRecordFile: class extends original.ExecutionPlatformRecordFile<any> {
    constructor(file: string, maximum: number, owner: () => void, decode: any, invalid: any) {
      super(file === '/var/lib/crabot-execution/boot-instances.json' ? storage.receiptFile : file, maximum, owner, decode, invalid)
    }
  } }
})
vi.mock('./execution-installed-provisioning.js', () => ({ installedExecutionProvisioning: () => {
  if (storage.factoryFailure) throw new Error('source factory unavailable')
  return storage.facilities
} }))

const directories: string[] = []
afterEach(() => { storage.factoryFailure = false;for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });vi.restoreAllMocks() })
const hash = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
function fixture() {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'crabot-interrupted-source-')))
  directories.push(directory);fs.chmodSync(directory, 0o700)
  const limits = { database_bytes: 1048576, journal_bytes: 2097152, record_bytes: 32768, records: 256,
    transaction_bytes: 131072, transaction_records: 32, cache_bytes: 65536, busy_ms: 100 }
  const profile = { work_parent: { memory_bytes: 800, pids: 128, nano_cpus: 1000000000 },
    core_budget: { memory_bytes: 200, pids: 32, nano_cpus: 500000000 }, work_baseline: { memory_bytes: 16, pids: 1 },
    work_slots_per_instance: 2, core_wait_ms: 1000, state_limits: limits } as any
  const account = { uid: 62001, gid: 62001, user: 'first', home: '/home/first', data_dir: '/home/first/.crabot/data-100',
    port_offset: 100, enabled: true, autostart: false }
  const plan = installedExecutionInstancePlan(account, profile), parents = installedExecutionInstanceParents(plan, profile)
  const previous = { operation_id: '22222222-2222-4222-8222-222222222222', source_boot_id: '00000000-0000-4000-8000-000000000001',
    binding: { boot_id: '11111111-1111-4111-8111-111111111111', core_id: 'a'.repeat(64), profile_sha256: plan.profile_sha256 } }
  const identity = { boot_id: previous.binding.boot_id, cgroup_inode: '123', invocation_id: 'a'.repeat(32) }
  const control = { baseline_id: plan.control_baseline_id, instance_id: plan.instance_id, uid: account.uid, parent: parents.control, identity }
  const core = { version: 1 as const, baseline_id: control.baseline_id, instance_id: plan.instance_id, uid: account.uid,
    phase: 'idle' as const, birth: null, launch: null }
  ExecutionPlatformState.initialize(directory, limits, [
    { kind: 'instance', key: plan.instance_id, before: null, after: { instance_id: plan.instance_id, limit: plan.limit } },
    ...plan.baselines.map(after => ({ kind: 'baseline' as const, key: after.baseline_id, before: null, after })),
    { kind: 'control_slot', key: control.baseline_id, before: null, after: control },
    { kind: 'core', key: core.baseline_id, before: null, after: core },
    ...plan.baselines.filter(row => row.baseline_id !== control.baseline_id).map((row, index) => ({ kind: 'work_slot' as const,
      key: row.baseline_id, before: null, after: { baseline_id: row.baseline_id, instance_id: plan.instance_id, parent: parents.slots[index],
        identity: { ...identity, cgroup_inode: String(124 + index) }, lease: null } })),
    { kind: 'provision', key: plan.instance_id, before: null, after: { version: 1, operation_id: '33333333-3333-4333-8333-333333333333',
      uid: account.uid, instance_id: plan.instance_id, binding_sha256: createHash('sha256').update(JSON.stringify({ uid: account.uid,
        gid: account.gid, user: account.user, home: account.home, data_dir: account.data_dir, port_offset: account.port_offset })).digest('hex'),
      profile_sha256: plan.profile_sha256, phase: 'prepared' } },
  ], () => {})
  const store = new ExecutionPlatformState(directory, limits, () => {}, true)
  const original = readExecutionBootInstance(store, plan, profile, identity.boot_id);store.close()
  const record = { version: 1, previous: null, current: { boot_id: previous.binding.boot_id,
    source_boot_id: previous.source_boot_id, operation_id: previous.operation_id, autostart_invocation_id: null,
    entries: [{ uid: account.uid, instance_id: plan.instance_id, operation_id: '44444444-4444-4444-8444-444444444444',
      phase: 'applied', reason: null, autostart: 'off', before_sha256: 'b'.repeat(64),
      after_sha256: executionBootInstanceDigest(original), retirement_proofs: [] }] } } as any
  const receiptFile = path.join(directory, 'boot-instances.json'), file = path.join(directory, 'execution-state.sqlite')
  fs.writeFileSync(receiptFile, JSON.stringify(record) + '\n', { mode: 0o600 })
  const prepared = { control: structuredClone(original.control), work_slots: structuredClone(original.work_slots) }
  const source = vi.fn(() => structuredClone(prepared)), prepare = vi.fn(() => { throw new Error('preflight must never prepare') })
  storage.directory = directory;storage.receiptFile = receiptFile;storage.limits = limits
  storage.facilities = { resolve: () => plan, boot: { source, prepare } }
  const owner = vi.fn(), context = { operation_id: '55555555-5555-4555-8555-555555555555', source_boot_id: previous.binding.boot_id,
    binding: { ...previous.binding, boot_id: '66666666-6666-4666-8666-666666666666' } }
  const input = { context, profile, objects: {} as any, registry: { read: () => [account] } as any, assertOwner: owner, blockedUids: [] }
  const run = () => installedBootInstances.verifyInterruptedSource(input, previous)
  const bytes = () => [hash(fs.readFileSync(file)), hash(fs.readFileSync(receiptFile))]
  return { run, bytes, input, previous, record, prepared, source, prepare, file, directory, limits, receiptFile }
}

it('reads the original real SQLite and private receipt without creating another intent or changing bytes', () => {
  const f = fixture(), before = f.bytes()
  f.run();expect(f.source).toHaveBeenCalledOnce();expect(f.prepare).not.toHaveBeenCalled();expect(f.bytes()).toEqual(before)
})

it('keeps the initial provisioning receipt while proving identities from the later full boot', () => {
  const f = fixture(), before = f.bytes()
  f.prepared.control.identity.boot_id = f.previous.source_boot_id
  for (const slot of f.prepared.work_slots) slot.identity.boot_id = f.previous.source_boot_id
  f.run()
  expect(f.prepare).not.toHaveBeenCalled();expect(f.bytes()).toEqual(before)
})

it('closes the readonly SQL connection if source factory construction fails', () => {
  const f = fixture(), before = f.bytes(), close = vi.spyOn(ExecutionPlatformState.prototype, 'close')
  storage.factoryFailure = true
  expect(f.run).toThrow('source factory unavailable')
  expect(close).toHaveBeenCalledOnce();expect(f.bytes()).toEqual(before)
})

it.each(['shared_source_boot', 'instance_operation', 'instance_digest', 'provision_receipt', 'unsettled_SQL', 'writer_lost'] as const)
('keeps both source records intact for %s', changed => {
  const f = fixture()
  if (changed === 'shared_source_boot') f.previous.binding.boot_id = '77777777-7777-4777-8777-777777777777'
  if (changed === 'instance_operation') f.record.current.operation_id = '77777777-7777-4777-8777-777777777777'
  if (changed === 'instance_digest') f.record.current.entries[0].after_sha256 = '0'.repeat(64)
  if (changed === 'provision_receipt') f.source.mockReturnValue(null as any)
  if (changed === 'writer_lost') f.input.assertOwner.mockImplementation(() => { throw new Error('writer lost') })
  fs.writeFileSync(f.receiptFile, JSON.stringify(f.record) + '\n')
  if (changed === 'unsettled_SQL') {
    const store = new ExecutionPlatformState(f.directory, f.limits, () => {})
    const key = '77777777-7777-4777-8777-777777777777'
    store.commit([{ kind: 'commitment', key, before: null, after: { commitment_id: key,
      owner: { instance_id: f.record.current.entries[0].instance_id, runtime_id: '88888888-8888-4888-8888-888888888888' },
      execution_id: '99999999-9999-4999-8999-999999999999', resources: { memory_bytes: 32, pids: 1 }, state: 'unknown' } }]);store.close()
  }
  const before = f.bytes()
  expect(f.run).toThrow();expect(f.prepare).not.toHaveBeenCalled();expect(f.bytes()).toEqual(before)
})
