import { describe, expect, it } from 'vitest'
import { ExecutionResourceLedger } from './execution-resource-ledger.js'
import type { ExecutionResourceBaseline } from './execution-resource-types.js'

const owner = (instance_id = 'a', runtime_id = 'runtime-1') => ({ instance_id, runtime_id })
const resources = (memory_bytes: number, pids = 1) => ({ memory_bytes, pids })
const create = () => new ExecutionResourceLedger(resources(1000, 20), new Map([
  ['a', resources(700, 10)], ['b', resources(700, 10)],
]))
function reserve(ledger: ExecutionResourceLedger, instance: string, execution: string, memory: number, pids = 1) {
  const result = ledger.reserve(owner(instance), execution, resources(memory, pids))
  expect(result.status).toBe('reserved')
  if (result.status !== 'reserved') throw new Error('Expected reservation')
  return result.commitment
}

describe('execution resource commitments', () => {
  it('publishes no reservation or return before synchronous persistence completes', () => {
    let fail = true
    const changes: unknown[] = []
    const ledger = new ExecutionResourceLedger(resources(1000, 20), new Map([['a', resources(700, 10)]]), undefined, [], (before, after) => {
      changes.push({ before, after, visible: ledger.snapshot() })
      if (fail) throw new Error('storage unavailable')
      return true
    })
    expect(() => ledger.reserve(owner(), 'one', resources(600))).toThrow('storage unavailable')
    expect(ledger.used()).toEqual(resources(0, 0))
    fail = false
    const held = reserve(ledger, 'a', 'one', 600)
    expect((changes[1] as any).visible.commitments).toEqual([])
    fail = true
    expect(() => ledger.commit(held)).toThrow('storage unavailable')
    expect(ledger.snapshot().commitments[0].state).toBe('reserved')
    expect(() => ledger.release(held, 'not_dispatched')).toThrow('storage unavailable')
    expect(ledger.used()).toEqual(resources(600))
    fail = false;ledger.commit(held);fail = true
    expect(() => ledger.markUnknown(held)).toThrow('storage unavailable')
    expect(ledger.snapshot().commitments[0].state).toBe('committed')
  })

  it('rejects asynchronous or reentrant persistence without exposing a new commitment', () => {
    const asynchronous = new ExecutionResourceLedger(resources(1000, 20), new Map([['a', resources(700, 10)]]), undefined, [], (() => Promise.resolve(true)) as any)
    expect(() => asynchronous.reserve(owner(), 'one', resources(600))).toThrow()
    expect(asynchronous.used()).toEqual(resources(0, 0))
    const ledger = new ExecutionResourceLedger(resources(1000, 20), new Map([['a', resources(700, 10)]]), undefined, [], () => {
      ledger.reserve(owner(), 'nested', resources(600));return true
    })
    expect(() => ledger.reserve(owner(), 'one', resources(600))).toThrow()
    expect(ledger.used()).toEqual(resources(0, 0))
  })

  it('does not statically divide peak capacity among 200 registered instances', () => {
    const limits = new Map(Array.from({ length: 200 }, (_, i) => [String(i), resources(900, 10)] as const))
    const ledger = new ExecutionResourceLedger(resources(1000, 20), limits)
    expect(ledger.used()).toEqual(resources(0, 0))
    const first = ledger.reserve(owner('0'), 'heavy', resources(900, 10))
    expect(first.status).toBe('reserved')
    expect(ledger.reserve(owner('1'), 'next', resources(200))).toEqual({ status: 'capacity_wait', scope: 'platform' })
    expect(ledger.used()).toEqual(resources(900, 10))
  })

  it('atomically admits simultaneous requests without promising the same capacity twice', async () => {
    const ledger = create()
    const results = await Promise.all(Array.from({ length: 100 }, (_, i) => Promise.resolve().then(() =>
      ledger.reserve(owner(i % 2 ? 'a' : 'b'), 'call-'+i, resources(100, 2)))))
    expect(results.filter(result => result.status === 'reserved')).toHaveLength(10)
    expect(ledger.used()).toEqual(resources(1000, 20))
  })

  it('aggregates all workers, services and runtime generations of one instance', () => {
    const ledger = create()
    reserve(ledger, 'a', 'worker-shell', 300, 4)
    reserve(ledger, 'a', 'mcp-browser', 300, 4)
    expect(ledger.reserve(owner('a', 'replacement'), 'new-worker', resources(150))).toEqual({ status: 'capacity_wait', scope: 'instance' })
    expect(ledger.reserve(owner('a'), 'another-service', resources(50, 3))).toEqual({ status: 'capacity_wait', scope: 'instance' })
    expect(ledger.reserve(owner('b'), 'independent', resources(300, 4)).status).toBe('reserved')
  })

  it('keeps cancelled or unknown execution charged until trustworthy stop evidence is supplied', () => {
    const ledger = create()
    const call = reserve(ledger, 'a', 'uncooperative-mcp', 600, 8)
    expect(ledger.commit(call).state).toBe('committed')
    expect(ledger.markUnknown(call).state).toBe('unknown')
    expect(() => ledger.release(call, 'not_dispatched')).toThrow()
    expect(ledger.reserve(owner('a'), 'next', resources(200))).toEqual({ status: 'capacity_wait', scope: 'instance' })
    expect(ledger.used()).toEqual(resources(600, 8))
    expect(ledger.release(call, 'stopped')).toBe(true)
    expect(ledger.reserve(owner('a'), 'next', resources(200)).status).toBe('reserved')
  })

  it('returns a never-dispatched reservation without requiring process termination', () => {
    const ledger = create()
    const call = reserve(ledger, 'a', 'prepare-failed', 600)
    expect(ledger.release(call, 'not_dispatched')).toBe(true)
    expect(ledger.release(call, 'not_dispatched')).toBe(false)
    expect(ledger.used()).toEqual(resources(0, 0))
  })

  it('does not double-reserve or replay the same execution', () => {
    const ledger = create()
    const call = reserve(ledger, 'a', 'same', 200)
    expect(() => ledger.reserve(owner(), 'same', resources(200))).toThrow()
    ledger.commit(call)
    expect(() => ledger.commit(call)).toThrow()
    expect(() => ledger.reserve(owner(), 'same', resources(200))).toThrow()
    expect(ledger.used()).toEqual(resources(200, 1))
  })

  it('binds returns to the original owner, execution and commitment, preserving replacements', () => {
    const ledger = create()
    const old = reserve(ledger, 'a', 'same', 200)
    ledger.commit(old)
    const next = ledger.reserve(owner('a', 'replacement'), 'same', resources(200))
    if (next.status !== 'reserved') throw new Error('Expected replacement reservation')
    for (const forged of [
      { ...next.commitment, owner: old.owner },
      { ...old, owner: owner('b') },
      { ...old, execution_id: 'different' },
    ]) expect(() => ledger.release(forged, 'stopped')).toThrow()
    expect(ledger.release(old, 'stopped')).toBe(true)
    expect(ledger.release(old, 'stopped')).toBe(false)
    expect(ledger.used('a')).toEqual(resources(200))
    expect(ledger.snapshot().commitments[0].commitment_id).toBe(next.commitment.commitment_id)
  })

  it('restores all retained commitments as unknown and refuses to return them merely because a process restarted', () => {
    const ledger = create()
    const first = reserve(ledger, 'a', 'reserved-before-restart', 300)
    const second = reserve(ledger, 'b', 'running-before-restart', 400)
    ledger.commit(second)
    const restored = new ExecutionResourceLedger(resources(1000, 20), new Map([
      ['a', resources(700, 10)], ['b', resources(700, 10)],
    ]), ledger.snapshot())
    expect(restored.used()).toEqual(resources(700, 2))
    expect(restored.snapshot().commitments.every(value => value.state === 'unknown')).toBe(true)
    expect(() => restored.release(first, 'not_dispatched')).toThrow()
    expect(restored.release(first, 'stopped')).toBe(true)
    expect(restored.used()).toEqual(resources(400))
  })

  it('rejects invalid or overcommitted snapshots rather than silently starting an empty ledger', () => {
    const ledger = create()
    reserve(ledger, 'a', 'one', 600)
    const snapshot = ledger.snapshot(), one = snapshot.commitments[0]
    const invalid = [
      { ...snapshot, version: 1 },
      { ...snapshot, commitments: [...snapshot.commitments, one] },
      { ...snapshot, commitments: [{ ...one, state: 'released' }] },
      { ...snapshot, commitments: [{ ...one, resources: resources(-1) }] },
      { ...snapshot, commitments: [{ ...one, owner: owner('unregistered') }] },
      { ...snapshot, commitments: [{ ...one, resources: resources(800) }] },
    ]
    for (const value of invalid) expect(() => new ExecutionResourceLedger(resources(1000, 20), new Map([
      ['a', resources(700, 10)],
    ]), value as any)).toThrow()
    expect(() => new ExecutionResourceLedger(resources(500, 20), new Map([
      ['a', resources(700, 10)],
    ]), snapshot)).toThrow()
  })

  it('will not shrink live commitments to admit new work', () => {
    const ledger = create()
    reserve(ledger, 'a', 'active', 600, 8)
    expect(() => ledger.setCapacity(resources(500, 20))).toThrow()
    expect(() => ledger.setInstanceLimit('a', resources(500, 10))).toThrow()
    expect(() => ledger.setInstanceLimit('a', resources(700, 7))).toThrow()
    expect(ledger.used()).toEqual(resources(600, 8))
    ledger.setCapacity(resources(1200, 30))
    ledger.setInstanceLimit('a', resources(900, 15))
    expect(ledger.reserve(owner(), 'new', resources(300, 7)).status).toBe('reserved')
  })

  it('does not expose mutable accounting state to callers', () => {
    const ledger = create()
    const call = reserve(ledger, 'a', 'one', 600)
    call.resources.memory_bytes = 1
    call.owner.instance_id = 'b'
    const snapshot = ledger.snapshot()
    snapshot.commitments[0].resources.memory_bytes = 1
    snapshot.commitments[0].owner.runtime_id = 'mutated'
    expect(ledger.used('a')).toEqual(resources(600))
    expect(ledger.snapshot().commitments[0].owner).toEqual(owner())
  })

  it.each([NaN, Infinity, -1, .5, Number.MAX_SAFE_INTEGER + 1])('rejects invalid quantities before changing accounting: %s', value => {
    const ledger = create()
    expect(() => ledger.reserve(owner(), 'bad', resources(value))).toThrow()
    expect(() => ledger.reserve(owner(), 'bad-pids', resources(10, value))).toThrow()
    expect(ledger.used()).toEqual(resources(0, 0))
  })

  it('handles safe-integer boundaries without overflowing a capacity comparison', () => {
    const max = resources(Number.MAX_SAFE_INTEGER, 20)
    const ledger = new ExecutionResourceLedger(max, new Map([['a', max], ['b', max]]))
    reserve(ledger, 'a', 'almost-all', Number.MAX_SAFE_INTEGER - 1)
    expect(ledger.reserve(owner('b'), 'overflow', resources(10))).toEqual({ status: 'capacity_wait', scope: 'platform' })
    expect(ledger.reserve(owner('b'), 'last-byte', resources(1)).status).toBe('reserved')
    expect(ledger.used().memory_bytes).toBe(Number.MAX_SAFE_INTEGER)
  })

  it('rejects unregistered identities, impossible requests and invalid transitions', () => {
    const ledger = create()
    for (const invalid of [owner('missing'), owner(''), owner('a', '')]) {
      expect(() => ledger.reserve(invalid, 'one', resources(100))).toThrow()
    }
    expect(() => ledger.reserve(owner(), '', resources(100))).toThrow()
    expect(() => ledger.reserve(owner(), 'zero', resources(0))).toThrow()
    expect(() => ledger.reserve(owner(), 'impossible', resources(701))).toThrow()
    const call = reserve(ledger, 'a', 'valid', 100)
    expect(() => ledger.markUnknown(call)).toThrow()
    ledger.commit(call);ledger.markUnknown(call)
    expect(() => ledger.commit(call)).toThrow()
  })
})

