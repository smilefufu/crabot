import { finishResourceScope, resourceFailure } from '../tool-resource-scope.js'
/**
 * BgEntityRegistry — disk-backed registry for background entities.
 * Atomic writes via tmp-file + rename; in-process AsyncMutex for serialization.
 *
 * Spec: crabot-docs/superpowers/specs/2026-05-01-long-running-agent-design.md §6.1
 * Plan: crabot-docs/superpowers/plans/2026-05-01-long-running-agent-plan-2.md  Task 3
 */

import fs from 'node:fs/promises'
import path from 'node:path'
import {
  isAgentBuiltinShellDomain,
  readJsonDurable,
  sha256CanonicalJson,
  writeJsonDurable,
  type AgentBuiltinShellRequest,
  type AgentBuiltinShellResult,
  type DurableReadCorruptionEvent,
  type WorkerProcessIdentity,
} from 'crabot-shared'
import { captureHeadlessNativeProcesses } from '../../workers/headless-native-processes.js'
import { ExecutionAdmissions } from '../../core/execution-admissions.js'
import { getBgEntitiesRegistryPath } from '../../core/data-paths'
import {
  exitcodeFileForLog,
  readProcStartTimeStrict,
  stdoutFileForLog,
  stderrFileForLog,
  stdoutFifoForLog,
  stderrFifoForLog,
} from './bg-shell'
import { msysPgidFileForLog } from './msys-process-tree.js'
import {
  BG_ENTITY_GC_AFTER_DAYS,
  type BgAgentRegistryRecord,
  type BgEntityRecord,
  type BgEntityStatus,
  type BgEntityType,
  type BgExitNotificationStatus,
  type BgShellRegistryRecord,
  type RegistryFile,
} from './types'

// ---------------------------------------------------------------------------
// Minimal in-process mutex — serialises all registry mutations
// ---------------------------------------------------------------------------

class AsyncMutex {
  private queue: Promise<void> = Promise.resolve()

  async run<T>(fn: () => Promise<T>): Promise<T> {
    let release!: () => void
    const next = new Promise<void>((resolve) => {
      release = resolve
    })
    const previous = this.queue
    this.queue = previous.then(() => next)
    await previous
    try {
      return await fn()
    } finally {
      release()
    }
  }
}

function hasPendingExitNotification(record: BgEntityRecord): boolean {
  return record.exit_notification?.status === 'pending'
}

/** Worker delegate_task identities belong to Worker observability retention, not the 7d entity GC. */
function isWorkerOwnedBuiltinAgent(record: BgEntityRecord): boolean {
  return record.type === 'agent'
    && record.owner.worker_id !== undefined
    && record.spawned_by_task_id === record.owner.worker_id
}

// ---------------------------------------------------------------------------
// PID starttime helper：复用 bg-shell 的健壮版（带 ps-parse 失败兜底），避免重复实现，
// 也避免本文件旧拷贝在某些 locale 下 `new Date(...).toISOString()` 在 execFile 回调里
// 同步抛、绕过 isShellAlive 的 `.catch` 而未捕获崩溃。
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Registry
// ---------------------------------------------------------------------------

interface ShellProcessBinding {
  readonly fingerprint: string
  readonly pid: number
  child?: Parameters<typeof captureHeadlessNativeProcesses>[0]
  exited: boolean
  removed: boolean
}

function isValidRegistryFile(value: unknown): value is RegistryFile {
  return Boolean(
    value
    && typeof value === 'object'
    && !Array.isArray(value)
    && (value as RegistryFile).entities
    && typeof (value as RegistryFile).entities === 'object'
    && !Array.isArray((value as RegistryFile).entities),
  )
}

function indexByWorkerId(file: RegistryFile): Map<string, BgEntityRecord[]> {
  const byWorkerId = new Map<string, BgEntityRecord[]>()
  for (const record of Object.values(file.entities)) {
    const workerId = record.owner.worker_id
    if (!workerId) continue
    let list = byWorkerId.get(workerId)
    if (!list) {
      list = []
      byWorkerId.set(workerId, list)
    }
    list.push(record)
  }
  return byWorkerId
}

export type ManagedBuiltinShellRpc = (request: AgentBuiltinShellRequest) => Promise<AgentBuiltinShellResult>

