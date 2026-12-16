import Database from 'better-sqlite3'
import { randomUUID } from 'node:crypto'
import { closeSync, fsyncSync, lstatSync, mkdirSync, openSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { systemChannelAttachmentNames, verifySystemChannelMedia, type SystemChannelMediaProof } from './system-channel-attachments.js'
import { sha256CanonicalJson } from 'crabot-shared/dist/canonical-json.js'
import {
  isAcceptSystemChannelIntakeParams, isSystemChannelHandoffParams, isSystemChannelHandoffResult, systemChannelOriginalSha256,
  type AcceptSystemChannelIntakeParams, type SystemChannelAccount, type SystemChannelAuthorized,
  type SystemChannelIntakeResult, type SystemChannelOriginal, type SystemChannelOrigin,
  type SystemChannelReceiptRef, type SystemChannelHandoffParams
} from 'crabot-shared/dist/system-channel-intake.js'

export type SystemChannelDecision = { state: 'authorized'; authorized: SystemChannelAuthorized } | { state: 'ignored' } | { state: 'control' }
interface Hooks {
  requireCurrent(origin: SystemChannelOrigin, account: SystemChannelAccount, action: 'open' | 'submit'): Promise<void> | void
  classify(origin: SystemChannelOrigin, original: SystemChannelOriginal): Promise<SystemChannelDecision>
  onAuthorized?(origin: SystemChannelOrigin, authorized: SystemChannelAuthorized): void | Promise<void>
  handleControl(origin: SystemChannelOrigin, original: SystemChannelOriginal): Promise<boolean>
}
interface Limits {
  records: number
  bytes: number
  lifetimeMs: number
}
interface Binding {
  origin: SystemChannelOrigin
  account: SystemChannelAccount
}
interface Saved extends Binding {
  original: SystemChannelOriginal
  friend_id?: string
  permission?: 'normal' | 'master'
  permission_template_id?: string
  media?: SystemChannelMediaProof[]
}
type Phase = 'waiting' | 'attempted' | 'enqueued' | 'recorded' | 'terminal' | 'expired' | 'ignored' | 'handling' | 'handled' | 'conflict'
interface Row {
  source_key: string
  digest: string
  id: string
  phase: Phase
  body: string | null
  body_sha: string | null
  source_ms: number
  received_ms: number
  changed_ms: number
  attempt_id: string | null
  reason: string | null
}
type Receipt = Exclude<SystemChannelIntakeResult, { state: 'ready' }>
type Destination = { action: 'submit' } | { action: 'append'; turn_id: string }
export interface SystemChannelWork {
  id: string
  phase: 'waiting' | 'attempted' | 'enqueued'
  ref: SystemChannelReceiptRef
  expires: number
}
export interface SystemChannelAttempt {
  attempt_id: string
  params: Extract<SystemChannelHandoffParams, { action: 'submit' | 'append' }>
}

const receiptId = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

function sourceKey(origin: SystemChannelOrigin, account: SystemChannelAccount, original: SystemChannelOriginal) {
  return sha256CanonicalJson([origin.channel_id, origin.implementation_id, account, original.platform_tenant_id ?? null,
  original.platform_session_id, original.message.platform_message_id])
}
function sameMessage(original: SystemChannelOriginal, authorized: SystemChannelAuthorized): boolean {
  const { friend_id, ...sender } = authorized.message.sender
  return isDeepStrictEqual({ ...authorized.message, sender }, original.message)
}
function reference(saved: Saved, row: Row): SystemChannelReceiptRef {
  const { original, account, origin } = saved
  return {
    receipt_id: row.id, original_sha256: row.digest, channel_id: origin.channel_id, account,
    ...(original.platform_tenant_id ? { platform_tenant_id: original.platform_tenant_id } : {}),
    platform_session_id: original.platform_session_id, session_id: original.message.session.session_id,
    platform_message_id: original.message.platform_message_id,
    ...(original.message.features.thread_id ? { thread_id: original.message.features.thread_id } : {})
  }
}
function syncDirectory(dir: string) {
  const handle = openSync(dir, 'r')
  try { fsyncSync(handle) } finally { closeSync(handle) }
}

/** Only this user's fixed Admin owns the channel receipts and can authorize or retire an original. */
export class SystemChannelIntake {
  private readonly db: Database.Database
  private readonly checkSource: () => void
  private readonly bindings = new Map<string, Binding>()
  private readonly pending = new Map<string, { digest: string; result: Promise<Receipt> }>()
  private closed = false
  private nextSweep = 0
  constructor(private readonly adminDir: string, private readonly limits: Limits, private readonly hooks: Hooks) {
    if (![limits.records, limits.bytes, limits.lifetimeMs].every(n => Number.isSafeInteger(n) && n > 0)) throw new Error('渠道收件容量无效。')
    if (realpathSync(adminDir) !== adminDir || lstatSync(adminDir).uid !== process.getuid?.()) throw new Error('请核对本人后台目录。')
    const dir = join(adminDir, 'system-channel-intake'), file = join(dir, 'messages.sqlite')
    const fresh = !lstatSync(dir, { throwIfNoEntry: false })
    if (fresh) mkdirSync(dir, { mode: 0o700 })
    const folder = lstatSync(dir)
    if (!folder.isDirectory() || realpathSync(dir) !== dir || folder.uid !== process.getuid?.() || (folder.mode & 0o7777) !== 0o700) throw new Error('请核对本人渠道收件目录的归属与权限。')
    if (fresh) closeSync(openSync(file, 'wx', 0o600))
    const source = lstatSync(file)
    this.checkSource = () => {
      if (this.closed) throw new Error('本人后台已停止收件。')
      const f = lstatSync(file), d = lstatSync(dir)
      if (realpathSync(dir) !== dir || d.dev !== folder.dev || d.ino !== folder.ino || d.uid !== folder.uid || d.mode !== folder.mode
        || !f.isFile() || f.nlink !== 1 || f.dev !== source.dev || f.ino !== source.ino || f.uid !== folder.uid || (f.mode & 0o7777) !== 0o600) {
        throw new Error('本人渠道收件原始位置或权限已改变。')
      }
    }
    this.checkSource()
    this.db = new Database(file, { fileMustExist: true, timeout: 0 })
    try {
      if (this.db.pragma('journal_mode', { simple: true }) !== 'delete') throw new Error('无法核实原渠道收件日志。')
      this.db.pragma('synchronous = EXTRA')
      if (fresh) this.db.exec(`CREATE TABLE intake (
        source_key TEXT NOT NULL, digest TEXT NOT NULL, id TEXT NOT NULL UNIQUE, phase TEXT NOT NULL
        CHECK(phase IN ('waiting','attempted','enqueued','recorded','terminal','expired','ignored','handling','handled','conflict')),
        body TEXT, body_sha TEXT, source_ms INTEGER NOT NULL, received_ms INTEGER NOT NULL,
        changed_ms INTEGER NOT NULL, attempt_id TEXT, reason TEXT,
        PRIMARY KEY(source_key,digest)
      ) STRICT`)
      syncDirectory(dir)
      syncDirectory(adminDir)
      this.checkSource()
      this.checkSize()
      for (const row of this.db.prepare('SELECT * FROM intake').iterate() as Iterable<Row>) this.verify(row)
    } catch (error) {
      this.db.close()
      throw error
    }
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.bindings.clear()
    this.db.close()
  }
  revoke(origin: SystemChannelOrigin): void {
    if (isDeepStrictEqual(this.bindings.get(origin.channel_id)?.origin, origin)) this.bindings.delete(origin.channel_id)
  }
  retire(origin: SystemChannelOrigin, account: SystemChannelAccount): boolean {
    this.checkSource()
    if (!isDeepStrictEqual(this.bindings.get(origin.channel_id), { origin, account })) return false
    this.retireWaiting(origin.channel_id, saved => saved.origin.implementation_id === origin.implementation_id && isDeepStrictEqual(saved.account, account), 'channel_disabled')
    this.revoke(origin)
    return true
  }
  private checkSize(): void {
    // Reserve the attempt ID, timestamps, phase and bounded reason at admission so later transitions still fit.
    const { n, b } = this.db.prepare(`SELECT count(*) AS n,total(length(CAST(ifnull(body,'') AS BLOB))
      +length(source_key)+length(digest)+length(id)+ifnull(length(body_sha),0)+128) AS b FROM intake`).get() as { n: number; b: number }
    if (n > this.limits.records || b > this.limits.bytes) throw new Error('本人渠道收件已满。请核对待处理或待确认事项，再重试。')
  }
  private fresh(sourceMs: number, now = Date.now()): boolean { return now >= sourceMs && now - sourceMs < this.limits.lifetimeMs }
  private async bound(origin: SystemChannelOrigin, account: SystemChannelAccount): Promise<void> {
    await this.hooks.requireCurrent(origin, account, 'submit')
    this.checkSource()
    if (!isDeepStrictEqual(this.bindings.get(origin.channel_id), { origin, account })) throw new Error('渠道原账号或这次运行尚未开放收件。')
  }
  async accept(params: AcceptSystemChannelIntakeParams): Promise<SystemChannelIntakeResult> {
    if (!isAcceptSystemChannelIntakeParams(params)) throw new Error('无法核实渠道收件原件。')
    const { origin, intake } = params
    const { account } = intake
    if (intake.action === 'open') {
      await this.hooks.requireCurrent(origin, account, 'open')
      this.checkSource()
      this.checkSize()
      const prior = this.bindings.get(origin.channel_id)
      if (prior?.origin.runtime_id === origin.runtime_id && !isDeepStrictEqual(prior, { origin, account })) throw new Error('原运行已绑定其它平台账号。')
      if (!prior && this.bindings.size >= this.limits.records) throw new Error('本人渠道开放数已达上限。')
      this.retireWaiting(origin.channel_id, saved => saved.origin.implementation_id !== origin.implementation_id || !isDeepStrictEqual(saved.account, account), 'binding_changed')
      this.bindings.set(origin.channel_id, structuredClone({ origin, account }))
      return { state: 'ready' }
    }
    await this.bound(origin, account)
    const { original } = intake
    if (Buffer.byteLength(JSON.stringify(params)) > this.limits.bytes) throw new Error('该原件超过本人的收件容量。')
    const key = sourceKey(origin, account, original), digest = systemChannelOriginalSha256(account, original)
    const active = this.pending.get(key)
    if (active) {
      if (active.digest !== digest) throw new Error('同号原件正在核实，请按原件重试。')
      const result = await active.result
      await this.bound(origin, account)
      return result
    }
    if (this.pending.size >= this.limits.records) throw new Error('本人收件核验已满。')
    const result = this.admit({ origin, account, original }, key, digest)
    this.pending.set(key, { digest, result })
    try {
      const receipt = await result
      await this.bound(origin, account)
      return receipt
    } finally { this.pending.delete(key) }
  }

  private get(key: string, digest: string): Row | undefined {
    return this.db.prepare('SELECT * FROM intake WHERE source_key=? AND digest=?').get(key, digest) as Row | undefined
  }
  private verify(row: Row): Saved | undefined {
    if (!/^[0-9a-f]{64}$/.test(row.source_key) || !/^[0-9a-f]{64}$/.test(row.digest)
      || !receiptId.test(row.id) || !Number.isSafeInteger(row.received_ms) || !Number.isSafeInteger(row.source_ms)) throw new Error('请核实本人渠道收件记录。')
    if (!Number.isSafeInteger(row.changed_ms) || (row.phase === 'attempted'
      ? typeof row.attempt_id !== 'string' || !receiptId.test(row.attempt_id) : row.attempt_id !== null)) throw new Error('原消息的交接尝试无法核实。')
    const marker = ['ignored', 'conflict', 'handling', 'handled'].includes(row.phase)
    if (marker) {
      if (row.body !== null || row.body_sha !== null) throw new Error('不能核实原收件终结记录。')
      return
    }
    if (row.body === null || !['waiting', 'attempted', 'enqueued', 'recorded', 'terminal', 'expired'].includes(row.phase)) throw new Error('原件缺失。')
    if (Buffer.byteLength(row.body) > this.limits.bytes || sha256CanonicalJson(row.body) !== row.body_sha) throw new Error('原件保存内容无法核实。')
    const body = JSON.parse(row.body) as Saved
    if (!isAcceptSystemChannelIntakeParams({ origin: body.origin, intake: { action: 'submit', account: body.account, original: body.original } })
      || sourceKey(body.origin, body.account, body.original) !== row.source_key || systemChannelOriginalSha256(body.account, body.original) !== row.digest
      || Date.parse(body.original.message.platform_timestamp) !== row.source_ms) throw new Error('原件标识或原平台绑定与保存记录不符。')
    return body
  }
  private readReceipt(key: string, digest: string): Receipt {
    this.checkSource()
    const row = this.get(key, digest)
    if (!row) throw new Error('未能回读本人渠道收件记录。')
    this.verify(row)
    if (row.phase === 'handling') throw new Error('原控制命令已尝试，尚未核实结果。请核对原记录。')
    const state = row.phase === 'ignored' || row.phase === 'handled' || row.phase === 'conflict' ? row.phase : 'accepted'
    return { state, receipt_id: row.id, original_sha256: row.digest }
  }
  private save(row: Row): void {
    this.checkSource()
    this.db.transaction(() => {
      if (this.db.prepare(`INSERT INTO intake VALUES (@source_key,@digest,@id,@phase,@body,@body_sha,
        @source_ms,@received_ms,@changed_ms,@attempt_id,@reason)`).run(row).changes !== 1) {
        throw new Error('渠道原件尚未可靠保存。')
      }
      this.checkSize()
    }).immediate()
    const stored = this.get(row.source_key, row.digest)
    if (!isDeepStrictEqual(stored, row)) throw new Error('保存的渠道收件记录无法回读。')
    this.verify(row)
  }
  private async admit(saved: Saved, key: string, digest: string): Promise<Receipt> {
    const { origin, account, original } = saved
    this.checkSource()
    const now = Date.now()
    this.sweep(now)
    const prior = this.get(key, digest)
    if (prior) return this.readReceipt(key, digest)
    const sourceMs = Date.parse(original.message.platform_timestamp)
    if (!this.fresh(sourceMs, now)) throw new Error('原消息时间已过期或无法核实。请核对或重发。')
    const row: Row = {
      source_key: key, digest, id: randomUUID(), phase: 'conflict', body: null, body_sha: null,
      source_ms: sourceMs, received_ms: now, changed_ms: now, attempt_id: null, reason: null
    }
    if (original.kind === 'edit' || this.db.prepare("SELECT 1 FROM intake WHERE source_key=? AND phase!='conflict' LIMIT 1").get(key)) {
      this.save(row)
      return this.readReceipt(key, digest)
    }
    const decision = await this.hooks.classify(origin, structuredClone(original))
    await this.bound(origin, account)
    if (decision.state === 'authorized') {
      const authorized = decision.authorized
      if (!sameMessage(original, authorized)
        || !isSystemChannelHandoffParams({ action: 'submit', ref: reference(saved, row), authorized })) throw new Error('原发言人、会话或授权不符。')
      const media = await verifySystemChannelMedia(this.adminDir, origin, account, original, this.limits.bytes)
      await this.bound(origin, account)
      saved = {
        ...saved, friend_id: authorized.friend.id, permission: authorized.friend.permission,
        ...(authorized.friend.permission_template_id ? { permission_template_id: authorized.friend.permission_template_id } : {}),
        ...(media.length ? { media } : {})
      }
      row.phase = 'waiting'
    } else if (decision.state === 'control') row.phase = 'handling'
    else if (decision.state === 'ignored') row.phase = 'ignored'
    else throw new Error('未能核实本人后台的原鉴权结果。')
    if (!this.fresh(sourceMs)) throw new Error('原消息已过期或时钟无法核实。')
    if (row.phase === 'waiting') {
      row.body = JSON.stringify(saved)
      row.body_sha = sha256CanonicalJson(row.body)
    }
    this.save(row)
    if (row.phase === 'handling') {
      await this.bound(origin, account)
      if (!await this.hooks.handleControl(origin, original)) throw new Error('未核实原控制命令的终结记录。')
      await this.bound(origin, account)
      if (this.db.prepare("UPDATE intake SET phase='handled',body=NULL,body_sha=NULL,changed_ms=? WHERE id=? AND phase='handling'").run(Date.now(), row.id).changes !== 1) {
        throw new Error('控制命令已尝试，终结记录尚未确认。')
      }
    }
    const receipt = this.readReceipt(key, digest)
    if (decision.state === 'authorized' && this.hooks.onAuthorized) {
      await this.bound(origin, account)
      // Existing non-business observers do not own the receipt or its delivery.
      try { void Promise.resolve(this.hooks.onAuthorized(origin, decision.authorized)).catch(() => {}) }
      catch { /* A synchronous observer failure also leaves the original receipt intact. */ }
    }
    return receipt
  }

  private byId(id: string): Row | undefined {
    return this.db.prepare('SELECT * FROM intake WHERE id=?').get(id) as Row | undefined
  }
  private move(current: Row, phase: Phase, reason: string | null = null, attemptId: string | null = null): void {
    this.checkSource()
    const changes = this.db.prepare(`UPDATE intake SET phase=?,reason=?,attempt_id=?,changed_ms=?
      WHERE id=? AND phase=? AND attempt_id IS ?`).run(phase, reason, attemptId, Date.now(), current.id, current.phase, current.attempt_id)
    const after = this.byId(current.id)
    if (changes.changes !== 1 || !after || after.phase !== phase || after.reason !== reason || after.attempt_id !== attemptId
      || after.digest !== current.digest || after.source_key !== current.source_key || after.body_sha !== current.body_sha) {
      throw new Error('未核实原渠道交接状态。请核对原件。')
    }
    this.verify(after)
  }
  private retireWaiting(channelId: string, matches: (saved: Saved) => boolean, reason: 'binding_changed' | 'channel_disabled'): void {
    this.db.transaction(() => {
      const rows = this.db.prepare("SELECT * FROM intake WHERE phase='waiting' AND json_extract(body,'$.origin.channel_id')=?").iterate(channelId) as Iterable<Row>
      for (const row of Array.from(rows)) {
        const saved = this.verify(row)!
        if (matches(saved)) this.move(row, 'terminal', reason)
      }
    }).immediate()
  }
  private sweep(now: number): void {
    if (now < this.nextSweep) return
    const cutoff = now - this.limits.lifetimeMs
    this.db.transaction(() => {
      this.db.prepare(`DELETE FROM intake WHERE phase IN ('recorded','terminal','ignored','handled','conflict','expired')
        AND changed_ms<=? AND source_ms<=?`).run(cutoff, cutoff)
      this.db.prepare("UPDATE intake SET phase='expired',reason='original_expired',changed_ms=? WHERE phase='waiting' AND source_ms<=?").run(now, cutoff)
    }).immediate()
    this.nextSweep = now + Math.min(60_000, this.limits.lifetimeMs)
  }
  pendingWork(): SystemChannelWork[] {
    this.checkSource()
    this.checkSize()
    this.sweep(Date.now())
    const rows = this.db.prepare("SELECT * FROM intake WHERE phase IN ('waiting','attempted','enqueued') ORDER BY rowid").iterate() as Iterable<Row & { phase: SystemChannelWork['phase'] }>
    const work: SystemChannelWork[] = []
    for (const row of rows) {
      const saved = this.verify(row)!
      if (row.phase === 'waiting') {
        const current = this.bindings.get(saved.origin.channel_id)
        if (!current || current.origin.implementation_id !== saved.origin.implementation_id || !isDeepStrictEqual(current.account, saved.account)) continue
      }
      work.push({ id: row.id, phase: row.phase, ref: reference(saved, row), expires: row.source_ms + this.limits.lifetimeMs })
    }
    return work
  }

  async attachmentFailures(origin: SystemChannelOrigin, account: SystemChannelAccount): Promise<Array<{
    receipt_id: string; platform_message_id: string; reason: 'attachment_unavailable'; filenames: string[]
  }>> {
    await this.bound(origin, account)
    this.checkSize()
    const rows = this.db.prepare(`SELECT * FROM intake WHERE phase='terminal' AND reason='attachment_unavailable'
      AND json_extract(body,'$.origin.channel_id')=? ORDER BY rowid`).iterate(origin.channel_id) as Iterable<Row>
    const failures = []
    for (const row of rows) {
      const saved = this.verify(row)!
      if (saved.origin.implementation_id === origin.implementation_id && isDeepStrictEqual(saved.account, account)) {
        failures.push({ receipt_id: row.id, platform_message_id: saved.original.message.platform_message_id,
          reason: 'attachment_unavailable' as const, filenames: systemChannelAttachmentNames(saved.original) })
      }
    }
    return failures
  }

  closedBeforeHandoff(id: string): boolean {
    this.checkSource()
    const row = this.byId(id)
    if (!row || (row.phase !== 'terminal' && row.phase !== 'expired')) return false
    this.verify(row)
    return true
  }

  async beginHandoff(id: string, destination: Destination, allowed: () => boolean): Promise<SystemChannelAttempt | undefined> {
    this.checkSource()
    const row = this.byId(id)
    if (!row || row.phase !== 'waiting' || !allowed()) return
    const saved = this.verify(row)!
    const binding = this.bindings.get(saved.origin.channel_id)
    if (!binding) return
    if (binding.origin.implementation_id !== saved.origin.implementation_id || !isDeepStrictEqual(binding.account, saved.account)) {
      this.move(row, 'terminal', 'binding_changed')
      return
    }
    const current = async () => {
      await this.bound(binding.origin, binding.account)
      if (this.byId(id)?.phase !== 'waiting' || !allowed()) return false
      if (!this.fresh(row.source_ms)) {
        this.move(row, 'expired', 'original_expired')
        return false
      }
      return true
    }
    if (!await current()) return
    const decision = await this.hooks.classify(binding.origin, structuredClone(saved.original))
    if (!await current()) return
    if (decision.state !== 'authorized' || saved.friend_id !== decision.authorized.friend.id
      || saved.permission !== decision.authorized.friend.permission || saved.permission_template_id !== decision.authorized.friend.permission_template_id) {
      this.move(row, 'terminal', 'authorization_changed')
      return
    }
    const authorized = decision.authorized
    const ref = reference(saved, row)
    const params = { ...destination, ref, authorized }
    if (!isSystemChannelHandoffParams(params) || !sameMessage(saved.original, authorized)) throw new Error('原消息、会话与当前授权不符。')
    if (saved.media?.length) {
      try {
        const media = await verifySystemChannelMedia(this.adminDir, binding.origin, saved.account, saved.original, this.limits.bytes)
        if (!isDeepStrictEqual(media, saved.media)) throw new Error('原附件内容已改变。')
      } catch {
        if (await current()) this.move(row, 'terminal', 'attachment_unavailable')
        return
      }
      if (!await current()) return
    }
    const attempt_id = randomUUID()
    this.move(row, 'attempted', null, attempt_id)
    // A synchronous commit can outlast the execution opportunity. Leave its attempted record for read-only recovery.
    if (!allowed() || !this.fresh(row.source_ms)) return
    return { attempt_id, params }
  }
  finishHandoff(attempt: SystemChannelAttempt, reply: unknown): void {
    this.checkSource()
    const { params } = attempt
    const row = this.byId(params.ref.receipt_id)
    if (!row || row.phase !== 'attempted' || row.attempt_id !== attempt.attempt_id
      || !isDeepStrictEqual(reference(this.verify(row)!, row), params.ref) || !isSystemChannelHandoffResult(reply, params)) {
      throw new Error('无法核实原尝试的交接回执。')
    }
    if (reply.state === 'unconfirmed') return
    if (reply.state === 'not_accepting' && params.action === 'append') this.move(row, 'waiting')
    else if (reply.state === 'enqueued' || reply.state === 'recorded' || reply.state === 'terminal') this.move(row, reply.state)
    else throw new Error('原回合的交接回执无效。')
  }
  observe(ref: SystemChannelReceiptRef, reply: unknown): void {
    this.checkSource()
    const row = this.byId(ref.receipt_id)
    if (!row || !['attempted', 'enqueued'].includes(row.phase) || !isDeepStrictEqual(reference(this.verify(row)!, row), ref)
      || !isSystemChannelHandoffResult(reply, { action: 'read', ref })) throw new Error('无法核实原件的只读查收结果。')
    if (reply.state === 'recorded' || reply.state === 'terminal') this.move(row, reply.state)
  }
}
