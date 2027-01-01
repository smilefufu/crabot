import crypto from 'node:crypto'
import fs, { promises as fsp } from 'node:fs'
import path from 'node:path'

export type StorageCorruptionKind = 'corrupt_zero_filled' | 'corrupt_json' | 'corrupt_schema'
export type StorageCorruptionAction = 'quarantined' | 'failed_closed'

export interface StorageCorruptionWarning {
  module_id: string
  path: string
  kind: StorageCorruptionKind
  action: StorageCorruptionAction
  quarantine_path?: string
  recorded_at: string
}

export interface DurableReadCorruptionEvent {
  filePath: string
  kind: StorageCorruptionKind
  action: StorageCorruptionAction
  quarantinePath?: string
  message: string
  recordedAt: string
}

export interface DurableWriteOptions {
  mode?: number
  encoding?: BufferEncoding
  ensureDirMode?: number
}

export interface DurableJsonWriteOptions extends DurableWriteOptions {
  spaces?: number
  trailingNewline?: boolean
}

export interface DurableReadJsonOptions {
  onCorrupt: 'throw' | 'quarantine'
  validate?: (value: unknown) => boolean
  onWarning?: (event: DurableReadCorruptionEvent) => void
  quarantineNow?: () => Date
}

export interface RenameRetryOptions {
  platform?: NodeJS.Platform
  maxRetries?: number
  renameImpl?: (from: string, to: string) => Promise<void>
  sleepImpl?: (ms: number) => Promise<void>
}

export interface RenameSyncRetryOptions {
  platform?: NodeJS.Platform
  maxRetries?: number
  renameImpl?: (from: string, to: string) => void
  sleepImpl?: (ms: number) => void
}

export class DurableStorageCorruptionError extends Error {
  readonly code = 'DURABLE_STORAGE_CORRUPT'
  readonly filePath: string
  readonly kind: StorageCorruptionKind

  constructor(filePath: string, kind: StorageCorruptionKind, detail: string) {
    super(`Corrupt storage file (${kind}) at ${filePath}: ${detail}`)
    this.name = 'DurableStorageCorruptionError'
    this.filePath = filePath
    this.kind = kind
  }
}

const WIN_RENAME_RETRY_CODES = new Set(['EPERM', 'EBUSY', 'EACCES'])
const IGNORED_DIR_SYNC_CODES = new Set(['EINVAL', 'EISDIR', 'EBADF', 'ENOTSUP', 'EOPNOTSUPP'])
const DEFAULT_RENAME_MAX_RETRIES = 8

function errCode(error: unknown): string {
  return error && typeof error === 'object' && 'code' in error && typeof (error as { code?: unknown }).code === 'string'
    ? (error as { code: string }).code
    : ''
}

function defaultSleepSync(ms: number): void {
  const delay = Math.max(1, Math.round(ms))
  const shared = new Int32Array(new SharedArrayBuffer(4))
  Atomics.wait(shared, 0, 0, delay)
}

/** Windows rename onto a target held briefly by AV/indexer/reader can fail with EPERM/EBUSY/EACCES. */
export async function renameWithRetry(from: string, to: string, options?: RenameRetryOptions): Promise<void> {
  const platform = options?.platform ?? process.platform
  const maxRetries = options?.maxRetries ?? DEFAULT_RENAME_MAX_RETRIES
  const renameImpl = options?.renameImpl ?? fsp.rename
  const sleepImpl = options?.sleepImpl ?? ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)))
  for (let attempt = 0; ; attempt++) {
    try {
      await renameImpl(from, to)
      return
    } catch (error) {
      if (platform !== 'win32' || !WIN_RENAME_RETRY_CODES.has(errCode(error)) || attempt >= maxRetries) throw error
      const delayMs = Math.min(500, 25 * 2 ** attempt) + Math.random() * 25
      await sleepImpl(delayMs)
    }
  }
}

