/**
 * ManagerSessionStore —— manager loop 会话状态持久化(protocol-agent-v3 §4):
 * 每 ManagerKey 一个目录,state.json 存对话历史/摘要,episodes/<episodeId>.jsonl 存
 * in-flight 诊断日志。参照 src/workers/harness/ledger-store.ts 的写法:tmp+rename 保
 * 落盘原子性,一把互斥锁保读-改-写/并发写安全。
 *
 * 目录名编码复用 ledger-store 的 encodeSegment/decodeSegment（通用段编码），处理
 * ManagerKey 里的 `::` 与其它非法字符。
 */

import { promises as fs } from 'fs'
import { writeFileSync, renameSync, unlinkSync, readFileSync, openSync, fsyncSync, closeSync } from 'fs'
import { join, dirname } from 'path'
import { randomUUID, createHash } from 'crypto'
import { isDeepStrictEqual } from 'node:util'
import { boundedReceiptReader } from './bounded-receipt-reader.js'
import { humanInputKey } from './system-channel-source.js'
import { isSystemAdminChatTurn } from 'crabot-shared/dist/system-admin-chat-intake.js'
import type { DailyReflectionState } from './daily-reflection-types'
import { retentionPath } from '../core/retention-files'
import { AsyncMutex } from '../workers/async-mutex'
import { encodeSegment, decodeSegment } from '../workers/harness/ledger-store'
import type { ManagerKey, ManagerSessionState } from './types'
import { normalizeImageRefs } from './image-vision'
import type { EngineMessage } from '../engine/index.js'
import type { ManagerResumeCheckpoint } from './resume-checkpoint.js'
import type { TimedWakeEnvelope } from './loop.js'
import { assertToolMessageIntegrity, completeToolUseMessages, unknownToolResult } from '../engine/tool-message-integrity.js'

const STATE_FILE = 'state.json'
const EPISODES_DIR = 'episodes'
const CHECKPOINT_FILE = 'running.json'
const PENDING_DELEGATIONS_FILE = 'pending-delegations.json'

export interface PendingDelegationCallSummary {
  readonly call_id: string
  readonly name: 'spawn_worker' | 'send_to_worker'
  readonly target: string
  readonly summary: string
}

export interface PendingDelegationRecord {
  readonly review_id: string
  readonly episode_id: string
  readonly phase: 'reviewing' | 'dispatching'
  readonly created_at: string
  readonly calls: ReadonlyArray<PendingDelegationCallSummary>
}

function isValidPendingDelegationRecord(value: unknown): value is PendingDelegationRecord {
  if (!value || typeof value !== 'object') return false
  const rec = value as Record<string, unknown>
  return typeof rec.review_id === 'string' && rec.review_id.length > 0
    && typeof rec.episode_id === 'string' && rec.episode_id.length > 0
    && (rec.phase === 'reviewing' || rec.phase === 'dispatching')
    && typeof rec.created_at === 'string' && rec.created_at.length > 0
    && Array.isArray(rec.calls)
}

const EPISODE_SCAN_YIELD_INTERVAL = 256
const EPISODE_DELETE_BATCH_SIZE = 32

function receiptDirectories(file: string): string[] {
  const session = dirname(file)
  const managers = dirname(session)
  return [session, managers, dirname(managers)]
}

async function writeJsonAtomic(path: string, data: unknown, mode?: number, durable = false): Promise<void> {
  const tmpPath = join(dirname(path), `.tmp-${randomUUID()}.json`)
  try {
    await fs.writeFile(tmpPath, JSON.stringify(data, null, 2), { encoding: 'utf-8', mode, flush: durable })
    await fs.rename(tmpPath, path)
    for (const directory of durable ? receiptDirectories(path) : []) {
      const dir = await fs.open(directory, 'r')
      try { await dir.sync() } finally { await dir.close() }
    }
  } finally {
    await fs.unlink(tmpPath).catch(() => {})
  }
}

