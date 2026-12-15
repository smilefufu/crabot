import Database from 'better-sqlite3'
import { randomUUID } from 'node:crypto'
import { closeSync, fsyncSync, lstatSync, mkdirSync, openSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { renderScheduleInstruction } from './schedule-instruction.js'
import type { Schedule } from './types.js'

interface Limits { records: number; bytes: number; lifetimeMs: number }
interface Occurrence {
  schedule: Schedule
  instruction: NonNullable<ReturnType<typeof renderScheduleInstruction>>
  scheduled_for: string
  trigger_id: string
  admitted_at: number
  next_trigger_at?: string
}
type Phase = 'waiting' | 'attempted' | 'accepted' | 'expired' | 'cancelled'
interface Row { id: string; due: string; trigger_id: string; body: string; phase: Phase }

function ordinary(schedule: Schedule): boolean {
  const target = schedule.target_session
  return !!schedule.id && schedule.enabled === true && !schedule.is_builtin && !schedule.script
    && !!target?.channel_id && !!target.session_id
    && (target.type === 'group' || (target.type === 'private' && !!schedule.creator_friend_id))
    && !!schedule.task_template && schedule.task_template.type !== 'memory_curate'
    && Number.isSafeInteger(schedule.execution_count + 1) && schedule.execution_count >= 0
}

function receipt(row: Row) {
  const original: Occurrence = JSON.parse(row.body)
  const { schedule, instruction, scheduled_for, trigger_id, admitted_at, next_trigger_at } = original
  if (schedule.id !== row.id || scheduled_for !== row.due || trigger_id !== row.trigger_id || !ordinary(schedule)
    || typeof instruction?.title !== 'string' || typeof instruction.description !== 'string'
    || instruction.priority !== schedule.task_template!.priority || !isDeepStrictEqual(instruction.tags, schedule.task_template!.tags)
    || !Number.isSafeInteger(admitted_at) || !['waiting', 'attempted', 'accepted', 'expired', 'cancelled'].includes(row.phase)) {
    throw new Error('定时受理记录无法核对，请保留原件。')
  }
  const time = new Date(admitted_at).toISOString()
  const applied: Schedule = {
    ...schedule, execution_count: schedule.execution_count + 1, enabled: schedule.trigger.type !== 'once',
    last_triggered_at: time, next_trigger_at, updated_at: time,
  }
  return { ...original, applied, phase: row.phase }
}

function samePlan(a: Schedule, b: Schedule): boolean {
  const definition = ({ execution_count, last_triggered_at, next_trigger_at, updated_at, enabled, ...rest }: Schedule) => rest
  return isDeepStrictEqual(definition(a), definition(b))
}

function storedPlan(schedule: Schedule): Schedule {
  return JSON.parse(JSON.stringify(schedule))
}

function reflects(current: Schedule, applied: Schedule) {
  const observed = storedPlan(current)
  return isDeepStrictEqual(observed, storedPlan(applied))
    || (applied.enabled && current.enabled && current.execution_count > applied.execution_count
      && samePlan(applied, observed))
}

function syncDirectory(path: string) {
  const fd = openSync(path, 'r')
  try { fsyncSync(fd) } finally { closeSync(fd) }
}

/** Owned only by this Admin. The original schedule projection can lag this commit after a crash. */
export class SystemScheduleIntake {
  private readonly db: Database.Database
  private readonly assertOriginal: () => void

  constructor(adminDir: string, private readonly limits: Limits) {
    if (![limits.bytes, limits.records, limits.lifetimeMs].every(n => Number.isSafeInteger(n) && n > 0)) {
      throw new Error('定时受理容量无效。')
    }
    const dir = join(adminDir, 'system-intake')
    const file = join(dir, 'ordinary.sqlite')
    if (realpathSync(adminDir) !== adminDir || lstatSync(adminDir).uid !== process.getuid?.()) {
      throw new Error('请核实本人后台的原数据目录。')
    }
    const fresh = !lstatSync(dir, { throwIfNoEntry: false })
    if (fresh) mkdirSync(dir, { mode: 0o700 })
    const owner = lstatSync(dir)
    if (realpathSync(dir) !== dir || !owner.isDirectory() || owner.uid !== process.getuid?.() || (owner.mode & 0o7777) !== 0o700) {
      throw new Error('请核实本人定时受理目录的归属和权限。')
    }
    if (fresh) closeSync(openSync(file, 'wx', 0o600))
    const source = lstatSync(file)
    this.assertOriginal = () => {
      const folder = lstatSync(dir), current = lstatSync(file)
      if (realpathSync(dir) !== dir || folder.dev !== owner.dev || folder.ino !== owner.ino || folder.uid !== owner.uid
        || folder.mode !== owner.mode || !current.isFile() || current.dev !== source.dev || current.ino !== source.ino
        || current.uid !== owner.uid || current.nlink !== 1 || (current.mode & 0o7777) !== 0o600) {
        throw new Error('请核实本人定时受理文件的归属和权限。')
      }
    }
    this.assertOriginal()
    this.db = new Database(file, { fileMustExist: true, timeout: 0 })
    try {
      this.db.pragma('synchronous = EXTRA')
      if (fresh) {
        this.db.exec(`CREATE TABLE intake (
          id TEXT NOT NULL, due TEXT NOT NULL, trigger_id TEXT NOT NULL UNIQUE, body TEXT NOT NULL,
          phase TEXT NOT NULL CHECK(phase IN ('waiting','attempted','accepted','expired','cancelled')), PRIMARY KEY(id,due)
        ) STRICT`)
      }
      syncDirectory(dir)
      syncDirectory(adminDir)
      this.assertOriginal()
      this.checkSize()
    } catch (error) {
      this.db.close()
      throw error
    }
  }

  private checkSize() {
    const size = this.db.prepare('SELECT count(*) AS n, total(length(CAST(body AS BLOB))) AS bytes FROM intake')
      .get() as { n: number; bytes: number }
    if (size.n > this.limits.records || size.bytes > this.limits.bytes) throw new Error('定时受理记录已满，请核对待处理事项。')
  }

  admit(plan: Schedule, due: string, now: number, next?: string) {
    this.assertOriginal()
    const schedule = storedPlan(plan)
    if (!ordinary(schedule) || !Number.isSafeInteger(now) || new Date(due).toISOString() !== due || Date.parse(due) > now
      || (schedule.trigger.type === 'once' && Date.parse(schedule.trigger.execute_at) !== Date.parse(due))) {
      throw new Error('无法核对原定时指令或到期时间。')
    }
    return this.db.transaction(() => {
      const prior = this.db.prepare('SELECT * FROM intake WHERE id=? AND due=?').get(schedule.id, due) as Row | undefined
      if (prior) {
        const item = receipt(prior)
        if (!samePlan(item.schedule, schedule)) throw new Error('同次到期的计划内容不一致，已保留原件。')
        return item
      }
      if (now - Date.parse(due) >= this.limits.lifetimeMs) throw new Error('本次定时指令已过期，未重新受理。')
      const trigger_id = randomUUID()
      const instruction = renderScheduleInstruction(schedule, new Date(now))
      const body = JSON.stringify({ schedule, instruction, scheduled_for: due, trigger_id, admitted_at: now, next_trigger_at: next })
      if (Buffer.byteLength(body) > this.limits.bytes) throw new Error('本次定时指令超过受理容量。')
      const row: Row = { id: schedule.id, due, trigger_id, body, phase: 'waiting' }
      const added = this.db.prepare('INSERT INTO intake VALUES (@id,@due,@trigger_id,@body,@phase)').run(row)
      if (added.changes !== 1) throw new Error('未保存定时受理记录。')
      this.checkSize()
      return receipt(row)
    }).immediate()
  }

  /** Run before arming the timers. A lagging projection is advanced only from the exact prior schedule.
   * An edit or deletion must never be undone during recovery. */
  restore(schedules: Map<string, Schedule>, now: number) {
    this.assertOriginal()
    const items = this.db.transaction(() => {
      this.checkSize()
      const rows = this.db.prepare('SELECT * FROM intake ORDER BY rowid').all() as Row[]
      return rows.map(row => this.observe(row, now))
    }).immediate()
    const review = { attempted: [] as string[], expired: [] as string[] }
    for (const item of items) {
      const current = schedules.get(item.schedule.id)
      if (current && isDeepStrictEqual(storedPlan(current), item.schedule)) {
        schedules.set(item.schedule.id, item.applied)
      }
      if (item.phase === 'attempted' || item.phase === 'expired') review[item.phase].push(item.trigger_id)
    }
    return review
  }

  private transition(id: string, phase: 'attempted' | 'expired' | 'accepted') {
    const prior = phase === 'accepted' ? 'attempted' : 'waiting'
    const changed = this.db.prepare('UPDATE intake SET phase=? WHERE trigger_id=? AND phase=?').run(phase, id, prior)
    if (changed.changes !== 1) throw new Error('无法核对原交接记录。')
  }

  private observe(row: Row, now: number) {
    const item = receipt(row)
    if (!Number.isSafeInteger(now) || now < item.admitted_at) throw new Error('无法核实本次定时受理时间。')
    if (item.phase === 'waiting' && now - item.admitted_at >= this.limits.lifetimeMs) {
      this.transition(row.trigger_id, 'expired')
      item.phase = 'expired'
    }
    return item
  }

  waiting(now: number) {
    this.assertOriginal()
    return this.db.transaction(() => {
      this.checkSize()
      const rows = this.db.prepare("SELECT * FROM intake WHERE phase='waiting' ORDER BY rowid").all() as Row[]
      return rows.map(row => this.observe(row, now)).filter(item => item.phase === 'waiting')
    }).immediate()
  }

  /** The caller must separately verify current authorization, capacity and the original owner.
   * Only the caller that commits this transition may attempt the original RPC. */
  begin(id: string, current: Schedule | undefined, now: number) {
    this.assertOriginal()
    if (!current) return
    return this.db.transaction(() => {
      const row = this.db.prepare("SELECT * FROM intake WHERE trigger_id=? AND phase='waiting'").get(id) as Row | undefined
      if (!row) return
      const item = this.observe(row, now)
      if (item.phase !== 'waiting') return
      if (!reflects(current, item.applied)) return
      this.transition(id, 'attempted')
      item.phase = 'attempted'
      return item
    }).immediate()
  }

  confirm(id: string) {
    this.assertOriginal()
    this.transition(id, 'accepted')
  }

  /** Explicit cancellation only. Auto-disabling a once schedule must leave its own occurrence eligible. */
  cancelWaiting(scheduleId: string) {
    this.assertOriginal()
    return this.db.transaction(() => {
      const changed = this.db.prepare("UPDATE intake SET phase='cancelled' WHERE id=? AND phase='waiting'").run(scheduleId)
      if (this.db.prepare("SELECT 1 FROM intake WHERE id=? AND phase='waiting'").get(scheduleId)) {
        throw new Error('无法核实原定时指令已取消。')
      }
      return changed.changes
    }).immediate()
  }

  /** Only after reading back the original durable schedule file. Never evict unknown attempts. */
  retireConfirmed(persisted: ReadonlyMap<string, Schedule>, now: number) {
    this.assertOriginal()
    if (!Number.isSafeInteger(now)) throw new Error('无法核实本次定时受理时间。')
    return this.db.transaction(() => {
      this.checkSize()
      const rows = this.db.prepare("SELECT * FROM intake WHERE phase='accepted'").all() as Row[]
      const remove = this.db.prepare("DELETE FROM intake WHERE trigger_id=? AND phase='accepted'")
      let retired = 0
      for (const row of rows) {
        const item = receipt(row), plan = persisted.get(row.id)
        if (plan && now - item.admitted_at >= this.limits.lifetimeMs && reflects(plan, item.applied)) {
          retired += remove.run(row.trigger_id).changes
        }
      }
      return retired
    }).immediate()
  }

  close() { this.db.close() }
}
