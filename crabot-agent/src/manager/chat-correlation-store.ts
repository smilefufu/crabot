/**
 * Admin Chat correlation 持久化（P6-A §3.2/§3.5）。
 *
 * 每 Manager 目录下：
 * - `pending-admin-chat-wakes.jsonl`：完整可重放的入站 wake envelope（含原始 ChannelMessage、
 *   message hash、不渲染进 LLM 正文的 request IDs）。assertion 核销后、Manager 唤醒前原子写入；
 *   Admin 确认 outbound delivery 后才把对应 wake 标 settled。
 * - `admin-chat-request-index.json`：durable inbound index（request_id + message hash + ManagerKey），
 *   exact 已有幂等 accepted，冲突拒绝，缺失才原子写 wake。
 * - `outbound-deliveries/<delivery_id>.json`：prepared outbound delivery（delivery ID、exact ordered
 *   request IDs、目标 session、canonical dispatch payload fingerprint、可重放的脱敏 payload、
 *   prepared|confirmed|failed）。
 * - `outbound-staging/<delivery_id>/`：local attachment 的 Agent-owned staging（raw-byte digest 记录）。
 *
 * 纪律：assertion/JWT/credential/Authorization/setup bytes 一律不写入任何 journal。
 */

import { promises as fs } from 'fs'
import { boundedReceiptReader } from './bounded-receipt-reader.js'
import { sha256CanonicalJson } from 'crabot-shared/dist/canonical-json.js'
import type { SystemAdminChatIntakeParams, SystemAdminChatIntakeResult, SystemAdminChatTurn } from 'crabot-shared/dist/system-admin-chat-intake.js'
import { basename, join, dirname } from 'path'
import { createHash, randomUUID } from 'crypto'
import { encodeSegment, decodeSegment } from '../workers/harness/ledger-store.js'
import type { ManagerKey } from '../workers/harness/ledger-types.js'
import type { ChannelMessage } from '../types.js'

export interface AdminChatWakeRecord {
  readonly kind: 'admin_chat_wake'
  readonly append_to?: SystemAdminChatTurn
  readonly receipt_basis?: 'wake_and_index'
  readonly request_id: string
  readonly manager_key: ManagerKey
  /** canonical inbound fingerprint（原文 ChannelMessage 的 sha256，见 §3.4 request index）。 */
  readonly message_sha256: string
  /** 完整可重放的原始 ChannelMessage。 */
  readonly message: ChannelMessage
  /** 到达时间（入口固定，重启重放不产生新时间）。 */
  readonly received_at: string
  status: 'pending' | 'settled'
}

export interface AdminChatRequestIndexEntry {
  readonly request_id: string
  readonly message_sha256: string
  readonly manager_key: ManagerKey
  readonly append_to?: SystemAdminChatTurn
  status: 'pending' | 'settled' | 'expired' | 'execution_protection_blocked'
  readonly created_at: string
}

export type OutboundDeliveryStatus = 'prepared' | 'confirmed' | 'failed' | 'abandoned'

export interface OutboundDeliveryRecord {
  readonly kind: 'outbound_delivery'
  readonly delivery_id: string
  readonly manager_key: ManagerKey
  /** exact ordered request IDs（空数组 = proactive push）。 */
  readonly request_ids: string[]
  readonly target_session: { channel_id: string; session_id: string }
  /** canonical dispatch payload 指纹（内容+IDs 的稳定散列）。 */
  readonly payload_sha256: string
  /** 可重放的脱敏/finalized dispatch payload（staging 引用稳定副本，不含源路径）。 */
  readonly payload: unknown
  status: OutboundDeliveryStatus
  readonly created_at: string
  updated_at: string
}

async function syncDirectory(path: string): Promise<void> {
  const directory = await fs.open(path, 'r')
  try { await directory.sync() } finally { await directory.close() }
}

async function makeRecordDirectory(path: string, durable: boolean): Promise<void> {
  const first = await fs.mkdir(path, { recursive:true, mode:0o700 })
  if (!first || !durable) return
  for (let parent = dirname(path); ; parent = dirname(parent)) {
    await syncDirectory(parent)
    if (parent === dirname(first)) break
  }
}

