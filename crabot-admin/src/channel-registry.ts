import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import fsSync from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import semver from 'semver'
import {
  BUILTIN_CHANNEL_CATALOG,
  CHANNEL_HOST_API,
  isValidChannelPackageName,
  isValidImplementationId,
  type ChannelCatalogItem,
} from './channel-catalog.js'
import { assertTrustedRegistryOrigin, CHANNEL_NPM_REGISTRY, type FetchMetadataOptions } from './channel-package.js'

export const CHANNEL_REGISTRY_PACKAGE_NAME = '@crabot/channel-registry'
export const CHANNEL_REGISTRY_SCHEMA_VERSION = 1

const DEFAULT_REGISTRY_TIMEOUT_MS = 15_000
const MAX_TARBALL_BYTES = 2 * 1024 * 1024
const MAX_DECOMPRESSED_BYTES = 5 * 1024 * 1024

export const CHANNEL_REGISTRY_PUBLIC_KEYS: Readonly<Record<string, string>> = {
  'key-2026-primary': [
    '-----BEGIN PUBLIC KEY-----',
    'MCowBQYDK2VwAyEAgEF+8/+ePT/HjHDCA18ErYKcyo8b+4MVe/1q/Ztsx/k=',
    '-----END PUBLIC KEY-----',
    '',
  ].join('\n'),
  'key-2026-backup': [
    '-----BEGIN PUBLIC KEY-----',
    'MCowBQYDK2VwAyEASZZTl5QzBIULSCnKDu9MJQ60Gp7PzDs5SRIJ4Ia6k4s=',
    '-----END PUBLIC KEY-----',
    '',
  ].join('\n'),
}

export interface SignedRegistryEnvelope {
  schema_version: 1
  key_id: string
  payload_base64: string
  signature: string
}

export interface OfficialChannelCatalogSpec {
  implementation_id: string
  platform: string
  name: string
  package_name: string
  baseline_version: string
  compatible_range: string
  host_api: number
  description?: string
  experimental?: boolean
  i18n?: Record<string, { name?: string; description?: string }>
}

export interface ChannelRegistryPayload {
  schema_version: 1
  serial: number
  published_at: string
  revoked_key_ids?: string[]
  channels: OfficialChannelCatalogSpec[]
  revoked_versions?: Record<string, string[]>
}

export interface VerifiedChannelRegistry {
  envelope: SignedRegistryEnvelope
  payload: ChannelRegistryPayload
}

interface CachedRegistryRecord {
  schema_version: 1
  refreshed_at: string
  registry_version: string
  envelope: SignedRegistryEnvelope
}

export interface EffectiveChannelCatalog {
  items: ChannelCatalogItem[]
  revokedVersions: Record<string, string[]>
  serial?: number
  refreshedAt?: string
}

export interface ChannelRegistryStoreOptions {
  publicKeys?: Readonly<Record<string, string>>
  packageName?: string
}

function assertTrustedOrigin(actualUrl: string | undefined, allowedOrigin: string): void {
  assertTrustedRegistryOrigin(actualUrl, allowedOrigin, 'Channel registry escaped its registry')
}

function parseTarString(buf: Buffer, start: number, end: number): string {
  const slice = buf.subarray(start, end)
  const zero = slice.indexOf(0)
  return slice.subarray(0, zero === -1 ? slice.length : zero).toString('utf8')
}

function parseTarOctal(buf: Buffer, start: number, end: number): number {
  const raw = parseTarString(buf, start, end).trim()
  if (!raw) return 0
  if (!/^[0-7]+$/.test(raw)) throw new Error('Invalid tar entry size')
  const value = Number.parseInt(raw, 8)
  if (!Number.isSafeInteger(value) || value < 0) throw new Error('Invalid tar entry size')
  return value
}

function parsePaxPath(data: Buffer): string | undefined {
  let offset = 0
  while (offset < data.length) {
    const space = data.indexOf(0x20, offset)
    if (space === -1) break
    const len = Number.parseInt(data.subarray(offset, space).toString('ascii'), 10)
    if (!Number.isInteger(len) || len <= 0 || offset + len > data.length) break
    const record = data.subarray(space + 1, offset + len).toString('utf8').replace(/\n$/, '')
    const eq = record.indexOf('=')
    if (eq !== -1 && record.slice(0, eq) === 'path') {
      return record.slice(eq + 1)
    }
    offset += len
  }
  return undefined
}