export class BgEntityRegistry {
  private readonly mutex = new AsyncMutex()
  private readonly executionAdmissions = new ExecutionAdmissions()
  private readonly shellProcesses = new Map<string, ShellProcessBinding>()
  private readonly managedShells = new Map<string, () => Promise<boolean>>()
  /** 按文件版本校验的解析快照；读与写都经 mutex 串行，rename 时进程内不存在读句柄。 */
  private cache?: { version: string; file: RegistryFile; byWorkerId: Map<string, BgEntityRecord[]> }
  private onWarning?: (event: DurableReadCorruptionEvent) => void

  constructor(private readonly registryPath: string = getBgEntitiesRegistryPath(),
    private readonly resolveManagedShellRpc?: () => ManagedBuiltinShellRpc | undefined) {}

  setStorageWarningHandler(handler: (event: DurableReadCorruptionEvent) => void): void {
    this.onWarning = handler
  }

  // -------------------------------------------------------------------------
  // Public API
  // -------------------------------------------------------------------------

  /** Counts startup/registration only; normal exit updates remain available during maintenance. */
  runExecutionAdmission<T>(start: () => Promise<T>): Promise<T> {
    return this.executionAdmissions.run(start)
  }

  quiesceExecutionAdmissions(): Promise<void> {
    return this.executionAdmissions.closeAndDrain()
  }

  managedShellRpc(): ManagedBuiltinShellRpc | undefined { return this.resolveManagedShellRpc?.() }

  trackManagedShell(entityId: string, cancel: () => Promise<boolean>): () => void {
    if (this.managedShells.has(entityId)) throw new Error('Managed Bash identity already exists')
    this.managedShells.set(entityId, cancel)
    return () => {
      if (this.managedShells.get(entityId) === cancel) this.managedShells.delete(entityId)
    }
  }

  async stopManagedShell(record: BgShellRegistryRecord, reason?: string): Promise<boolean> {
    const original = record.managed_domain
    if (!isAgentBuiltinShellDomain(original)) return false
    const current = await this.get(record.entity_id)
    if (current?.type !== 'shell' || !isAgentBuiltinShellDomain(current.managed_domain)
      || current.managed_domain.domain_id !== original.domain_id
      || current.managed_domain.execution_id !== original.execution_id) return false
    if (current.status !== 'running') return current.managed_cleanup_unknown !== true
    const marked = await this.update(current.entity_id, {
      stop_requested_at: current.stop_requested_at ?? new Date().toISOString(),
      ...(reason && !current.stop_requested_at ? { terminated_reason: reason } : {}),
    })
    if (marked?.type !== 'shell' || marked.status !== 'running') return marked?.type === 'shell' && marked.managed_cleanup_unknown !== true
    const live = this.managedShells.get(current.entity_id)
    if (!live) return (await this.reapShellIfDead(marked)) !== null
    const stopped = await live().catch(() => false)
    if (!stopped) await this.update(current.entity_id, { managed_cleanup_unknown: true })
    return stopped
  }

  /** Current real child only; stable registration is bound before startup admission settles. */
  trackShellProcess(record: BgShellRegistryRecord, child: Parameters<typeof captureHeadlessNativeProcesses>[0]): void {
    if (record.managed_domain !== undefined || child.pid !== record.pid || this.shellProcesses.has(record.entity_id)) {
      throw Object.assign(new Error('后台Shell载体不能更换。'), { code: 'WORKSPACE_MAINTENANCE' })
    }
    const binding: ShellProcessBinding = { fingerprint: this.shellFingerprint(record), pid: record.pid, child, exited: false, removed: false }
    this.shellProcesses.set(record.entity_id, binding)
    const settle = () => {
      try {
        if (!('carrier_exited' in captureHeadlessNativeProcesses(child, true))) return
        binding.exited = true
        binding.child = undefined // Release exit listeners and their Worker closures, retaining only the observed fact.
        if (binding.removed && this.shellProcesses.get(record.entity_id) === binding) this.shellProcesses.delete(record.entity_id)
      } catch { /* Keep an unverifiable carrier; never promote it to an exit fact. */ }
    }
    if (child.exitCode !== null || child.signalCode !== null) settle()
    else child.once('exit', settle)
  }