async function writeRecord(path: string, content: string, durable: boolean): Promise<void> {
  const dir = dirname(path)
  await makeRecordDirectory(dir, durable)
  const tmp = join(dir, `.tmp-${randomUUID()}.json`)
  try {
    await fs.writeFile(tmp, content, { flag:'wx', mode:0o600, flush:durable })
    await fs.rename(tmp,path)
    if (durable) await syncDirectory(dir)
  } finally { await fs.rm(tmp,{force:true}) }
}

function sameAppendTarget(left?: SystemAdminChatTurn, right?: SystemAdminChatTurn): boolean {
  return left?.runtime_id === right?.runtime_id && left?.episode_id === right?.episode_id
}

function isConfirmedChatDelivery(delivery: OutboundDeliveryRecord, name: string, requestId: string): boolean {
  if (delivery.kind !== 'outbound_delivery' || delivery.status !== 'confirmed' || delivery.manager_key !== 'admin-web::admin-chat'
    || name !== delivery.delivery_id + '.json' || delivery.target_session?.channel_id !== 'admin-web'
    || delivery.target_session?.session_id !== 'admin-chat' || !Array.isArray(delivery.request_ids)
    || !delivery.request_ids.includes(requestId)) return false
  const payload = delivery.payload as { session_id?: string; content?: unknown; task_id?: string }
  return payload?.session_id === 'admin-chat' && !!payload.content && delivery.payload_sha256 === dispatchPayloadSha256({
    session_id: 'admin-chat', content: payload.content, request_ids: delivery.request_ids, task_id: payload.task_id ?? null,
  })
}

export class AdminChatCorrelationStore {
  /** request index 的 read-modify-write 串行锁（并发入站 dispatch 不得互相覆盖条目）。 */
  private indexTail: Promise<void> = Promise.resolve()
  private readonly confirmedFiles = new Map<string, { name: string; sha256: string }>()

  constructor(private readonly managersRoot: string, private readonly durable = false) {}