/** 从内存中的 .tgz 缓冲区安全提取指定路径文件内容，不落盘且限制解压大小。 */
export function extractFileFromTarGz(tgzBuffer: Buffer, targetPaths: readonly string[]): Buffer {
  const tar = zlib.gunzipSync(tgzBuffer, { maxOutputLength: MAX_DECOMPRESSED_BYTES })
  const targets = new Set(targetPaths.map(p => p.replace(/^\.\//, '')))
  let offset = 0
  let nextPaxPath: string | undefined
  let nextLongName: string | undefined

  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512)
    if (header.every(byte => byte === 0)) break

    const size = parseTarOctal(header, 124, 136)
    const typeFlag = String.fromCharCode(header[156])
    const name = parseTarString(header, 0, 100)
    const magic = parseTarString(header, 257, 263)
    const prefix = magic.startsWith('ustar') ? parseTarString(header, 345, 500) : ''
    const ustarPath = prefix ? `${prefix}/${name}` : name

    const dataStart = offset + 512
    const dataEnd = dataStart + size
    if (dataEnd > tar.length) throw new Error('Truncated tar archive')

    if (typeFlag === 'x') {
      const paxPath = parsePaxPath(tar.subarray(dataStart, dataEnd))
      if (paxPath !== undefined) nextPaxPath = paxPath
    } else if (typeFlag === 'L') {
      nextLongName = tar.subarray(dataStart, dataEnd).toString('utf8').replace(/\0.*$/, '')
    } else if (typeFlag !== 'g') {
      const resolvedPath = (nextPaxPath ?? nextLongName ?? ustarPath).replace(/^\.\//, '')
      nextPaxPath = undefined
      nextLongName = undefined
      if ((typeFlag === '0' || typeFlag === '\0') && targets.has(resolvedPath)) {
        return Buffer.from(tar.subarray(dataStart, dataEnd))
      }
    }

    offset = dataStart + Math.ceil(size / 512) * 512
  }

  throw new Error('Target file not found in registry tarball')
}

/** 校验 tarball 的 npm sha512 integrity 摘要。 */
export function verifyTarballIntegrity(buffer: Buffer, integrity: string): boolean {
  if (typeof integrity !== 'string' || !integrity.startsWith('sha512-')) return false
  const expected = Buffer.from(integrity.slice('sha512-'.length), 'base64')
  if (expected.length !== 64) return false
  const actual = crypto.createHash('sha512').update(buffer).digest()
  return crypto.timingSafeEqual(actual, expected)
}

function validateChannelI18n(
  raw: unknown,
  implementationId: string,
): Record<string, { name?: string; description?: string }> | undefined {
  if (raw === undefined) return undefined
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`Invalid i18n map for ${implementationId}`)
  }
  const out: Record<string, { name?: string; description?: string }> = {}
  for (const [localeKey, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!localeKey.trim() || !value || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error(`Invalid i18n entry for ${implementationId}:${localeKey}`)
    }
    const entry = value as Record<string, unknown>
    if (entry.name !== undefined && typeof entry.name !== 'string') {
      throw new Error(`Invalid i18n name for ${implementationId}:${localeKey}`)
    }
    if (entry.description !== undefined && typeof entry.description !== 'string') {
      throw new Error(`Invalid i18n description for ${implementationId}:${localeKey}`)
    }
    const normalized: { name?: string; description?: string } = {}
    if (typeof entry.name === 'string') normalized.name = entry.name
    if (typeof entry.description === 'string') normalized.description = entry.description
    if (normalized.name !== undefined || normalized.description !== undefined) {
      out[localeKey] = normalized
    }
  }
  return Object.keys(out).length > 0 ? out : undefined
}

function mergeChannelI18n(
  base: Record<string, { name?: string; description?: string }> | undefined,
  override: Record<string, { name?: string; description?: string }> | undefined,
): Record<string, { name?: string; description?: string }> | undefined {
  if (!base && !override) return undefined
  const merged: Record<string, { name?: string; description?: string }> = {}
  for (const [localeKey, value] of Object.entries(base ?? {})) {
    merged[localeKey] = { ...value }
  }
  for (const [localeKey, value] of Object.entries(override ?? {})) {
    merged[localeKey] = { ...merged[localeKey], ...value }
  }
  return Object.keys(merged).length > 0 ? merged : undefined
}

