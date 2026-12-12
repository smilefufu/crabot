import { describe, expect, it } from 'vitest'
import type { LinuxExecutionResourcePoolSlot } from './execution-control-pool-types.js'
import type { ExecutionControlPoolLease } from './execution-resource-types.js'
import { assertCurrentControlPoolLease, copyControlPoolLease, copyLinuxExecutionControlPoolSlot, copyLinuxExecutionPoolSlot, copyLinuxExecutionPlannedPoolSlot } from './execution-resource-pool-slot.js'

const id = (n: number) => 'a0000000-0000-4000-8000-' + String(n).padStart(12, '0')
const slot = (): LinuxExecutionResourcePoolSlot => ({
  baseline: { baseline_id: id(1), pool_id: id(2), slot_id: 1, kind: 'control',
    resources: { memory_bytes: 128 * 1048576, pids: 4 }, commitment_resources: { memory_bytes: 896 * 1048576, pids: 252 } },
  parent: { parent: 'crabot-pool.slice', cgroup_path: '/crabot.slice/crabot-pool.slice', memory_bytes: 128 * 1048576, pids: 4, nano_cpus: 1000000000 },
  identity: { boot_id: id(3), cgroup_inode: '10', invocation_id: 'a'.repeat(32) },
})
const lease = (): ExecutionControlPoolLease => ({ kind: 'control', lease_id: id(4), pool_id: id(2), baseline_id: id(1), slot_id: 1,
  instance_id: 'b'.repeat(64), uid: 62001, gid: 62001, binding_sha256: 'c'.repeat(64), boot_id: id(3), startup_id: id(5), state: 'committed' })

describe('fixed native pool configuration and original control lease shapes', () => {
  it('copies the closed plan without inventing or accepting a native identity',()=>{
    const {identity,...source}=slot(),copied=copyLinuxExecutionPlannedPoolSlot(source)
    source.baseline.resources.pids=999;source.parent.pids=999
    expect('identity' in copied).toBe(false);expect(copied.baseline.resources.pids).toBe(4)
    expect(()=>copyLinuxExecutionPlannedPoolSlot({...copied,identity} as typeof copied)).toThrow()
    expect(()=>copyLinuxExecutionPlannedPoolSlot({...copied,uid:62001} as typeof copied)).toThrow()
  })
  it('copies every mutable field without assigning any instance to platform B', () => {
    const source = slot(), copied = copyLinuxExecutionControlPoolSlot(source)
    source.baseline.resources.pids = 999; source.parent.pids = 999; source.identity.cgroup_inode = '999'
    expect(copied).toEqual(slot())
    expect('instance_id' in copied.baseline).toBe(false)
    const work = { ...slot(), baseline: { ...slot().baseline, kind: 'work' as const, slot_id: 201 } }
    expect(copyLinuxExecutionPoolSlot(work).baseline.kind).toBe('work')
    expect(() => copyLinuxExecutionControlPoolSlot(work)).toThrow('role')
  })

  it.each([
    ['instance-owned platform B', (v: any) => { v.baseline.instance_id = 'b'.repeat(64) }],
    ['control slot 201', (v: any) => { v.baseline.slot_id = 201 }],
    ['overflowing peak', (v: any) => { v.baseline.commitment_resources.memory_bytes = Number.MAX_SAFE_INTEGER }],
    ['zero increment', (v: any) => { v.baseline.commitment_resources.pids = 0 }],
    ['parent differs from B', (v: any) => { v.parent.pids++ }],
    ['noncanonical parent', (v: any) => { v.parent.cgroup_path = '/crabot.slice/../crabot-pool.slice' }],
    ['identity has unknown field', (v: any) => { v.identity.uid = 62001 }],
  ] as const)('rejects %s before any native authority exists', (_name, change) => {
    const value = slot(); change(value)
    expect(() => copyLinuxExecutionPoolSlot(value)).toThrow()
  })

  it('treats charged accounting states as mutable while retaining the complete original identity', () => {
    const captured = { ...lease(), state: 'reserved' as const }, current = { ...lease(), state: 'unknown' as const }
    expect(() => assertCurrentControlPoolLease(current, captured)).not.toThrow()
    expect(() => assertCurrentControlPoolLease(captured, lease())).toThrow()
    const copy = copyControlPoolLease(current); current.uid = 62002
    expect(copy.uid).toBe(62001)
  })

  it.each(['lease_id', 'pool_id', 'baseline_id', 'slot_id', 'instance_id', 'uid', 'gid', 'binding_sha256', 'boot_id', 'startup_id'] as const)(
    'refuses changed original %s', field => {
      const value = lease()
      if (field === 'uid' || field === 'gid' || field === 'slot_id') value[field]++
      else if (field === 'instance_id' || field === 'binding_sha256') value[field] = 'd'.repeat(64)
      else value[field] = id(9)
      expect(() => assertCurrentControlPoolLease(value, lease())).toThrow()
    })
})