/** Synchronous equivalent of `renameWithRetry` for checkpoint/lock-safe synchronous flush paths. */
export function renameSyncWithRetry(from: string, to: string, options?: RenameSyncRetryOptions): void {
  const platform = options?.platform ?? process.platform
  const maxRetries = options?.maxRetries ?? DEFAULT_RENAME_MAX_RETRIES
  const renameImpl = options?.renameImpl ?? fs.renameSync
  const sleepImpl = options?.sleepImpl ?? defaultSleepSync
  for (let attempt = 0; ; attempt++) {
    try {
      renameImpl(from, to)
      return
    } catch (error) {
      if (platform !== 'win32' || !WIN_RENAME_RETRY_CODES.has(errCode(error)) || attempt >= maxRetries) throw error
      const delayMs = Math.min(500, 25 * 2 ** attempt) + Math.random() * 25
      sleepImpl(delayMs)
    }
  }
}

/** Flushes directory metadata on POSIX; skipped on Windows where Node directory handles cannot fsync. */
export async function syncDirectory(directory: string, platform = process.platform): Promise<void> {
  if (platform === 'win32') return
  let handle: fsp.FileHandle
  try {
    handle = await fsp.open(directory, 'r')
  } catch (error) {
    if (IGNORED_DIR_SYNC_CODES.has(errCode(error))) return
    throw error
  }
  try {
    await handle.sync()
  } catch (error) {
    if (!IGNORED_DIR_SYNC_CODES.has(errCode(error))) throw error
  } finally {
    await handle.close().catch(() => undefined)
  }
}

/** Synchronous POSIX directory metadata flush; skipped on Windows. */
export function syncDirectorySync(directory: string, platform = process.platform): void {
  if (platform === 'win32') return
  let fd: number
  try {
    fd = fs.openSync(directory, 'r')
  } catch (error) {
    if (IGNORED_DIR_SYNC_CODES.has(errCode(error))) return
    throw error
  }
  try {
    fs.fsyncSync(fd)
  } catch (error) {
    if (!IGNORED_DIR_SYNC_CODES.has(errCode(error))) throw error
  } finally {
    try { fs.closeSync(fd) } catch { /* ignore */ }
  }
}

function assertNonEmptyPath(filePath: string, caller: string): void {
  if (typeof filePath !== 'string' || filePath.trim().length === 0) {
    throw new Error(`${caller}: filePath must be a non-empty string`)
  }
}

function uniqueTempPath(filePath: string): string {
  const directory = path.dirname(filePath)
  const base = path.basename(filePath)
  return path.join(directory, `.${base}.${process.pid}.${crypto.randomUUID()}.tmp`)
}

/** Crash-safe atomic file replacement: wx tmp -> write -> chmod -> fsync -> close -> renameWithRetry -> dir fsync. */
export async function writeFileDurable(
  filePath: string,
  content: string | Uint8Array,
  options?: DurableWriteOptions,
): Promise<void> {
  assertNonEmptyPath(filePath, 'writeFileDurable')
  const directory = path.dirname(filePath)
  const mode = options?.mode ?? 0o600
  await fsp.mkdir(directory, {
    recursive: true,
    ...(options?.ensureDirMode !== undefined ? { mode: options.ensureDirMode } : {}),
  })
  const temporary = uniqueTempPath(filePath)
  let renamed = false
  try {
    const handle = await fsp.open(temporary, 'wx', mode)
    let closed = false
    try {
      if (typeof content === 'string') {
        await handle.writeFile(content, { encoding: options?.encoding ?? 'utf8' })
      } else {
        await handle.writeFile(content)
      }
      if (process.platform !== 'win32') await handle.chmod(mode)
      await handle.sync()
      await handle.close()
      closed = true
    } finally {
      if (!closed) await handle.close().catch(() => undefined)
    }
    await renameWithRetry(temporary, filePath)
    renamed = true
    await syncDirectory(directory)
  } finally {
    if (!renamed) await fsp.rm(temporary, { force: true }).catch(() => undefined)
  }
}