  private shellFingerprint(record: BgShellRegistryRecord): string {
    const {
      status,
      exit_code,
      ended_at,
      last_activity_at,
      exit_notification,
      resource_result,
      stop_requested_at,
      managed_cleanup_unknown,
      terminated_reason,
      governance_judged_at,
      ...stable
    } = record
    return sha256CanonicalJson(stable)
  }

  hasLiveShellBinding(entityId: string): boolean {
    const binding = this.shellProcesses.get(entityId)
    return this.managedShells.has(entityId) || Boolean(binding && !binding.exited)
  }

  /** Observed snapshots only; module exit and the whole closing window remain separate. */
  async captureWorkspaceShellProcesses(): Promise<ReadonlyArray<WorkerProcessIdentity>> {
    const failure = () => Object.assign(new Error('后台Shell原生范围无法核实，已保留维护保护。'), { code: 'WORKSPACE_MAINTENANCE' })
    try {
      await this.quiesceExecutionAdmissions()
      if (this.managedShells.size) throw failure()
      const read = async () => {
        const file = await this.readFileFromDisk()
        if (!file || !file.entities || typeof file.entities !== 'object' || Array.isArray(file.entities)) throw failure()
        const entries = Object.entries(file.entities), records = entries.map(([, record]) => record)
        if (entries.length > 32768 || entries.some(([id, record]) => !record || !id || record.entity_id !== id
          || record.type !== 'shell' && record.type !== 'agent')) throw failure()
        return records.filter((record): record is BgShellRegistryRecord => record.type === 'shell').sort((a, b) => a.entity_id < b.entity_id ? -1 : a.entity_id > b.entity_id ? 1 : 0)
      }
      const records = await read(), fingerprint = (items: BgShellRegistryRecord[]) => sha256CanonicalJson(items.map(record => this.shellFingerprint(record)))
      const original = fingerprint(records), bindings = new Map(this.shellProcesses), processes: WorkerProcessIdentity[] = []
      for (const record of records) {
        if (record.managed_domain !== undefined) {
          if (!isAgentBuiltinShellDomain(record.managed_domain) || record.status === 'running' || record.managed_cleanup_unknown) throw failure()
          continue
        }
        if (!Number.isInteger(record.pid) || record.pid < 1 || record.pid > 2147483647) throw failure()
        const current = bindings.get(record.entity_id)
        if (current) {
          if (current.fingerprint !== this.shellFingerprint(record) || current.pid !== record.pid) throw failure()
          if (!current.exited) {
            if (!current.child || current.child.pid !== record.pid) throw failure()
            const observed = captureHeadlessNativeProcesses(current.child, true)
            if (!('carrier_exited' in observed)) processes.push(...observed)
          }
        } else {
          const native = require(path.join(__dirname, '../../../../scripts/lib/process-identity.cjs'))
          if (native.isProcessExited(record.pid) !== true) throw failure()
        }
      }
      const registered = new Set(records.map(record => record.entity_id))
      for (const [id, binding] of bindings) {
        if (!registered.has(id) && !binding.exited
          && (!binding.child || !('carrier_exited' in captureHeadlessNativeProcesses(binding.child, true)))) throw failure()
      }
      if (fingerprint(await read()) !== original || this.shellProcesses.size !== bindings.size
        || [...bindings].some(([id, binding]) => this.shellProcesses.get(id) !== binding)) throw failure()
      const observed = new Map<string, WorkerProcessIdentity>()
      for (const item of processes) {
        const key = JSON.stringify([item.pid, item.started, item.owner])
        if (!observed.has(key)) observed.set(key, item)
      }
      return Object.freeze([...observed.values()].sort((a, b) => a.pid - b.pid || (a.started < b.started ? -1 : a.started > b.started ? 1 : 0)))
    } catch (error) { throw Object.assign(failure(), { cause: error }) }
  }

  async register(record: BgEntityRecord): Promise<void> {
    await this.mutex.run(async () => {
      const file = await this.readFileUnlocked()
      if (record.type === 'shell' && record.managed_domain !== undefined && file.entities[record.entity_id]) {
        throw new Error('Managed Bash identity already exists')
      }
      const updated: RegistryFile = {
        entities: {
          ...file.entities,
          [record.entity_id]: structuredClone(record),
        },
      }
      await this.writeAtomic(updated)
    })
  }

