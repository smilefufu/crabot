import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { LinuxExecutionSlots } from './execution-linux-slots.js'
import { DurableExecutionResourceLedger } from './durable-execution-resource-ledger.js'
import { DurableExecutionDomainRegistry } from './durable-execution-domain-registry.js'
import type { ExecutionDomainRecord, ExecutionResourceFloorEvidence } from './execution-domain-types.js'
import type { LinuxExecutionResourceSlot } from './execution-opensandbox-types.js'

const roots: string[] = []
afterEach(() => { vi.restoreAllMocks();for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }) })

function fixture() {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'crabot-resource-slots-')))
  fs.chmodSync(directory, 0o700);roots.push(directory)
  const baselines = [{ baseline_id: 'slot-a', instance_id: 'a', resources: { memory_bytes: 100, pids: 2 } },
    { baseline_id: 'slot-b', instance_id: 'b', resources: { memory_bytes: 50, pids: 1 } }]
  const configuration = baselines.map(base => ({ baseline_id: base.baseline_id, instance_id: base.instance_id,
    parent: { parent: 'crabot-' + base.instance_id + '-slot.slice', cgroup_path: '/crabot.slice/crabot-' + base.instance_id + '.slice/crabot-' + base.instance_id + '-slot.slice',
      ...base.resources, nano_cpus: 250000000 },
    identity: { boot_id: 'b0000000-0000-4000-8000-000000000001', cgroup_inode: base.instance_id === 'a' ? '101' : '102', invocation_id: base.instance_id.repeat(32) } }))
  const openLedger = () => new DurableExecutionResourceLedger(directory, { memory_bytes: 1000, pids: 20 },
    new Map([['a', { memory_bytes: 700, pids: 10 }], ['b', { memory_bytes: 700, pids: 10 }]]), 32768, baselines)
  DurableExecutionResourceLedger.initialize(directory, baselines)
  DurableExecutionDomainRegistry.initialize(directory)
  LinuxExecutionSlots.initialize(directory, configuration)
  const ledger = openLedger(), domains = new DurableExecutionDomainRegistry(directory, ledger, 1024 * 1024)
  const open = (accounting = ledger) => new LinuxExecutionSlots(directory, accounting, configuration, 32768)
  const slots = open()
  const create = (name = 'task', instance_id = 'a', runtime_id = 'one') => {
    const result = ledger.reserve({ instance_id, runtime_id }, name, { memory_bytes: 200, pids: 3 })
    if (result.status !== 'reserved') throw new Error('Expected task budget')
    const record = domains.register(result.commitment)
    ledger.commit(result.commitment)
    return record
  }
  const proof = (slot: LinuxExecutionResourceSlot): ExecutionResourceFloorEvidence => ({ baseline_id: slot.baseline_id,
    lease_id: slot.lease!.lease_id, identity: { ...slot.identity }, limit: { memory_bytes: slot.parent.memory_bytes, pids: slot.parent.pids }, memory_current_bytes: 8 })
  const stopped = (record: ExecutionDomainRecord, resource_floor: ExecutionResourceFloorEvidence) => domains.confirmStopped({ ...record,
    state: 'stopped', creation_settled: true, ownership_verified: true, isolation_verified: false, resource_limits_verified: false,
    resources_reclaimed: true, resource_floor })
  const disk = () => JSON.parse(fs.readFileSync(path.join(directory, 'resource-slots.json'), 'utf8'))
  return { directory, baselines, configuration, ledger, domains, slots, open, openLedger, create, proof, stopped, disk }
}

