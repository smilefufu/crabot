import fs from 'node:fs'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import Database from 'better-sqlite3'
import type { ExecutionPlatformRecordMap, ExecutionPlatformStoreLimits } from './execution-platform-state-types.js'

type Kind = keyof ExecutionPlatformRecordMap
export type ExecutionPlatformStateChange = { [K in Kind]: {
  kind: K
  key: string
  before: ExecutionPlatformRecordMap[K] | null
  after: ExecutionPlatformRecordMap[K] | null
} }[Kind]
type EncodedChange = { kind: Kind; key: string; before: string | null; after: string | null }
const file = 'execution-state.sqlite'
const kinds: Kind[] = ['instance', 'baseline', 'pool_baseline', 'pool_lease', 'pool_slot', 'pool_control_dispatch', 'commitment', 'domain', 'work_slot', 'control_slot', 'core', 'work_dispatch', 'control_dispatch', 'provision']
const schema = [
  `CREATE TABLE platform_metadata (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), profile TEXT NOT NULL) STRICT`,
  `CREATE TABLE execution_records (kind TEXT NOT NULL CHECK (kind IN ('instance','baseline','pool_baseline','pool_lease','pool_slot','pool_control_dispatch','commitment','domain','work_slot','control_slot','core','work_dispatch','control_dispatch','provision')), id TEXT NOT NULL CHECK (length(id) BETWEEN 1 AND 256), content TEXT NOT NULL CHECK (json_valid(content)), PRIMARY KEY (kind, id)) WITHOUT ROWID, STRICT`,
]
const unavailable = (): never => { throw new Error('Execution state unavailable; new execution admission is blocked') }
const positive = (v: number) => Number.isSafeInteger(v) && v > 0

function limits(value: ExecutionPlatformStoreLimits): ExecutionPlatformStoreLimits {
  if (!value || Object.keys(value).sort().join(',') !== 'busy_ms,cache_bytes,database_bytes,journal_bytes,record_bytes,records,transaction_bytes,transaction_records'
    || !Object.values(value).every(positive) || value.database_bytes < 12288 || value.database_bytes > 64 * 1024 * 1024
    || value.database_bytes % 4096 || value.journal_bytes < value.database_bytes || value.journal_bytes > 128 * 1024 * 1024
    || value.record_bytes > 32768 || value.records > 65536 || value.transaction_records > value.records
    || value.transaction_bytes < value.record_bytes || value.transaction_bytes > 8 * 1024 * 1024
    || value.cache_bytes < 1024 || value.cache_bytes > 8 * 1024 * 1024 || value.cache_bytes % 1024 || value.busy_ms > 5000) return unavailable()
  return { ...value }
}

function directory(value: string): void {
  if (process.platform === 'win32' || !process.getuid || fs.constants.O_NOFOLLOW === undefined
    || value !== path.resolve(value) || value === '/' || fs.realpathSync(value) !== value) return unavailable()
  const uid = process.getuid()
  for (let current = value;; current = path.dirname(current)) {
    const info = fs.lstatSync(current), sticky = info.uid === 0 && (info.mode & 0o1000) !== 0
    if (!info.isDirectory() || (current === value ? info.uid !== uid || (info.mode & 0o777) !== 0o700
      : ![0, uid].includes(info.uid) || (info.mode & 0o022) !== 0 && !sticky)) return unavailable()
    if (current === path.dirname(current)) break
  }
}