/** Synchronous crash-safe atomic file replacement. */
export function writeFileDurableSync(
  filePath: string,
  content: string | Uint8Array,
  options?: DurableWriteOptions,
): void {
  assertNonEmptyPath(filePath, 'writeFileDurableSync')
  const directory = path.dirname(filePath)
  const mode = options?.mode ?? 0o600
  fs.mkdirSync(directory, {
    recursive: true,
    ...(options?.ensureDirMode !== undefined ? { mode: options.ensureDirMode } : {}),
  })
  const temporary = uniqueTempPath(filePath)
  let renamed = false
  try {
    const fd = fs.openSync(temporary, 'wx', mode)
    let closed = false
    try {
      if (typeof content === 'string') {
        fs.writeFileSync(fd, content, { encoding: options?.encoding ?? 'utf8' })
      } else {
        fs.writeFileSync(fd, content)
      }
      if (process.platform !== 'win32') fs.fchmodSync(fd, mode)
      fs.fsyncSync(fd)
      fs.closeSync(fd)
      closed = true
    } finally {
      if (!closed) {
        try { fs.closeSync(fd) } catch { /* ignore */ }
      }
    }
    renameSyncWithRetry(temporary, filePath)
    renamed = true
    syncDirectorySync(directory)
  } finally {
    if (!renamed) {
      try { fs.rmSync(temporary, { force: true }) } catch { /* ignore */ }
    }
  }
}

function serializeJson(value: unknown, options?: DurableJsonWriteOptions): string {
  const spaces = options?.spaces ?? 2
  const text = spaces > 0 ? JSON.stringify(value, null, spaces) : JSON.stringify(value)
  if (text === undefined) throw new Error('writeJsonDurable: value cannot be serialized to JSON')
  return options?.trailingNewline ? `${text}\n` : text
}

export async function writeJsonDurable(
  filePath: string,
  value: unknown,
  options?: DurableJsonWriteOptions,
): Promise<void> {
  await writeFileDurable(filePath, serializeJson(value, options), options)
}

export function writeJsonDurableSync(
  filePath: string,
  value: unknown,
  options?: DurableJsonWriteOptions,
): void {
  writeFileDurableSync(filePath, serializeJson(value, options), options)
}

export async function durableRename(source: string, target: string): Promise<void> {
  await renameWithRetry(source, target)
  await syncDirectory(path.dirname(target))
  if (path.dirname(source) !== path.dirname(target)) await syncDirectory(path.dirname(source))
}

export async function durableRemovePath(
  target: string,
  options: { recursive?: boolean; force?: boolean } = {},
): Promise<void> {
  try {
    await fsp.rm(target, options)
    await syncDirectory(path.dirname(target))
  } catch (error) {
    if (errCode(error) !== 'ENOENT') throw error
  }
}

export async function durableRemoveFile(filePath: string): Promise<void> {
  try {
    await fsp.rm(filePath)
    await syncDirectory(path.dirname(filePath))
  } catch (error) {
    if (errCode(error) !== 'ENOENT') throw error
  }
}

function classifyAndParseJson(
  buffer: Buffer,
  validate?: (value: unknown) => boolean,
): { ok: true; value: unknown } | { ok: false; kind: StorageCorruptionKind; detail: string } {
  if (buffer.length > 0 && buffer.includes(0)) {
    const allZero = buffer.every(byte => byte === 0)
    return {
      ok: false,
      kind: 'corrupt_zero_filled',
      detail: allZero
        ? `File contains ${buffer.length} zero-filled (NUL) bytes`
        : 'File contains unexpected NUL byte(s)',
    }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(buffer.toString('utf8'))
  } catch (error) {
    return {
      ok: false,
      kind: 'corrupt_json',
      detail: error instanceof Error ? error.message : String(error),
    }
  }
  if (validate) {
    let valid = false
    try {
      valid = Boolean(validate(parsed))
    } catch (error) {
      return {
        ok: false,
        kind: 'corrupt_schema',
        detail: error instanceof Error ? error.message : String(error),
      }
    }
    if (!valid) {
      return {
        ok: false,
        kind: 'corrupt_schema',
        detail: 'Parsed JSON failed schema validation',
      }
    }
  }
  return { ok: true, value: parsed }
}

