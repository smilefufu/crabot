import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import {
  canonicalizeJson,
  IRREVERSIBLE_CONFIRM_OPERATIONS,
  NON_AGENT_CRABOT_SKILL_NAMES,
  type AdminUndoEntryView,
  type ConfirmationRequiredResult,
  type ConfirmationSideEffect,
  type IrreversibleConfirmOperation,
  type MaskedMCPServerView,
  type MaskedSkillDetailView,
  type MaskedSkillView,
} from 'crabot-shared'
import { durableAtomicWriteFile } from './durable-file.js'
import type { MCPServerRegistryEntry, SkillRegistryEntry } from './mcp-skill-manager.js'

const SAFE_NON_SECRET_KEY_PATTERN =
  /^(?:has_|is_)|(?:^|_)keys$|(?:^|_)tokens$|^(?:manager_key|session_key|routing_key|idempotency_key|cache_key|public_key|auth_type|token_limit|token_budget)$/i

const SENSITIVE_KEY_PATTERN =
  /(?:^|[-_])(?:api[-_]?key|apikey|token|secret|password|passwd|credential|credentials|authorization|auth|bearer|cookie|cookies|private[-_]?key|signing[-_]?key|access[-_]?key|secret[-_]?key|oauth[-_]?credential)(?:$|[-_])/i

const SENSITIVE_CONTAINER_PATTERN = /^(env|environment|headers|header)$/i
const URL_KEY_PATTERN = /^(url|endpoint|base_url|public_base_url|proxy_url)$/i

const SENSITIVE_ARG_FLAG_NAMES =
  /^--?(?:api[-_]?key|token|access[-_]?token|refresh[-_]?token|secret|client[-_]?secret|password|passwd|auth|authorization|bearer|credential|cookie|private[-_]?key)$/i

const SENSITIVE_ARG_ASSIGNMENT =
  /^(--?(?:api[-_]?key|token|access[-_]?token|refresh[-_]?token|secret|client[-_]?secret|password|passwd|auth|authorization|bearer|credential|cookie|private[-_]?key)=)(.+)$/i

const SENSITIVE_ENV_ASSIGNMENT =
  /^([A-Za-z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|AUTH|CREDENTIAL|COOKIE)[A-Za-z0-9_]*=)(.+)$/i

const SECRET_PREFIX_PATTERN =
  /^(?:sk-[A-Za-z0-9_-]{8,}|xox[abpr]-[A-Za-z0-9-]+|gh[pousr]_[A-Za-z0-9_]+|AIza[0-9A-Za-z_-]{12,}|Bearer\s+.+)$/i