function inspect(name: string, maximum: number): fs.BigIntStats {
  const fd = fs.openSync(name, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
  try {
    const info = fs.fstatSync(fd, { bigint: true })
    if (!info.isFile() || BigInt(info.uid) !== BigInt(process.getuid!()) || (info.mode & 0o777n) !== 0o600n || info.nlink !== 1n || info.size > BigInt(maximum)) return unavailable()
    return info
  } finally { fs.closeSync(fd) }
}

function files(value: string, profile: Pick<ExecutionPlatformStoreLimits, 'database_bytes' | 'journal_bytes'>, identity?: fs.BigIntStats): fs.BigIntStats {
  directory(value)
  const actual = inspect(path.join(value, file), profile.database_bytes)
  if (identity && (identity.dev !== actual.dev || identity.ino !== actual.ino)) return unavailable()
  for (const suffix of ['-wal', '-shm']) {
    try { fs.lstatSync(path.join(value, file + suffix));return unavailable() }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
  }
  try { inspect(path.join(value, file + '-journal'), profile.journal_bytes) }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
  return actual
}

function fingerprint(info: fs.BigIntStats): string {
  return [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(':')
}

function configure(db: Database.Database, profile: ExecutionPlatformStoreLimits, readonly: boolean): void {
  db.pragma('trusted_schema = OFF')
  db.pragma('mmap_size = 0')
  db.pragma('temp_store = MEMORY')
  db.pragma('cache_size = -' + profile.cache_bytes / 1024)
  if (!readonly) {
    db.pragma('journal_mode = DELETE')
    db.pragma('synchronous = EXTRA')
    db.pragma('max_page_count = ' + profile.database_bytes / 4096)
    db.pragma('journal_size_limit = ' + profile.journal_bytes)
  } else db.pragma('query_only = ON')
  const expected = { trusted_schema: 0, mmap_size: 0, temp_store: 2, cache_size: -profile.cache_bytes / 1024, page_size: 4096, journal_mode: 'delete' }
  for (const [name, value] of Object.entries(expected)) if (db.pragma(name, { simple: true }) !== value) return unavailable()
  if (!readonly && (db.pragma('synchronous', { simple: true }) !== 3
    || db.pragma('max_page_count', { simple: true }) !== profile.database_bytes / 4096)) return unavailable()
}

function key(kind: Kind, value: unknown): string {
  if (!kinds.includes(kind) || !value || typeof value !== 'object' || Array.isArray(value)) return unavailable()
  const item = value as Record<string, any>
  let id: unknown
  switch (kind) {
    case 'commitment': id = item.commitment_id;break
    case 'pool_lease': id = item.lease_id;break
    case 'pool_slot': id = item.baseline?.baseline_id;break
    case 'pool_control_dispatch': id = item.request?.slot?.baseline?.baseline_id;break
    case 'domain': id = item.domain_id;break
    case 'instance':
    case 'provision': id = item.instance_id;break
    case 'work_dispatch':
    case 'control_dispatch': id = item.request?.slot?.baseline_id;break
    default: id = item.baseline_id
  }
  if (typeof id !== 'string' || !id.length || id.length > 256 || id.trim() !== id || /[\u0000-\u001f\u007f]/u.test(id)) return unavailable()
  return id
}

function encode(changes: ReadonlyArray<ExecutionPlatformStateChange>, profile: ExecutionPlatformStoreLimits): EncodedChange[] {
  if (!Array.isArray(changes) || changes.length > profile.transaction_records) return unavailable()
  const ids = new Set<string>();let bytes = 0
  return changes.map(change => {
    if (!change || !kinds.includes(change.kind) || typeof change.key !== 'string' || change.before === null && change.after === null) return unavailable()
    const id = change.kind + ':' + change.key
    if (ids.has(id)) return unavailable()
    ids.add(id)
    const content = (value: unknown): string | null => {
      if (value === null) return null
      if (key(change.kind, value) !== change.key) return unavailable()
      const encoded = JSON.stringify(value), maximum = change.kind === 'core' ? Math.min(16384, profile.record_bytes) : profile.record_bytes
      if (typeof encoded !== 'string' || Buffer.byteLength(encoded) > maximum) return unavailable()
      bytes += Buffer.byteLength(encoded)
      if (bytes > profile.transaction_bytes) return unavailable()
      return encoded
    }
    return { kind: change.kind, key: change.key, before: content(change.before), after: content(change.after) }
  })
}

function apply(db: Database.Database, changes: EncodedChange[], profile: ExecutionPlatformStoreLimits): void {
  const read = db.prepare('SELECT content FROM execution_records WHERE kind = ? AND id = ?')
  const write = db.prepare('INSERT INTO execution_records (kind, id, content) VALUES (?, ?, ?) ON CONFLICT (kind, id) DO UPDATE SET content = excluded.content')
  const remove = db.prepare('DELETE FROM execution_records WHERE kind = ? AND id = ?')
  for (const change of changes) {
    const row = read.get(change.kind, change.key) as { content: string } | undefined
    if (!isDeepStrictEqual(row ? JSON.parse(row.content) : null, change.before === null ? null : JSON.parse(change.before))) return unavailable()
    if (change.after === null) remove.run(change.kind, change.key)
    else write.run(change.kind, change.key, change.after)
  }
  if ((db.prepare('SELECT count(*) AS total FROM execution_records').get() as { total: number }).total > profile.records) return unavailable()
}

function matchesRows(db: Database.Database, changes: EncodedChange[], side: 'before' | 'after', profile: ExecutionPlatformStoreLimits): boolean {
  const read = db.prepare('SELECT content FROM execution_records WHERE kind = ? AND id = ?')
  return changes.every(change => {
    const row = read.get(change.kind, change.key) as { content: string } | undefined, expected = change[side]
    if (expected === null) return row === undefined
    const maximum = change.kind === 'core' ? Math.min(16384, profile.record_bytes) : profile.record_bytes
    return !!row && Buffer.byteLength(row.content) <= maximum && isDeepStrictEqual(JSON.parse(row.content), JSON.parse(expected))
  })
}

function verifySchema(db: Database.Database): void {
  const actual = db.prepare("SELECT name, sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY name").all()
  const expected = [{ name: 'execution_records', sql: schema[1] }, { name: 'platform_metadata', sql: schema[0] }]
  if (db.pragma('user_version', { simple: true }) !== 4 || !isDeepStrictEqual(actual, expected)) return unavailable()
}

/** One fixed Root store, under the caller's OS lock. No external work or callbacks execute inside SQL transactions. */
export class ExecutionPlatformState {
  private readonly db: Database.Database
  private readonly profile: ExecutionPlatformStoreLimits
  private readonly identity: fs.BigIntStats
  private readonly dataVersion: number
  private fileFingerprint: string
  private blocked = false
  private closed = false

  constructor(private readonly state: string, profile: ExecutionPlatformStoreLimits, private readonly assertOwner: () => void, private readonly readOnly = false) {
    let db: Database.Database | undefined
    try {
      this.profile = limits(profile);assertOwner()
      this.identity = files(state, this.profile)
      db = new Database(path.join(state, file), { fileMustExist: true, readonly: readOnly, timeout: this.profile.busy_ms })
      configure(db, this.profile, readOnly)
      verifySchema(db)
      if (db.pragma('quick_check', { simple: true }) !== 'ok') unavailable()
      const metadata = db.prepare('SELECT profile FROM platform_metadata WHERE singleton = 1').get() as { profile: string } | undefined
      if (!metadata || !isDeepStrictEqual(JSON.parse(metadata.profile), this.profile)
        || (db.prepare('SELECT count(*) AS total FROM execution_records').get() as { total: number }).total > this.profile.records
        || (db.prepare('SELECT count(*) AS total FROM execution_records WHERE length(CAST(content AS BLOB)) > ?').get(this.profile.record_bytes) as { total: number }).total !== 0) unavailable()
      this.dataVersion = db.pragma('data_version', { simple: true }) as number
      this.fileFingerprint = fingerprint(files(state, this.profile, this.identity));assertOwner();this.db = db
    } catch { db?.close();throw new Error('Execution state unavailable; new execution admission is blocked') }
  }

  static initialize(state: string, profile: ExecutionPlatformStoreLimits, initial: ReadonlyArray<ExecutionPlatformStateChange>, assertOwner: () => void): void {
    let db: Database.Database | undefined
    try {
      profile = limits(profile);const changes = encode(initial, profile)
      if (changes.some(change => change.before !== null)) return unavailable()
      assertOwner();directory(state)
      if (fs.readdirSync(state).some(name => name !== 'owner.lock')) return unavailable()
      const fd = fs.openSync(path.join(state, file), fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600)
      fs.closeSync(fd)
      db = new Database(path.join(state, file), { fileMustExist: true, timeout: profile.busy_ms })
      configure(db, profile, false)
      db.transaction(() => {
        for (const sql of schema) db!.exec(sql)
        db!.prepare('INSERT INTO platform_metadata (singleton, profile) VALUES (1, ?)').run(JSON.stringify(profile))
        apply(db!, changes, profile)
        db!.pragma('user_version = 4')
      }).immediate()
      files(state, profile);assertOwner()
      const directoryFd = fs.openSync(state, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW)
      try { fs.fsyncSync(directoryFd) } finally { fs.closeSync(directoryFd) }
    } catch { return unavailable() } finally { db?.close() }
  }

  get persistenceBlocked(): boolean { return this.blocked || this.closed }

  assertAvailable(): void { this.verify() }

  read<K extends Kind>(kind: K, id: string): ExecutionPlatformRecordMap[K] | null {
    try {
      this.verify()
      if (!kinds.includes(kind) || typeof id !== 'string' || !id.length || id.length > 256) return unavailable()
      const row = this.db.prepare('SELECT content FROM execution_records WHERE kind = ? AND id = ?').get(kind, id) as { content: string } | undefined
      return row ? this.decode(kind, id, row.content) : null
    } catch { return unavailable() }
  }

  list<K extends Kind>(kind: K): ExecutionPlatformRecordMap[K][] {
    try {
      this.verify()
      if (!kinds.includes(kind)) return unavailable()
      return (this.db.prepare('SELECT id, content FROM execution_records WHERE kind = ? ORDER BY id LIMIT ?').all(kind, this.profile.records + 1) as { id: string; content: string }[])
        .map(row => this.decode(kind, row.id, row.content))
    } catch { return unavailable() }
  }

  commit(changes: ReadonlyArray<ExecutionPlatformStateChange>): void {
    try {
      this.verify();const prepared = encode(changes, this.profile)
      this.db.transaction(() => apply(this.db, prepared, this.profile)).immediate()
      this.verify(true)
    } catch { this.blocked = true;return unavailable() }
  }

  /** Bounded original-row preflight only. It neither reserves the transaction nor proves OS exit. */
  validateChanges(changes: ReadonlyArray<ExecutionPlatformStateChange>): void {
    try {
      this.verify()
      const prepared = encode(changes, this.profile)
      const total = (this.db.prepare('SELECT count(*) AS total FROM execution_records').get() as { total: number }).total
        + prepared.filter(row => row.before === null).length - prepared.filter(row => row.after === null).length
      if (this.readOnly || total > this.profile.records || !matchesRows(this.db, prepared, 'before', this.profile)) return unavailable()
    } catch { return unavailable() }
  }

  /** One write attempt, followed by independent durable readback; never clears an earlier block or retries SQL. */
  commitAndConfirm(changes: ReadonlyArray<ExecutionPlatformStateChange>): void {
    try {
      this.verify()
      if (this.readOnly) return unavailable()
      const prepared = encode(changes, this.profile)
      if (!prepared.some(row => row.before === null || row.after === null || !isDeepStrictEqual(JSON.parse(row.before), JSON.parse(row.after)))) return unavailable()
      try { this.db.transaction(() => apply(this.db, prepared, this.profile)).immediate() }
      catch { if (this.db.inTransaction) return unavailable() }
      this.verify(true)
      this.confirmCommitted(prepared)
      this.verify()
    } catch { this.blocked = true;return unavailable() }
  }

  close(): void {
    if (!this.closed) { this.closed = true;this.db.close() }
  }

  private confirmCommitted(changes: EncodedChange[]): void {
    // A leftover journal cannot be converted into a durable completed receipt.
    try { fs.lstatSync(path.join(this.state, file + '-journal'));return unavailable() }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
    const check = new Database(path.join(this.state, file), { fileMustExist: true, readonly: true, timeout: this.profile.busy_ms })
    try {
      configure(check, this.profile, true);verifySchema(check)
      const metadata = check.prepare('SELECT profile FROM platform_metadata WHERE singleton = 1').get() as { profile: string } | undefined
      if (!metadata || !isDeepStrictEqual(JSON.parse(metadata.profile), this.profile) || check.pragma('quick_check', { simple: true }) !== 'ok'
        || (check.prepare('SELECT count(*) AS total FROM execution_records').get() as { total: number }).total > this.profile.records
        || !matchesRows(check, changes, 'after', this.profile) || !matchesRows(this.db, changes, 'after', this.profile)) return unavailable()
    } finally { check.close() }
    const name = path.join(this.state, file)
    files(this.state, this.profile, this.identity)
    const fd = fs.openSync(name, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
    try {
      const actual = fs.fstatSync(fd, { bigint: true })
      if (actual.dev !== this.identity.dev || actual.ino !== this.identity.ino || !actual.isFile()
        || actual.uid !== BigInt(process.getuid!()) || actual.nlink !== 1n || (actual.mode & 0o777n) !== 0o600n
        || actual.size > BigInt(this.profile.database_bytes)) return unavailable()
      fs.fsyncSync(fd)
    } finally { fs.closeSync(fd) }
    const parent = fs.openSync(this.state, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW)
    try { fs.fsyncSync(parent) } finally { fs.closeSync(parent) }
  }

  private decode<K extends Kind>(kind: K, id: string, content: string): ExecutionPlatformRecordMap[K] {
    if (Buffer.byteLength(content) > (kind === 'core' ? Math.min(16384, this.profile.record_bytes) : this.profile.record_bytes)) return unavailable()
    const value = JSON.parse(content)
    if (key(kind, value) !== id) return unavailable()
    return value
  }

  private verify(ownCommit = false): void {
    try {
      if (this.persistenceBlocked) return unavailable()
      this.assertOwner();const actual = fingerprint(files(this.state, this.profile, this.identity))
      if (!this.readOnly) {
        if (this.db.pragma('data_version', { simple: true }) !== this.dataVersion || !ownCommit && actual !== this.fileFingerprint) return unavailable()
        if (ownCommit) this.fileFingerprint = actual
      }
    } catch { this.blocked = true;return unavailable() }
  }
}

/** Fixed helper observation: close the read-only connection before any external side effect. */
export function readExecutionPlatformRecord<K extends Kind>(state: string, profile: ExecutionPlatformStoreLimits, kind: K, id: string): ExecutionPlatformRecordMap[K] | null {
  const store = new ExecutionPlatformState(state, profile, () => {}, true)
  try { return store.read(kind, id) } finally { store.close() }
}

/** Helpers derive bounds from original protected metadata, never from an employee frame. */
export function readExecutionPlatformCurrentRecord<K extends Kind>(state: string, kind: K, id: string): ExecutionPlatformRecordMap[K] | null {
  return readExecutionPlatformRecord(state, currentProfile(state), kind, id)
}

/** Bounded original inventory, e.g. to exclude a replacement lease on the same physical slot. */
export function readExecutionPlatformCurrentRecords<K extends Kind>(state: string, kind: K): ExecutionPlatformRecordMap[K][] {
  const store = new ExecutionPlatformState(state, currentProfile(state), () => {}, true)
  try { return store.list(kind) } finally { store.close() }
}

function currentProfile(state: string): ExecutionPlatformStoreLimits {
  let db: Database.Database | undefined, profile: ExecutionPlatformStoreLimits
  try {
    const original = files(state, { database_bytes: 64 * 1024 * 1024, journal_bytes: 128 * 1024 * 1024 })
    db = new Database(path.join(state, file), { readonly: true, fileMustExist: true, timeout: 5000 })
    db.pragma('trusted_schema = OFF');db.pragma('mmap_size = 0');db.pragma('cache_size = -8');db.pragma('query_only = ON')
    verifySchema(db)
    const row = db.prepare('SELECT substr(profile, 1, 1025) AS profile FROM platform_metadata WHERE singleton = 1').get() as { profile: string } | undefined
    if (!row || Buffer.byteLength(row.profile) > 1024) return unavailable()
    profile = limits(JSON.parse(row.profile));files(state, profile, original)
  } catch { return unavailable() } finally { db?.close() }
  return profile
}