function validateChannelSpec(entry: unknown): OfficialChannelCatalogSpec {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    throw new Error('Invalid channel entry in registry manifest')
  }
  const ch = entry as Record<string, unknown>
  if (typeof ch.implementation_id !== 'string' || !isValidImplementationId(ch.implementation_id)) {
    throw new Error('Invalid implementation_id in registry manifest')
  }
  if (typeof ch.platform !== 'string' || !ch.platform.trim()) {
    throw new Error(`Invalid platform for ${ch.implementation_id}`)
  }
  if (typeof ch.name !== 'string' || !ch.name.trim()) {
    throw new Error(`Invalid name for ${ch.implementation_id}`)
  }
  if (typeof ch.package_name !== 'string' || !isValidChannelPackageName(ch.package_name)) {
    throw new Error(`Invalid package_name for ${ch.implementation_id}`)
  }
  if (typeof ch.baseline_version !== 'string') {
    throw new Error(`Invalid baseline_version for ${ch.implementation_id}`)
  }
  const parsedBaseline = semver.parse(ch.baseline_version)
  if (!parsedBaseline || parsedBaseline.version !== ch.baseline_version || parsedBaseline.prerelease.length > 0) {
    throw new Error(`Invalid baseline_version for ${ch.implementation_id}`)
  }
  if (typeof ch.compatible_range !== 'string' || !ch.compatible_range.trim() || semver.validRange(ch.compatible_range) === null) {
    throw new Error(`Invalid compatible_range for ${ch.implementation_id}`)
  }
  if (typeof ch.host_api !== 'number' || !Number.isInteger(ch.host_api) || ch.host_api < 1) {
    throw new Error(`Invalid host_api for ${ch.implementation_id}`)
  }
  if (ch.description !== undefined && typeof ch.description !== 'string') {
    throw new Error(`Invalid description for ${ch.implementation_id}`)
  }
  if (ch.experimental !== undefined && typeof ch.experimental !== 'boolean') {
    throw new Error(`Invalid experimental flag for ${ch.implementation_id}`)
  }
  const i18n = validateChannelI18n(ch.i18n, ch.implementation_id)
  return {
    implementation_id: ch.implementation_id,
    platform: ch.platform,
    name: ch.name,
    package_name: ch.package_name,
    baseline_version: ch.baseline_version,
    compatible_range: ch.compatible_range,
    host_api: ch.host_api,
    ...(ch.description !== undefined ? { description: ch.description } : {}),
    ...(ch.experimental !== undefined ? { experimental: ch.experimental } : {}),
    ...(i18n !== undefined ? { i18n } : {}),
  }
}

