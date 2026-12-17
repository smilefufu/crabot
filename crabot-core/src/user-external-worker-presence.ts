import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { RuntimeRpcError } from 'crabot-shared'
import { ExecutionPlatformRecordFile } from './execution-platform-record-file.js'

export interface UserExternalWorkerBinding {
  installation_id: string
  owner: string
}
export interface UserExternalWorkerIdentity {
  worker_id: string
  incarnation_id: string
  impl: 'codex' | 'claude-code'
}
export interface UserExternalWorkerPresence extends UserExternalWorkerIdentity {
  presence_id: string
  phase: 'prepared' | 'dispatching'
}
export interface UserExternalWorkerPresenceRecord {
  version: 1
  binding: UserExternalWorkerBinding
  presences: UserExternalWorkerPresence[]
}
interface PresenceHost {
  /** Original installation and native exclusive writer; never an Agent-supplied ownership claim. */
  assertOwner(): void
  /** Complete original managed inventory, not merely an empty task list or absent state file. */
  assertInitialInventoryEmpty(): Promise<void>
  /** Exact original OS boundary, every descendant exited and original physical resources settled. */
  confirmStopped(presence: Readonly<UserExternalWorkerPresence>, signal: AbortSignal): Promise<boolean>
}
const filename = 'user-external-workers.json'
const maximum = 16384
const unavailable = () => new RuntimeRpcError('NOT_READY', '外部 Worker 名额状态需由原执行设施重新核验。')
const denied = () => new RuntimeRpcError('FORBIDDEN', '本次外部 Worker 名额操作与原执行身份不符。')
const unknown = () => new RuntimeRpcError('OUTCOME_UNKNOWN', '尚未核实原外部 Worker 的退出或名额保存结果，已保留准入保护。')
const closed = (value: unknown, fields: string): boolean => !!value && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).sort().join(',') === fields
const uuid = (value: unknown): value is string => typeof value === 'string'
  && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value)
const text = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 256
  && !/[\u0000-\u001f\u007f]/.test(value)
function captureBinding(binding: UserExternalWorkerBinding): Readonly<UserExternalWorkerBinding> {
  if (!closed(binding, 'installation_id,owner') || !uuid(binding.installation_id) || !text(binding.owner)) throw unavailable()
  return Object.freeze({ ...binding })
}
function validIdentity(value: UserExternalWorkerIdentity): boolean {
  return text(value.worker_id) && uuid(value.incarnation_id) && ['codex', 'claude-code'].includes(value.impl)
}
function decode(value: UserExternalWorkerPresenceRecord, binding: UserExternalWorkerBinding): UserExternalWorkerPresenceRecord {
  if (!closed(value, 'binding,presences,version') || value.version !== 1 || !closed(value.binding, 'installation_id,owner')
    || value.binding.installation_id !== binding.installation_id || value.binding.owner !== binding.owner
    || !Array.isArray(value.presences) || value.presences.length > 3) throw unavailable()
  const ids = new Set<string>(), incarnations = new Set<string>()
  for (const presence of value.presences) {
    if (!closed(presence, 'impl,incarnation_id,phase,presence_id,worker_id') || !validIdentity(presence)
      || !uuid(presence.presence_id) || !['prepared', 'dispatching'].includes(presence.phase)) throw unavailable()
    const incarnation = JSON.stringify([presence.worker_id, presence.incarnation_id])
    if (ids.has(presence.presence_id) || incarnations.has(incarnation)) throw unavailable()
    ids.add(presence.presence_id);incarnations.add(incarnation)
  }
  return structuredClone(value)
}

/** Logical entity occupancy only. Qualified native sandbox, resource limits and stop proof have separate owners. */
export class UserExternalWorkerPresenceOwner {
  private readonly binding: Readonly<UserExternalWorkerBinding>
  private readonly file: ExecutionPlatformRecordFile<UserExternalWorkerPresenceRecord>
  private busy = false
  private uncertain = false

  constructor(directory: string, binding: UserExternalWorkerBinding, private readonly host: PresenceHost) {
    this.binding = captureBinding(binding)
    try {
      this.file = new ExecutionPlatformRecordFile(path.join(directory, filename), maximum,
        () => this.assertOwner(), value => decode(value, this.binding), () => { throw unavailable() }, true)
      if (!this.file.confirmDurable()) throw unavailable()
    } catch { throw unavailable() }
  }

  list(): UserExternalWorkerPresence[] {
    return this.current().presences
  }

