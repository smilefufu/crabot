import { describe, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import { assertNoLinuxUserPlatformRecords } from './linux-user-preparation-state.js'

const target = createHash('sha256').update('1001\0/home/original/data').digest('hex')
const brother = 'a'.repeat(64)
const provision = { version: 1, operation_id: '11111111-1111-4111-8111-111111111111', uid: 1002, instance_id: brother,
  binding_sha256: 'b'.repeat(64), profile_sha256: 'c'.repeat(64), phase: 'prepared' }
function source(changes: Record<string, unknown[]> = {}) {
  const rows = { provision: [provision], instance: [{ instance_id: brother, limit: { memory_bytes: 1, pids: 1 } }], ...changes }
  return { assertAvailable() {}, list: (kind: string) => structuredClone(rows[kind as keyof typeof rows] ?? []) } as any
}

describe('fresh personal registration cannot reset an original managed identity', () => {
  it('allows a genuinely absent UID without changing the healthy brother records', () => {
    const store = source(), before = store.list('provision')
    expect(() => assertNoLinuxUserPlatformRecords(store, 1001, '/home/original/data')).not.toThrow()
    expect(store.list('provision')).toEqual(before)
  })
  it('accepts a genuinely empty initialized platform', () => {
    expect(() => assertNoLinuxUserPlatformRecords(source({ provision: [], instance: [] }), 1001, '/home/original/data')).not.toThrow()
  })
  it('refuses an old UID even under another original data path and with completed preparation', () => {
    expect(() => assertNoLinuxUserPlatformRecords(source({ provision: [{ ...provision, uid: 1001 }] }), 1001, '/home/original/data')).toThrow('NOT_READY')
  })
  it('refuses the same instance ID claimed by a different account', () => {
    expect(() => assertNoLinuxUserPlatformRecords(source({ provision: [{ ...provision, instance_id: target }],
      instance: [{ instance_id: target }] }), 1001, '/home/original/data')).toThrow('NOT_READY')
  })
  for (const [kind, record] of [
    ['core', { uid: 1001, instance_id: brother }], ['control_slot', { uid: 1001, instance_id: brother }],
    ['baseline', { instance_id: target }], ['work_slot', { instance_id: target }],
    ['commitment', { owner: { instance_id: target } }], ['domain', { owner: { instance_id: target }, state: 'stopped' }],
    ['work_dispatch', { request: { slot: { instance_id: target } }, phase: 'retired' }],
    ['control_dispatch', { request: { slot: { uid: 1001, instance_id: brother } } }],
  ]) it('retains and refuses original or orphaned ' + kind, () => {
    const store = source({ [kind as string]: [record] }), before = store.list(kind)
    expect(() => assertNoLinuxUserPlatformRecords(store, 1001, '/home/original/data')).toThrow('NOT_READY')
    expect(store.list(kind)).toEqual(before)
  })
  it('refuses missing, duplicate or malformed provision ownership rather than treating it as absent', () => {
    for (const rows of [{ provision: [] }, { provision: [provision, provision] }, { provision: [{ ...provision, uid: '1002' }] },
      { provision: [{ ...provision, extra: 'unknown' }] }, { core: [{ uid: 1003, instance_id: brother }] }]) {
      expect(() => assertNoLinuxUserPlatformRecords(source(rows), 1001, '/home/original/data')).toThrow('NOT_READY')
    }
  })
  it('preserves occupied and unknown brother work under its original provision', () => {
    const store = source({ core: [{ uid: 1002, instance_id: brother, phase: 'running' }],
      commitment: [{ owner: { instance_id: brother } }], domain: [{ owner: { instance_id: brother }, state: 'unknown' }],
      work_dispatch: [{ request: { slot: { instance_id: brother } }, phase: 'dispatching' }] })
    expect(() => assertNoLinuxUserPlatformRecords(store, 1001, '/home/original/data')).not.toThrow()
  })
  it('propagates unreadable original metadata and never authorizes empty replacement state', () => {
    const store = source(); store.assertAvailable = () => { throw Error('original unavailable') }
    expect(() => assertNoLinuxUserPlatformRecords(store, 1001, '/home/original/data')).toThrow('original unavailable')
  })
})