function validateRegistryPayload(raw: unknown, signingKeyId: string, minSerial?: number): ChannelRegistryPayload {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Invalid registry payload')
  }
  const payload = raw as Record<string, unknown>
  if (payload.schema_version !== CHANNEL_REGISTRY_SCHEMA_VERSION) {
    throw new Error('Unsupported registry payload schema_version')
  }
  if (typeof payload.serial !== 'number' || !Number.isInteger(payload.serial) || payload.serial < 1) {
    throw new Error('Registry payload serial must be a positive integer')
  }
  if (minSerial !== undefined && payload.serial < minSerial) {
    throw new Error('Registry manifest rollback rejected')
  }
  if (typeof payload.published_at !== 'string' || !payload.published_at.trim() || Number.isNaN(Date.parse(payload.published_at))) {
    throw new Error('Invalid published_at in registry manifest')
  }

  let revokedKeyIds: string[] | undefined
  if (payload.revoked_key_ids !== undefined) {
    if (!Array.isArray(payload.revoked_key_ids) || payload.revoked_key_ids.some(id => typeof id !== 'string' || !id.trim())) {
      throw new Error('Invalid revoked_key_ids in registry manifest')
    }
    revokedKeyIds = [...payload.revoked_key_ids]
    if (revokedKeyIds.includes(signingKeyId)) {
      throw new Error('Registry manifest signed with a key revoked by its own payload')
    }
  }

  if (!Array.isArray(payload.channels) || payload.channels.length === 0) {
    throw new Error('Registry manifest channels must be non-empty')
  }
  const seenImpls = new Set<string>()
  const seenPackages = new Set<string>()
  const channels = payload.channels.map(entry => {
    const spec = validateChannelSpec(entry)
    if (seenImpls.has(spec.implementation_id)) throw new Error(`Duplicate implementation_id: ${spec.implementation_id}`)
    if (seenPackages.has(spec.package_name)) throw new Error(`Duplicate package_name: ${spec.package_name}`)
    seenImpls.add(spec.implementation_id)
    seenPackages.add(spec.package_name)
    return spec
  })

  let revokedVersions: Record<string, string[]> | undefined
  if (payload.revoked_versions !== undefined) {
    if (!payload.revoked_versions || typeof payload.revoked_versions !== 'object' || Array.isArray(payload.revoked_versions)) {
      throw new Error('Invalid revoked_versions in registry manifest')
    }
    revokedVersions = {}
    for (const [pkg, versions] of Object.entries(payload.revoked_versions)) {
      if (!isValidChannelPackageName(pkg) || !Array.isArray(versions)) {
        throw new Error('Invalid revoked_versions entry in registry manifest')
      }
      const cleanVersions: string[] = []
      for (const version of versions) {
        if (typeof version !== 'string' || semver.parse(version)?.version !== version) {
          throw new Error('Invalid version in revoked_versions')
        }
        cleanVersions.push(version)
      }
      revokedVersions[pkg] = cleanVersions
    }
  }

  return {
    schema_version: 1,
    serial: payload.serial,
    published_at: payload.published_at,
    ...(revokedKeyIds !== undefined ? { revoked_key_ids: revokedKeyIds } : {}),
    channels,
    ...(revokedVersions !== undefined ? { revoked_versions: revokedVersions } : {}),
  }
}

/** 验证 Ed25519 签名目录信封与反回滚单调版本号，不设硬过期时间阻断断网用户。 */
export function verifySignedRegistryEnvelope(
  envelope: unknown,
  options: {
    publicKeys?: Readonly<Record<string, string>>
    minSerial?: number
    revokedKeyIds?: readonly string[]
  } = {},
): VerifiedChannelRegistry {
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) {
    throw new Error('Invalid registry envelope')
  }
  const env = envelope as Record<string, unknown>
  if (env.schema_version !== CHANNEL_REGISTRY_SCHEMA_VERSION) {
    throw new Error('Unsupported registry envelope schema_version')
  }
  const publicKeys = options.publicKeys ?? CHANNEL_REGISTRY_PUBLIC_KEYS
  if (typeof env.key_id !== 'string' || !Object.prototype.hasOwnProperty.call(publicKeys, env.key_id)) {
    throw new Error('Unknown registry signing key_id')
  }
  if (options.revokedKeyIds?.includes(env.key_id)) {
    throw new Error('Registry signing key_id has been revoked')
  }
  if (typeof env.payload_base64 !== 'string' || !env.payload_base64 || typeof env.signature !== 'string' || !env.signature) {
    throw new Error('Missing registry envelope payload or signature')
  }

  const payloadBytes = Buffer.from(env.payload_base64, 'base64')
  const signatureBytes = Buffer.from(env.signature, 'base64')
  if (payloadBytes.length === 0 || signatureBytes.length !== 64) {
    throw new Error('Invalid registry envelope encoding')
  }
  const verified = crypto.verify(null, payloadBytes, publicKeys[env.key_id], signatureBytes)
  if (!verified) {
    throw new Error('Registry manifest signature verification failed')
  }

  const parsedPayload = JSON.parse(payloadBytes.toString('utf8')) as unknown
  const payload = validateRegistryPayload(parsedPayload, env.key_id, options.minSerial)

  return {
    envelope: {
      schema_version: 1,
      key_id: env.key_id,
      payload_base64: env.payload_base64,
      signature: env.signature,
    },
    payload,
  }
}

