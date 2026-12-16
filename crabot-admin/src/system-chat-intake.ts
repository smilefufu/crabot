import Database from 'better-sqlite3'
import { closeSync, fsyncSync, lstatSync, mkdirSync, openSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { sha256CanonicalJson } from 'crabot-shared/dist/canonical-json.js'
import { computeInboundFingerprintV1 } from './chat-inbound-fingerprint.js'
import { isSystemAdminChatTurn, type SystemAdminChatTurn } from 'crabot-shared/dist/system-admin-chat-intake.js'
import type { DesktopClaims } from './desktop-session.js'

export interface SystemChatLogin {
  instance_id: string
  epoch: number
  exp: number
  desktop?: DesktopClaims
}

export function systemChatLogin(instance: string | undefined, verified: unknown, now: number): SystemChatLogin | undefined {
  if (!instance || !verified || typeof verified !== 'object') return
  const p = verified as { sub?: string; e?: number; exp?: number; agent_cli?: unknown; desktop?: DesktopClaims }
  if (p.sub !== 'admin' || p.agent_cli !== undefined || !Number.isSafeInteger(p.e) || p.e! < 0
    || !Number.isSafeInteger(p.exp) || p.exp! * 1000 <= now) return
  const desktop = p.desktop
  if (desktop !== undefined && (!desktop || desktop.instance_id !== instance
    || typeof desktop.session_id !== 'string' || !desktop.session_id || typeof desktop.generation !== 'string' || !desktop.generation)) return
  return {
    instance_id: instance, epoch: p.e!, exp: p.exp!, ...(desktop ? {
      desktop: { instance_id: instance, session_id: desktop.session_id, generation: desktop.generation },
    } : {}),
  }
}

export function freezeSystemChatText(request_id: string, messageId: string, text: string, at: string) {
  return {
    request_id, fingerprint: computeInboundFingerprintV1({ text, files: [] }), message: {
      platform_message_id: messageId, session: { session_id: 'admin-chat', channel_id: 'admin-web', type: 'private' as const },
      sender: { friend_id: 'master', platform_user_id: 'master', platform_display_name: 'Master' },
      content: { type: 'text' as const, text }, features: { is_mention_crab: false }, platform_timestamp: at,
    },
  }
}
export type SystemChatOriginal = ReturnType<typeof freezeSystemChatText>
type Phase = 'prepared' | 'presenting' | 'waiting' | 'authorization_required' | 'attempted' | 'received' | 'delivered'
  | 'execution_protection_blocked' | 'cancelled' | 'expired'
export interface SystemChatEntry {
  original: SystemChatOriginal
  login: SystemChatLogin
  phase: Phase
  created: number
  hidden: boolean
  appendTo?: SystemAdminChatTurn
}
type Limits = { records: number; bytes: number; lifetimeMs: number }
const requestId = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const legacyDedupMs = 30 * 86400000
const errors = {
  ADMIN_CHAT_INTAKE_UNAVAILABLE: '暂时无法核实或保存这条消息。请检查本人后台的存储权限和可用空间，再重新核验。',
  ADMIN_CHAT_INTAKE_TOO_LARGE: '这条文字过大，请缩短后再发送。',
  ADMIN_CHAT_INTAKE_FULL: '本人后台的等待记录已满，请先处理已有事项，再回来重试。',
  ADMIN_CHAT_REQUEST_CONFLICT: '这个请求编号已被不同内容占用。',
} as const

export function chatIntakeError(code: keyof typeof errors) {
  return Object.assign(new Error(errors[code]), { code })
}
export function chatIntakeHttpError(error: unknown) {
  const code = (error as { code?: keyof typeof errors } | null)?.code
  if (!code || !Object.prototype.hasOwnProperty.call(errors, code) || code === 'ADMIN_CHAT_REQUEST_CONFLICT') return
  return {
    status: code === 'ADMIN_CHAT_INTAKE_TOO_LARGE' ? 413 : code === 'ADMIN_CHAT_INTAKE_FULL' ? 429 : 503,
    code, error: errors[code],
  }
}
function unavailable(): never { throw chatIntakeError('ADMIN_CHAT_INTAKE_UNAVAILABLE') }
function syncDir(dir: string) {
  const fd = openSync(dir, 'r')
  try { fsyncSync(fd) } finally { closeSync(fd) }
}

/** The frozen dispatch journal for new system text. Existing visible history and request index still own their data. */
export class SystemChatIntake {
  private readonly db: Database.Database
  private readonly check: () => void
  private closed = false

  constructor(adminDir: string, private readonly instance: string, private readonly limits: Limits) {
    const uid = process.getuid?.()
    if (!instance || uid === undefined || realpathSync(adminDir) !== adminDir || lstatSync(adminDir).uid !== uid
      || ![limits.records, limits.bytes, limits.lifetimeMs].every(v => Number.isSafeInteger(v) && v > 0)) unavailable()
    const dir = join(adminDir, 'system-chat-intake'), file = join(dir, 'ordinary.sqlite')
    const fresh = !lstatSync(dir, { throwIfNoEntry: false })
    if (fresh) mkdirSync(dir, { mode: 0o700 })
    const folder = lstatSync(dir)
    if (!folder.isDirectory() || folder.uid !== uid || (folder.mode & 0o7777) !== 0o700 || realpathSync(dir) !== dir) unavailable()
    if (fresh) closeSync(openSync(file, 'wx', 0o600))
    const source = lstatSync(file)
    this.check = () => {
      const currentDir = lstatSync(dir), current = lstatSync(file)
      if (this.closed || realpathSync(dir) !== dir || currentDir.dev !== folder.dev || currentDir.ino !== folder.ino
        || currentDir.uid !== uid || currentDir.mode !== folder.mode || !current.isFile() || current.nlink !== 1
        || current.uid !== uid || current.dev !== source.dev || current.ino !== source.ino || (current.mode & 0o7777) !== 0o600) unavailable()
    }
    this.check()
    this.db = new Database(file, { fileMustExist: true, timeout: 0 })
    try {
      if (this.db.pragma('journal_mode', { simple: true }) !== 'delete') unavailable()
      this.db.pragma('synchronous = EXTRA')
      if (fresh) this.db.transaction(() => {
        this.db.exec(`CREATE TABLE owner (instance TEXT PRIMARY KEY) STRICT;
          CREATE TABLE ingress (id TEXT NOT NULL UNIQUE, body TEXT NOT NULL, digest TEXT NOT NULL, login TEXT NOT NULL,
            phase TEXT NOT NULL CHECK(phase IN ('prepared','presenting','waiting','authorization_required','attempted','received','delivered','execution_protection_blocked','cancelled','expired')),
            created INTEGER NOT NULL, hidden INTEGER NOT NULL DEFAULT 0 CHECK(hidden IN (0,1)), append_to TEXT) STRICT`)
        this.db.prepare('INSERT INTO owner VALUES (?)').run(instance)
      }).immediate()
      if (!isDeepStrictEqual(this.db.prepare('SELECT instance FROM owner').pluck().all(), [instance])) unavailable()
      // Earlier protected inboxes have no bound attempts. Existing rows keep their original phases.
      const columns = this.db.prepare("SELECT name FROM pragma_table_info('ingress') ORDER BY cid").pluck().all()
      const previous = ['id','body','digest','login','phase','created','hidden']
      if (isDeepStrictEqual(columns, previous)) this.db.exec('ALTER TABLE ingress ADD COLUMN append_to TEXT')
      else if (!isDeepStrictEqual(columns, [...previous, 'append_to'])) unavailable()
      if (fresh) { syncDir(dir); syncDir(adminDir) }
      this.check()
      const size = this.size()
      if (size.count > limits.records || size.bytes > limits.bytes) unavailable()
    } catch (error) { this.db.close(); throw error }
  }

  close(): void { if (!this.closed) { this.closed = true; this.db.close() } }

  private size() {
    return this.db.prepare('SELECT count(*) AS count, total(length(CAST(body AS BLOB))) AS bytes FROM ingress')
      .get() as { count: number; bytes: number }
  }
  get(id: string): SystemChatEntry | undefined {
    this.check()
    const row = this.db.prepare('SELECT * FROM ingress WHERE id=? AND length(CAST(body AS BLOB))<=?')
      .get(id, this.limits.bytes) as { body: string; digest: string; login: string; phase: Phase; created: number; hidden: number; append_to: string | null } | undefined
    if (!row) {
      if (this.db.prepare('SELECT 1 FROM ingress WHERE id=?').get(id)) unavailable()
      return
    }
    const original: SystemChatOriginal = JSON.parse(row.body), login: SystemChatLogin = JSON.parse(row.login)
    const m = original?.message
    if (original.request_id !== id || !requestId.test(id) || typeof m?.content?.text !== 'string'
      || typeof m.platform_message_id !== 'string' || new Date(row.created).toISOString() !== m.platform_timestamp
      || !isDeepStrictEqual(original, freezeSystemChatText(id, m.platform_message_id, m.content.text, m.platform_timestamp))
      || sha256CanonicalJson(original) !== row.digest || login.instance_id !== this.instance
      || !isDeepStrictEqual(login, systemChatLogin(this.instance, { sub: 'admin', e: login.epoch, exp: login.exp, desktop: login.desktop }, 0))) unavailable()
    const appendTo: unknown = row.append_to === null ? undefined : JSON.parse(row.append_to)
    if (row.append_to !== null && (!isSystemAdminChatTurn(appendTo) || JSON.stringify(appendTo) !== row.append_to)) unavailable()
    return { original, login, phase: row.phase, created: row.created, hidden: row.hidden === 1,
      ...(isSystemAdminChatTurn(appendTo) ? {appendTo} : {}) }
  }

  prepare(original: SystemChatOriginal, login: SystemChatLogin, now: number): SystemChatEntry {
    this.check()
    const body = JSON.stringify(original), bytes = Buffer.byteLength(body), id = original.request_id
    if (bytes > this.limits.bytes) throw chatIntakeError('ADMIN_CHAT_INTAKE_TOO_LARGE')
    return this.db.transaction(() => {
      const prior = this.get(id)
      if (prior) {
        if (prior.original.fingerprint !== original.fingerprint) throw chatIntakeError('ADMIN_CHAT_REQUEST_CONFLICT')
        return prior
      }
      if (Date.parse(original.message.platform_timestamp) !== now || login.instance_id !== this.instance || login.exp * 1000 <= now) unavailable()
      this.expire(now)
      const size = this.size()
      if (size.count >= this.limits.records || size.bytes + bytes > this.limits.bytes) throw chatIntakeError('ADMIN_CHAT_INTAKE_FULL')
      this.db.prepare("INSERT INTO ingress(id,body,digest,login,phase,created) VALUES (?,?,?,?,'prepared',?)")
        .run(id, body, sha256CanonicalJson(original), JSON.stringify(login), now)
      return this.get(id)!
    }).immediate()
  }

  private expire(now: number) {
    this.db.prepare("UPDATE ingress SET phase='expired' WHERE phase IN ('prepared','presenting','waiting','authorization_required') AND created<=?")
      .run(now - this.limits.lifetimeMs)
    this.db.prepare("DELETE FROM ingress WHERE phase IN ('received','delivered','cancelled','expired','execution_protection_blocked') AND created<=?")
      .run(now - Math.max(legacyDedupMs, this.limits.lifetimeMs))
  }
  expiresAt(entry: SystemChatEntry): number { return entry.created + this.limits.lifetimeMs }
  waiting(now: number): string[] {
    this.check(); this.expire(now)
    return this.db.prepare("SELECT id FROM ingress WHERE phase='waiting' ORDER BY rowid LIMIT ?")
      .pluck().all(this.limits.records) as string[]
  }
  current(id: string, now: number): SystemChatEntry | undefined {
    const entry = this.get(id)
    if (!entry || !['prepared', 'presenting', 'waiting', 'authorization_required'].includes(entry.phase)
      || now < entry.created + this.limits.lifetimeMs) return entry
    this.move(entry, 'expired')
    return this.get(id)
  }
  ids(): string[] {
    this.check()
    return this.db.prepare('SELECT id FROM ingress ORDER BY rowid LIMIT ?').pluck().all(this.limits.records) as string[]
  }
  private move(entry: SystemChatEntry, phase: Phase, login = entry.login, appendTo: SystemAdminChatTurn | null = entry.appendTo ?? null): boolean {
    this.check()
    return this.db.prepare('UPDATE ingress SET phase=?, login=?, append_to=? WHERE id=? AND phase=? AND digest=? AND login=? AND hidden=? AND append_to IS ?')
      .run(phase, JSON.stringify(login), appendTo ? JSON.stringify(appendTo) : null, entry.original.request_id, entry.phase,
        sha256CanonicalJson(entry.original), JSON.stringify(entry.login), Number(entry.hidden), entry.appendTo ? JSON.stringify(entry.appendTo) : null).changes === 1
  }
  present(entry: SystemChatEntry): boolean { return entry.phase === 'prepared' && this.move(entry, 'presenting') }
  publish(entry: SystemChatEntry): boolean { return entry.phase === 'presenting' && this.move(entry, 'waiting') }
  begin(entry: SystemChatEntry, now: number, appendTo?: SystemAdminChatTurn): boolean {
    return (appendTo === undefined || isSystemAdminChatTurn(appendTo)) && entry.phase === 'waiting' && now >= entry.created && now < entry.created + this.limits.lifetimeMs
      && now < entry.login.exp * 1000 && this.move(entry, 'attempted', entry.login, appendTo ?? null)
  }
  declineAppend(entry: SystemChatEntry, target: SystemAdminChatTurn): boolean {
    return entry.phase === 'attempted' && isDeepStrictEqual(entry.appendTo, target) && this.move(entry, 'waiting')
  }
  requireAuthorization(entry: SystemChatEntry): boolean { return entry.phase === 'waiting' && this.move(entry, 'authorization_required') }
  renew(entry: SystemChatEntry, login: SystemChatLogin, now: number): boolean {
    return entry.phase === 'authorization_required' && now >= entry.created && now < entry.created + this.limits.lifetimeMs
      && login.instance_id === this.instance && login.exp * 1000 > now && this.move(entry, 'waiting', login)
  }
  confirm(entry: SystemChatEntry, phase: 'received' | 'delivered' | 'execution_protection_blocked'): boolean {
    return (entry.phase === 'attempted' || (entry.phase === 'received' && phase !== 'received')) && this.move(entry, phase)
  }
  cancel(id: string, now: number): Phase | undefined {
    this.check(); this.expire(now)
    const entry = this.get(id)
    if (entry && (entry.phase === 'waiting' || entry.phase === 'authorization_required')) this.move(entry, 'cancelled')
    return this.get(id)?.phase
  }
  forgetVisible(id: string): void {
    this.check()
    this.db.prepare('UPDATE ingress SET hidden=1 WHERE id=?').run(id)
  }
}
