import { afterEach, describe, expect, it, vi } from 'vitest'
import { performance } from 'node:perf_hooks'
import { executionWorkPoolCpuWeights } from './execution-work-pool-cpu-policy.js'
import { LinuxExecutionWorkCpu } from './execution-linux-work-cpu.js'
import type { LinuxExecutionResourcePoolSlot } from './execution-control-pool-types.js'
import type { ExecutionWorkPoolLease } from './execution-resource-types.js'

const id = (n: number) => '40000000-0000-4000-8000-' + String(n).padStart(12, '0')
const slot = (n: number): LinuxExecutionResourcePoolSlot => ({
  baseline: { baseline_id: id(10 + n), pool_id: id(1), slot_id: n, kind: 'work',
    resources: { memory_bytes: 33554432, pids: 2 }, commitment_resources: { memory_bytes: 1476395008, pids: 224 } },
  parent: { parent: 'crabot-w' + n + '.slice', cgroup_path: '/crabot.slice/crabot-w' + n + '.slice',
    memory_bytes: 33554432, pids: 2, nano_cpus: 2000000000 },
  identity: { boot_id: id(2), cgroup_inode: String(n), invocation_id: 'a'.repeat(32) },
})
const lease = (n: number, instance = 'one'): ExecutionWorkPoolLease => ({
  lease_id: id(100 + n), baseline_id: slot(n).baseline.baseline_id, pool_id: id(1), slot_id: n, boot_id: id(2),
  binding_sha256: 'b'.repeat(64), uid: 62001, gid: 62001, kind: 'work', owner: { instance_id: instance, runtime_id: 'runtime' },
  domain_id: id(200 + n), execution_id: 'execution-' + n, commitment_id: id(300 + n),
})
afterEach(() => vi.restoreAllMocks())

describe('fixed work-pool CPU policy, without I/O or execution authority', () => {
  it('shares one instance weight across two slots while a brother retains its whole share', () => {
    const result = executionWorkPoolCpuWeights([slot(1), slot(2), slot(3), slot(4)], [lease(1), lease(2), lease(3, 'brother')])
    expect(result.map(row => row.weight)).toEqual([50, 50, 100, 100])
    expect(result[3].lease).toBeNull()
    expect(result.filter(row => row.lease?.owner.instance_id === 'one').reduce((sum, row) => sum + row.weight, 0)).toBe(100)
  })

  it('restores the remaining slot weight after an original lease is genuinely removed', () => {
    const original = [lease(1), lease(2), lease(3, 'brother')]
    expect(executionWorkPoolCpuWeights([slot(1), slot(2), slot(3)], original.slice(1)).map(row => row.weight)).toEqual([100, 100, 100])
  })

  it('groups by instance across runtimes, and does not merge different instances by UID', () => {
    const second = { ...lease(2), owner: { ...lease(2).owner, runtime_id: 'another-runtime' } }
    expect(executionWorkPoolCpuWeights([slot(1), slot(2), slot(3)], [lease(1), second, lease(3, 'brother')]).map(row => row.weight)).toEqual([50, 50, 100])
  })

  it('does not treat a prior-boot logical lease as an active current-kernel worker', () => {
    expect(executionWorkPoolCpuWeights([slot(1), slot(2)], [lease(1), { ...lease(2), boot_id: id(9) }]).map(row => row.weight)).toEqual([100, 100])
  })

  it('rejects duplicate or foreign occupancy and more than two positions for an instance', () => {
    for (const held of [[lease(1), lease(1)], [lease(4)], [{ ...lease(1), pool_id: id(9) }],
      [{ ...lease(1), slot_id: 2 }], [lease(1), lease(2), lease(3)]]) {
      expect(() => executionWorkPoolCpuWeights([slot(1), slot(2), slot(3)], held)).toThrow()
    }
  })

  it('rejects aliased or mixed-boot fixed parents rather than writing an arbitrary target', () => {
    const aliased = { ...slot(2), parent: { ...slot(1).parent } }
    for (const positions of [[], [slot(1), slot(1)], [slot(1), aliased],
      [slot(1), { ...slot(2), identity: { ...slot(2).identity, boot_id: id(9) } }],
      [{ ...slot(1), baseline: { ...slot(1).baseline, kind: 'control' as const } }]]) {
      expect(() => executionWorkPoolCpuWeights(positions, [])).toThrow()
    }
  })

  it('captures independent original objects and never modifies the input budget or leases', () => {
    const positions = [slot(1)], held = [lease(1)], before = structuredClone({ positions, held })
    const [result] = executionWorkPoolCpuWeights(positions, held)
    result.slot.parent.memory_bytes = 1
    result.lease!.owner.runtime_id = 'changed'
    expect({ positions, held }).toEqual(before)
  })
})