function selectLatestRegistryVersion(versions: Record<string, unknown>): {
  version: string
  tarball: string
  integrity: string
} {
  const candidates: Array<{ version: string; tarball: string; integrity: string }> = []
  for (const [version, metadata] of Object.entries(versions)) {
    const parsed = semver.parse(version)
    if (!parsed || parsed.version !== version || parsed.prerelease.length > 0) continue
    if (!metadata || typeof metadata !== 'object') continue
    const meta = metadata as { deprecated?: unknown; crabot?: unknown; dist?: unknown }
    if (meta.deprecated) continue
    const crabot = meta.crabot as { registry_schema?: unknown } | undefined
    if (!crabot || typeof crabot !== 'object' || crabot.registry_schema !== CHANNEL_REGISTRY_SCHEMA_VERSION) continue
    const dist = meta.dist as { tarball?: unknown; integrity?: unknown } | undefined
    if (!dist || typeof dist !== 'object' || typeof dist.tarball !== 'string' || typeof dist.integrity !== 'string') continue
    candidates.push({ version, tarball: dist.tarball, integrity: dist.integrity })
  }
  candidates.sort((a, b) => semver.rcompare(a.version, b.version))
  if (candidates.length === 0) {
    throw new Error('No compatible official channel registry package version found')
  }
  return candidates[0]
}

export class ChannelRegistryStore {
  private readonly publicKeys: Readonly<Record<string, string>>
  private readonly packageName: string
  private cacheWrites: Promise<unknown> = Promise.resolve()
  private pendingRefresh?: Promise<EffectiveChannelCatalog>

  constructor(private readonly directory: string, options: ChannelRegistryStoreOptions = {}) {
    this.publicKeys = options.publicKeys ?? CHANNEL_REGISTRY_PUBLIC_KEYS
    this.packageName = options.packageName ?? CHANNEL_REGISTRY_PACKAGE_NAME
  }

  private cachePath(): string {
    return path.join(this.directory, 'registry-manifest.json')
  }

  private loadCachedRecordSync(): { record: CachedRegistryRecord; verified: VerifiedChannelRegistry } | undefined {
    try {
      const raw = fsSync.readFileSync(this.cachePath(), 'utf8')
      const parsed = JSON.parse(raw) as Partial<CachedRegistryRecord>
      if (parsed?.schema_version !== 1 || !parsed.envelope || typeof parsed.refreshed_at !== 'string') {
        console.warn('[ChannelRegistryStore] Invalid registry-manifest.json schema, falling back to builtin catalog')
        return undefined
      }
      const verified = verifySignedRegistryEnvelope(parsed.envelope, { publicKeys: this.publicKeys })
      return {
        record: {
          schema_version: 1,
          refreshed_at: parsed.refreshed_at,
          registry_version: typeof parsed.registry_version === 'string' ? parsed.registry_version : '',
          envelope: verified.envelope,
        },
        verified,
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        console.warn('[ChannelRegistryStore] Failed to load cached registry manifest, falling back to builtin catalog')
      }
      return undefined
    }
  }

  /** 读取经离线验签的缓存清单与内置 6 渠道目录合并后的有效官方目录。 */
  getEffectiveCatalogSync(): EffectiveChannelCatalog {
    const merged = new Map<string, ChannelCatalogItem>()
    for (const builtin of BUILTIN_CHANNEL_CATALOG) {
      merged.set(builtin.implementation_id, { ...builtin })
    }

    const cached = this.loadCachedRecordSync()
    if (!cached) {
      return { items: [...merged.values()], revokedVersions: {} }
    }

    const { verified, record } = cached
    for (const spec of verified.payload.channels) {
      if (spec.host_api !== CHANNEL_HOST_API) continue
      const existing = merged.get(spec.implementation_id)
      const description = spec.description ?? existing?.description
      const experimental = spec.experimental ?? existing?.experimental
      const i18n = mergeChannelI18n(existing?.i18n, spec.i18n)
      merged.set(spec.implementation_id, {
        platform: spec.platform,
        name: spec.name,
        implementation_id: spec.implementation_id,
        package_name: spec.package_name,
        baseline_version: spec.baseline_version,
        compatible_range: spec.compatible_range,
        host_api: spec.host_api,
        version: spec.baseline_version,
        ...(description !== undefined ? { description } : {}),
        ...(experimental !== undefined ? { experimental } : {}),
        ...(i18n !== undefined ? { i18n } : {}),
      })
    }

    const revokedVersions: Record<string, string[]> = {}
    for (const [pkg, versions] of Object.entries(verified.payload.revoked_versions ?? {})) {
      revokedVersions[pkg] = [...versions]
    }

    return {
      items: [...merged.values()],
      revokedVersions,
      serial: verified.payload.serial,
      refreshedAt: record.refreshed_at,
    }
  }

