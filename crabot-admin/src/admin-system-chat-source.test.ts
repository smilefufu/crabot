import { mkdtempSync, readFileSync, realpathSync, rmSync, renameSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { SystemChatIntake, freezeSystemChatText, systemChatLogin } from './system-chat-intake.js'

let dir: string
let store: SystemChatIntake
const instance = 'instance-A', now = Date.parse('2026-12-01T01:02:03Z')
const grant = { instance_id: instance, epoch: 3, exp: Math.floor(now / 1000) + 3600 }
const limits = { records: 3, bytes: 4096, lifetimeMs: 86400000 }
const source = (id: string, text = 'hello') => freezeSystemChatText(id, 'human-' + id, text, new Date(now).toISOString())

beforeEach(() => {
  dir = mkdtempSync(join(realpathSync(tmpdir()), 'cq-chat-source-'))
  store = new SystemChatIntake(dir, instance, limits)
})
afterEach(() => { store.close(); rmSync(dir, { recursive: true, force: true }) })

describe('original protected Admin text', () => {
  it('keeps a prepared original distinct from one with verified history and index across reopen', () => {
    const first = store.prepare(source('r1'), grant, now)
    expect(first.phase).toBe('prepared')
    expect(store.waiting(now)).toEqual([])
    store.close(); store = new SystemChatIntake(dir, instance, limits)
    expect(store.get('r1')?.original).toEqual(source('r1'))
    expect(store.present(first)).toBe(true)
    expect(store.publish(store.get('r1')!)).toBe(true)
    expect(store.waiting(now)).toEqual(['r1'])
    expect(store.prepare(source('r1'), grant, now).phase).toBe('waiting')
    expect(() => store.prepare(source('r1', 'changed'), grant, now)).toThrow(/不同内容/)
    expect(store.cancel('r1', now)).toBe('cancelled')
    store.close(); store = new SystemChatIntake(dir, instance, limits)
    expect(store.cancel('r1', now)).toBe('cancelled')
    expect(store.waiting(now)).toEqual([])
  })

  it('preserves an unresolved original and authenticates the full binding before state changes', () => {
    const first = store.prepare(source('r1'), grant, now)
    store.present(first); store.publish(store.get('r1')!)
    expect(store.begin(store.get('r1')!, now)).toBe(true)
    expect(store.cancel('r1', now)).toBe('attempted')
    expect(store.begin(store.get('r1')!, now)).toBe(false)
    expect(store.waiting(now + 10 * limits.lifetimeMs)).toEqual([])
    store.close(); store = new SystemChatIntake(dir, instance, limits)
    expect(store.get('r1')?.phase).toBe('attempted')
    expect(() => new SystemChatIntake(dir, 'another-instance', limits)).toThrow()
    const disk = readFileSync(join(dir, 'system-chat-intake', 'ordinary.sqlite'))
    expect(disk.includes(Buffer.from('Bearer'))).toBe(false)
  })

  it('retains accepted originals at capacity and refuses replaced storage', () => {
    for (const id of ['r1', 'r2', 'r3']) {
      store.present(store.prepare(source(id), grant, now)); store.publish(store.get(id)!)
    }
    expect(() => store.prepare(source('r4'), grant, now)).toThrow(/已满/)
    expect(() => store.prepare(source('long', 'a'.repeat(4200)), grant, now)).toThrow(/过大/)
    expect(store.waiting(now)).toEqual(['r1', 'r2', 'r3'])
    renameSync(join(dir, 'system-chat-intake'), join(dir, 'replaced'))
    mkdirSync(join(dir, 'system-chat-intake'), { mode: 0o700 })
    expect(() => store.get('r1')).toThrow()
  })

  it('captures only the verified human login facts, excludes bearer and rejects stale or other roles', () => {
    const claims = { sub: 'admin', e: 3, exp: grant.exp, desktop: { session_id: 's', instance_id: instance, generation: 'g' }, token: 'private-example' }
    expect(systemChatLogin(instance, claims, now)).toEqual({ ...grant, desktop: claims.desktop })
    expect(systemChatLogin(instance, { ...claims, sub: 'internal' }, now)).toBeUndefined()
    expect(systemChatLogin(instance, { ...claims, desktop: { ...claims.desktop, instance_id: 'foreign' } }, now)).toBeUndefined()
    expect(systemChatLogin(instance, { ...claims, e: undefined }, now)).toBeUndefined()
    expect(systemChatLogin(instance, claims, grant.exp * 1000)).toBeUndefined()
  })
})
