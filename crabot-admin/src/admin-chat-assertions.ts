import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { generateId } from 'crabot-shared'
import { isSystemAdminChatTurn, type SystemAdminChatIntakeParams, type SystemAdminChatTurn } from 'crabot-shared/dist/system-admin-chat-intake.js'

const AUDIENCE = 'crabot-agent'
const PURPOSE = 'admin_chat'
const REACTIVATION_PURPOSE = 'admin_chat_reactivation'
const ISSUER = 'admin-web'
const TTL_SECONDS = 60
const CLAIM_KEYS = ['assertion_id', 'issuer_module_id', 'audience', 'purpose', 'manager_key', 'request_id', 'payload_sha256', 'issued_at', 'expires_at'] as const
const REACTIVATION_CLAIM_KEYS = ['assertion_id', 'issuer_module_id', 'audience', 'purpose', 'manager_key', 'issued_at', 'expires_at'] as const

type AssertionClaims = {
  assertion_id: string
  issuer_module_id: typeof ISSUER
  audience: typeof AUDIENCE
  purpose: typeof PURPOSE
  manager_key: 'admin-web::admin-chat'
  request_id: string
  append_to?: SystemAdminChatTurn
  payload_sha256: string
  issued_at: string
  expires_at: string
}
type ReactivationClaims = {
  assertion_id: string
  issuer_module_id: typeof ISSUER
  audience: typeof AUDIENCE
  purpose: typeof REACTIVATION_PURPOSE
  manager_key: 'admin-web::admin-chat'
  issued_at: string
  expires_at: string
}
type ConsumedAssertions = Record<string, string>

function base64Url(value: string | Buffer): string {
  return Buffer.from(value).toString('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_')
}
function decodeJson(part: string): unknown | undefined {
  try { return JSON.parse(Buffer.from(part, 'base64url').toString('utf8')) } catch { return undefined }
}
function exactKeys(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === keys.length && keys.every(key => Object.prototype.hasOwnProperty.call(value, key))
}
function validClaims(value: unknown): value is AssertionClaims {
  if (!exactKeys(value, CLAIM_KEYS) && !(exactKeys(value, [...CLAIM_KEYS, 'append_to']) && isSystemAdminChatTurn(value.append_to))) return false
  const claims = value as Record<string, unknown>
  return typeof claims.assertion_id === 'string' && claims.assertion_id.length > 0
    && claims.issuer_module_id === ISSUER && claims.audience === AUDIENCE && claims.purpose === PURPOSE
    && claims.manager_key === 'admin-web::admin-chat'
    && typeof claims.request_id === 'string' && claims.request_id.length > 0
    && typeof claims.payload_sha256 === 'string' && /^[a-f0-9]{64}$/.test(claims.payload_sha256)
    && typeof claims.issued_at === 'string' && Number.isFinite(Date.parse(claims.issued_at))
    && typeof claims.expires_at === 'string' && Number.isFinite(Date.parse(claims.expires_at))
    && Date.parse(claims.issued_at) <= Date.parse(claims.expires_at)
}
function validReactivationClaims(value: unknown): value is ReactivationClaims {
  if (!exactKeys(value, REACTIVATION_CLAIM_KEYS)) return false
  const claims = value as Record<string, unknown>
  return typeof claims.assertion_id === 'string' && claims.assertion_id.length > 0
    && claims.issuer_module_id === ISSUER && claims.audience === AUDIENCE && claims.purpose === REACTIVATION_PURPOSE
    && claims.manager_key === 'admin-web::admin-chat'
    && typeof claims.issued_at === 'string' && Number.isFinite(Date.parse(claims.issued_at))
    && typeof claims.expires_at === 'string' && Number.isFinite(Date.parse(claims.expires_at))
    && Date.parse(claims.issued_at) <= Date.parse(claims.expires_at)
}
function sign(payload: AssertionClaims | ReactivationClaims, secret: string): string {
  const header = base64Url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }))
  const body = base64Url(JSON.stringify(payload))
  return `${header}.${body}.${base64Url(crypto.createHmac('sha256', secret).update(`${header}.${body}`).digest())}`
}
function verifySignature(token: string, secret: string): unknown | undefined {
  const [header, body, signature, extra] = token.split('.')
  if (!header || !body || !signature || extra) return undefined
  const parsedHeader = decodeJson(header)
  if (!exactKeys(parsedHeader, ['alg', 'typ']) || parsedHeader.alg !== 'HS256' || parsedHeader.typ !== 'JWT') return undefined
  const expected = crypto.createHmac('sha256', secret).update(`${header}.${body}`).digest()
  let actual: Buffer
  try { actual = Buffer.from(signature, 'base64url') } catch { return undefined }
  if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) return undefined
  return decodeJson(body)
}
function verify(token: string, secret: string): AssertionClaims | undefined {
  const claims = verifySignature(token, secret)
  return validClaims(claims) ? claims : undefined
}