describe('Root CPU housekeeping with explicit Native observation and write seams', () => {
  function fixture() {
    const source = { slots: [slot(1), slot(2), slot(3)], leases: [lease(1), lease(2), lease(3, 'brother')] }
    const weights = new Map(source.slots.map(s => [s.baseline.baseline_id, { kernel: 100, manager: '[not set]' }]))
    const owner = vi.fn(() => {}), io = {
      observe: vi.fn((s: LinuxExecutionResourcePoolSlot) => ({ ...weights.get(s.baseline.baseline_id)! })),
      write: vi.fn((s: LinuxExecutionResourcePoolSlot, weight: number) => { weights.set(s.baseline.baseline_id, { kernel: weight, manager: String(weight) }) }),
    }
    return { source, weights, io, owner, cpu: new LinuxExecutionWorkCpu(() => source, owner, io) }
  }

  it('requires both current manager and kernel readbacks before becoming ready', () => {
    const f = fixture(), original = structuredClone(f.source)
    expect(f.cpu.ready).toBe(false);f.cpu.apply()
    expect(f.io.write.mock.calls.map(([s, weight]) => [s.baseline.slot_id, weight])).toEqual([[1, 50], [2, 50]])
    expect(f.cpu.ready).toBe(true);expect(f.source).toEqual(original)
    f.io.write.mockClear();f.cpu.apply();expect(f.io.write).not.toHaveBeenCalled()
  })

  it('recomputes from the actual remaining leases without returning or recreating credits', () => {
    const f = fixture();f.cpu.apply();f.source.leases.shift();f.cpu.apply()
    expect([...f.weights.values()].map(v => v.kernel)).toEqual([100, 100, 100])
    expect(f.source.leases).toHaveLength(2);expect(f.cpu.ready).toBe(true)
  })
  it('accepts the verified kernel default without creating overrides for idle or single-slot parents',()=>{
    const f=fixture();f.source.leases=[lease(1),lease(2,'brother')]
    f.cpu.apply();expect(f.cpu.ready).toBe(true);expect(f.io.write).not.toHaveBeenCalled()
    f.weights.set(slot(1).baseline.baseline_id,{kernel:50,manager:'[not set]'})
    f.cpu.apply();expect(f.io.write).toHaveBeenCalledTimes(1)
    expect(f.weights.get(slot(1).baseline.baseline_id)).toEqual({kernel:100,manager:'100'})
  })

  it('does not write any target when the original Native identity cannot be observed', () => {
    const f = fixture();f.io.observe.mockImplementation(() => { throw new Error('original inode changed') })
    expect(() => f.cpu.apply()).toThrow('NOT_READY')
    expect(f.io.write).not.toHaveBeenCalled();expect(f.cpu.ready).toBe(false)
  })

  it('keeps unverified after partial writes and can explicitly verify the same current policy again', () => {
    const f = fixture(), write = f.io.write.getMockImplementation()!
    f.io.write.mockImplementationOnce(write).mockImplementationOnce(() => { throw new Error('transport result lost') })
    expect(() => f.cpu.apply()).toThrow('NOT_READY');expect(f.cpu.ready).toBe(false)
    expect(f.cpu.lastFailure).toBe('write_weight')
    expect(f.source.leases).toHaveLength(3)
    f.io.write.mockImplementation(write);f.cpu.apply();expect(f.cpu.ready).toBe(true)
  })

  it('rejects missing write confirmation and does not continue to brother targets', () => {
    const f = fixture();f.io.write.mockImplementation(() => {})
    expect(() => f.cpu.apply()).toThrow('NOT_READY')
    expect(f.io.write).toHaveBeenCalledTimes(1);expect(f.cpu.ready).toBe(false)
    expect(f.cpu.lastFailure).toBe('verify_weight')
  })

  it('rechecks the complete captured policy after each effect and stops on changed occupancy', () => {
    const f = fixture(), write = f.io.write.getMockImplementation()!
    f.io.write.mockImplementation((s, weight) => { write(s, weight);f.source.leases[1] = lease(2, 'replacement') })
    expect(() => f.cpu.apply()).toThrow('NOT_READY')
    expect(f.io.write).toHaveBeenCalledTimes(1);expect(f.cpu.ready).toBe(false)
  })

  it('does not publish readiness or write after Root authority or the bounded window is lost', () => {
    const f = fixture();let now = 0
    vi.spyOn(performance, 'now').mockImplementation(() => now)
    const observe = f.io.observe.getMockImplementation()!
    f.io.observe.mockImplementation(s => { now = 30001;return observe(s) })
    expect(() => f.cpu.apply()).toThrow('NOT_READY');expect(f.io.write).not.toHaveBeenCalled()
    f.owner.mockImplementation(() => { throw new Error('original writer lost') })
    expect(() => f.cpu.ready).toThrow('original writer lost')
  })
})