function formatCompactTimestamp(now: Date): string {
  return now.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z')
}

function buildQuarantineTarget(filePath: string, now: Date): string {
  const base = `${filePath}.corrupt.${formatCompactTimestamp(now)}`
  if (!fs.existsSync(base)) return base
  for (;;) {
    const candidate = `${base}.${crypto.randomBytes(2).toString('hex')}`
    if (!fs.existsSync(candidate)) return candidate
  }
}

/**
 * Reads and validates a JSON file with explicit corruption classification:
 * - ENOENT -> returns undefined
 * - corrupt_zero_filled / corrupt_json / corrupt_schema -> 'throw' preserves file & throws DurableStorageCorruptionError;
 *   'quarantine' moves file to `<file>.corrupt.<ts>` without overwriting, invokes `onWarning`, returns undefined.
 */
export async function readJsonDurable<T>(
  filePath: string,
  options: DurableReadJsonOptions,
): Promise<T | undefined> {
  assertNonEmptyPath(filePath, 'readJsonDurable')
  let buffer: Buffer
  try {
    buffer = await fsp.readFile(filePath)
  } catch (error) {
    if (errCode(error) === 'ENOENT') return undefined
    throw error
  }
  const result = classifyAndParseJson(buffer, options.validate)
  if (result.ok) return result.value as T

  const now = options.quarantineNow ? options.quarantineNow() : new Date()
  const recordedAt = now.toISOString()
  if (options.onCorrupt === 'throw') {
    const err = new DurableStorageCorruptionError(filePath, result.kind, result.detail)
    options.onWarning?.({
      filePath,
      kind: result.kind,
      action: 'failed_closed',
      message: err.message,
      recordedAt,
    })
    throw err
  }

  const quarantinePath = buildQuarantineTarget(filePath, now)
  try {
    await renameWithRetry(filePath, quarantinePath)
    await syncDirectory(path.dirname(filePath))
  } catch (error) {
    if (errCode(error) === 'ENOENT') return undefined
    throw error
  }
  options.onWarning?.({
    filePath,
    kind: result.kind,
    action: 'quarantined',
    quarantinePath,
    message: `Quarantined corrupt storage file (${result.kind}) from ${filePath} to ${quarantinePath}: ${result.detail}`,
    recordedAt,
  })
  return undefined
}

/** Synchronous variant of `readJsonDurable`. */
export function readJsonDurableSync<T>(
  filePath: string,
  options: DurableReadJsonOptions,
): T | undefined {
  assertNonEmptyPath(filePath, 'readJsonDurableSync')
  let buffer: Buffer
  try {
    buffer = fs.readFileSync(filePath)
  } catch (error) {
    if (errCode(error) === 'ENOENT') return undefined
    throw error
  }
  const result = classifyAndParseJson(buffer, options.validate)
  if (result.ok) return result.value as T

  const now = options.quarantineNow ? options.quarantineNow() : new Date()
  const recordedAt = now.toISOString()
  if (options.onCorrupt === 'throw') {
    const err = new DurableStorageCorruptionError(filePath, result.kind, result.detail)
    options.onWarning?.({
      filePath,
      kind: result.kind,
      action: 'failed_closed',
      message: err.message,
      recordedAt,
    })
    throw err
  }

  const quarantinePath = buildQuarantineTarget(filePath, now)
  try {
    renameSyncWithRetry(filePath, quarantinePath)
    syncDirectorySync(path.dirname(filePath))
  } catch (error) {
    if (errCode(error) === 'ENOENT') return undefined
    throw error
  }
  options.onWarning?.({
    filePath,
    kind: result.kind,
    action: 'quarantined',
    quarantinePath,
    message: `Quarantined corrupt storage file (${result.kind}) from ${filePath} to ${quarantinePath}: ${result.detail}`,
    recordedAt,
  })
  return undefined
}