export function maskTextSecrets(raw: string): string {
  return raw
    .replace(/https?:\/\/[^\s'"]+/gi, (match) => sanitizeUrlValue(match))
    .replace(
      /(--?(?:api[-_]?key|token|access[-_]?token|refresh[-_]?token|secret|client[-_]?secret|password|passwd|auth|authorization|bearer|credential|cookie|private[-_]?key))(\s+|=)([^\s'"]+)/gi,
      (_m, flag, sep) => `${flag}${sep}***`,
    )
    .replace(
      /\b([A-Z0-9_]*(?:API_KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|COOKIE)[A-Z0-9_]*)=([^\s'"]+)/gi,
      (_m, key) => `${key}=***`,
    )
    .replace(
      /\b(?:sk-[A-Za-z0-9_-]{8,}|xox[abpr]-[A-Za-z0-9-]+|gh[pousr]_[A-Za-z0-9_]+|AIza[0-9A-Za-z_-]{12,})/g,
      '***',
    )
}

export function sanitizeUrlValue(raw: string): string {
  try {
    const u = new URL(raw)
    u.search = ''
    u.hash = ''
    u.username = ''
    u.password = ''
    return u.toString()
  } catch {
    return '***'
  }
}

export function maskMcpArgs(args?: readonly string[]): string[] | undefined {
  if (!args) return undefined
  const out: string[] = []
  let redactNext = false
  for (const item of args) {
    if (redactNext) {
      out.push('***')
      redactNext = false
      continue
    }
    if (SENSITIVE_ARG_FLAG_NAMES.test(item)) {
      out.push(item)
      redactNext = true
      continue
    }
    const argAssign = item.match(SENSITIVE_ARG_ASSIGNMENT)
    if (argAssign) {
      out.push(`${argAssign[1]}***`)
      continue
    }
    const envAssign = item.match(SENSITIVE_ENV_ASSIGNMENT)
    if (envAssign) {
      out.push(`${envAssign[1]}***`)
      continue
    }
    if (/^https?:\/\//i.test(item)) {
      out.push(sanitizeUrlValue(item))
      continue
    }
    if (SECRET_PREFIX_PATTERN.test(item)) {
      out.push('***')
      continue
    }
    out.push(item)
  }
  return out
}

function maskContainer(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(maskContainer)
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = typeof v === 'string' ? '***' : maskContainer(v)
    }
    return out
  }
  return typeof value === 'string' ? '***' : value
}

export function maskDomainSummary(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(maskDomainSummary)
  if (value === null || typeof value !== 'object') {
    return typeof value === 'string' ? maskTextSecrets(value) : value
  }
  const src = value as Record<string, unknown>
  const out: Record<string, unknown> = {}
  for (const [key, v] of Object.entries(src)) {
    if (key === 'oauth_credential' && v && typeof v === 'object' && !Array.isArray(v)) {
      const cred = v as Record<string, unknown>
      out.oauth_info = {
        ...(typeof cred.email === 'string' ? { email: cred.email } : {}),
        ...(typeof cred.expires_at === 'string' ? { expires_at: cred.expires_at } : {}),
        ...(typeof cred.account_id === 'string' ? { account_id: cred.account_id } : {}),
      }
      continue
    }
    if (!SAFE_NON_SECRET_KEY_PATTERN.test(key) && SENSITIVE_KEY_PATTERN.test(key)) {
      if (v === undefined || v === null || typeof v === 'boolean') out[key] = v
      else if (typeof v === 'object') out[key] = maskContainer(v)
      else out[key] = '***'
      continue
    }
    if (SENSITIVE_CONTAINER_PATTERN.test(key) && v && typeof v === 'object' && !Array.isArray(v)) {
      out[`${key}_keys`] = Object.keys(v as Record<string, unknown>).sort()
      continue
    }
    if (URL_KEY_PATTERN.test(key) && typeof v === 'string') {
      out[key] = sanitizeUrlValue(v)
      continue
    }
    out[key] = maskDomainSummary(v)
  }
  return out
}

export function toMaskedMcpServerView(entry: MCPServerRegistryEntry): MaskedMCPServerView {
  return {
    id: entry.id,
    name: entry.name,
    transport: entry.transport,
    ...(entry.description !== undefined ? { description: entry.description } : {}),
    ...(entry.command !== undefined ? { command: entry.command } : {}),
    ...(entry.args !== undefined ? { args: maskMcpArgs(entry.args) } : {}),
    ...(entry.url !== undefined ? { url: sanitizeUrlValue(entry.url) } : {}),
    env_keys: Object.keys(entry.env ?? {}).sort(),
    header_keys: Object.keys(entry.headers ?? {}).sort(),
    ...(entry.managed_runtime !== undefined ? { managed_runtime: entry.managed_runtime } : {}),
    enabled: entry.enabled,
    is_builtin: entry.is_builtin,
    is_essential: entry.is_essential,
    can_disable: entry.can_disable,
    ...(entry.install_method !== undefined ? { install_method: entry.install_method } : {}),
    created_at: entry.created_at,
    updated_at: entry.updated_at,
  }
}

export function isRetiredNonAgentSkill(name: string): boolean {
  return NON_AGENT_CRABOT_SKILL_NAMES.has(name)
}

export function toMaskedSkillView(entry: SkillRegistryEntry): MaskedSkillView
export function toMaskedSkillView(entry: SkillRegistryEntry, content: string): MaskedSkillDetailView
export function toMaskedSkillView(entry: SkillRegistryEntry, content?: string): MaskedSkillView | MaskedSkillDetailView {
  const base: MaskedSkillView = {
    id: entry.id,
    name: entry.name,
    description: entry.description,
    version: entry.version,
    ...(entry.trigger_phrases !== undefined ? { trigger_phrases: entry.trigger_phrases } : {}),
    source_type: entry.source_type,
    is_builtin: entry.is_builtin,
    is_essential: entry.is_essential,
    can_disable: entry.can_disable,
    enabled: entry.enabled,
    has_previous_version: Boolean(entry.previous_snapshot),
    created_at: entry.created_at,
    updated_at: entry.updated_at,
  }
  return content !== undefined ? { ...base, content } : base
}

export type SkillMetaSnapshot = Pick<
  SkillRegistryEntry,
  'name' | 'description' | 'version' | 'trigger_phrases' | 'is_essential' | 'enabled'
>

export type AdminUndoReverseAction =
  | { readonly kind: 'delete_mcp'; readonly server_id: string; readonly server_name: string }
  | { readonly kind: 'restore_mcp'; readonly server_id: string; readonly snapshot: MCPServerRegistryEntry }
  | { readonly kind: 'delete_skill'; readonly skill_id: string; readonly skill_name: string }
  | { readonly kind: 'restore_skill_snapshot'; readonly skill_id: string; readonly skill_name: string; readonly before_meta?: SkillMetaSnapshot }
  | { readonly kind: 'restore_skill_meta'; readonly skill_id: string; readonly snapshot: SkillMetaSnapshot }

export interface AdminUndoEntry {
  readonly id: string
  readonly executed_at: string
  readonly expires_at: string
  readonly actor: string
  readonly operation: string
  readonly summary: string
  readonly preview_description: string
  readonly reverse: AdminUndoReverseAction
}

const UNDO_TTL_MS = 24 * 60 * 60 * 1000
const DEFAULT_MAX_UNDO_ENTRIES = 100
const CONFIRM_TTL_SECONDS = 15 * 60
const CLOCK_SKEW_LEEWAY_SECONDS = 5

export function toAdminUndoEntryView(entry: AdminUndoEntry): AdminUndoEntryView {
  return {
    id: entry.id,
    executed_at: entry.executed_at,
    expires_at: entry.expires_at,
    actor: entry.actor,
    operation: entry.operation,
    summary: entry.summary,
    preview_description: entry.preview_description,
  }
}

export class AdminUndoStore {
  private readonly logPath: string
  private readonly now: () => number
  private readonly maxEntries: number
  private lastTimestamp = 0
  private serialTail: Promise<void> = Promise.resolve()

  constructor(dataDir: string, opts: { now?: () => number; maxEntries?: number } = {}) {
    this.logPath = path.join(dataDir, 'undo-log.jsonl')
    this.now = opts.now ?? Date.now
    this.maxEntries = opts.maxEntries ?? DEFAULT_MAX_UNDO_ENTRIES
  }

  private runSerial<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.serialTail.then(fn, fn)
    this.serialTail = next.then(() => undefined, () => undefined)
    return next
  }

  private async readActiveUnlocked(): Promise<AdminUndoEntry[]> {
    let raw: string
    try {
      raw = await fs.readFile(this.logPath, 'utf-8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw error
    }
    const now = this.now()
    const active: AdminUndoEntry[] = []
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue
      try {
        const entry = JSON.parse(line) as AdminUndoEntry
        if (Date.parse(entry.expires_at) > now) active.push(entry)
      } catch {
        // 忽略损坏行
      }
    }
    return active.sort((a, b) => Date.parse(a.executed_at) - Date.parse(b.executed_at))
  }

  private async writeEntriesUnlocked(entriesChronological: readonly AdminUndoEntry[]): Promise<void> {
    await fs.mkdir(path.dirname(this.logPath), { recursive: true, mode: 0o700 })
    const bounded = entriesChronological.length > this.maxEntries
      ? entriesChronological.slice(entriesChronological.length - this.maxEntries)
      : entriesChronological
    const content = bounded.map((e) => JSON.stringify(e)).join('\n') + (bounded.length > 0 ? '\n' : '')
    await durableAtomicWriteFile(this.logPath, content, 0o600)
  }

  async append(input: {
    readonly actor: string
    readonly operation: string
    readonly summary: string
    readonly preview_description: string
    readonly reverse: AdminUndoReverseAction
  }): Promise<AdminUndoEntry> {
    return this.runSerial(async () => {
      let ts = this.now()
      if (ts <= this.lastTimestamp) ts = this.lastTimestamp + 1
      this.lastTimestamp = ts
      const active = await this.readActiveUnlocked()
      const maxExisting = active.reduce((max, item) => Math.max(max, Date.parse(item.executed_at) || 0), 0)
      if (ts <= maxExisting) {
        ts = maxExisting + 1
        this.lastTimestamp = ts
      }

      const entry: AdminUndoEntry = {
        id: `undo-${Math.floor(ts / 1000)}-${crypto.randomBytes(3).toString('hex')}`,
        executed_at: new Date(ts).toISOString(),
        expires_at: new Date(ts + UNDO_TTL_MS).toISOString(),
        actor: input.actor || 'manager',
        operation: input.operation,
        summary: maskTextSecrets(input.summary),
        preview_description: maskTextSecrets(input.preview_description),
        reverse: input.reverse,
      }
      active.push(entry)
      await this.writeEntriesUnlocked(active)
      return entry
    })
  }

  async listEntries(): Promise<AdminUndoEntry[]> {
    return this.runSerial(async () => {
      const active = await this.readActiveUnlocked()
      return [...active].sort((a, b) => Date.parse(b.executed_at) - Date.parse(a.executed_at))
    })
  }

  async listViews(limit = 20): Promise<AdminUndoEntryView[]> {
    const entries = await this.listEntries()
    return entries.slice(0, Math.max(1, limit)).map(toAdminUndoEntryView)
  }

  async findById(id: string): Promise<AdminUndoEntry | null> {
    const entries = await this.listEntries()
    return entries.find((entry) => entry.id === id) ?? null
  }

  async latest(): Promise<AdminUndoEntry | null> {
    const entries = await this.listEntries()
    return entries[0] ?? null
  }

  async removeById(id: string): Promise<void> {
    await this.runSerial(async () => {
      const active = await this.readActiveUnlocked()
      const remaining = active.filter((entry) => entry.id !== id)
      await this.writeEntriesUnlocked(remaining)
    })
  }
}

export class ConfirmationTokenService {
  private readonly fallbackSecret = crypto.randomBytes(32).toString('hex')
  private readonly consumed = new Map<string, number>()
  private readonly getSecret: () => string
  private readonly now: () => number

  constructor(getSecret: () => string, opts: { now?: () => number } = {}) {
    this.getSecret = getSecret
    this.now = opts.now ?? Date.now
  }

  private signingKey(): string {
    return this.getSecret() || this.fallbackSecret
  }

  private digest(operation: IrreversibleConfirmOperation, params: Record<string, unknown>, expSec: number): string {
    const payload = canonicalizeJson({ operation, params, exp: expSec })
    return crypto.createHmac('sha256', this.signingKey()).update(payload).digest('hex').slice(0, 24)
  }

  private pruneConsumed(nowSec: number): void {
    for (const [token, expSec] of this.consumed) {
      if (expSec < nowSec) this.consumed.delete(token)
    }
  }

  issue(
    operation: IrreversibleConfirmOperation,
    params: Record<string, unknown>,
    sideEffects: readonly ConfirmationSideEffect[],
    rollbackDifficulty: string,
  ): ConfirmationRequiredResult {
    if (!IRREVERSIBLE_CONFIRM_OPERATIONS.includes(operation)) {
      throw new Error(`Unsupported confirmation operation: ${operation}`)
    }
    const nowSec = Math.floor(this.now() / 1000)
    const expSec = nowSec + CONFIRM_TTL_SECONDS
    const mac = this.digest(operation, params, expSec)
    return {
      status: 'confirmation_required',
      operation,
      confirmation_token: `${mac}-${expSec}`,
      expires_at: new Date(expSec * 1000).toISOString(),
      side_effects: sideEffects,
      rollback_difficulty: rollbackDifficulty,
    }
  }

  verifyAndConsume(
    token: string,
    operation: IrreversibleConfirmOperation,
    params: Record<string, unknown>,
  ): { readonly valid: true } | { readonly valid: false; readonly reason: 'malformed' | 'expired' | 'reused' | 'mismatch' } {
    if (typeof token !== 'string' || !/^[a-f0-9]{24}-\d+$/.test(token)) {
      return { valid: false, reason: 'malformed' }
    }
    const [macHex, expRaw] = token.split('-')
    const expSec = Number(expRaw)
    if (!Number.isSafeInteger(expSec)) return { valid: false, reason: 'malformed' }
    const nowSec = Math.floor(this.now() / 1000)
    this.pruneConsumed(nowSec)
    if (expSec < nowSec || expSec - nowSec > CONFIRM_TTL_SECONDS + CLOCK_SKEW_LEEWAY_SECONDS) {
      return { valid: false, reason: 'expired' }
    }
    const expected = this.digest(operation, params, expSec)
    const actualBuf = Buffer.from(macHex, 'hex')
    const expectedBuf = Buffer.from(expected, 'hex')
    if (actualBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(actualBuf, expectedBuf)) {
      return { valid: false, reason: 'mismatch' }
    }
    if (this.consumed.has(token)) {
      return { valid: false, reason: 'reused' }
    }
    this.consumed.set(token, expSec)
    return { valid: true }
  }
}

export class SelfManagementService {
  readonly undoStore: AdminUndoStore
  readonly confirmTokens: ConfirmationTokenService

  constructor(dataDir: string, getSecret: () => string, opts: { now?: () => number; maxUndoEntries?: number } = {}) {
    this.undoStore = new AdminUndoStore(dataDir, { now: opts.now, maxEntries: opts.maxUndoEntries })
    this.confirmTokens = new ConfirmationTokenService(getSecret, { now: opts.now })
  }
}
