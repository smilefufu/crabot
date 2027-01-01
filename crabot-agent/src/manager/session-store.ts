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
import { readFileSync, unlinkSync } from 'fs'
import { join, dirname } from 'path'
import { randomUUID, createHash } from 'crypto'
import { isDeepStrictEqual } from 'node:util'
import {
  DurableStorageCorruptionError,
  readJsonDurable,
  readJsonDurableSync,
  writeJsonDurable,
  writeJsonDurableSync,
  type DurableReadCorruptionEvent,
} from 'crabot-shared'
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

async function writeJsonAtomic(path: string, data: unknown, mode?: number): Promise<void> {
  await writeJsonDurable(path, data, { spaces: 2, ...(mode !== undefined ? { mode } : {}) })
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
  private onWarning?: (event: DurableReadCorruptionEvent) => void

  constructor(rootDir: string, options?: { onWarning?: (event: DurableReadCorruptionEvent) => void }) {
    this.rootDir = rootDir
    this.onWarning = options?.onWarning
  }

  setStorageWarningHandler(handler: (event: DurableReadCorruptionEvent) => void): void {
    this.onWarning = handler
  }

  /** 不存在的 key 返回空态,不建目录;坏 JSON 抛明确错误(不静默当空,否则会覆盖历史) */
  async load(key: ManagerKey): Promise<ManagerSessionState> {
    return this.getMutex(key).run(() => this.loadUnlocked(key))
  }

  private async loadUnlocked(key: ManagerKey): Promise<ManagerSessionState> {
    const statePath = this.statePathFor(key)
    let parsed: ManagerSessionState | undefined
    try {
      parsed = await readJsonDurable<ManagerSessionState>(statePath, {
        onCorrupt: 'throw',
        onWarning: this.onWarning,
      })
    } catch (err) {
      if (err instanceof DurableStorageCorruptionError) {
        throw Object.assign(
          new Error(`[ManagerSessionStore] state.json 损坏(非法 JSON),拒绝当作空状态处理: ${statePath}: ${err.message}`),
          { cause: err },
        )
      }
      throw err
    }
    if (!parsed) {
      return { key, recent: [], foldedCount: 0 }
    }
    let state = parsed
    const incomplete = completeToolUseMessages(state.recent)
    if (incomplete.some((message, index) => message !== state.recent[index])) {
      const raw = await fs.readFile(statePath)
      const checkpoint = await this.loadCheckpoint(key)
      if (checkpoint) completeToolUseMessages(checkpoint.state.recent)
      const recent = completeToolUseMessages(state.recent, block => {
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
      state = { ...state, recent }
      await writeJsonAtomic(statePath, state, mode)
    }
    // 旧结构兼容:29a25d08 写出的 imageRefs 是 {message_id, paths},归一化为 images 形态
    return state.imageRefs ? { ...state, imageRefs: normalizeImageRefs(state.imageRefs) } : state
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

  /** 原子写(tmp+rename);每 key 一把 AsyncMutex 保并发 save 不丢 */
  async save(state: ManagerSessionState): Promise<void> {
    assertToolMessageIntegrity(state.recent)
    const mutex = this.getMutex(state.key)
    await mutex.run(async () => {
      await fs.mkdir(this.dirFor(state.key), { recursive: true })
      const current = await this.loadUnlocked(state.key)
      await writeJsonAtomic(this.statePathFor(state.key), { ...state, dailyReflection: current.dailyReflection })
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
      await writeJsonAtomic(this.statePathFor(key), { ...state, dailyReflection })
      return dailyReflection
    }))
  }

  /** Same atomic, synchronous turn-boundary flush used by the existing Engine resume path. */
  saveCheckpoint(checkpoint: ManagerResumeCheckpoint): void {
    const target = join(this.dirFor(checkpoint.state.key), CHECKPOINT_FILE)
    const durableEnvelope = ({ activity_context_receipt: _receipt, voice_reply_context: _voice, ...envelope }: TimedWakeEnvelope): TimedWakeEnvelope => envelope
    writeJsonDurableSync(
      target,
      {
        ...checkpoint,
        envelopes: checkpoint.envelopes.map(durableEnvelope),
        pending: checkpoint.pending.map(durableEnvelope),
      },
      { spaces: 0, mode: 0o600 },
    )
  }

  /**
   * 在 trace finish 前原子标记当前 episode 已终态。之后即使进程崩溃或
   * clearCheckpoint 删除失败，重启也不会把该 checkpoint 当成未完成续跑。
   * checkpoint 已被后续 episode 替换时保持不动。
   */
  markCheckpointFinished(key: ManagerKey, episodeId: string): void {
    const target = join(this.dirFor(key), CHECKPOINT_FILE)
    try {
      const checkpoint = readJsonDurableSync<ManagerResumeCheckpoint>(target, {
        onCorrupt: 'quarantine',
        validate: (value) => ManagerSessionStore.isValidCheckpointShape(key, value),
        onWarning: this.onWarning,
      })
      if (!checkpoint || checkpoint.episodeId !== episodeId || checkpoint.finished === true) return
      writeJsonDurableSync(target, { ...checkpoint, finished: true }, { spaces: 0, mode: 0o600 })
    } catch (error) {
      console.warn(`[ManagerSessionStore] checkpoint terminal mark failed for ${key}:`, error)
    }
  }

  async loadCheckpoint(key: ManagerKey): Promise<ManagerResumeCheckpoint | undefined> {
    const file = join(this.dirFor(key), CHECKPOINT_FILE)
    const opts = {
      onCorrupt: 'quarantine' as const,
      validate: (value: unknown) => ManagerSessionStore.isValidCheckpointShape(key, value),
      onWarning: (event: DurableReadCorruptionEvent) => {
        console.error(
          `[ManagerSessionStore] resume checkpoint unavailable for ${key} (quarantined to ${event.quarantinePath ?? 'corrupt copy'}):`,
          new Error(event.message),
        )
        this.onWarning?.(event)
      },
    }
    return process.platform === 'win32'
      ? readJsonDurableSync<ManagerResumeCheckpoint>(file, opts)
      : await readJsonDurable<ManagerResumeCheckpoint>(file, opts)
  }

  /** Same checkpoint validation without store initialization, history repair or input acknowledgement. */
  static parseWorkspaceRelocationCheckpoint(key: ManagerKey, raw: string): ManagerResumeCheckpoint {
    return ManagerSessionStore.decodeCheckpoint(key, raw)
  }

  private static isValidCheckpointShape(key: ManagerKey, value: unknown): value is ManagerResumeCheckpoint {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false
    const checkpoint = value as ManagerResumeCheckpoint
    return checkpoint.state?.key === key && typeof checkpoint.episodeId === 'string'
      && Array.isArray(checkpoint.state.recent) && Array.isArray(checkpoint.envelopes)
      && Number.isInteger(checkpoint.wakeIndex) && checkpoint.wakeIndex >= -1 && checkpoint.wakeIndex < checkpoint.envelopes.length
      && Array.isArray(checkpoint.pending) && Array.isArray(checkpoint.turns)
      && Array.isArray(checkpoint.responses) && Array.isArray(checkpoint.tools) && Array.isArray(checkpoint.pendingToolCallIds)
      && Array.isArray(checkpoint.adminChatClaims) && Array.isArray(checkpoint.transientMessageIds)
      && Array.isArray(checkpoint.spawnedWorkerIds) && typeof checkpoint.hasEngineMessages === 'boolean'
      && (checkpoint.finished === undefined || typeof checkpoint.finished === 'boolean')
      && Array.isArray(checkpoint.execution?.successfulSendMessageTargets) && Array.isArray(checkpoint.execution?.continuedWorkers)
  }

  private static decodeCheckpoint(key: ManagerKey, raw: string): ManagerResumeCheckpoint {
    const checkpoint = JSON.parse(raw) as unknown
    if (!ManagerSessionStore.isValidCheckpointShape(key, checkpoint)) {
      throw new Error(`[ManagerSessionStore] invalid resume checkpoint for ${key}`)
    }
    return checkpoint
  }

  clearCheckpoint(key: ManagerKey, episodeId: string): void {
    const target = join(this.dirFor(key), CHECKPOINT_FILE)
    try {
      const checkpoint = readJsonDurableSync<ManagerResumeCheckpoint>(target, {
        onCorrupt: 'quarantine',
        validate: (value) => ManagerSessionStore.isValidCheckpointShape(key, value),
        onWarning: this.onWarning,
      })
      if (checkpoint && checkpoint.episodeId === episodeId) unlinkSync(target)
    } catch (error) {
      console.warn(`[ManagerSessionStore] checkpoint cleanup failed for ${key}:`, error)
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