  async registerShellIfBelowLimit(
    record: BgShellRegistryRecord,
    ownerMatches: (existing: BgShellRegistryRecord) => boolean,
    maxActive: number,
  ): Promise<{ registered: boolean; activeShells: BgShellRegistryRecord[] }> {
    return this.mutex.run(async () => {
      const file = await this.readFileUnlocked()
      if (record.managed_domain !== undefined && file.entities[record.entity_id] !== undefined) {
        throw new Error('Managed Bash identity already exists')
      }
      const activeShells = Object.values(file.entities).filter(
        (candidate): candidate is BgShellRegistryRecord =>
          candidate.type === 'shell' && candidate.status === 'running' && ownerMatches(candidate),
      )
      if (activeShells.length >= maxActive) {
        return { registered: false, activeShells: structuredClone(activeShells) }
      }
      const cloned = structuredClone(record)
      await this.writeAtomic({
        entities: {
          ...file.entities,
          [record.entity_id]: cloned,
        },
      })
      return {
        registered: true,
        activeShells: structuredClone([...activeShells, cloned]),
      }
    })
  }

  async markRunningShellKilled(
    entityId: string,
    patch: {
      readonly exit_code: number
      readonly ended_at: string
      readonly terminated_reason: string
      readonly resource_result?: BgShellRegistryRecord['resource_result']
    },
  ): Promise<BgShellRegistryRecord | null> {
    return this.mutex.run(async () => {
      const file = await this.readFileUnlocked()
      const existing = file.entities[entityId]
      if (!existing || existing.type !== 'shell' || existing.status !== 'running' || existing.managed_domain !== undefined) {
        return null
      }
      const next: BgShellRegistryRecord = {
        ...existing,
        status: 'killed',
        exit_code: patch.exit_code,
        ended_at: patch.ended_at,
        terminated_reason: patch.terminated_reason,
        ...(patch.resource_result ? { resource_result: patch.resource_result } : {}),
        ...(existing.owner.worker_id && existing.exit_notification === undefined
          ? { exit_notification: { status: 'pending', updated_at: patch.ended_at, attempts: 0 } }
          : {}),
      }
      await this.writeAtomic({
        entities: {
          ...file.entities,
          [entityId]: next,
        },
      })
      return structuredClone(next)
    })
  }

  async update(entity_id: string, patch: Partial<BgEntityRecord>): Promise<BgEntityRecord | null> {
    return this.mutex.run(async () => {
      const file = await this.readFileUnlocked()
      const existing = file.entities[entity_id]
      if (!existing) return null
      if (existing.type === 'shell' && existing.managed_domain !== undefined && existing.status !== 'running'
        && (patch.status !== undefined || 'stop_requested_at' in patch || 'managed_cleanup_unknown' in patch)) return structuredClone(existing)

      if (isWorkerOwnedBuiltinAgent(existing) && existing.status !== 'running' &&
        (patch.status !== undefined || ('stop_requested_at' in patch))) return structuredClone(existing)

      // Do not allow downgrading from a terminal state that was set intentionally
      // (e.g. kill tool sets 'killed'; exit handler must not overwrite with 'failed').
      const TERMINAL_PRIORITY: ReadonlyArray<BgEntityStatus> = ['killed', 'stalled']
      if (
        TERMINAL_PRIORITY.includes(existing.status) &&
        patch.status !== undefined &&
        !TERMINAL_PRIORITY.includes(patch.status as BgEntityStatus)
      ) {
        return structuredClone(existing)
      }

      const next = { ...existing, ...patch } as BgEntityRecord
      if (next.type === 'shell' && next.stop_requested_at && next.status !== 'running'
        && (next.resource_result?.cleanup === 'complete' || next.managed_domain !== undefined && !next.managed_cleanup_unknown)) next.status = 'killed'
      if (next.type === 'agent' && isWorkerOwnedBuiltinAgent(next) && existing.status === 'running' && next.status !== 'running') {
        if (next.stop_requested_at) next.status = 'killed'
        else if (!next.exit_notification) {
          next.exit_notification = { status: 'pending', updated_at: next.ended_at ?? new Date().toISOString(), attempts: 0 }
        }
      }
      if (
        next.type === 'shell' &&
        next.owner.worker_id &&
        next.status !== 'running' &&
        next.exit_notification === undefined
      ) {
        const updatedAt = typeof next.ended_at === 'string' ? next.ended_at : new Date().toISOString()
        next.exit_notification = { status: 'pending', updated_at: updatedAt, attempts: 0 }
      }

      await this.writeAtomic({
        entities: {
          ...file.entities,
          [entity_id]: next,
        },
      })
      if (existing.status === 'running' && next.type === 'shell' && next.managed_domain !== undefined
        && next.status === 'killed' && next.terminated_reason) {
        await fs.appendFile(next.log_file, '\n[crabot-governance] ' + next.terminated_reason + '\n', 'utf8').catch(() => undefined)
      }
      return structuredClone(next)
    })
  }

