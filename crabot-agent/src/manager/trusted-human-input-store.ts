import { promises as fs, type BigIntStats } from 'node:fs'
import type { FileHandle } from 'node:fs/promises'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { ChannelMessage, Friend } from '../types.js'
import { AsyncMutex } from '../workers/async-mutex.js'
import { encodeSegment } from '../workers/harness/ledger-store.js'
import type { ManagerKey } from './types.js'
import type { TrustedHumanInput } from './trusted-human-input.js'

interface Dependencies {
  resolveSender(channelId: string, platformUserId: string): Promise<Friend | null>
  now(): string
}
interface State { version: 1; inputs: TrustedHumanInput[] }
const INPUT_KEYS = ['source_id', 'manager_key', 'sequence', 'received_at', 'identity_status', 'sender_friend_id', 'message']
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
function record(value: unknown): value is Record<string, unknown> { return !!value && typeof value === 'object' && !Array.isArray(value) }
function exact(value: unknown, keys: string[]): value is Record<string, unknown> {
  return record(value) && Object.keys(value).length === keys.length && keys.every(key => Object.prototype.hasOwnProperty.call(value, key))
}
function nonempty(value: unknown): value is string { return typeof value === 'string' && value.trim().length > 0 }
function timestamp(value: unknown): value is string { return typeof value === 'string' && Number.isFinite(Date.parse(value)) }
function assertMessage(key: ManagerKey, value: unknown): asserts value is ChannelMessage {
  if (!record(value) || !nonempty(value.platform_message_id) || !record(value.session) || !record(value.sender) || !record(value.content) || !record(value.features)
    || !nonempty(value.session.channel_id) || !nonempty(value.session.session_id) || !['private', 'group'].includes(String(value.session.type))
    || !nonempty(value.sender.platform_user_id) || typeof value.sender.platform_display_name !== 'string' || !nonempty(value.content.type)
    || (value.content.text !== undefined && typeof value.content.text !== 'string') || typeof value.features.is_mention_crab !== 'boolean' || !timestamp(value.platform_timestamp)) throw new Error('Invalid trusted human input message')
  if (`${value.session.channel_id}::${value.session.session_id}` !== key) throw new Error('Trusted human input target mismatch')
}
function original(message: ChannelMessage): ChannelMessage {
  const { friend_id, ...sender } = message.sender
  const { task_id, ...raw } = message
  // Persist exactly the JSON wire facts; absent optional fields must hash identically after recovery.
  return JSON.parse(JSON.stringify({ ...raw, sender })) as ChannelMessage
}

export const MANAGER_STORE_CACHE_BYTES = 32 * 1024 * 1024

export function fileVersion(stat: BigIntStats): string {
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':')
}