describe('fixed execution resource baselines', () => {
  const baselines = (): ExecutionResourceBaseline[] => [
    { baseline_id: 'slot-a', instance_id: 'a', resources: resources(100, 2) },
    { baseline_id: 'slot-b', instance_id: 'b', resources: resources(50, 1) },
  ]
  const limits = () => new Map([['a', resources(700, 10)], ['b', resources(700, 10)]])
  const open = (snapshot?: ReturnType<ExecutionResourceLedger['snapshot']>, base = baselines()) =>
    new ExecutionResourceLedger(resources(1000, 20), limits(), snapshot, base)

  it('charges fixed baselines to platform and instance capacity before admitting any task', () => {
    const ledger = open()
    expect(ledger.used()).toEqual(resources(150, 3))
    expect(ledger.used('a')).toEqual(resources(100, 2))
    const a = reserve(ledger, 'a', 'large', 600, 8)
    expect(ledger.reserve(owner('a', 'next-runtime'), 'extra', resources(1))).toEqual({ status: 'capacity_wait', scope: 'instance' })
    expect(ledger.reserve(owner('b'), 'too-large', resources(251))).toEqual({ status: 'capacity_wait', scope: 'platform' })
    expect(ledger.release(a, 'not_dispatched')).toBe(true)
    expect(ledger.used()).toEqual(resources(150, 3))
  })

  it('keeps the base charged through 1000 tasks, duplicate returns and replacement runtimes', () => {
    const ledger = open()
    for (let index = 0; index < 1000; index++) {
      const task = ledger.reserve(owner('a', 'runtime-' + index), 'task', resources(600, 8))
      if (task.status !== 'reserved') throw new Error('Expected reusable task capacity')
      ledger.commit(task.commitment)
      expect(ledger.release(task.commitment, 'stopped')).toBe(true)
      expect(ledger.release(task.commitment, 'stopped')).toBe(false)
      expect(ledger.used()).toEqual(resources(150, 3))
    }
    expect(ledger.snapshot()).toEqual({ version: 3, baselines: baselines(), pool_baselines: [], leases: [], commitments: [] })
    expect(ledger.release({ commitment_id: 'slot-a', owner: owner(), execution_id: 'slot-a' }, 'stopped')).toBe(false)
    expect(ledger.used('a')).toEqual(resources(100, 2))
  })

  it('preserves baseline charges and unknown tasks on recovery without depending on baseline order', () => {
    const ledger = open(), task = reserve(ledger, 'a', 'running', 500, 4)
    ledger.commit(task)
    const restored = open(ledger.snapshot(), baselines().reverse())
    expect(restored.used()).toEqual(resources(650, 7))
    expect(restored.snapshot().commitments[0].state).toBe('unknown')
    restored.release(task, 'stopped')
    expect(restored.used()).toEqual(resources(150, 3))
    expect(() => restored.setCapacity(resources(149, 20))).toThrow()
    expect(() => restored.setInstanceLimit('a', resources(99, 10))).toThrow()
  })

  it.each(['missing', 'duplicate', 'changed-owner', 'changed-amount', 'extra-field', 'extra-quantity', 'old-version'] as const)(
    'rejects %s recovery instead of inventing an uncharged empty baseline', change => {
      const snapshot = open().snapshot()
      if (change === 'missing') delete (snapshot as Partial<typeof snapshot>).baselines
      if (change === 'duplicate') snapshot.baselines.push(snapshot.baselines[0])
      if (change === 'changed-owner') snapshot.baselines[0].instance_id = 'b'
      if (change === 'changed-amount') snapshot.baselines[0].resources.memory_bytes--
      if (change === 'extra-field') Object.assign(snapshot.baselines[0], { runtime_id: 'not-a-baseline-field' })
      if (change === 'extra-quantity') Object.assign(snapshot.baselines[0].resources, { cpu: 1 })
      if (change === 'old-version') Object.assign(snapshot, { version: 1 })
      expect(() => open(snapshot)).toThrow()
    })

  it.each(['duplicate', 'unregistered', 'zero', 'instance-overflow', 'platform-overflow'] as const)(
    'rejects invalid trusted baseline configuration: %s', change => {
      const base = baselines()
      if (change === 'duplicate') base.push(base[0])
      if (change === 'unregistered') base[0].instance_id = 'unknown'
      if (change === 'zero') base[0].resources.memory_bytes = 0
      if (change === 'instance-overflow') base[0].resources = resources(701, 2)
      if (change === 'platform-overflow') { base[0].resources.memory_bytes = 600; base[1].resources.memory_bytes = 600 }
      expect(() => open(undefined, base)).toThrow()
    })

  it('does not expose mutable baseline configuration, snapshots or lookup results', () => {
    const base = baselines(), ledger = open(undefined, base)
    base[0].resources.memory_bytes = 1
    ledger.snapshot().baselines[0].instance_id = 'b'
    const lookup = ledger.getBaseline('slot-a')!
    lookup.resources.pids = 0
    expect(ledger.getBaseline('slot-a')).toEqual(baselines()[0])
    expect(ledger.getBaseline('missing')).toBeNull()
    expect(ledger.used()).toEqual(resources(150, 3))
  })

  it('does not overflow safe-integer accounting when baselines occupy the last available byte', () => {
    const max = resources(Number.MAX_SAFE_INTEGER, 20)
    const ledger = new ExecutionResourceLedger(max, new Map([['a', max], ['b', max]]), undefined,
      [{ baseline_id: 'base', instance_id: 'a', resources: resources(Number.MAX_SAFE_INTEGER - 1) }])
    expect(ledger.reserve(owner('b'), 'overflow', resources(2))).toEqual({ status: 'capacity_wait', scope: 'platform' })
    expect(ledger.reserve(owner('b'), 'last-byte', resources(1)).status).toBe('reserved')
    expect(ledger.used().memory_bytes).toBe(Number.MAX_SAFE_INTEGER)
  })
})