  async beginExitNotificationAttempt(entityId: string): Promise<void> {
    await this.updateExitNotification(entityId, (state, now) => {
      if (state.status !== 'pending') return state
      const { last_error: _lastError, ...rest } = state
      return { ...rest, status: 'pending', attempts: state.attempts + 1, updated_at: now }
    })
  }

  async recordExitNotificationFailure(entityId: string, error: string): Promise<void> {
    await this.updateExitNotification(entityId, (state, now) => state.status !== 'pending' ? state : ({
      ...state,
      updated_at: now,
      last_error: error,
    }))
  }

  async settleExitNotification(
    entityId: string,
    status: Exclude<BgExitNotificationStatus, 'pending'>,
    reason?: string,
  ): Promise<void> {
    await this.updateExitNotification(entityId, (state, now) => {
      if (state.status !== 'pending') return state
      const { last_error: _lastError, dead_letter_reason: _deadLetterReason, ...rest } = state
      return {
        ...rest,
        status,
        updated_at: now,
        ...(status === 'dead_letter' && reason ? { dead_letter_reason: reason } : {}),
      }
    })
  }

  async get(entity_id: string): Promise<BgEntityRecord | null> {
    return this.mutex.run(async () => {
      const file = await this.readFileUnlocked()
      const record = file.entities[entity_id]
      return record ? structuredClone(record) : null
    })
  }

  async list(filter?: {
    owner_friend_id?: string
    owner_worker_id?: string
    owner_worker_ids?: ReadonlySet<string>
    status?: ReadonlyArray<BgEntityStatus>
    type?: BgEntityType
    spawned_by_task_id?: string
  }): Promise<BgEntityRecord[]> {
    return this.mutex.run(async () => {
      const file = await this.readFileUnlocked()
      const index = this.cache?.file === file ? this.cache.byWorkerId : undefined
      let records: BgEntityRecord[]
      if (filter?.owner_worker_id !== undefined) {
        records = index
          ? [...(index.get(filter.owner_worker_id) ?? [])]
          : Object.values(file.entities).filter((r) => r.owner.worker_id === filter.owner_worker_id)
        if (filter.owner_worker_ids !== undefined && !filter.owner_worker_ids.has(filter.owner_worker_id)) {
          records = []
        }
      } else if (filter?.owner_worker_ids !== undefined) {
        if (index) {
          records = []
          for (const workerId of filter.owner_worker_ids) {
            const matched = index.get(workerId)
            if (matched) records.push(...matched)
          }
        } else {
          records = Object.values(file.entities).filter(
            (r) => r.owner.worker_id !== undefined && filter.owner_worker_ids!.has(r.owner.worker_id),
          )
        }
      } else {
        records = Object.values(file.entities)
      }

      if (filter?.owner_friend_id !== undefined) {
        const ownerId = filter.owner_friend_id
        records = records.filter((r) => r.owner.friend_id === ownerId)
      }

      if (filter?.status !== undefined) {
        const statuses = filter.status
        records = records.filter((r) => statuses.includes(r.status))
      }

      if (filter?.type !== undefined) {
        const type = filter.type
        records = records.filter((r) => r.type === type)
      }

      if (filter?.spawned_by_task_id !== undefined) {
        const taskId = filter.spawned_by_task_id
        records = records.filter((r) => r.spawned_by_task_id === taskId)
      }

      return records.map((record) => structuredClone(record))
    })
  }

