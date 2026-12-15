import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import Database from 'better-sqlite3'
import { chmodSync, existsSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Schedule } from './types.js'
import { SystemScheduleIntake } from './system-schedule-intake.js'

const due = '2026-12-15T10:05:00.000Z'
const limits = { records: 128, bytes: 1024 * 1024, lifetimeMs: 60_000 }
const now = Date.parse(due)
function once(id: string): Schedule {
  return {
    id, name: '对账', enabled: true, trigger: { type: 'once', execute_at: due },
    creator_friend_id: 'friend', task_template: { title: '核对 {{date}}', priority: 'normal', tags: [] },
    target_session: { channel_id: 'chat', session_id: id, type: 'private' },
    execution_count: 2, created_at: due, updated_at: due,
  }
}

describe.skipIf(!process.getuid)('per-instance ordinary timer intake before Agent handoff', () => {
  let root: string
  let intake: SystemScheduleIntake
  beforeEach(() => {
    root = mkdtempSync(join(realpathSync(tmpdir()), 'schedule-intake-'))
    intake = new SystemScheduleIntake(root, limits)
  })
  afterEach(() => {
    intake.close()
    rmSync(root, { recursive: true, force: true })
  })
  function reopen() {
    intake.close()
    intake = new SystemScheduleIntake(root, limits)
  }

  function ignoreWrite(operation: 'INSERT' | 'UPDATE') {
    const db = new Database(join(root, 'system-intake', 'ordinary.sqlite'), { fileMustExist: true })
    try {
      db.exec(`CREATE TRIGGER ignore_write BEFORE ${operation} ON intake BEGIN SELECT RAISE(IGNORE); END`)
    } finally { db.close() }
  }

  it('never acknowledges an intake when the original insert made no change', () => {
    ignoreWrite('INSERT')
    expect(() => intake.admit(once('a'), due, now)).toThrow()
    reopen()
    expect(intake.waiting(now)).toEqual([])
  })

  it('never permits a send or reports expiry without a durable transition', () => {
    const a = intake.admit(once('a'), due, now)
    ignoreWrite('UPDATE')
    expect(() => intake.begin(a.trigger_id, a.applied, now)).toThrow()
    expect(() => intake.restore(new Map(), now + limits.lifetimeMs)).toThrow()
    reopen()
    expect(intake.waiting(now)).toEqual([a])
  })

  it('retains the exact original target and trigger after losing the receipt for 40 admitted jobs', () => {
    const calls: string[] = []
    for (let i = 0; i < 40; i++) {
      const plan = once(String(i))
      const receipt = intake.admit(plan, due, now)
      expect(receipt.applied).toMatchObject({ enabled: false, execution_count: 3, last_triggered_at: due })
      const job = intake.begin(receipt.trigger_id, receipt.applied, now)
      expect(job?.schedule.target_session).toEqual(plan.target_session)
      expect(job?.schedule.creator_friend_id).toBe('friend')
      calls.push(job!.trigger_id)
      // Simulate Agent acceptance with no reply and the old enabled schedules.json still on disk.
    }
    reopen()
    for (let i = 0; i < 40; i++) {
      const receipt = intake.admit(once(String(i)), due, now + 1)
      expect(receipt.trigger_id).toBe(calls[i])
      expect(receipt.phase).toBe('attempted')
      expect(receipt.applied.execution_count).toBe(3)
      expect(intake.begin(receipt.trigger_id, receipt.applied, now + 1)).toBeUndefined()
    }
    expect(intake.waiting(now + 1)).toEqual([])
  })

  it('can recover before the attempt and never repeats after the attempt, including before the send', () => {
    const plan = once('a')
    const original = intake.admit(plan, due, now)
    plan.task_template!.title = 'edited'
    reopen()
    expect(intake.waiting(now + 2)).toEqual([original])
    expect(original.schedule.task_template?.title).toBe('核对 {{date}}')
    expect(intake.begin(original.trigger_id, original.applied, now + 2)?.trigger_id).toBe(original.trigger_id)
    reopen()
    expect(intake.waiting(now + 3)).toEqual([])
    expect(intake.begin(original.trigger_id, original.applied, now + 3)).toBeUndefined()
    intake.confirm(original.trigger_id)
    reopen()
    expect(intake.admit(once('a'), due, now + 5).phase).toBe('accepted')
  })

  it('keeps the original rendered instruction, creator and target unchanged through restart and a later tick', () => {
    const plan = once('a')
    plan.task_template!.description = '{{datetime}} {{schedule_name}}'
    plan.task_template!.input = { steps: [{ at: '{{time}}' }], tags: ['{{date}}'] }
    const receipt = intake.admit(plan, due, now)
    const frozen = {
      title: '核对 2026-12-15', description: due + ' 对账', priority: 'normal', tags: [],
      input: { steps: [{ at: new Date(now).toTimeString().slice(0, 8) }], tags: ['2026-12-15'] },
    }
    expect(receipt.instruction).toEqual(frozen)
    plan.task_template!.input!.steps = []
    reopen()
    const original = intake.begin(receipt.trigger_id, receipt.applied, now + 10_000)
    expect(original?.instruction).toEqual(frozen)
    expect(original?.schedule.target_session).toEqual(plan.target_session)
    expect(original?.schedule.creator_friend_id).toBe('friend')
  })

  it('refuses to claim an occurrence if its stored instruction is missing', () => {
    const a = intake.admit(once('a'), due, now)
    const db = new Database(join(root, 'system-intake', 'ordinary.sqlite'), { fileMustExist: true })
    try {
      db.prepare("UPDATE intake SET body=json_remove(body, '$.instruction') WHERE trigger_id=?").run(a.trigger_id)
    } finally { db.close() }
    expect(() => intake.begin(a.trigger_id, a.applied, now)).toThrow()
  })

  it('rejects a changed source or manual edit, never transferring a prior item to another target', () => {
    const plan = once('a')
    const a = intake.admit(plan, due, now)
    for (const edit of [{ creator_friend_id: 'other' }, { target_session: once('b').target_session },
      { name: 'changed' }, { is_builtin: true }]) {
      expect(() => intake.admit({ ...plan, ...edit }, due, now)).toThrow()
      expect(intake.begin(a.trigger_id, { ...a.applied, ...edit }, now)).toBeUndefined()
    }
    expect(intake.begin(a.trigger_id, { ...a.applied, updated_at: new Date(now + 5).toISOString() }, now + 5)).toBeUndefined()
    expect(intake.begin(a.trigger_id, undefined, now)).toBeUndefined()
    expect(() => intake.confirm(a.trigger_id)).toThrow()
    expect(intake.waiting(now)).toEqual([a])
  })

  it('does not use another installation even with identical schedule and due time', () => {
    const other = new SystemScheduleIntake(mkdtempSync(join(root, 'sibling-')), limits)
    try {
      const a = intake.admit(once('a'), due, now)
      const b = other.admit(once('a'), due, now)
      expect(b.trigger_id).not.toBe(a.trigger_id)
      expect(other.begin(a.trigger_id, b.applied, now)).toBeUndefined()
      expect(other.waiting(now)).toEqual([b])
    } finally { other.close() }
  })

  it('requires a complete target and the private creator while preserving group semantics', () => {
    const plan = once('a')
    expect(() => intake.admit({ ...plan, target_session: undefined }, due, now)).toThrow()
    expect(() => intake.admit({ ...plan, creator_friend_id: undefined }, due, now)).toThrow()
    expect(() => intake.admit({ ...plan, target_session: { ...plan.target_session!, session_id: '' } }, due, now)).toThrow()
    const group: Schedule = {
      ...plan, creator_friend_id: undefined, target_session: { ...plan.target_session!, type: 'group' },
    }
    expect(intake.admit(group, due, now).schedule.creator_friend_id).toBeUndefined()
  })

  it('never revives explicitly cancelled work on re-enable, later admission or restart', () => {
    const plan: Schedule = { ...once('a'), trigger: { type: 'interval', seconds: 10 } }
    const later = new Date(now + 10000).toISOString()
    const first = intake.admit(plan, due, now, later)
    const other = intake.admit(once('b'), due, now)
    expect(intake.cancelWaiting(plan.id)).toBe(1)
    expect(intake.cancelWaiting(plan.id)).toBe(0)
    reopen()
    const next = intake.admit(first.applied, later, now + 10000)
    expect(intake.begin(first.trigger_id, next.applied, now + 10000)).toBeUndefined()
    expect(intake.admit(plan, due, now + 10000).phase).toBe('cancelled')
    expect(intake.waiting(now + 10000)).toEqual([other, next])
    expect(intake.begin(next.trigger_id, next.applied, now + 10000)).toBeDefined()
    expect(intake.cancelWaiting(plan.id)).toBe(0)
    expect(intake.restore(new Map(), now + 10000).attempted).toEqual([next.trigger_id])
  })

  it('distinguishes explicit cancellation from once auto-disable and refuses a skipped cancellation', () => {
    const a = intake.admit(once('a'), due, now)
    const b = intake.admit(once('b'), due, now)
    expect(a.applied.enabled).toBe(false)
    expect(intake.cancelWaiting('a')).toBe(1)
    reopen()
    expect(intake.begin(a.trigger_id, a.applied, now)).toBeUndefined()
    expect(intake.begin(b.trigger_id, b.applied, now)).toBeDefined()
    const c = intake.admit(once('c'), due, now)
    ignoreWrite('UPDATE')
    expect(() => intake.cancelWaiting('c')).toThrow()
    expect(intake.waiting(now)).toEqual([c])
  })

  it('does not reclassify scripts, maintenance or a different once occurrence as ordinary', () => {
    const plan = once('a')
    for (const override of [
      { is_builtin: true }, { enabled: false }, { task_template: undefined },
      { task_template: { ...plan.task_template!, type: 'memory_curate' } },
      { script: {} as NonNullable<Schedule['script']> },
    ]) expect(() => intake.admit({ ...plan, ...override }, due, now)).toThrow()
    expect(() => intake.admit(plan, new Date(now + 1).toISOString(), now + 1)).toThrow()
    expect(intake.waiting(now)).toEqual([])
  })

  it('refuses a full store, expiry or oversize without silently removing existing receipts', () => {
    intake.close()
    const small = { ...limits, records: 1, bytes: 2048 }
    intake = new SystemScheduleIntake(root, small)
    expect(() => intake.admit({ ...once('a'), name: '甲'.repeat(1000) }, due, now)).toThrow()
    const a = intake.admit(once('a'), due, now)
    expect(() => intake.admit(once('b'), due, now)).toThrow()
    expect(intake.admit(once('a'), due, now)).toEqual(a)
    expect(intake.begin(a.trigger_id, a.applied, now + limits.lifetimeMs)).toBeUndefined()
    expect(intake.waiting(now + limits.lifetimeMs)).toEqual([])
    expect(intake.admit(once('a'), due, now + limits.lifetimeMs).trigger_id).toBe(a.trigger_id)
  })

  it('restores the count once before timers are armed, even when the attempt outcome is unknown', () => {
    const plan = once('a')
    const a = intake.admit(plan, due, now)
    expect(intake.begin(a.trigger_id, a.applied, now)?.phase).toBe('attempted')
    reopen()
    const schedules = new Map([[plan.id, plan]])
    const review = intake.restore(schedules, now + 1)
    expect(review).toEqual({ attempted: [a.trigger_id], expired: [] })
    expect(schedules.get('a')).toEqual(a.applied)
    expect(intake.restore(schedules, now + 1)).toEqual(review)
    expect(schedules.get('a')?.execution_count).toBe(3)
    schedules.set('a', { ...plan, name: 'edited' })
    intake.restore(schedules, now + 1)
    expect(schedules.get('a')?.name).toBe('edited')
    schedules.delete('a')
    intake.restore(schedules, now + 1)
    expect(schedules.size).toBe(0)
  })

  it('expires without a replay on a backward clock, and never silently forgets an attempt', () => {
    const a = intake.admit(once('a'), due, now)
    const b = intake.admit(once('b'), due, now)
    intake.begin(b.trigger_id, b.applied, now)
    const review = { expired: [a.trigger_id], attempted: [b.trigger_id] }
    expect(intake.restore(new Map(), now + limits.lifetimeMs)).toEqual(review)
    reopen()
    expect(intake.restore(new Map(), now + 5)).toEqual(review)
    expect(intake.waiting(now + 5)).toEqual([])
    expect(intake.begin(a.trigger_id, a.applied, now + 5)).toBeUndefined()
  })

  it('restores two interval receipts in order, without counting a duplicate or losing the older item', () => {
    const plan: Schedule = { ...once('a'), trigger: { type: 'interval', seconds: 10 } }
    const later = new Date(now + 10000).toISOString()
    const a = intake.admit(plan, due, now, later)
    const b = intake.admit(a.applied, later, now + 10000, new Date(now + 20000).toISOString())
    expect(intake.admit(plan, due, now + 10000)).toEqual(a)
    reopen()
    const all = new Map([[plan.id, plan]])
    intake.restore(all, now + 10000)
    expect(all.get('a')).toMatchObject({ execution_count: 4, enabled: true })
    expect(intake.waiting(now + 10000)).toEqual([a, b])
    expect(intake.begin(a.trigger_id, all.get('a'), now + 10000)?.trigger_id).toBe(a.trigger_id)
    expect(intake.begin(a.trigger_id, all.get('a'), now + 10000)).toBeUndefined()
  })

  it('uses a single committed winner across two handles, and rolls back a byte-budget violation', () => {
    intake.close()
    const bounded = { ...limits, bytes: 1700 }
    intake = new SystemScheduleIntake(root, bounded)
    const other = new SystemScheduleIntake(root, bounded)
    try {
      const schedule = { ...once('a'), description: 'a'.repeat(500) }
      const a = intake.admit(schedule, due, now)
      expect(other.admit(schedule, due, now)).toEqual(a)
      expect(() => other.admit({ ...schedule, id: 'b' }, due, now)).toThrow()
      expect(intake.waiting(now)).toEqual([a])
      expect(other.begin(a.trigger_id, a.applied, now)).toBeDefined()
      expect(intake.begin(a.trigger_id, a.applied, now)).toBeUndefined()
    } finally { other.close() }
  })

  it('retires only old acknowledged entries after their original schedule projection is durable', () => {
    const a = intake.admit(once('a'), due, now)
    const b = intake.admit(once('b'), due, now)
    intake.begin(a.trigger_id, a.applied, now)
    intake.begin(b.trigger_id, b.applied, now)
    intake.confirm(a.trigger_id)
    const later = now + limits.lifetimeMs
    const persisted = new Map([['a', a.applied], ['b', b.applied]])
    expect(intake.retireConfirmed(persisted, now)).toBe(0)
    expect(intake.retireConfirmed(new Map([['a', a.schedule]]), later)).toBe(0)
    expect(intake.retireConfirmed(persisted, later)).toBe(1)
    reopen()
    expect(() => intake.admit(once('a'), due, later)).toThrow()
    expect(intake.restore(persisted, later)).toEqual({ expired: [], attempted: [b.trigger_id] })
    expect(intake.waiting(later)).toEqual([])
  })

  it('reads back the saved file and retires only confirmed original records beyond retention', () => {
    const file = join(root, 'schedules.json'), bad = join(root, 'linked.json')
    const a = intake.admit(once('a'), due, now), b = intake.admit(once('b'), due, now)
    intake.begin(a.trigger_id, a.applied, now)
    intake.begin(b.trigger_id, b.applied, now)
    intake.confirm(a.trigger_id)
    writeFileSync(file, JSON.stringify([a.schedule, b.applied], null, 2))
    symlinkSync(file, bad)
    const later = now + limits.lifetimeMs
    expect(() => intake.retireAfterSave(bad, later, [a.schedule, b.applied])).toThrow()
    reopen()
    expect(() => intake.retireAfterSave(file, later, [a.applied, b.applied])).toThrow()
    reopen()
    expect(intake.retireAfterSave(file, later, [a.schedule, b.applied])).toBe(0)
    writeFileSync(file, JSON.stringify([a.applied, b.applied], null, 2))
    expect(intake.retireAfterSave(file, later + 1, [a.applied, b.applied])).toBeUndefined()
    expect(intake.retireAfterSave(file, later + limits.lifetimeMs, [a.applied, b.applied])).toBe(1)
    reopen()
    expect(intake.restore(new Map(), later).attempted).toEqual([b.trigger_id])
  })

  it('reclaims confirmed interval ticks after a verified disable without accepting a stale projection', () => {
    const plan: Schedule = { ...once('a'), trigger: { type: 'interval', seconds: 1 } }
    const first = intake.admit(plan, due, now)
    const second = intake.admit(first.applied, new Date(now + 1000).toISOString(), now + 1000)
    for (const item of [first, second]) {
      intake.begin(item.trigger_id, second.applied, now + 1000)
      intake.confirm(item.trigger_id)
    }
    const later = now + limits.lifetimeMs + 1000
    const disabled = { ...second.applied, enabled: false, updated_at: new Date(later).toISOString() }
    const file = join(root, 'schedules.json')
    for (const [snapshot, expected] of [[{ ...disabled, execution_count: plan.execution_count }, 0], [disabled, 2]] as const) {
      reopen()
      writeFileSync(file, JSON.stringify([snapshot], null, 2))
      expect(intake.retireAfterSave(file, later, [snapshot])).toBe(expected)
    }
  })

  it('retires a confirmed occurrence after a plan edit only with its original identity and durable counts', () => {
    const a = intake.admit(once('a'), due, now)
    intake.begin(a.trigger_id, a.applied, now)
    intake.confirm(a.trigger_id)
    const later = now + limits.lifetimeMs
    const edited: Schedule = { ...a.applied, name: '更名', description: '更正说明',
      trigger: { type: 'interval', seconds: 60 }, updated_at: new Date(later).toISOString(),
      task_template: { ...a.schedule.task_template!, title: '另一项指令' } }
    const file = join(root, 'schedules.json')
    const retire = (plan: Schedule) => {
      reopen()
      writeFileSync(file, JSON.stringify([plan], null, 2))
      return intake.retireAfterSave(file, later, [plan])
    }
    for (const change of [{ creator_friend_id: 'other' }, { target_session: once('b').target_session },
      { is_builtin: true }, { created_at: edited.updated_at }, { execution_count: a.schedule.execution_count },
      { last_triggered_at: new Date(now - 1).toISOString() }]) {
      expect(retire({ ...edited, ...change })).toBe(0)
    }
    expect(retire(edited)).toBe(1)
    expect(retire(edited)).toBe(0)
  })

  it('keeps an edited waiting or unconfirmed original out of the acknowledgement cleanup', () => {
    const waiting = intake.admit(once('waiting'), due, now)
    const unknown = intake.admit(once('unknown'), due, now)
    intake.begin(unknown.trigger_id, unknown.applied, now)
    const later = now + limits.lifetimeMs
    const plans = new Map([waiting, unknown].map(item => [item.schedule.id, { ...item.applied, name: '更名' }]))
    expect(intake.begin(waiting.trigger_id, plans.get('waiting'), now)).toBeUndefined()
    expect(intake.retireConfirmed(plans, later)).toBe(0)
    reopen()
    expect(intake.restore(plans, later)).toEqual({ expired: [waiting.trigger_id], attempted: [unknown.trigger_id] })
  })

  it('reclaims a deleted acknowledged plan only after expiry and a verified save, keeping unknown attempts', () => {
    const file = join(root, 'schedules.json')
    const a = intake.admit(once('deleted'), due, now)
    const b = intake.admit(once('unknown'), due, now)
    intake.admit(once('expired'), due, now)
    intake.begin(a.trigger_id, a.applied, now)
    intake.confirm(a.trigger_id)
    intake.begin(b.trigger_id, b.applied, now)
    reopen()
    const later = now + limits.lifetimeMs
    writeFileSync(file, JSON.stringify([a.applied], null, 2))
    expect(() => intake.retireAfterSave(file, later, [])).toThrow()
    reopen()
    writeFileSync(file, '[]')
    expect(intake.retireAfterSave(file, later - 1, [])).toBe(0)
    reopen()
    expect(intake.retireAfterSave(file, later, [])).toBe(2)
    reopen()
    expect(intake.restore(new Map(), later).attempted).toEqual([b.trigger_id])
    expect(() => intake.admit(once('deleted'), due, later)).toThrow()
  })

  it('recovers a full store after cancellation and expiry, with larger unrelated plans and one unknown attempt', () => {
    intake.close()
    intake = new SystemScheduleIntake(root, { ...limits, records: 3, bytes: 4096 })
    const a = intake.admit(once('a'), due, now)
    const b = intake.admit(once('b'), due, now)
    const c = intake.admit(once('c'), due, now)
    intake.cancelWaiting('a')
    intake.begin(c.trigger_id, c.applied, now)
    expect(() => intake.admit(once('d'), due, now)).toThrow()
    const file = join(root, 'schedules.json')
    const unrelated = { ...once('extra'), enabled: false, name: '字'.repeat(27000) }
    const plans = [{ ...a.applied, updated_at: new Date(now + 10).toISOString() }, b.applied, c.applied, unrelated]
    writeFileSync(file, JSON.stringify(plans, null, 2))
    const later = now + limits.lifetimeMs
    expect(intake.retireAfterSave(file, later, plans)).toBe(2)
    expect(intake.restore(new Map(), later)).toEqual({ attempted: [c.trigger_id], expired: [] })
    expect(() => intake.admit(once('a'), due, later)).toThrow()
    expect(() => intake.admit(once('b'), due, later)).toThrow()
    const next = new Date(later).toISOString()
    for (const id of ['d', 'e']) intake.admit({ ...once(id), trigger: { type: 'once', execute_at: next } }, next, later)
    expect(intake.waiting(later)).toHaveLength(2)
  })

  it('checks the original private directory before creating or claiming anything', () => {
    const link = join(root, 'linked')
    const sibling = mkdtempSync(join(root, 'sibling-'))
    symlinkSync(sibling, link, 'dir')
    expect(() => new SystemScheduleIntake(link, limits)).toThrow()
    expect(existsSync(join(sibling, 'system-intake'))).toBe(false)
    const a = intake.admit(once('a'), due, now)
    renameSync(join(root, 'system-intake'), join(root, 'original'))
    expect(() => intake.begin(a.trigger_id, a.applied, now)).toThrow()
    renameSync(join(root, 'original'), join(root, 'system-intake'))
    reopen()
    expect(intake.waiting(now)).toEqual([a])
  })

  it('does not follow a replaced or shared store', () => {
    intake.close()
    const bad = mkdtempSync(join(root, 'bad-'))
    symlinkSync(root, join(bad, 'system-intake'), 'dir')
    expect(() => new SystemScheduleIntake(bad, limits)).toThrow()
    chmodSync(join(root, 'system-intake'), 0o755)
    expect(() => new SystemScheduleIntake(root, limits)).toThrow()
  })
})