/** Retain a complete call/results group if any of its messages belongs to this episode. */
function incrementalEpisodeMessages(messages: ReadonlyArray<EngineMessage>, historicalIds: ReadonlySet<string>): EngineMessage[] {
  const selected = new Set(messages.filter(message => !historicalIds.has(message.id)).map(message => message.id))
  for (let index = 0; index < messages.length; index++) {
    const message = messages[index]
    if (message.role !== 'assistant' || !message.content.some(block => block.type === 'tool_use')) continue
    const group = [message.id]
    while (index + 1 < messages.length && 'toolResults' in messages[index + 1]) group.push(messages[++index].id)
    if (group.some(id => selected.has(id))) group.forEach(id => selected.add(id))
  }
  return messages.filter(message => selected.has(message.id))
}

export class ManagerSessionStore {
  readonly debugEpisodeLogs = process.env.CRABOT_DEBUG === '1'
  private readonly rootDir: string
  private readonly mutexes = new Map<ManagerKey, AsyncMutex>()
  private readonly retentionMutex = new AsyncMutex()
  // A failed directory sync can leave renamed bytes visible without a confirmed publication.
  private readonly unconfirmedChannelFiles = new Set<string>()

  constructor(rootDir: string) {
    this.rootDir = rootDir
  }

  /** 不存在的 key 返回空态,不建目录;坏 JSON 抛明确错误(不静默当空,否则会覆盖历史) */
  async load(key: ManagerKey): Promise<ManagerSessionState> {
    return this.getMutex(key).run(() => this.loadUnlocked(key))
  }