  private async writeCache(record: CachedRegistryRecord): Promise<void> {
    const operation = this.cacheWrites.then(async () => {
      await fs.mkdir(this.directory, { recursive: true })
      const target = this.cachePath()
      const tmp = `${target}.tmp-${process.pid}-${Date.now()}`
      try {
        await fs.writeFile(tmp, JSON.stringify(record, null, 2), 'utf8')
        await fs.rename(tmp, target)
      } finally {
        await fs.rm(tmp, { force: true })
      }
    })
    this.cacheWrites = operation.catch(() => {})
    return operation
  }

  /** 显式从国内 npm 源拉取 @crabot/channel-registry，验真后原子刷新本地目录缓存。 */
  async refresh(options: FetchMetadataOptions = {}): Promise<EffectiveChannelCatalog> {
    if (this.pendingRefresh) return this.pendingRefresh
    const refreshTask = this.performRefresh(options).finally(() => {
      this.pendingRefresh = undefined
    })
    this.pendingRefresh = refreshTask
    return refreshTask
  }

  private async performRefresh(options: FetchMetadataOptions): Promise<EffectiveChannelCatalog> {
    const registry = (options.registry ?? CHANNEL_NPM_REGISTRY).replace(/\/+$/, '')
    const allowedOrigin = new URL(registry).origin
    const fetchFn = options.fetch ?? globalThis.fetch
    const timeoutMs = options.timeoutMs ?? DEFAULT_REGISTRY_TIMEOUT_MS

    const metadataUrl = `${registry}/${encodeURIComponent(this.packageName)}`
    const metadataController = new AbortController()
    const metadataTimer = setTimeout(() => metadataController.abort(), timeoutMs)
    let selected: { version: string; tarball: string; integrity: string }
    try {
      const response = await fetchFn(metadataUrl, {
        headers: { Accept: 'application/json' },
        signal: metadataController.signal,
      })
      assertTrustedOrigin(response.url, allowedOrigin)
      if (!response.ok) throw new Error(`Registry metadata HTTP ${response.status}`)
      const payload = await response.json() as { versions?: Record<string, unknown> }
      if (!payload || typeof payload !== 'object' || !payload.versions || typeof payload.versions !== 'object') {
        throw new Error('Invalid Channel registry package metadata')
      }
      selected = selectLatestRegistryVersion(payload.versions)
    } finally {
      clearTimeout(metadataTimer)
    }

    assertTrustedOrigin(selected.tarball, allowedOrigin)

    const tarballController = new AbortController()
    const tarballTimer = setTimeout(() => tarballController.abort(), timeoutMs)
    let tgzBuffer: Buffer
    try {
      const response = await fetchFn(selected.tarball, { signal: tarballController.signal })
      assertTrustedOrigin(response.url, allowedOrigin)
      if (!response.ok) throw new Error(`Registry tarball HTTP ${response.status}`)
      const contentLength = response.headers?.get?.('content-length')
      if (contentLength !== null && contentLength !== undefined) {
        const declared = Number(contentLength)
        if (Number.isFinite(declared) && declared > MAX_TARBALL_BYTES) {
          throw new Error('Registry tarball exceeds size limit')
        }
      }
      tgzBuffer = Buffer.from(await response.arrayBuffer())
      if (tgzBuffer.length > MAX_TARBALL_BYTES) {
        throw new Error('Registry tarball exceeds size limit')
      }
    } finally {
      clearTimeout(tarballTimer)
    }

    if (!verifyTarballIntegrity(tgzBuffer, selected.integrity)) {
      throw new Error('Registry tarball integrity mismatch')
    }

    const envelopeBytes = extractFileFromTarGz(tgzBuffer, ['package/manifest.signed.json', 'manifest.signed.json'])
    const rawEnvelope = JSON.parse(envelopeBytes.toString('utf8')) as unknown
    const cached = this.loadCachedRecordSync()
    const verified = verifySignedRegistryEnvelope(rawEnvelope, {
      publicKeys: this.publicKeys,
      minSerial: cached?.verified.payload.serial,
      revokedKeyIds: cached?.verified.payload.revoked_key_ids,
    })

    const refreshedAt = new Date().toISOString()
    await this.writeCache({
      schema_version: 1,
      refreshed_at: refreshedAt,
      registry_version: selected.version,
      envelope: verified.envelope,
    })

    return this.getEffectiveCatalogSync()
  }
}