  async recoverPersistent(): Promise<{
    alive: BgEntityRecord[]
    deadShells: BgShellRegistryRecord[]
    stalledAgents: BgAgentRegistryRecord[]
  }> {
    const file = await this.mutex.run(() => this.readFileUnlocked())
    const alive: BgEntityRecord[] = []
    const deadShells: BgShellRegistryRecord[] = []
    const stalledAgents: BgAgentRegistryRecord[] = []

    const deadShellIds = new Set<string>()
    const addDeadShell = (record: BgShellRegistryRecord): void => {
      if (deadShellIds.has(record.entity_id)) return
      deadShellIds.add(record.entity_id)
      deadShells.push(record)
    }

    for (const rec of Object.values(file.entities)) {
      if (
        rec.type === 'shell' &&
        rec.status !== 'running' &&
        rec.owner.worker_id &&
        rec.exit_notification?.status === 'pending'
      ) {
        addDeadShell(rec)
        continue
      }
      if (rec.status !== 'running') continue

      if (rec.type === 'shell') {
        if (rec.resource_scope !== undefined) {
          const resource_result = await finishResourceScope(rec.resource_scope, null, null)
          const message = resourceFailure(resource_result) ?? 'Protected tool interrupted by Agent restart; not replayed; partial side effects may remain.'
          await fs.appendFile(rec.log_file, `\n${message}\n`)
          if (resource_result.cleanup !== 'complete') {
            await this.update(rec.entity_id, { resource_result } as Partial<BgShellRegistryRecord>)
            continue
          }
          await this.update(rec.entity_id, { status: 'failed', exit_code: -1, ended_at: new Date().toISOString(), resource_result } as Partial<BgShellRegistryRecord>)
          const updated = await this.get(rec.entity_id)
          if (updated?.type === 'shell') addDeadShell(updated)
          continue
        }
        const reaped = await this.reapShellIfDead(rec)
        if (reaped) {
          const updated = await this.get(rec.entity_id)
          if (updated?.type === 'shell') addDeadShell(updated)
        } else {
          alive.push(rec)
        }
      } else {
        // Agent loops run inside the worker process — after any restart they are gone
        stalledAgents.push(rec)
        await this.update(rec.entity_id, {
          status: 'stalled',
          ended_at: new Date().toISOString(),
        })
      }
    }

    return {
      alive: structuredClone(alive),
      deadShells: structuredClone(deadShells),
      stalledAgents: structuredClone(stalledAgents),
    }
  }

  /**
   * 检查一个 running shell 是否已退出；若是，读 exitcode sentinel 定真实成败、更新 registry 为终态，
   * 返回 `{status, exit_code}`；仍存活返回 null。
   *
   * 供 recoverPersistent（启动对账已死的 shell）与 ReadoptReaper（运行期轮询跨重启认领回来、仍存活
   * 的 shell）共用。sentinel 不存在（强杀 / 没走到写盘）→ 回退 failed/-1。
   */
  async reapShellIfDead(
    rec: BgShellRegistryRecord,
  ): Promise<{ status: 'completed' | 'failed' | 'killed'; exit_code: number } | null> {
    const binding = this.shellProcesses.get(rec.entity_id)
    // 本进程仍持有未退出的 child：进程必存活，不参与判死。
    if (binding && !binding.exited) return null
    // 以当前记录为准：reaper / 巡检 / 退出处理可能持不同快照并发收口同一条记录。
    const current = await this.get(rec.entity_id)
    if (!current || current.type !== 'shell' || current.status !== 'running') return null
    if (current.managed_domain !== undefined) return this.reapManagedShell(current)
    if (await this.isShellAlive(current)) return null
    const sentinelEc = await this.readSentinelExitCode(current)
    const status: 'completed' | 'failed' = sentinelEc === 0 ? 'completed' : 'failed'
    const exit_code = sentinelEc ?? -1
    const updated = await this.update(current.entity_id, {
      status,
      exit_code,
      ended_at: new Date().toISOString(),
    } as Partial<BgShellRegistryRecord>)
    if (updated?.type === 'shell') {
      const settledStatus = updated.status === 'killed' ? 'killed' : updated.status === 'completed' ? 'completed' : 'failed'
      return { status: settledStatus, exit_code: updated.exit_code ?? exit_code }
    }
    return { status, exit_code }
  }