/** Read and version-stamp a JSON file, clearing version on concurrent modification. */
export async function readVersionedJson(target: string): Promise<{ version: string | null; raw: string; bytes: number } | null> {
  let handle: FileHandle | undefined
  let raw: string, before: string, after: string, current: string
  try {
    handle = await fs.open(target, 'r')
    before = fileVersion(await handle.stat({ bigint: true }))
    raw = await handle.readFile('utf8')
    after = fileVersion(await handle.stat({ bigint: true }))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  } finally {
    await handle?.close().catch(() => undefined)
  }
  try {
    current = fileVersion(await fs.stat(target, { bigint: true }))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
  const stable = before === after && after === current
  return { version: stable ? current : null, raw, bytes: Buffer.byteLength(raw, 'utf8') }
}

export function updateLruCache<T extends { readonly bytes: number }>(
  cache: Map<ManagerKey, T>,
  totalBytes: number,
  key: ManagerKey,
  entry: T | null,
  maxBytes = MANAGER_STORE_CACHE_BYTES,
): number {
  const existing = cache.get(key)
  if (existing) {
    cache.delete(key)
    totalBytes -= existing.bytes
  }
  if (!entry || entry.bytes > maxBytes) return totalBytes
  cache.set(key, entry)
  totalBytes += entry.bytes
  while (totalBytes > maxBytes && cache.size > 0) {
    const oldestKey = cache.keys().next().value
    if (oldestKey === undefined) break
    const oldest = cache.get(oldestKey)!
    cache.delete(oldestKey)
    totalBytes -= oldest.bytes
  }
  return totalBytes
}

interface CachedInputs {
  readonly version: string
  readonly state: State
  readonly byId: ReadonlyMap<string, TrustedHumanInput>
  readonly bytes: number
}

/** Not exposed to tools/RPC. Only the authenticated ingress composition may call capture. */
export class TrustedHumanInputStore {
  private readonly locks = new Map<ManagerKey, AsyncMutex>()
  private readonly readCache = new Map<ManagerKey, CachedInputs>()
  private cacheBytes = 0
  constructor(private readonly root: string, private readonly deps: Dependencies) {}
  private mutex(key: ManagerKey): AsyncMutex {
    let mutex = this.locks.get(key)
    if (!mutex) { mutex = new AsyncMutex(); this.locks.set(key, mutex) }
    return mutex
  }
  private file(key: ManagerKey): string { return path.join(this.root, encodeSegment(key), 'request-sources.json') }
  private invalidateCache(key: ManagerKey): void { this.cacheBytes = updateLruCache(this.readCache, this.cacheBytes, key, null) }
  private setCache(key: ManagerKey, entry: CachedInputs): void { this.cacheBytes = updateLruCache(this.readCache, this.cacheBytes, key, entry) }
  async currentVersion(key: ManagerKey): Promise<string | null> {
    return this.mutex(key).run(async () => {
      try { return fileVersion(await fs.stat(this.file(key), { bigint: true })) }
      catch (error) {
        this.invalidateCache(key)
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
        throw error
      }
    })
  }
  async readVersioned(key: ManagerKey): Promise<{ version: string | null; byId: ReadonlyMap<string, TrustedHumanInput>; bytes: number }> {
    return this.mutex(key).run(async () => {
      const { version, byId, bytes } = await this.readCached(key)
      return { version, byId, bytes }
    })
  }
  async list(key: ManagerKey): Promise<TrustedHumanInput[]> {
    return this.mutex(key).run(async () => structuredClone((await this.readCached(key)).state.inputs))
  }
  capture(key: ManagerKey, messages: ReadonlyArray<ChannelMessage>): Promise<TrustedHumanInput[]> {
    const batch = structuredClone(messages), receivedAt = this.deps.now()
    if (!timestamp(receivedAt)) return Promise.reject(new Error('Invalid trusted human input receive time'))
    return this.mutex(key).run(async () => {
      const state = await this.read(key), results: TrustedHumanInput[] = []
      let changed = false
      for (const message of batch) {
        assertMessage(key, message)
        const wireMessage = original(message)
        const existing = state.inputs.find(input => input.message.platform_message_id === message.platform_message_id)
        if (existing) {
          if (!isDeepStrictEqual(original(existing.message), wireMessage)) throw new Error('Trusted human input source conflict')
          results.push(existing); continue
        }
        let status: TrustedHumanInput['identity_status'] = 'unresolved', friendId: string | null = null
        try {
          const friend = await this.deps.resolveSender(message.session.channel_id, message.sender.platform_user_id)
          if (friend === null) status = 'stranger'
          else if (nonempty(friend.id) && friend.channel_identities.some(identity => identity.channel_id === message.session.channel_id && identity.platform_user_id === message.sender.platform_user_id)) {
            status = 'friend'; friendId = friend.id
          }
        } catch { /* Unavailable identity remains explicit; it never inherits a preceding speaker. */ }
        const saved: TrustedHumanInput = {
          source_id: randomUUID(), manager_key: key, sequence: (state.inputs.at(-1)?.sequence ?? 0) + 1,
          received_at: receivedAt, identity_status: status, sender_friend_id: friendId,
          message: { ...wireMessage, sender: { ...wireMessage.sender, ...(friendId ? { friend_id: friendId } : {}) } },
        }
        state.inputs.push(saved); results.push(saved); changed = true
      }
      if (changed) await this.write(key, state)
      return structuredClone(results)
    })
  }
  private async readCached(key: ManagerKey): Promise<{ version: string | null; state: State; byId: ReadonlyMap<string, TrustedHumanInput>; bytes: number }> {
    const target = this.file(key)
    let version: string
    try { version = fileVersion(await fs.stat(target, { bigint: true })) }
    catch (error) {
      this.invalidateCache(key)
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return { version: null, state: { version: 1, inputs: [] }, byId: new Map(), bytes: 0 }
      }
      throw error
    }
    const cached = this.readCache.get(key)
    if (cached && cached.version === version) {
      this.readCache.delete(key)
      this.readCache.set(key, cached)
      return cached
    }
    let loaded: { version: string | null; raw: string; bytes: number } | null
    try { loaded = await readVersionedJson(target) }
    catch (error) { this.invalidateCache(key); throw error }
    if (!loaded) {
      this.invalidateCache(key)
      return { version: null, state: { version: 1, inputs: [] }, byId: new Map(), bytes: 0 }
    }
    let state: State
    try { state = TrustedHumanInputStore.decodeState(key, JSON.parse(loaded.raw)) }
    catch (error) { this.invalidateCache(key); throw error }
    const byId = new Map(state.inputs.map(input => [input.source_id, input]))
    const entry: CachedInputs = { version: loaded.version ?? version, state, byId, bytes: loaded.bytes }
    if (loaded.version !== null) this.setCache(key, entry)
    else this.invalidateCache(key)
    return { version: loaded.version, state, byId, bytes: loaded.bytes }
  }
  static decodeState(key: ManagerKey, value: unknown): State {
    if (!exact(value, ['version', 'inputs']) || value.version !== 1 || !Array.isArray(value.inputs)) throw new Error('Unsupported trusted human input store')
    const ids = new Set<string>(), messages = new Set<string>()
    let sequence = 0
    for (const input of value.inputs) {
      if (!exact(input, INPUT_KEYS) || typeof input.source_id !== 'string' || !uuid.test(input.source_id) || input.manager_key !== key || !Number.isSafeInteger(input.sequence)
        || (input.sequence as number) <= sequence || !timestamp(input.received_at) || !['friend', 'stranger', 'unresolved'].includes(String(input.identity_status))) throw new Error('Invalid trusted human input record')
      assertMessage(key, input.message)
      if (input.identity_status === 'friend' ? !nonempty(input.sender_friend_id) || input.message.sender.friend_id !== input.sender_friend_id : input.sender_friend_id !== null || input.message.sender.friend_id !== undefined) throw new Error('Invalid trusted human input sender')
      if (ids.has(input.source_id) || messages.has(input.message.platform_message_id)) throw new Error('Duplicate trusted human input source')
      ids.add(input.source_id); messages.add(input.message.platform_message_id); sequence = input.sequence as number
    }
    return value as unknown as State
  }
  private async read(key: ManagerKey): Promise<State> {
    let value: unknown
    try { value = JSON.parse(await fs.readFile(this.file(key), 'utf8')) }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { version: 1, inputs: [] }; throw error }
    return TrustedHumanInputStore.decodeState(key, value)
  }
  private async write(key: ManagerKey, state: State): Promise<void> {
    this.invalidateCache(key)
    const target = this.file(key), temporary = `${target}.${randomUUID()}.tmp`
    await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 })
    try {
      const handle = await fs.open(temporary, 'wx', 0o600)
      try { await handle.writeFile(JSON.stringify(state)); await handle.sync() } finally { await handle.close() }
      await fs.rename(temporary, target)
    } catch (error) { await fs.rm(temporary, { force: true }).catch(() => undefined); throw error }
  }
}