  private withIndexLock<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.indexTail.then(fn)
    this.indexTail = run.then(() => undefined, () => undefined)
    return run
  }

  private dirFor(managerKey: ManagerKey): string {
    return join(this.managersRoot, encodeSegment(managerKey))
  }

  private wakesPath(managerKey: ManagerKey): string {
    return join(this.dirFor(managerKey), 'pending-admin-chat-wakes.jsonl')
  }

  private indexPath(managerKey: ManagerKey): string {
    return join(this.dirFor(managerKey), 'admin-chat-request-index.json')
  }

  private outboundDir(managerKey: ManagerKey): string {
    return join(this.dirFor(managerKey), 'outbound-deliveries')
  }

  /** local attachment 的 per-delivery staging 目录。 */
  stagingDir(managerKey: ManagerKey, deliveryId: string): string {
    return join(this.dirFor(managerKey), 'outbound-staging', deliveryId)
  }

  // ── inbound request index ────────────────────────────────────

  async readRequestIndex(managerKey: ManagerKey): Promise<Map<string, AdminChatRequestIndexEntry>> {
    try {
      const raw = await fs.readFile(this.indexPath(managerKey), 'utf-8')
      const entries = JSON.parse(raw) as AdminChatRequestIndexEntry[]
      return new Map(entries.map((entry) => [entry.request_id, entry]))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return new Map()
      throw error
    }
  }

  /** Read the original receipts without enqueueing work, repairing files or recreating history. */
  readSystemIntake(params: SystemAdminChatIntakeParams): Promise<SystemAdminChatIntakeResult> {
    return this.withIndexLock(() => this.readOriginalSystemIntake(params))
  }

  private async readOriginalSystemIntake(params: SystemAdminChatIntakeParams): Promise<SystemAdminChatIntakeResult> {
    const key = params.manager_key
    const unknown = { state: 'unconfirmed' } as const
    const readOriginal = boundedReceiptReader()
    try {
      if (!(await fs.lstat(this.dirFor(key))).isDirectory()) return unknown
      const indexed = JSON.parse(await readOriginal(this.indexPath(key)) ?? '[]') as AdminChatRequestIndexEntry[]
      if (!Array.isArray(indexed) || indexed.length > 4096) return unknown
      const matches = indexed.filter(record => record.request_id === params.request_id)
      if (matches.length > 1) return unknown
      const entry = matches[0]
      if (entry && (entry.manager_key !== key || entry.message_sha256 !== params.payload_sha256)) return { state: 'conflict' }
      if (entry && !['pending', 'settled', 'execution_protection_blocked'].includes(entry.status)) return unknown
      if (entry && !sameAppendTarget(entry.append_to, params.append_to)) return unknown
      if (entry?.status === 'execution_protection_blocked') return { state:'execution_protection_blocked' }

      const journal = await readOriginal(this.wakesPath(key))
      const lines = journal?.trimEnd().split('\n', 4097) ?? []
      if (lines.length > 4096) return unknown
      let original: AdminChatWakeRecord | undefined
      for (const line of lines) {
        if (!line) continue
        const wake = JSON.parse(line) as AdminChatWakeRecord
        if (wake.request_id !== params.request_id) continue
        if (original || wake.kind !== 'admin_chat_wake' || !['pending','settled'].includes(wake.status)
          || (wake.receipt_basis !== undefined && wake.receipt_basis !== 'wake_and_index')
          || sha256CanonicalJson(wake.message) !== wake.message_sha256) return unknown
        if (wake.manager_key !== key || wake.message_sha256 !== params.payload_sha256) return { state: 'conflict' }
        if (wake.message.session?.channel_id !== 'admin-web' || wake.message.session?.session_id !== 'admin-chat') return unknown
        original = wake
      }
      if (original && !sameAppendTarget(original.append_to, params.append_to)) return unknown
      if (params.append_to && (!original || !entry)) {
        const raw = await readOriginal(join(this.dirFor(key), 'running.json'))
        if (raw && await this.checkpointContainsBoundInput(raw, params)) return {state:'received'}
      }
      if (!original && !entry) return unknown
      const received = original && (original.receipt_basis !== 'wake_and_index' || entry) ? { state: 'received' } as const : unknown

      const folder = this.outboundDir(key)
      const hint = this.confirmedFiles.get(params.request_id)
      const confirmsRequest = async (name: string, sha256?: string) => {
        const raw = await readOriginal(join(folder, name))
        if (!raw) return false
        const delivery = JSON.parse(raw) as OutboundDeliveryRecord
        return (sha256 === undefined || delivery.payload_sha256 === sha256)
          && isConfirmedChatDelivery(delivery, name, params.request_id)
      }
      let dir
      try {
        if (!(await fs.lstat(folder)).isDirectory()) return received
        if (hint && await confirmsRequest(hint.name, hint.sha256)) return { state: 'delivered' }
        dir = await fs.opendir(folder)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return received
        throw error
      }
      let entries = 0, reads = hint ? 1 : 0
      for await (const file of dir) {
        if (++entries > 64 || reads >= 64) break
        if (!file.isFile() || file.name === hint?.name || !file.name.endsWith('.json')) continue
        reads++
        if (await confirmsRequest(file.name)) return { state: 'delivered' }
      }
      return received
    } catch {
      return unknown
    }
  }

  private async checkpointContainsBoundInput(raw: string, params: SystemAdminChatIntakeParams): Promise<boolean> {
    const turn = params.append_to
    if (!turn) return false
    const { ManagerSessionStore } = await import('./session-store.js')
    const checkpoint = ManagerSessionStore.decodeCheckpoint(params.manager_key, raw)
    if (checkpoint.episodeId !== turn.episode_id) return false
    return [...checkpoint.envelopes, ...checkpoint.pending].some(envelope => {
      const corr = envelope.correlation
      return corr?.admin_chat_append_to?.runtime_id === turn.runtime_id && corr.admin_chat_append_to.episode_id === turn.episode_id
        && corr.admin_chat_request_ids?.length === 1 && corr.admin_chat_request_ids[0] === params.request_id
        && envelope.wake.kind === 'human_messages' && envelope.wake.messages.length === 1
        && sha256CanonicalJson(envelope.wake.messages[0]) === params.payload_sha256
    })
  }

  private async writeRequestIndex(managerKey: ManagerKey, entries: Map<string, AdminChatRequestIndexEntry>): Promise<void> {
    await writeRecord(this.indexPath(managerKey), JSON.stringify(Array.from(entries.values())), this.durable)
  }

  /**
   * durable inbound index 判准入站：exact 已有 → 幂等 accepted（不重复 wake）；
   * 同 ID 不同 hash/manager → 冲突拒绝；缺失 → 原子写 wake journal + index 后返回 'committed'。
   */
  async admitInbound(
    record: Omit<AdminChatWakeRecord, 'status'>,
    verifyNew?: () => Promise<boolean>,
    append?: () => Promise<void>,
  ): Promise<'committed' | 'duplicate' | 'execution_protection_blocked'> {
    // 判重 + wake journal + index 写是一个 read-modify-write 事务，必须串行
    // （并发入站各自跑 dispatch loop，无锁会互相覆盖 index 条目）。
    return this.withIndexLock(async () => {
      if (!!record.append_to !== !!append) throw new Error('Bound input requires original episode admission')
      const bound = record.append_to ? { append_to:record.append_to } : {}
      const index = await this.readRequestIndex(record.manager_key)
      let existing = index.get(record.request_id)
      if (!existing) {
        // index 缺失时查 wake journal（journal 先于 index 落盘）：崩在两者之间的请求
        // 必须按 duplicate 处理并自愈 index，否则 Admin 重放会被当成新请求再跑一遍 episode。
        const wakes = append ? await this.readWakes(record.manager_key) : await this.pendingWakes(record.manager_key)
        const fromJournal = wakes.find((wake) => wake.request_id === record.request_id)
        if (fromJournal) {
          if (fromJournal.message_sha256 !== record.message_sha256 || !sameAppendTarget(fromJournal.append_to, record.append_to)) {
            throw new Error(`admin chat request conflict: ${record.request_id}`)
          }
          index.set(record.request_id, {
            request_id: record.request_id,
            message_sha256: record.message_sha256,
            manager_key: record.manager_key,
            status: 'pending',
            created_at: fromJournal.received_at, ...bound,
          })
          await this.writeRequestIndex(record.manager_key, index)
          return 'duplicate'
        }
      }
      if (existing) {
        if (existing.message_sha256 !== record.message_sha256 || existing.manager_key !== record.manager_key || !sameAppendTarget(existing.append_to, record.append_to)) {
          throw new Error(`admin chat request conflict: ${record.request_id}`)
        }
        return existing.status === 'execution_protection_blocked' ? 'execution_protection_blocked' : 'duplicate'
      }
      if (append && record.append_to) {
        const raw = await boundedReceiptReader()(join(this.dirFor(record.manager_key), 'running.json'))
        if (raw && await this.checkpointContainsBoundInput(raw, { manager_key:'admin-web::admin-chat',
          request_id:record.request_id, payload_sha256:record.message_sha256, append_to:record.append_to })) return 'duplicate'
      }
      if (verifyNew && !await verifyNew()) {
        index.set(record.request_id, {
          request_id: record.request_id,
          message_sha256: record.message_sha256,
          manager_key: record.manager_key,
          status: 'execution_protection_blocked',
          created_at: record.received_at, ...bound,
        })
        await this.writeRequestIndex(record.manager_key, index)
        return 'execution_protection_blocked'
      }
      // 先写 wake journal（完整可重放 envelope），再写 index——崩溃在两者之间时重启靠
      // journal 重放补 index（见 replayPendingWakes 的 index 自愈）。
      if (append) await append()
      const wake: AdminChatWakeRecord = { ...record, status: 'pending', ...(this.durable ? {receipt_basis:'wake_and_index'} : {}) }
      const line = JSON.stringify(wake) + '\n'
      const wakesPath = this.wakesPath(record.manager_key)
      await makeRecordDirectory(dirname(wakesPath), this.durable)
      await fs.appendFile(wakesPath, line, { mode:0o600, flush:this.durable })
      if (this.durable) await syncDirectory(dirname(wakesPath))
      index.set(record.request_id, {
        request_id: record.request_id,
        message_sha256: record.message_sha256,
        manager_key: record.manager_key,
        status: 'pending',
        created_at: record.received_at, ...bound,
      })
      await this.writeRequestIndex(record.manager_key, index)
      return 'committed'
    })
  }

  /** Admin 确认 outbound delivery 后结算：wake → settled、index → settled。 */
  async settleInbound(managerKey: ManagerKey, requestIds: ReadonlyArray<string>): Promise<void> {
    if (requestIds.length === 0) return
    return this.withIndexLock(async () => {
      const ids = new Set(requestIds)
      const wakes = await this.readWakes(managerKey)
      let changed = false
      for (const wake of wakes) {
        if (ids.has(wake.request_id) && wake.status === 'pending') {
          wake.status = 'settled'
          changed = true
        }
      }
      if (changed) await this.rewriteWakes(managerKey, wakes)
      const index = await this.readRequestIndex(managerKey)
      let indexChanged = false
      for (const id of ids) {
        const entry = index.get(id)
        if (entry && entry.status === 'pending') {
          entry.status = 'settled'
          indexChanged = true
        }
      }
      if (indexChanged) await this.writeRequestIndex(managerKey, index)
    })
  }

  async blockInboundExecution(managerKey: ManagerKey, requestIds: ReadonlyArray<string>): Promise<void> {
    if (requestIds.length === 0) return
    await this.withIndexLock(async () => {
      const index = await this.readRequestIndex(managerKey)
      const blocked = new Set<string>()
      for (const id of requestIds) {
        const entry = index.get(id)
        if (entry?.status !== 'pending') continue
        entry.status = 'execution_protection_blocked'
        blocked.add(id)
      }
      if (blocked.size === 0) return
      // The terminal index prevents replay even if retiring the stale wake is interrupted.
      await this.writeRequestIndex(managerKey, index)
      const wakes = await this.readWakes(managerKey)
      await this.rewriteWakes(managerKey, wakes.filter(wake => !blocked.has(wake.request_id)))
    })
  }

  async readWakes(managerKey: ManagerKey): Promise<AdminChatWakeRecord[]> {
    try {
      const raw = await fs.readFile(this.wakesPath(managerKey), 'utf-8')
      return raw.split('\n').filter((line) => line.length > 0).map((line) => JSON.parse(line) as AdminChatWakeRecord)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw error
    }
  }

  private async rewriteWakes(managerKey: ManagerKey, wakes: AdminChatWakeRecord[]): Promise<void> {
    // 压实：pending 全保留，settled 只留最近 100 条（settled 无消费者——重放只看 pending，
    // admitInbound 自愈也只看 pending；保留少量 settled 仅作近期审计）。
    const pending = wakes.filter((wake) => wake.status === 'pending')
    const settled = wakes.filter((wake) => wake.status === 'settled').slice(-100)
    const compacted = [...pending, ...settled]
    const wakesPath = this.wakesPath(managerKey)
    await writeRecord(wakesPath, compacted.map(wake => JSON.stringify(wake)).join('\n') + '\n', this.durable)
  }

  /** 启动重放：所有未结算 wake（settled 不重放）。同一 request ID 只恢复一次（按序去重）。 */
  async pendingWakes(managerKey: ManagerKey): Promise<AdminChatWakeRecord[]> {
    const wakes = await this.readWakes(managerKey)
    const index = await this.readRequestIndex(managerKey)
    const seen = new Set<string>()
    const pending: AdminChatWakeRecord[] = []
    for (const wake of wakes) {
      if (wake.status !== 'pending' || index.get(wake.request_id)?.status === 'execution_protection_blocked') continue
      if (seen.has(wake.request_id)) continue
      seen.add(wake.request_id)
      pending.push(wake)
    }
    return pending
  }

  /** 带 pending wake 的 manager key 列表（启动重放枚举）。 */
  async managersWithPendingWakes(): Promise<ManagerKey[]> {
    let entries: string[]
    try {
      entries = await fs.readdir(this.managersRoot)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw error
    }
    const keys: ManagerKey[] = []
    for (const entry of entries) {
      const wakes = await this.pendingWakes(decodeSegment(entry) as ManagerKey)
      if (wakes.length > 0) keys.push(decodeSegment(entry) as ManagerKey)
    }
    return keys
  }

  // ── outbound deliveries ─────────────────────────────────────

  private outboundPath(managerKey: ManagerKey, deliveryId: string): string {
    return join(this.outboundDir(managerKey), `${deliveryId}.json`)
  }

  /** 第一次 Admin send_message RPC 之前原子写 prepared record。 */
  async prepareOutbound(record: Omit<OutboundDeliveryRecord, 'kind' | 'status' | 'created_at' | 'updated_at'>): Promise<void> {
    const now = new Date().toISOString()
    const full: OutboundDeliveryRecord = { kind: 'outbound_delivery', status: 'prepared', created_at: now, updated_at: now, ...record }
    await writeRecord(this.outboundPath(record.manager_key, record.delivery_id), JSON.stringify(full), this.durable)
  }

  async readOutbound(managerKey: ManagerKey, deliveryId: string): Promise<OutboundDeliveryRecord | null> {
    try {
      const raw = await fs.readFile(this.outboundPath(managerKey, deliveryId), 'utf-8')
      return JSON.parse(raw) as OutboundDeliveryRecord
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw error
    }
  }

  async markOutbound(managerKey: ManagerKey, deliveryId: string, status: OutboundDeliveryStatus): Promise<void> {
    const record = await this.readOutbound(managerKey, deliveryId)
    if (!record) return
    record.status = status
    record.updated_at = new Date().toISOString()
    await writeRecord(this.outboundPath(managerKey, deliveryId), JSON.stringify(record), this.durable)
    this.rememberConfirmedFile(managerKey, deliveryId + '.json', record)
  }

  /** Keep bounded lookup hints from records already written or read at startup. Each query still reads the original file. */
  private rememberConfirmedFile(key: ManagerKey, name: string, record: OutboundDeliveryRecord): void {
    if (!this.durable || key !== 'admin-web::admin-chat' || record.manager_key !== key || record.status !== 'confirmed'
      || typeof record.delivery_id !== 'string' || name !== record.delivery_id + '.json' || basename(name) !== name
      || typeof record.payload_sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(record.payload_sha256)
      || !Array.isArray(record.request_ids) || record.request_ids.length > 4096) return
    const hint = { name, sha256: record.payload_sha256 }
    for (const id of record.request_ids) {
      if (typeof id !== 'string' || !id.length || id.length > 128) continue
      this.confirmedFiles.set(id, hint)
      if (this.confirmedFiles.size > 4096) {
        const oldest = this.confirmedFiles.keys().next()
        if (!oldest.done) this.confirmedFiles.delete(oldest.value)
      }
    }
  }

  /** startup reconcile：prepared（响应丢失/未发出）与 failed（传输失败，结果未知）
   *  都重放——同一 delivery_id 对 Admin 幂等，收敛靠 Admin 返回首次结果/终态拒绝；
   *  abandoned（永久拒绝）与 confirmed 不重放。 */
  async pendingOutbounds(managerKey: ManagerKey): Promise<OutboundDeliveryRecord[]> {
    let entries: string[]
    try {
      entries = await fs.readdir(this.outboundDir(managerKey))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw error
    }
    const records: OutboundDeliveryRecord[] = []
    const now = Date.now()
    for (const entry of entries) {
      if (!entry.endsWith('.json')) continue
      try {
        const filePath = join(this.outboundDir(managerKey), entry)
        const record = JSON.parse(await fs.readFile(filePath, 'utf-8')) as OutboundDeliveryRecord
        if (record.status === 'prepared' || record.status === 'failed') {
          records.push(record)
          continue
        }
        // 终态（confirmed/abandoned）超 24h 即删——Admin 侧确认语义已闭环，无消费者。
        if (now - Date.parse(record.updated_at) > 24 * 3600 * 1000) {
          await fs.rm(filePath, { force: true }).catch(() => {})
        } else {
          this.rememberConfirmedFile(managerKey, entry, record)
        }
      } catch { /* 坏 record 隔离跳过 */ }
    }
    return records
  }

  /** 确认成功后清理 staging。 */
  async cleanStaging(managerKey: ManagerKey, deliveryId: string): Promise<void> {
    await fs.rm(this.stagingDir(managerKey, deliveryId), { recursive: true, force: true }).catch(() => {})
  }
}

/** canonical dispatch payload 指纹（内容 + exact ordered IDs；不含 staging 路径/UUID 等服务端值）。 */
export function dispatchPayloadSha256(input: { session_id: string; content: unknown; request_ids: string[]; task_id: string | null }): string {
  return createHash('sha256').update(JSON.stringify({
    session_id: input.session_id,
    content: input.content,
    request_ids: input.request_ids,
    task_id: input.task_id,
  })).digest('hex')
}