  private async reapManagedShell(record: BgShellRegistryRecord): Promise<{ status: 'failed' | 'killed'; exit_code: number } | null> {
    if (this.managedShells.has(record.entity_id) || !isAgentBuiltinShellDomain(record.managed_domain)) return null
    const rpc = this.managedShellRpc()
    const result = await rpc?.({ operation: 'reconcile', domain: record.managed_domain }).catch(() => undefined)
    if (!result || !('stopped' in result) || result.stopped !== true) {
      if (!record.managed_cleanup_unknown) await this.update(record.entity_id, { managed_cleanup_unknown: true })
      return null
    }
    const updated = await this.update(record.entity_id, { status: 'failed', exit_code: -1,
      ended_at: new Date().toISOString(), managed_cleanup_unknown: undefined })
    if (updated?.type !== 'shell') return null
    return { status: updated.status === 'killed' ? 'killed' : 'failed', exit_code: updated.exit_code ?? -1 }
  }

  async gcDeadEntities(now: Date): Promise<{ removed: string[] }> {
    const cutoffMs = now.getTime() - BG_ENTITY_GC_AFTER_DAYS * 24 * 60 * 60 * 1000
    const removed = await this.deleteEntriesWhere((rec) => {
      if (rec.status === 'running' || hasPendingExitNotification(rec)) return false
      // Worker-owned builtin child identities remain addressable while their Worker is retained;
      // the unified Worker retention transaction removes them with that Worker later.
      if (isWorkerOwnedBuiltinAgent(rec)) return false
      const lastActivityMs = new Date(rec.last_activity_at).getTime()
      const endedMs = rec.ended_at ? new Date(rec.ended_at).getTime() : 0
      return Math.max(lastActivityMs, endedMs) < cutoffMs
    })
    return { removed }
  }

  /**
   * task 完成时清理它名下所有**终态** shell（记录 + 日志 + sentinel 文件）；running 的留存。
   * D1 后所有后台 shell 都落账，靠这条在 task 结束即回收，避免 registry / 磁盘日志无限增长
   * （7d gcDeadEntities 只作跨 task / 孤儿兜底）。
   */
  async removeTerminalShellsByTask(taskId: string): Promise<string[]> {
    return this.deleteEntriesWhere(
      (rec) => rec.type === 'shell' &&
        rec.spawned_by_task_id === taskId &&
        rec.status !== 'running' &&
        !hasPendingExitNotification(rec),
    )
  }

  /**
   * 删除所有满足 predicate 的实体（记录 + shell 的日志/sentinel 文件），返回被删 id 列表。
   * gcDeadEntities / removeTerminalShellsByTask 共用——只读盘一次、互斥下原子写一次。
   */
  private async deleteEntriesWhere(predicate: (rec: BgEntityRecord) => boolean): Promise<string[]> {
    const removed: string[] = []
    await this.mutex.run(async () => {
      const file = await this.readFileUnlocked()
      const entries: Record<string, BgEntityRecord> = { ...file.entities }
      for (const [id, rec] of Object.entries(entries)) {
        if (!predicate(rec)) continue
        if (rec.type === 'shell') await this.unlinkShellFiles(rec)
        delete entries[id]
        removed.push(id)
      }
      // 跳过无操作时的写盘——既减少 IO，也避免在没有 registry.json 的干净环境触发 ENOENT 噪声
      if (removed.length > 0) {
        await this.writeAtomic({ entities: entries })
        for (const id of removed) {
          const binding = this.shellProcesses.get(id)
          if (!binding) continue
          binding.removed = true
          if (binding.exited) this.shellProcesses.delete(id)
        }
      }
    })
    return removed
  }

  /** 删除一个 shell 的磁盘日志 + sidecar/sentinel；不存在则忽略。 */
  private async unlinkShellFiles(rec: BgShellRegistryRecord): Promise<void> {
    const logFile = rec.log_file
    await Promise.all(
      [
        logFile,
        exitcodeFileForLog(logFile),
        stdoutFileForLog(logFile),
        stderrFileForLog(logFile),
        stdoutFifoForLog(logFile),
        stderrFifoForLog(logFile),
        msysPgidFileForLog(logFile),
      ].map((f) =>
        fs.unlink(f).catch(() => {
          /* 文件不存在 / 已删 — 忽略 */
        }),
      ),
    )
  }