describe.skipIf(process.platform === 'win32')('durable fixed execution resource slots', () => {
  it('claims only the selected idle baseline and never substitutes a different owner or slot',()=>{
    const f=fixture(),record=f.create()
    expect(f.slots.claim(record,'slot-b')).toBeNull();expect(f.slots.claim(record,'missing')).toBeNull()
    expect(f.slots.snapshot().slots.every(slot=>slot.lease===null)).toBe(true)
    expect(f.slots.claim(record,'slot-a')!.baseline_id).toBe('slot-a')
    expect(f.slots.snapshot().slots.find(slot=>slot.instance_id==='b')!.lease).toBeNull()
  })
  it('persists an exclusive lease before any factory can increase its limits; a full slot never grows the inventory', () => {
    const f = fixture(), first = f.create(), slot = f.slots.claim(first)!
    expect(f.disk().slots[0].lease).toMatchObject({ domain_id: first.domain_id, state: 'assigned', resource_floor: null })
    expect(() => f.slots.claim(first)).toThrow()
    const second = f.create('second')
    expect(f.slots.claim(second)).toBeNull()
    expect(f.slots.claim(f.create('independent', 'b'))!.instance_id).toBe('b')
    expect(f.slots.snapshot().slots).toHaveLength(2)
    slot.lease!.owner.instance_id = 'b'
    expect(f.slots.lookup(first)!.instance_id).toBe('a')
  })

  it('keeps the task and base charged until sealing, persisted stopped, ledger return and slot completion occur in order', () => {
    const f = fixture(), record = f.create(), slot = f.slots.claim(record)!, proof = f.proof(slot)
    expect(() => f.slots.seal(record, proof)).toThrow()
    f.slots.reclaim(record, slot.lease!.lease_id)
    f.slots.seal(record, proof)
    expect(f.disk().slots[0].lease).toMatchObject({ state: 'sealed', resource_floor: proof })
    expect(() => f.slots.complete({ ...record, state: 'stopped' }, slot.lease!.lease_id)).toThrow()
    expect(f.ledger.used()).toEqual({ memory_bytes: 350, pids: 6 })
    const stopped = f.stopped(record, proof)
    expect(f.slots.complete(stopped, slot.lease!.lease_id)).toBe(true)
    expect(f.slots.complete(stopped, slot.lease!.lease_id)).toBe(false)
    expect(f.openLedger().used()).toEqual({ memory_bytes: 150, pids: 3 })
  })

  it('keeps the fixed slot journal bounded across 100 independently bound tasks', () => {
    const f = fixture()
    for (let i = 0; i < 100; i++) {
      const record = f.create('task-' + i, 'a', 'runtime-' + i), slot = f.slots.claim(record)!, proof = f.proof(slot)
      f.slots.reclaim(record, slot.lease!.lease_id);f.slots.seal(record, proof)
      const stopped = f.stopped(record, proof)
      f.slots.complete(stopped, slot.lease!.lease_id)
    }
    expect(f.disk().slots).toHaveLength(2)
    expect(f.disk().slots.every((slot: LinuxExecutionResourceSlot) => slot.lease === null)).toBe(true)
    expect(fs.statSync(path.join(f.directory, 'resource-slots.json')).size).toBeLessThan(2048)
    expect(f.openLedger().used()).toEqual({ memory_bytes: 150, pids: 3 })
  })

  it('retains the original lease and base during post-credit reclamation without returning the task credit twice', () => {
    const f = fixture(), record = f.create(), slot = f.slots.claim(record)!, proof = f.proof(slot)
    f.slots.reclaim(record, slot.lease!.lease_id);f.slots.seal(record, proof)
    const terminal = f.stopped(record, proof)
    const originalBalance = f.ledger.used()
    for (let i = 0; i < 3; i++) {
      const pending = f.slots.reclaim(terminal, slot.lease!.lease_id)
      expect(pending.lease).toMatchObject({ lease_id: slot.lease!.lease_id, state: 'reclaiming', resource_floor: proof })
      expect(() => f.slots.complete(terminal, slot.lease!.lease_id)).toThrow()
      f.slots.seal(terminal, proof)
      expect(f.ledger.used()).toEqual(originalBalance)
    }
    expect(f.slots.complete(terminal, slot.lease!.lease_id)).toBe(true)
    expect(f.openLedger().used()).toEqual({ memory_bytes: 150, pids: 3 })
  })

  it.each(['lease', 'baseline', 'boot', 'inode', 'invocation', 'limit', 'residual'] as const)(
    'does not seal or return capacity on a mismatched %s proof', field => {
      const f = fixture(), record = f.create(), slot = f.slots.claim(record)!, proof = f.proof(slot)
      f.slots.reclaim(record, slot.lease!.lease_id)
      if (field === 'lease') proof.lease_id = 'f0000000-0000-4000-8000-000000000001'
      if (field === 'baseline') proof.baseline_id = 'slot-b'
      if (field === 'boot') proof.identity.boot_id = 'b0000000-0000-4000-8000-000000000002'
      if (field === 'inode') proof.identity.cgroup_inode = '102'
      if (field === 'invocation') proof.identity.invocation_id = '2'.repeat(32)
      if (field === 'limit') proof.limit.pids++
      if (field === 'residual') proof.memory_current_bytes = 101
      expect(() => f.slots.seal(record, proof)).toThrow()
      expect(f.disk().slots[0].lease.state).toBe('reclaiming')
      expect(f.ledger.used()).toEqual({ memory_bytes: 350, pids: 6 })
      expect(f.slots.claim(f.create('healthy', 'b'))!.instance_id).toBe('b')
    })

  it('restores a live lease as unknown without freeing it, reassigning it or replaying work', () => {
    const f = fixture(), record = f.create(), slot = f.slots.claim(record)!, accounting = f.openLedger(), restored = f.open(accounting)
    expect(restored.lookup(record)!.lease).toMatchObject({ state: 'unknown', lease_id: slot.lease!.lease_id })
    expect(accounting.used()).toEqual({ memory_bytes: 350, pids: 6 })
    expect(() => restored.claim(record)).toThrow()
    expect(() => restored.complete({ ...record, state: 'stopped' }, slot.lease!.lease_id)).toThrow()
  })

  it('retains a sealed crash boundary after the task credit was persisted, requiring fresh sealing before reuse', () => {
    const f = fixture(), record = f.create(), slot = f.slots.claim(record)!, proof = f.proof(slot)
    f.slots.reclaim(record, slot.lease!.lease_id);f.slots.seal(record, proof)
    const stopped = f.stopped(record, proof), accounting = f.openLedger(), restored = f.open(accounting)
    expect(accounting.used()).toEqual({ memory_bytes: 150, pids: 3 })
    expect(() => restored.complete(stopped, slot.lease!.lease_id)).toThrow()
    restored.reclaim(stopped, slot.lease!.lease_id);restored.seal(stopped, proof)
    expect(restored.complete(stopped, slot.lease!.lease_id)).toBe(true)
    expect(accounting.used()).toEqual({ memory_bytes: 150, pids: 3 })
  })

  it('cannot use old callbacks or forged ownership to clear a replacement lease', () => {
    const f = fixture(), first = f.create(), old = f.slots.claim(first)!, proof = f.proof(old)
    f.slots.reclaim(first, old.lease!.lease_id);f.slots.seal(first, proof)
    f.slots.complete(f.stopped(first, proof), old.lease!.lease_id)
    const replacement = f.create('replacement', 'a', 'two'), next = f.slots.claim(replacement)!
    expect(next.lease!.lease_id).not.toBe(old.lease!.lease_id)
    expect(() => f.slots.reclaim(first, old.lease!.lease_id)).toThrow()
    expect(f.slots.complete({ ...first, state: 'stopped' }, old.lease!.lease_id)).toBe(false)
    expect(() => f.slots.reclaim(replacement, old.lease!.lease_id)).toThrow()
    expect(() => f.slots.lookup({ ...replacement, owner: first.owner })).toThrow()
    expect(f.slots.lookup(replacement)!.lease!.state).toBe('assigned')
  })

  it('blocks admission on sealing persistence failure and restores the old charged lease', () => {
    const f = fixture(), record = f.create(), slot = f.slots.claim(record)!, proof = f.proof(slot)
    f.slots.reclaim(record, slot.lease!.lease_id)
    vi.spyOn(fs, 'renameSync').mockImplementationOnce(() => { throw new Error('injected slot write failure') })
    expect(() => f.slots.seal(record, proof)).toThrow()
    expect(f.slots.persistenceBlocked).toBe(true)
    vi.restoreAllMocks()
    expect(() => f.slots.reclaim(record, slot.lease!.lease_id)).toThrow()
    expect(f.open(f.openLedger()).lookup(record)!.lease!.resource_floor).toBeNull()
    expect(f.openLedger().used()).toEqual({ memory_bytes: 350, pids: 6 })
  })

  it('does not reuse a slot when the ledger return failed after an in-memory credit', () => {
    const f = fixture(), record = f.create(), slot = f.slots.claim(record)!, proof = f.proof(slot)
    f.slots.reclaim(record, slot.lease!.lease_id);f.slots.seal(record, proof)
    const rename = fs.renameSync
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (path.basename(String(to)) === 'resource-commitments.json') throw new Error('injected ledger return failure')
      return rename(from, to)
    })
    expect(() => f.stopped(record, proof)).toThrow()
    expect(f.ledger.persistenceBlocked).toBe(true)
    expect(() => f.slots.complete({ ...record, state: 'stopped' }, slot.lease!.lease_id)).toThrow()
    vi.restoreAllMocks()
    expect(f.openLedger().used()).toEqual({ memory_bytes: 350, pids: 6 })
    expect(f.open(f.openLedger()).lookup(record)!.lease!.resource_floor).toEqual(proof)
  })

  it('refuses missing or tampered slot records instead of starting an empty pool', () => {
    const f = fixture(), record = f.create();f.slots.claim(record)
    const file = path.join(f.directory, 'resource-slots.json'), original = fs.readFileSync(file)
    const changed = f.disk();changed.slots[0].lease.resources.memory_bytes++
    fs.writeFileSync(file, JSON.stringify(changed))
    expect(() => f.open()).toThrow()
    fs.writeFileSync(file, original);fs.unlinkSync(file)
    expect(() => f.open()).toThrow()
    expect(fs.existsSync(file)).toBe(false)
    expect(f.ledger.used()).toEqual({ memory_bytes: 350, pids: 6 })
  })

  it.each(['boot', 'unit', 'missing-seal', 'uncharged-lease'] as const)(
    'refuses inconsistent %s recovery before admitting more work', change => {
      const f = fixture(), record = f.create();f.slots.claim(record)
      if (change === 'boot') f.configuration[0].identity.boot_id = 'b0000000-0000-4000-8000-000000000002'
      if (change === 'unit') {
        f.configuration[0].parent.parent = 'crabot-a-other.slice'
        f.configuration[0].parent.cgroup_path = '/crabot.slice/crabot-a.slice/crabot-a-other.slice'
      }
      if (change === 'missing-seal') {
        const snapshot = f.disk();snapshot.slots[0].lease.state = 'sealed'
        fs.writeFileSync(path.join(f.directory, 'resource-slots.json'), JSON.stringify(snapshot))
      }
      if (change === 'uncharged-lease') f.ledger.release(record, 'stopped')
      expect(() => f.open()).toThrow()
    })
})
