import type { ExecutionResourceVector } from './execution-resource-types.js'
import { ExecutionControlError } from './execution-control-error.js'

interface PoolSizing {
  capacity: ExecutionResourceVector
  core_peak: ExecutionResourceVector
  work_baseline: ExecutionResourceVector
  work_commitment: ExecutionResourceVector
}
const quantities = ['memory_bytes', 'pids'] as const
const closed = (value: unknown, fields: string): boolean => !!value && typeof value === 'object'
  && !Array.isArray(value) && Object.keys(value).sort().join(',') === fields
const invalid = (): never => { throw new ExecutionControlError('NOT_READY') }

/** Derived fixed-profile quantities only; this neither allocates slots nor qualifies a native resource floor. */
export function sizeLinuxExecutionSlotPools(input: unknown) {
  if (!closed(input, 'capacity,core_peak,work_baseline,work_commitment')) invalid()
  const sizing = input as PoolSizing
  for (const value of Object.values(sizing)) {
    if (!closed(value, 'memory_bytes,pids')
      || !quantities.every(field => Number.isSafeInteger(value[field]) && value[field] > 0)) invalid()
  }
  const control_baseline = { memory_bytes: 128 * 1024 ** 2, pids: 4 }
  if (quantities.some(field => sizing.core_peak[field] <= control_baseline[field])) invalid()
  const fits = (count: number) => quantities.every(field => BigInt(count) * BigInt(sizing.core_peak[field])
    + BigInt(count + 1) * BigInt(sizing.work_baseline[field]) <= BigInt(sizing.capacity[field]))
  let control_slots = 200
  while (control_slots > 0 && !fits(control_slots)) control_slots--
  if (!control_slots) invalid()
  const work_slots = control_slots + 1
  const fixed_resources = { memory_bytes: control_slots * control_baseline.memory_bytes + work_slots * sizing.work_baseline.memory_bytes,
    pids: control_slots * control_baseline.pids + work_slots * sizing.work_baseline.pids }
  const control_increment = { memory_bytes: sizing.core_peak.memory_bytes - control_baseline.memory_bytes,
    pids: sizing.core_peak.pids - control_baseline.pids }
  if (quantities.some(field => BigInt(fixed_resources[field]) + BigInt(control_increment[field])
    + BigInt(sizing.work_commitment[field]) > BigInt(sizing.capacity[field]))) invalid()
  return { control_slots, work_slots, control_baseline, work_baseline: { ...sizing.work_baseline },
    control_increment, work_commitment: { ...sizing.work_commitment }, fixed_resources }
}