  reserve(input: UserExternalWorkerIdentity): Readonly<UserExternalWorkerPresence> {
    return this.mutate(() => {
      if (!closed(input, 'impl,incarnation_id,worker_id') || !validIdentity(input)) throw denied()
      const record = this.current()
      if (record.presences.some(p => p.worker_id === input.worker_id && p.incarnation_id === input.incarnation_id)) throw denied()
      if (record.presences.length === 3) throw new RuntimeRpcError('CAPACITY_WAIT', '本实例已有三个外部 Worker；空闲或退出未核实仍占名额，请先完成原执行收尾。')
      const presence: UserExternalWorkerPresence = { ...input, presence_id: randomUUID(), phase: 'prepared' }
      this.commit({ ...record, presences: [...record.presences, presence] })
      return Object.freeze(presence)
    })
  }

  markDispatching(presence: Readonly<UserExternalWorkerPresence>, finalCheck: () => void): boolean {
    return this.mutate(() => {
      const record = this.current(), original = this.find(record, presence.presence_id)
      if (original.phase !== 'prepared' || !isDeepStrictEqual(original, presence)) throw denied()
      original.phase = 'dispatching'
      this.commit(record)
      // Only this synchronous check can withdraw the just-confirmed mark. A later caller has no such authority.
      try { finalCheck() } catch {
        this.commit({ ...record, presences: record.presences.filter(p => p !== original) }, record)
        return false
      }
      return true
    })
  }

  cancelPrepared(presenceId: string): void {
    this.mutate(() => {
      const record = this.current()
      if (this.find(record, presenceId).phase !== 'prepared') throw denied()
      this.commit({ ...record, presences: record.presences.filter(p => p.presence_id !== presenceId) })
    })
  }

  async settleExited(presenceId: string, signal: AbortSignal): Promise<void> {
    this.beginMutation()
    try {
      const record = this.current(), original = Object.freeze({ ...this.find(record, presenceId) })
      if (original.phase !== 'dispatching') throw denied()
      if (signal.aborted) throw unknown()
      let verified: boolean
      try { verified = await this.host.confirmStopped(original, signal);this.assertOwner() }
      catch { throw unknown() }
      if (verified !== true || signal.aborted) throw unknown()
      const current = this.current()
      this.find(current, presenceId)
      this.commit({ ...current, presences: current.presences.filter(p => p.presence_id !== presenceId) })
    } finally { this.busy = false }
  }

  private find(record: UserExternalWorkerPresenceRecord, id: string): UserExternalWorkerPresence {
    const original = uuid(id) ? record.presences.find(p => p.presence_id === id) : undefined
    if (!original) throw denied()
    return original
  }

  private assertOwner(): void {
    if (this.uncertain) throw unavailable()
    try { this.host.assertOwner() } catch { throw unavailable() }
  }

  private current(): UserExternalWorkerPresenceRecord {
    try {
      this.assertOwner()
      const record = this.file.read()
      if (!record) throw unavailable()
      return record
    } catch { throw unavailable() }
  }

  private beginMutation(): void {
    this.assertOwner()
    if (this.busy) throw unavailable()
    this.busy = true
  }

  private mutate<T>(operation: () => T): T {
    this.beginMutation()
    try { return operation() } finally { this.busy = false }
  }

  private commit(record: UserExternalWorkerPresenceRecord, expectedMark?: UserExternalWorkerPresenceRecord): void {
    try {
      this.file.write(record, previous => {
        if (expectedMark && !isDeepStrictEqual(previous, expectedMark)) throw unknown()
      })
      this.assertOwner()
      if (expectedMark && !isDeepStrictEqual(this.file.read(), record)) throw unknown()
    } catch { this.uncertain = true;throw unknown() }
  }
}

/** Fixed facility preparation only. Missing state during normal startup never invokes this path. */
export async function initializeUserExternalWorkerPresence(directory: string, input: UserExternalWorkerBinding,
  host: PresenceHost): Promise<UserExternalWorkerPresenceOwner> {
  try {
    host.assertOwner()
    const binding = captureBinding(input)
    const file = new ExecutionPlatformRecordFile<UserExternalWorkerPresenceRecord>(path.join(directory, filename), maximum,
      () => host.assertOwner(), value => decode(value, binding), () => { throw unavailable() }, true)
    if (file.confirmDurable()) throw unavailable()
    await host.assertInitialInventoryEmpty()
    host.assertOwner()
    file.write({ version: 1, binding, presences: [] })
    return new UserExternalWorkerPresenceOwner(directory, binding, host)
  } catch { throw unavailable() }
}