export function sanitizeRelativeStoragePath(filePath: string, dataDir?: string): string {
  const normalizedDataDir = dataDir && dataDir.trim().length > 0 ? path.resolve(dataDir) : undefined
  if (normalizedDataDir) {
    const rel = path.isAbsolute(filePath)
      ? path.relative(normalizedDataDir, path.resolve(filePath))
      : filePath
    const posixRel = rel.replace(/\\/g, '/').replace(/^\.\//, '')
    if (
      posixRel.length > 0
      && posixRel !== '..'
      && !posixRel.startsWith('../')
      && !posixRel.startsWith('/')
      && !/^[a-zA-Z]:/.test(posixRel)
    ) {
      return posixRel
    }
    return `<external>/${path.basename(filePath)}`
  }
  if (path.isAbsolute(filePath) || /^[a-zA-Z]:[\\/]/.test(filePath)) {
    return `<external>/${path.basename(filePath)}`
  }
  return filePath.replace(/\\/g, '/').replace(/^\.\//, '') || path.basename(filePath)
}

export function isStorageCorruptionWarning(value: unknown): value is StorageCorruptionWarning {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const record = value as Partial<StorageCorruptionWarning>
  return typeof record.module_id === 'string' && record.module_id.length > 0
    && typeof record.path === 'string' && record.path.length > 0
    && (record.kind === 'corrupt_zero_filled' || record.kind === 'corrupt_json' || record.kind === 'corrupt_schema')
    && (record.action === 'quarantined' || record.action === 'failed_closed')
    && (record.quarantine_path === undefined || (typeof record.quarantine_path === 'string' && record.quarantine_path.length > 0))
    && typeof record.recorded_at === 'string' && record.recorded_at.length > 0
}

/** Bounded in-memory collector emitting sanitized relative-path storage warnings into HealthResult.details. */
export class StorageWarningCollector {
  private readonly moduleId: string
  private readonly dataDir?: string
  private readonly maxEntries: number
  private readonly entries = new Map<string, StorageCorruptionWarning>()

  constructor(options: { moduleId: string; dataDir?: string; maxEntries?: number }) {
    this.moduleId = options.moduleId
    this.dataDir = options.dataDir
    this.maxEntries = Math.max(1, options.maxEntries ?? 50)
  }

  record(event: DurableReadCorruptionEvent): StorageCorruptionWarning {
    const relativePath = sanitizeRelativeStoragePath(event.filePath, this.dataDir)
    const entry: StorageCorruptionWarning = {
      module_id: this.moduleId,
      path: relativePath,
      kind: event.kind,
      action: event.action,
      ...(event.quarantinePath
        ? { quarantine_path: sanitizeRelativeStoragePath(event.quarantinePath, this.dataDir) }
        : {}),
      recorded_at: event.recordedAt,
    }
    this.entries.delete(relativePath)
    this.entries.set(relativePath, entry)
    while (this.entries.size > this.maxEntries) {
      const oldestKey = this.entries.keys().next().value
      if (oldestKey === undefined) break
      this.entries.delete(oldestKey)
    }
    return { ...entry }
  }

  list(): StorageCorruptionWarning[] {
    return Array.from(this.entries.values(), item => ({ ...item }))
  }

  toHealthField(): { storage_warnings: StorageCorruptionWarning[] } | Record<string, never> {
    const items = this.list()
    return items.length > 0 ? { storage_warnings: items } : {}
  }
}