  async countActiveByOwner(friend_id: string): Promise<number> {
    const running = await this.list({ owner_friend_id: friend_id, status: ['running'] })
    return running.length
  }

  // -------------------------------------------------------------------------
  // Private helpers
  // -------------------------------------------------------------------------

  private async updateExitNotification(
    entityId: string,
    mutate: (
      state: NonNullable<BgShellRegistryRecord['exit_notification']>,
      now: string,
    ) => NonNullable<BgShellRegistryRecord['exit_notification']>,
  ): Promise<void> {
    await this.mutex.run(async () => {
      const file = await this.readFileUnlocked()
      const existing = file.entities[entityId]
      if (!existing || existing.exit_notification === undefined) return
      const next: BgEntityRecord = {
        ...existing,
        exit_notification: mutate(existing.exit_notification, new Date().toISOString()),
      }
      await this.writeAtomic({
        entities: {
          ...file.entities,
          [entityId]: next,
        },
      })
    })
  }

  private async registryFileVersion(): Promise<string | null> {
    try {
      const stat = await fs.stat(this.registryPath, { bigint: true })
      return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw error
    }
  }

  /** Caller must hold `mutex`: cached parse is only published when the version is stable. */
  private async readFileUnlocked(): Promise<RegistryFile> {
    const version = await this.registryFileVersion()
    if (version === null) {
      this.cache = undefined
      return { entities: {} }
    }
    if (this.cache?.version === version) return this.cache.file
    this.cache = undefined

    const file = await readJsonDurable<RegistryFile>(this.registryPath, {
      onCorrupt: 'quarantine',
      validate: isValidRegistryFile,
      onWarning: this.onWarning,
    })
    if (!file) {
      this.cache = undefined
      return { entities: {} }
    }
    // 读取期间文件被替换则不发布缓存；本次仍按已读内容返回，与既有严格读取一致。
    this.cache = (await this.registryFileVersion()) === version
      ? { version, file, byWorkerId: indexByWorkerId(file) }
      : undefined
    return file
  }

  /** 直读盘、不经缓存；用于需要捕获前后磁盘快照一致性的调用方。内部走同一把 mutex。 */
  private async readFileFromDisk(): Promise<RegistryFile> {
    return this.mutex.run(async () => {
      try {
        const raw = await fs.readFile(this.registryPath, 'utf8')
        return JSON.parse(raw) as RegistryFile
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          return { entities: {} }
        }
        throw error
      }
    })
  }

  private async writeAtomic(file: RegistryFile): Promise<void> {
    await writeJsonDurable(this.registryPath, file, { spaces: 2 })
    this.cache = undefined
  }

  /**
   * 读 shell 的 exitcode sentinel（`<entity>.exitcode`）。返回解析出的退出码；
   * 文件缺失 / 内容非法 → null（进程被强杀或没走到写盘那步）。
   */
  private async readSentinelExitCode(rec: BgShellRegistryRecord): Promise<number | null> {
    try {
      const raw = await fs.readFile(exitcodeFileForLog(rec.log_file), 'utf8')
      const ec = Number.parseInt(raw.trim(), 10)
      return Number.isNaN(ec) ? null : ec
    } catch {
      return null
    }
  }

  private async isShellAlive(rec: Extract<BgShellRegistryRecord, { pid: number }>): Promise<boolean> {
    // Step 1: check process exists via kill -0
    try {
      process.kill(rec.pid, 0)
    } catch {
      return false
    }

    // Step 2: anti-PID-reuse guard — compare recorded starttime vs current.
    // 拿不到真实启动时间（Windows Cygwin ps / 无 procps）时不能当成已死：PID 仍存在即按存活处理。
    const currentStart = await readProcStartTimeStrict(rec.pid)
    if (currentStart === null) return true

    const recordedMs = new Date(rec.process_started_at).getTime()
    const currentMs = new Date(currentStart).getTime()
    return Math.abs(recordedMs - currentMs) < 5000
  }
}
