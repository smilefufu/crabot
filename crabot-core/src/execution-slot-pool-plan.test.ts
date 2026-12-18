import { describe, expect, it } from 'vitest'
import { sizeLinuxExecutionSlotPools } from './execution-slot-pool-plan.js'

const MiB = 1024 ** 2, GiB = 1024 ** 3
const sizing = () => ({ capacity: { memory_bytes: 5 * GiB, pids: 1024 },
  core_peak: { memory_bytes: GiB, pids: 256 }, work_baseline: { memory_bytes: 32 * MiB, pids: 2 },
  work_commitment: { memory_bytes: 1408 * MiB, pids: 224 } })

describe('fixed Linux execution slot pool sizing', () => {
  it('derives three control and four work slots while charging platform B once', () => {
    const input = sizing(), plan = sizeLinuxExecutionSlotPools(input)
    expect(plan).toEqual({ control_slots: 3, work_slots: 4, control_baseline: { memory_bytes: 128 * MiB, pids: 4 },
      work_baseline: input.work_baseline, control_increment: { memory_bytes: 896 * MiB, pids: 252 },
      work_commitment: input.work_commitment, fixed_resources: { memory_bytes: 512 * MiB, pids: 20 } })
    const used = (cores: number, works: number) => ({
      memory_bytes: plan.fixed_resources.memory_bytes + cores * plan.control_increment.memory_bytes + works * plan.work_commitment.memory_bytes,
      pids: plan.fixed_resources.pids + cores * plan.control_increment.pids + works * plan.work_commitment.pids,
    })
    expect(used(2, 2)).toEqual({ memory_bytes: 5 * GiB, pids: 972 })
    expect(used(3, 1)).toEqual({ memory_bytes: 4608 * MiB, pids: 1000 })
    input.work_baseline.memory_bytes++; input.work_commitment.pids++
    expect(plan.work_baseline.memory_bytes).toBe(32 * MiB)
    expect(plan.work_commitment.pids).toBe(224)
  })

  it('uses both capacity dimensions without making the registration count an allocation', () => {
    const memory = sizing(); memory.capacity.memory_bytes = 3 * GiB; memory.capacity.pids = 10000
    expect(sizeLinuxExecutionSlotPools(memory).control_slots).toBe(2)
    const pids = sizing(); pids.capacity.pids = 520
    expect(sizeLinuxExecutionSlotPools(pids).control_slots).toBe(2)
    const large = sizing(); large.capacity = { memory_bytes: 400 * GiB, pids: 100000 }
    const plan = sizeLinuxExecutionSlotPools(large)
    expect(plan.control_slots).toBe(200); expect(plan.work_slots).toBe(201)
    expect(plan.fixed_resources).toEqual({ memory_bytes: (200 * 128 + 201 * 32) * MiB, pids: 1202 })
  })

  it('rejects a pool that admits Core peaks but cannot run one complete work under all fixed B', () => {
    const input = sizing(); input.capacity = { memory_bytes: 1152 * MiB, pids: 512 }
    expect(() => sizeLinuxExecutionSlotPools(input)).toThrow()
    input.capacity = { memory_bytes: 2560 * MiB, pids: 512 }
    expect(sizeLinuxExecutionSlotPools(input).control_slots).toBe(1)
  })

  it.each(['memory_bytes', 'pids'] as const)('does not overflow %s or silently undersize the chosen K', field => {
    const input = sizing(); input.capacity[field] = Number.MAX_SAFE_INTEGER
    input.work_commitment[field] = Number.MAX_SAFE_INTEGER
    expect(() => sizeLinuxExecutionSlotPools(input)).toThrow()
    input.core_peak[field] = Number.MAX_SAFE_INTEGER
    expect(() => sizeLinuxExecutionSlotPools(input)).toThrow()
  })

  it.each([0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])('refuses invalid resource amount %s', value => {
    for (const name of ['capacity', 'core_peak', 'work_baseline', 'work_commitment'] as const) {
      const input = sizing(); input[name].memory_bytes = value
      expect(() => sizeLinuxExecutionSlotPools(input)).toThrow()
    }
  })

  it('rejects unsupported fields and Core peaks that cannot provide a positive increment', () => {
    expect(() => sizeLinuxExecutionSlotPools({ ...sizing(), registered: 200 })).toThrow()
    const input = sizing(); input.core_peak.pids = 4
    expect(() => sizeLinuxExecutionSlotPools(input)).toThrow()
    expect(() => sizeLinuxExecutionSlotPools({ ...sizing(), capacity: { ...input.capacity, host_path: '/' } })).toThrow()
  })
})