/** Issues and atomically consumes opaque Admin Chat assertions. Assertion values never enter chat storage. */
export class AdminChatAssertions {
  private readonly filePath: string
  private consumed: ConsumedAssertions = {}
  private writeTail: Promise<void> = Promise.resolve()

  constructor(private readonly dataDir: string, private readonly secret: string, private readonly now: () => Date = () => new Date()) {
    this.filePath = path.join(dataDir, 'admin-chat-assertions.json')
  }

  async load(): Promise<void> {
    try {
      const raw = await fs.readFile(this.filePath, 'utf8')
      const parsed = JSON.parse(raw) as unknown
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('invalid consumed assertion store')
      const current = this.now().getTime()
      const loaded: ConsumedAssertions = {}
      for (const [id, expiry] of Object.entries(parsed)) {
        if (!id || typeof expiry !== 'string' || !Number.isFinite(Date.parse(expiry))) {
          throw new Error('invalid consumed assertion store')
        }
        if (Date.parse(expiry) > current) loaded[id] = expiry
      }
      this.consumed = loaded
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }

  issue(input: { requestId: string; payloadSha256: string; appendTo?: SystemAdminChatTurn }): string {
    if (!input.requestId || !/^[a-f0-9]{64}$/.test(input.payloadSha256)) throw new Error('invalid assertion input')
    if ('appendTo' in input && !isSystemAdminChatTurn(input.appendTo)) throw new Error('invalid assertion append target')
    const issued = this.now()
    const expires = new Date(issued.getTime() + TTL_SECONDS * 1000)
    return sign({ assertion_id: generateId(), issuer_module_id: ISSUER, audience: AUDIENCE, purpose: PURPOSE,
      manager_key: 'admin-web::admin-chat', request_id: input.requestId, payload_sha256: input.payloadSha256,
      ...(input.appendTo ? { append_to: input.appendTo } : {}), issued_at: issued.toISOString(), expires_at: expires.toISOString() }, this.secret)
  }

  async consume(assertion: string, expected: SystemAdminChatIntakeParams): Promise<{ consumed: true; expires_at: string }> {
    return this.serialize(async () => {
      const claims = verify(assertion, this.secret)
      if (!claims || claims.manager_key !== expected.manager_key || claims.request_id !== expected.request_id || claims.payload_sha256 !== expected.payload_sha256
        || ('append_to' in expected && !isSystemAdminChatTurn(expected.append_to))
        || claims.append_to?.runtime_id !== expected.append_to?.runtime_id || claims.append_to?.episode_id !== expected.append_to?.episode_id) {
        throw new Error('invalid admin chat assertion')
      }
      return this.markConsumed(claims.assertion_id, claims.expires_at)
    })
  }

  /** Issue and immediately consume a session reactivation assertion (no message binding). */
  async issueAndConsumeReactivation(): Promise<{ assertion_id: string; expires_at: string }> {
    return this.serialize(async () => {
      const issued = this.now()
      const expiresAt = new Date(issued.getTime() + TTL_SECONDS * 1000).toISOString()
      const assertionId = generateId()
      const token = sign({
        assertion_id: assertionId,
        issuer_module_id: ISSUER,
        audience: AUDIENCE,
        purpose: REACTIVATION_PURPOSE,
        manager_key: 'admin-web::admin-chat',
        issued_at: issued.toISOString(),
        expires_at: expiresAt,
      }, this.secret)
      const claims = verifySignature(token, this.secret)
      if (!validReactivationClaims(claims)) throw new Error('invalid admin chat reactivation assertion')
      await this.persistConsumed(claims.assertion_id, claims.expires_at)
      return { assertion_id: claims.assertion_id, expires_at: claims.expires_at }
    })
  }

  private async markConsumed(assertionId: string, expiresAt: string): Promise<{ consumed: true; expires_at: string }> {
    const current = this.now().getTime()
    if (Date.parse(expiresAt) <= current) throw new Error('expired admin chat assertion')
    if (this.consumed[assertionId]) throw new Error('consumed admin chat assertion')
    await this.persistConsumed(assertionId, expiresAt)
    return { consumed: true, expires_at: expiresAt }
  }

  private async persistConsumed(assertionId: string, expiresAt: string): Promise<void> {
    const current = this.now().getTime()
    this.consumed[assertionId] = expiresAt
    for (const [id, expiry] of Object.entries(this.consumed)) if (Date.parse(expiry) <= current) delete this.consumed[id]
    await fs.mkdir(this.dataDir, { recursive: true })
    const temporary = `${this.filePath}.tmp-${generateId()}`
    await fs.writeFile(temporary, JSON.stringify(this.consumed), { mode: 0o600 })
    await fs.rename(temporary, this.filePath)
  }

  private async serialize<T>(action: () => Promise<T>): Promise<T> {
    const previous = this.writeTail
    let release!: () => void
    this.writeTail = new Promise<void>(resolve => { release = resolve })
    await previous
    try { return await action() } finally { release() }
  }
}