  private async loadUnlocked(key: ManagerKey): Promise<ManagerSessionState> {
    const statePath = this.statePathFor(key)
    let raw: Buffer
    try {
      raw = await fs.readFile(statePath)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return { key, recent: [], foldedCount: 0 }
      }
      throw err
    }
    let parsed: ManagerSessionState
    try {
      parsed = JSON.parse(raw.toString('utf-8')) as ManagerSessionState
    } catch (err) {
      throw new Error(
        `[ManagerSessionStore] state.json 损坏(非法 JSON),拒绝当作空状态处理: ${statePath}: ${(err as Error).message}`
      )
    }
    const incomplete = completeToolUseMessages(parsed.recent)
    if (incomplete.some((message, index) => message !== parsed.recent[index])) {
      const checkpoint = await this.loadCheckpoint(key)
      if (checkpoint) completeToolUseMessages(checkpoint.state.recent)
      const recent = completeToolUseMessages(parsed.recent, block => {
        // A matching checkpoint's real result is stronger evidence than a synthetic unknown.
        const recordedCall = checkpoint?.state.recent.flatMap(message => message.role === 'assistant'
          ? message.content.filter(candidate => candidate.type === 'tool_use') : [])
          .find(candidate => candidate.type === 'tool_use' && candidate.id === block.id
            && candidate.name === block.name && isDeepStrictEqual(candidate.input, block.input))
        const recordedResult = recordedCall && checkpoint?.state.recent.flatMap(message =>
          'toolResults' in message ? message.toolResults : []).find(result => result.tool_use_id === block.id)
        if (recordedResult) return recordedResult
        const finished = checkpoint?.tools.find(event => event.type === 'tool_finished'
          && event.toolUseId === block.id && event.name === block.name && isDeepStrictEqual(event.input, block.input))
        return finished?.type === 'tool_finished'
          ? { tool_use_id: block.id, content: finished.output, is_error: finished.isError }
          : unknownToolResult(block)
      })
      const mode = (await fs.stat(statePath)).mode & 0o777
      const backup = `${statePath}.bak-tool-history-${createHash('sha256').update(raw).digest('hex').slice(0, 16)}`
      let handle: Awaited<ReturnType<typeof fs.open>> | undefined
      try {
        handle = await fs.open(backup, 'wx', mode & 0o600)
        await handle.writeFile(raw)
        await handle.sync()
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      } finally {
        await handle?.close()
      }
      if (!(await fs.readFile(backup)).equals(raw) || ((await fs.stat(backup)).mode & 0o777 & ~mode) !== 0) {
        throw new Error(`[ManagerSessionStore] tool history backup verification failed: ${backup}`)
      }
      parsed = { ...parsed, recent }
      await this.writeState(statePath, parsed, mode)
    }
    // 旧结构兼容:29a25d08 写出的 imageRefs 是 {message_id, paths},归一化为 images 形态
    return parsed.imageRefs ? { ...parsed, imageRefs: normalizeImageRefs(parsed.imageRefs) } : parsed
  }

  /**
   * 最小 session identity 的原子持久化（P6-A §3.2/§6.2）：
   * 在为某 Manager 创建首个 episode trace 前调用；已存在时不动历史。
   * 保证首个 episode 即使后续步骤失败/进程重启，Manager 仍可从磁盘枚举。
   */
  async ensureSession(key: ManagerKey): Promise<void> {
    const mutex = this.getMutex(key)
    await mutex.run(async () => {
      const statePath = this.statePathFor(key)
      try {
        await fs.access(statePath)
        return
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
      }
      await fs.mkdir(this.dirFor(key), { recursive: true })
      const initial: ManagerSessionState = { key, recent: [], foldedCount: 0 }
      await writeJsonAtomic(statePath, initial)
    })
  }

  /**
   * 扫描磁盘目录恢复 ManagerKey 列表（P6-A §7.1）。目录 key 与 state.json.key 不一致时
   * fail loud 隔离（跳过并告警），不猜归属。目录存在但 state.json 缺失/损坏的跳过。
   */
  async listManagerKeys(): Promise<ManagerKey[]> {
    let entries: import('fs').Dirent[]
    try {
      entries = await fs.readdir(this.rootDir, { withFileTypes: true })
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw err
    }
    const keys: ManagerKey[] = []
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      let decoded: string
      try {
        decoded = decodeSegment(entry.name)
      } catch (err) {
        console.warn(`[ManagerSessionStore] 无法解码的 manager 目录已隔离: ${entry.name}: ${(err as Error).message}`)
        continue
      }
      try {
        const raw = await fs.readFile(join(this.rootDir, entry.name, STATE_FILE), 'utf-8')
        const parsed = JSON.parse(raw) as ManagerSessionState
        if (parsed.key !== decoded) {
          console.warn(`[ManagerSessionStore] manager 目录与 state.json key 不一致已隔离: dir=${entry.name} key=${parsed.key}`)
          continue
        }
        keys.push(parsed.key)
      } catch (err) {
        console.warn(`[ManagerSessionStore] manager state 缺失/损坏已隔离: ${entry.name}: ${(err as Error).message}`)
      }
    }
    return keys
  }

  private async writeState(file: string, state: ManagerSessionState, mode?: number): Promise<void> {
    const durable = !!state.committedSystemChannelReceipts?.length
    if (durable) this.unconfirmedChannelFiles.add(file)
    await writeJsonAtomic(file, state, mode, durable)
    this.unconfirmedChannelFiles.delete(file)
  }

  /** 原子写(tmp+rename);每 key 一把 AsyncMutex 保并发 save 不丢 */
  async save(state: ManagerSessionState): Promise<void> {
    assertToolMessageIntegrity(state.recent)
    const mutex = this.getMutex(state.key)
    await mutex.run(async () => {
      await fs.mkdir(this.dirFor(state.key), { recursive: true })
      const current = await this.loadUnlocked(state.key)
      await this.writeState(this.statePathFor(state.key), { ...state, dailyReflection: current.dailyReflection })
    })
  }

  /** Update only the host-owned workflow under the same lock as history writes. */
  async updateDailyReflection(
    key: ManagerKey,
    update: (current: ManagerSessionState['dailyReflection']) => ManagerSessionState['dailyReflection'],
  ): Promise<ManagerSessionState['dailyReflection']> {
    return this.retentionMutex.run(() => this.getMutex(key).run(async () => {
      const state = await this.loadUnlocked(key)
      const dailyReflection = update(state.dailyReflection)
      await fs.mkdir(this.dirFor(key), { recursive: true })
      await this.writeState(this.statePathFor(key), { ...state, dailyReflection })
      return dailyReflection
    }))
  }

  /** Inspect only the original durable state and checkpoint. Ordinary load can repair old tool history. */
  async hasSystemChannelReceipt(key: ManagerKey, receipt: string, expectedMessage?: string): Promise<boolean> {
    return this.getMutex(key).run(() => this.readSystemChannelReceipt(key, receipt, expectedMessage))
  }

  private async readSystemChannelReceipt(key: ManagerKey, receipt: string, expectedMessage?: string): Promise<boolean> {
    const directory = this.dirFor(key)
    try {
      if (!(await fs.lstat(this.rootDir)).isDirectory() || !(await fs.lstat(directory)).isDirectory()) {
        throw new Error('Original channel history directory is unavailable')
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
      throw error
    }
    const read = boundedReceiptReader()
    const stateFile = this.statePathFor(key)
    const raw = this.unconfirmedChannelFiles.has(stateFile) ? undefined : await read(stateFile)
    if (raw) {
      const state = JSON.parse(raw) as ManagerSessionState
      if (state.key !== key || !Array.isArray(state.recent) || (state.committedSystemChannelReceipts !== undefined
        && (!Array.isArray(state.committedSystemChannelReceipts) || state.committedSystemChannelReceipts.length > 4096))) {
        throw new Error('Original channel history is unavailable')
      }
      const entry = state.committedSystemChannelReceipts?.find(fact => typeof fact === 'string' && fact.startsWith(receipt + '/'))
      if (entry) {
        const digest = entry.slice(receipt.length + 1)
        if (!/^[0-9a-f]{64}$/.test(digest) || (expectedMessage !== undefined && digest !== expectedMessage)) {
          throw new Error('Original channel message does not match its receipt')
        }
        return true
      }
    }
    const file = join(directory, CHECKPOINT_FILE)
    const rawCheckpoint = this.unconfirmedChannelFiles.has(file) ? undefined : await read(file)
    if (!rawCheckpoint) return false
    const checkpoint = ManagerSessionStore.decodeCheckpoint(key, rawCheckpoint)
    for (const envelope of [...checkpoint.envelopes, ...checkpoint.pending]) {
      if (envelope.wake.kind !== 'human_messages' && envelope.wake.kind !== 'attention_flush') continue
      for (const [index, message] of envelope.wake.messages.entries()) {
        const source = envelope.correlation?.system_channel_sources?.[index]
        if (source?.receipt !== receipt) continue
        humanInputKey(envelope, index, message)
        if (expectedMessage !== undefined && source.message !== expectedMessage) throw new Error('Original channel message does not match its receipt')
        return true
      }
    }
    return false
  }

  /** Same atomic, synchronous turn-boundary flush used by the existing Engine resume path. */
  saveCheckpoint(checkpoint: ManagerResumeCheckpoint): void {
    const target = join(this.dirFor(checkpoint.state.key), CHECKPOINT_FILE)
    const temporary = `${target}.${randomUUID()}.tmp`
    const envelopes = [...checkpoint.envelopes, ...checkpoint.pending]
    const originalChannel = envelopes.some(e => e.correlation?.system_channel_sources?.some(Boolean))
    const bound = originalChannel || envelopes.some(e => e.correlation?.admin_chat_append_to)
    const durableEnvelope = ({ activity_context_receipt: _receipt, voice_reply_context: _voice, ...envelope }: TimedWakeEnvelope): TimedWakeEnvelope => envelope
    if (originalChannel) this.unconfirmedChannelFiles.add(target)
    try {
      writeFileSync(temporary, JSON.stringify({
        ...checkpoint,
        envelopes: checkpoint.envelopes.map(durableEnvelope),
        pending: checkpoint.pending.map(durableEnvelope),
      }), { encoding: 'utf-8', mode: 0o600, flush: bound })
      renameSync(temporary, target)
      if (bound) {
        for (const directory of originalChannel ? receiptDirectories(target) : [dirname(target)]) {
          const dir = openSync(directory, 'r')
          try { fsyncSync(dir) } finally { closeSync(dir) }
        }
      }
      this.unconfirmedChannelFiles.delete(target)
    } finally {
      try { unlinkSync(temporary) } catch { /* rename already removed the temporary file */ }
    }
  }

  /**
   * 在 trace finish 前原子标记当前 episode 已终态。之后即使进程崩溃或
   * clearCheckpoint 删除失败，重启也不会把该 checkpoint 当成未完成续跑。
   * checkpoint 已被后续 episode 替换时保持不动。
   */
  markCheckpointFinished(key: ManagerKey, episodeId: string): void {
    const target = join(this.dirFor(key), CHECKPOINT_FILE)
    const temporary = `${target}.${randomUUID()}.tmp`
    try {
      const checkpoint = JSON.parse(readFileSync(target, 'utf-8')) as ManagerResumeCheckpoint
      if (checkpoint.episodeId !== episodeId || checkpoint.finished === true) return
      writeFileSync(temporary, JSON.stringify({ ...checkpoint, finished: true }), { encoding: 'utf-8', mode: 0o600 })
      renameSync(temporary, target)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        console.warn(`[ManagerSessionStore] checkpoint terminal mark failed for ${key}:`, error)
      }
    } finally {
      try { unlinkSync(temporary) } catch { /* rename already removed the temporary file */ }
    }
  }

  async loadCheckpoint(key: ManagerKey): Promise<ManagerResumeCheckpoint | undefined> {
    let raw: string
    try {
      const file = join(this.dirFor(key), CHECKPOINT_FILE)
      // Keep Windows read handles inside the synchronous checkpoint replacement boundary.
      raw = process.platform === 'win32' ? readFileSync(file, 'utf-8') : await fs.readFile(file, 'utf-8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw error
    }
    return ManagerSessionStore.decodeCheckpoint(key, raw)
  }

  /** Same checkpoint validation without store initialization, history repair or input acknowledgement. */
  static parseWorkspaceRelocationCheckpoint(key: ManagerKey, raw: string): ManagerResumeCheckpoint {
    return ManagerSessionStore.decodeCheckpoint(key, raw)
  }

  static decodeCheckpoint(key: ManagerKey, raw: string): ManagerResumeCheckpoint {
    const checkpoint = JSON.parse(raw) as ManagerResumeCheckpoint
    if (checkpoint.state?.key !== key || typeof checkpoint.episodeId !== 'string'
      || !Array.isArray(checkpoint.state.recent) || !Array.isArray(checkpoint.envelopes)
      || !Number.isInteger(checkpoint.wakeIndex) || checkpoint.wakeIndex < -1 || checkpoint.wakeIndex >= checkpoint.envelopes.length
      || !Array.isArray(checkpoint.pending) || !Array.isArray(checkpoint.turns)
      || !Array.isArray(checkpoint.responses) || !Array.isArray(checkpoint.tools) || !Array.isArray(checkpoint.pendingToolCallIds)
      || !Array.isArray(checkpoint.adminChatClaims) || !Array.isArray(checkpoint.transientMessageIds)
      || !Array.isArray(checkpoint.spawnedWorkerIds) || typeof checkpoint.hasEngineMessages !== 'boolean'
      || (checkpoint.finished !== undefined && typeof checkpoint.finished !== 'boolean')
      || !Array.isArray(checkpoint.execution?.successfulSendMessageTargets) || !Array.isArray(checkpoint.execution?.continuedWorkers)) {
      throw new Error(`[ManagerSessionStore] invalid resume checkpoint for ${key}`)
    }
    for (const envelope of [...checkpoint.envelopes, ...checkpoint.pending]) {
      if (envelope.correlation?.system_channel_bound_episode !== undefined
        && (envelope.correlation.system_channel_bound_episode !== checkpoint.episodeId
          || checkpoint.toolProfile !== 'normal' || !envelope.correlation.system_channel_sources?.length)) {
        throw new Error('[ManagerSessionStore] original channel episode cannot be verified')
      }
      const turn = envelope.correlation?.admin_chat_append_to
      if (turn === undefined) continue
      const ids = envelope.correlation?.admin_chat_request_ids
      const message = envelope.wake.kind === 'human_messages' && envelope.wake.messages.length === 1 ? envelope.wake.messages[0] : undefined
      const claims = checkpoint.adminChatClaims.filter(([id]) => id === ids?.[0])
      if (key !== 'admin-web::admin-chat' || !isSystemAdminChatTurn(turn) || turn.episode_id !== checkpoint.episodeId
        || checkpoint.toolProfile !== 'normal' || ids?.length !== 1 || claims.length !== 1
        || !['claimed', 'unclaimed'].includes(claims[0][1]) || message?.session?.channel_id !== 'admin-web'
        || message.session.session_id !== 'admin-chat' || message.session.type !== 'private') {
        throw new Error('[ManagerSessionStore] original append checkpoint cannot be verified')
      }
    }
    return checkpoint
  }

  clearCheckpoint(key: ManagerKey, episodeId: string): void {
    const target = join(this.dirFor(key), CHECKPOINT_FILE)
    try {
      const checkpoint = JSON.parse(readFileSync(target, 'utf-8')) as ManagerResumeCheckpoint
      if (checkpoint.episodeId === episodeId) {
        unlinkSync(target)
        this.unconfirmedChannelFiles.delete(target)
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        console.warn(`[ManagerSessionStore] checkpoint cleanup failed for ${key}:`, error)
      }
    }
  }

  async listCheckpoints(): Promise<ManagerResumeCheckpoint[]> {
    const checkpoints: ManagerResumeCheckpoint[] = []
    for (const key of await this.listManagerKeys()) {
      try {
        const checkpoint = await this.loadCheckpoint(key)
      if (checkpoint) completeToolUseMessages(checkpoint.state.recent)
        if (checkpoint) checkpoints.push(checkpoint)
      } catch (error) {
        console.error(`[ManagerSessionStore] resume checkpoint unavailable for ${key}:`, error)
      }
    }
    return checkpoints
  }

  /** Reflection evidence; default incremental, debug full. Session/recovery state is separate. */
  async appendEpisodeLog(
    key: ManagerKey,
    episodeId: string,
    messages: ReadonlyArray<EngineMessage>,
    historicalIds: ReadonlySet<string> = new Set(),
  ): Promise<void> {
    if (messages.length === 0) return
    assertToolMessageIntegrity(messages)
    const evidence = this.debugEpisodeLogs ? messages : incrementalEpisodeMessages(messages, historicalIds)
    if (!evidence.length) return
    assertToolMessageIntegrity(evidence)
    const mutex = this.getMutex(key)
    await mutex.run(async () => {
      const episodesDir = join(this.dirFor(key), EPISODES_DIR)
      await fs.mkdir(episodesDir, { recursive: true })
      const filePath = join(episodesDir, `${episodeId}.jsonl`)
      const lines = evidence.map((m) => JSON.stringify(m)).join('\n') + '\n'
      await fs.appendFile(filePath, lines, 'utf-8')
    })
  }

  /** Serialize GC with reflection admission, so new evidence references cannot appear mid-sweep. */
  withRetentionSweep<T>(action: () => Promise<T>): Promise<T> { return this.retentionMutex.run(action) }

  /** Read without history repair; unknown state is not deletion authority. */
  async reflectionStates(): Promise<DailyReflectionState[]> {
    const root = await retentionPath(this.rootDir, [])
    if (!root) return []
    const states: DailyReflectionState[] = []
    for (const entry of await fs.readdir(root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const file = await retentionPath(root, [entry.name, STATE_FILE])
      if (!file) throw new Error('Manager state unavailable; evidence retention deferred')
      const state = JSON.parse(await fs.readFile(file, 'utf8')) as ManagerSessionState
      if (state.key !== decodeSegment(entry.name)) throw new Error('Manager state identity mismatch; evidence retention deferred')
      if (state.dailyReflection) states.push(state.dailyReflection)
    }
    return states
  }

  async hasPendingReflection(): Promise<boolean> {
    return (await this.reflectionStates()).some(state => state.result?.outcome !== 'completed' || state.confirmation_pending === true)
  }

  private async readRetentionCheckpointId(key: ManagerKey): Promise<string | undefined> {
    const checkpoint = await retentionPath(this.rootDir, [encodeSegment(key), CHECKPOINT_FILE])
    if (!checkpoint) return undefined
    let content: string
    try {
      // Keep Windows read handles inside the synchronous checkpoint replacement boundary.
      content = process.platform === 'win32' ? readFileSync(checkpoint, 'utf8') : await fs.readFile(checkpoint, 'utf8')
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw err
    }
    const raw = JSON.parse(content)
    if (typeof raw.episodeId !== 'string') throw new Error('Invalid Manager retention checkpoint')
    return raw.episodeId
  }

  /** Only expired diagnostic files; session memory and recovery checkpoints are never candidates. */
  async cleanupEpisodeLogs(cutoff: number, activeIds: ReadonlySet<string>): Promise<number> {
    let removed = 0
    for (const key of await this.listManagerKeys()) {
      // Phase 1: lock-free scan outside the per-session mutex so concurrent session ops are never starved.
      const directory = await retentionPath(this.rootDir, [encodeSegment(key), EPISODES_DIR])
      if (!directory) continue
      const initialCheckpointId = await this.readRetentionCheckpointId(key)
      let names: string[]
      try {
        names = await fs.readdir(directory)
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue
        throw err
      }
      const candidates: string[] = []
      let scanned = 0
      for (const name of names) {
        if (scanned > 0 && scanned % EPISODE_SCAN_YIELD_INTERVAL === 0) {
          await new Promise<void>(resolve => setImmediate(resolve))
        }
        scanned++
        if (!name.endsWith('.jsonl')) continue
        if (/[/\\\0]/.test(name)) throw new Error('Invalid retention path')
        const id = name.slice(0, -6)
        if (activeIds.has(id) || id === initialCheckpointId) continue
        let stat: import('fs').Stats
        try {
          stat = await fs.lstat(join(directory, name))
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue
          throw err
        }
        if (stat.isSymbolicLink()) throw new Error('Redirected retention path')
        if (stat.isFile() && stat.nlink === 1 && stat.mtimeMs < cutoff) {
          candidates.push(name)
        }
      }
      if (candidates.length === 0) continue

      // Phase 2: bounded-batch deletion under the per-session mutex, re-checking checkpoint/lstat per batch.
      for (let offset = 0; offset < candidates.length; offset += EPISODE_DELETE_BATCH_SIZE) {
        if (offset > 0) await new Promise<void>(resolve => setImmediate(resolve))
        const batch = candidates.slice(offset, offset + EPISODE_DELETE_BATCH_SIZE)
        const stopped = await this.getMutex(key).run(async () => {
          const verifiedDir = await retentionPath(this.rootDir, [encodeSegment(key), EPISODES_DIR])
          if (!verifiedDir) return true
          const checkpointId = await this.readRetentionCheckpointId(key)
          for (const name of batch) {
            const id = name.slice(0, -6)
            if (activeIds.has(id) || id === checkpointId) continue
            const file = join(verifiedDir, name)
            let stat: import('fs').Stats
            try {
              stat = await fs.lstat(file)
            } catch (err) {
              if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue
              throw err
            }
            if (stat.isSymbolicLink()) throw new Error('Redirected retention path')
            if (stat.isFile() && stat.nlink === 1 && stat.mtimeMs < cutoff) {
              try {
                await fs.unlink(file)
                removed++
              } catch (err) {
                if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
              }
            }
          }
          return false
        })
        if (stopped) break
      }
    }
    return removed
  }

  private getMutex(key: ManagerKey): AsyncMutex {
    let mutex = this.mutexes.get(key)
    if (!mutex) {
      mutex = new AsyncMutex()
      this.mutexes.set(key, mutex)
    }
    return mutex
  }

  private dirFor(key: ManagerKey): string {
    return join(this.rootDir, encodeSegment(key))
  }

  private statePathFor(key: ManagerKey): string {
    return join(this.dirFor(key), STATE_FILE)
  }

  private pendingDelegationsPathFor(key: ManagerKey): string {
    return join(this.dirFor(key), PENDING_DELEGATIONS_FILE)
  }

  private async readPendingDelegationsUnlocked(key: ManagerKey): Promise<PendingDelegationRecord[]> {
    const file = this.pendingDelegationsPathFor(key)
    let raw: string
    try {
      raw = await fs.readFile(file, 'utf-8')
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw err
    }
    try {
      const parsed = JSON.parse(raw) as unknown
      if (!Array.isArray(parsed)) throw new Error('expected JSON array')
      return parsed.filter(isValidPendingDelegationRecord)
    } catch (err) {
      console.warn(`[ManagerSessionStore] pending-delegations.json 损坏，已清理避免卡死恢复 (${key}):`, (err as Error).message)
      await fs.unlink(file).catch(() => {})
      return []
    }
  }

  async loadPendingDelegations(key: ManagerKey): Promise<PendingDelegationRecord[]> {
    return this.getMutex(key).run(() => this.readPendingDelegationsUnlocked(key))
  }

  async upsertPendingDelegation(key: ManagerKey, record: PendingDelegationRecord): Promise<void> {
    await this.getMutex(key).run(async () => {
      await fs.mkdir(this.dirFor(key), { recursive: true })
      const current = await this.readPendingDelegationsUnlocked(key)
      const next = [...current.filter(item => item.review_id !== record.review_id), record]
      await writeJsonAtomic(this.pendingDelegationsPathFor(key), next, 0o600)
    })
  }

  async removePendingDelegation(key: ManagerKey, reviewId: string): Promise<boolean> {
    return this.getMutex(key).run(async () => {
      const file = this.pendingDelegationsPathFor(key)
      const current = await this.readPendingDelegationsUnlocked(key)
      const next = current.filter(item => item.review_id !== reviewId)
      if (next.length === current.length) return false
      if (next.length === 0) {
        await fs.unlink(file).catch((err: NodeJS.ErrnoException) => {
          if (err.code !== 'ENOENT') throw err
        })
      } else {
        await writeJsonAtomic(file, next, 0o600)
      }
      return true
    })
  }

  async listKeysWithPendingDelegations(): Promise<ManagerKey[]> {
    let entries: import('fs').Dirent[]
    try {
      entries = await fs.readdir(this.rootDir, { withFileTypes: true })
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw err
    }
    const keys: ManagerKey[] = []
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      let decoded: string
      try {
        decoded = decodeSegment(entry.name)
      } catch {
        continue
      }
      try {
        await fs.access(join(this.rootDir, entry.name, PENDING_DELEGATIONS_FILE))
        keys.push(decoded as ManagerKey)
      } catch { /* no pending delegations file */ }
    }
    return keys
  }
}
