import { RuntimeRpcError } from 'crabot-shared'
import { parsePersonalExternalWorkerRequest, parsePersonalExternalWorkerResult } from 'crabot-shared/dist/personal-external-worker.js'
import type {
  PersonalExternalWorkerRequest, PersonalExternalWorkerResult, PersonalInputResult, WorkerContractState, WorkerTerminalView,
} from 'crabot-shared/dist/personal-external-worker.js'
import { installedWorkerOpen, type InstalledWorkerCarrier, type InstalledWorkerTaskReader } from './user-external-worker-originals.js'
import type { UserExternalWorkerControl } from './user-external-worker-control.js'
import type { OriginalWorkerPermissionRead, VerifyPersonalWorkerSource, VerifiedWorkerConnection } from './user-external-worker-private-check.js'
import type { UserExternalWorkerPresence, UserExternalWorkerPresenceOwner } from './user-external-worker-presence.js'

type Open = Extract<PersonalExternalWorkerRequest, { operation: 'open' }>
type Verify = () => Promise<void>

/** Every native operation uses the original bounded handle. Input checks its ordinary input surface at the actual write. */
export interface PersonalExternalWorkerNativeSession {
  readonly session_ref: string
  readonly initial_input?: PersonalInputResult
  inputIfOrdinary(text: string, verify: Verify, signal: AbortSignal): Promise<PersonalInputResult>
  observe(verify: Verify, signal: AbortSignal): Promise<{ state: WorkerContractState; terminal: WorkerTerminalView }>
  interrupt(verify: Verify, signal: AbortSignal): Promise<void>
  close(): Promise<void>
}

/** Created by the fixed installation after looking up the original task and permissions. Claims consume the original receipt once. */
export interface PersonalExternalWorkerOrigin {
  verify(signal: AbortSignal): Promise<void>
  permissionRead(request: PersonalExternalWorkerRequest, signal: AbortSignal): Promise<OriginalWorkerPermissionRead>
  claimOpen(signal: AbortSignal): Promise<void>
  claimInput(deliveryId: string, text: string, signal: AbortSignal): Promise<void>
  launch(presence: Readonly<UserExternalWorkerPresence>, verify: Verify, signal: AbortSignal,
    connection?: VerifiedWorkerConnection['connection']): Promise<PersonalExternalWorkerNativeSession>
}

interface Session {
  id: string
  owner: object
  presence: Readonly<UserExternalWorkerPresence>
  origin: PersonalExternalWorkerOrigin
  abort: AbortController
  inFlight: boolean
  openFailed?: boolean
  dispatchAttempted: boolean
  stopAttempted: boolean
  native?: PersonalExternalWorkerNativeSession
  cleanup?: Promise<void>
  lateCheck?: Promise<void>
}

const denied = () => new RuntimeRpcError('FORBIDDEN', '个人外部 Worker 请求与原 Agent、执行代或业务授权不符。')
const unavailable = () => new RuntimeRpcError('NOT_READY', '外部 Worker 暂时无法执行此操作，请查看原任务和执行保护状态。')
const unknown = () => new RuntimeRpcError('OUTCOME_UNKNOWN', '尚未核实原外部 Worker 的操作或退出结果，请从原任务查看状态。')
const full = () => new RuntimeRpcError('CAPACITY_WAIT', '本实例已有三个外部 Worker 在准备、运行或等待核实退出。')
function preflightError(error: unknown) {
  if (error instanceof RuntimeRpcError) return error
  const code = (error as { code?: string } | null)?.code
  if (code === 'FORBIDDEN' || code === 'UNAUTHORIZED') return denied()
  if (code === 'CAPACITY_WAIT') return full()
  return code === 'OUTCOME_UNKNOWN' ? unknown() : unavailable()
}

/** Lives with the qualified installation's private writer and native facility. No platform is inferred from this implementation. */
export class UserExternalWorkerExecutionOwner implements UserExternalWorkerControl {
  private readonly sessions = new Map<string, Session>()
  private readonly preparing = new Map<AbortController, object>()
  private readonly revoked = new WeakSet<object>()
  private draining = false
  private pendingRelease?: Promise<void | boolean>
  private rechecking?: Promise<boolean>

  constructor(private readonly presences: UserExternalWorkerPresenceOwner,
    private readonly resolveOpen: (request: Open, signal: AbortSignal) => Promise<PersonalExternalWorkerOrigin>) {}

  static forInstallation(presences: UserExternalWorkerPresenceOwner, selectedDataRoot: () => string, carrier: InstalledWorkerCarrier) {
    const { PersonalExternalWorkerOriginals } = require('../../crabot-agent/dist/workers/personal-external-originals.js') as {
      PersonalExternalWorkerOriginals: new (selectedDataRoot: () => string) => InstalledWorkerTaskReader
    }
    return new UserExternalWorkerExecutionOwner(presences, installedWorkerOpen(new PersonalExternalWorkerOriginals(selectedDataRoot), carrier))
  }

  async call(owner: object, input: PersonalExternalWorkerRequest, current: () => void, workAllowed: () => void,
    sessionId: string, verifySource?: VerifyPersonalWorkerSource): Promise<PersonalExternalWorkerResult> {
    const original = () => {
      current()
      if (this.draining || this.revoked.has(owner)) throw denied()
    }
    original()
    const request = parsePersonalExternalWorkerRequest(input)
    if (request.operation === 'open') {
      if (!verifySource) throw denied()
      return this.open(owner, sessionId, request, original, workAllowed, verifySource)
    }
    const entry = this.sessions.get(request.session_id)
    if (!entry || entry.owner !== owner || sessionId !== entry.id) throw denied()
    if (request.operation === 'close') {
      await this.retire(entry)
      original()
      return { stopped: true }
    }
    if (entry.abort.signal.aborted || !entry.native || entry.inFlight) throw unavailable()
    const native = entry.native, signal = entry.abort.signal
    let permission: OriginalWorkerPermissionRead | undefined
    const { check, verify } = this.guard(entry.origin, signal, original, request.operation === 'input' ? workAllowed : undefined, () => permission)
    let effect = false
    entry.inFlight = true
    try {
      await verify()
      check()
      let result: PersonalExternalWorkerResult
      if (request.operation === 'input') {
        if (!verifySource) throw denied()
        permission = await entry.origin.permissionRead(request, signal)
        check()
        await verifySource('claim', permission, signal)
        check()
        await entry.origin.claimInput(request.delivery_id, request.text, signal)
        await verify()
        check()
        effect = true
        result = { input: await native.inputIfOrdinary(request.text, verify, signal) }
      } else if (request.operation === 'interrupt') {
        effect = true
        await native.interrupt(verify, signal)
        result = { acknowledged: true }
      } else {
        result = await native.observe(verify, signal)
      }
      await verify()
      check()
      return parsePersonalExternalWorkerResult(request, result)
    } catch (error) {
      throw effect ? unknown() : preflightError(error)
    } finally {
      entry.inFlight = false
      if (signal.aborted) void this.retire(entry).catch(() => {})
    }
  }

  revokeOwner(owner: object): void {
    this.revoked.add(owner)
    for (const [pending, original] of this.preparing) if (original === owner) pending.abort()
    const entries = [...this.sessions.values()].filter(entry => entry.owner === owner)
    for (const entry of entries) entry.abort.abort()
    void this.retireAll(entries)
  }

  async drain(): Promise<void> {
    this.draining = true
    for (const pending of this.preparing.keys()) pending.abort()
    const entries = [...this.sessions.values()]
    for (const entry of entries) entry.abort.abort()
    await this.retireAll(entries)
    await this.rechecking?.catch(() => {})
  }

  private guard(origin: PersonalExternalWorkerOrigin, signal: AbortSignal, current: () => void, workAllowed?: () => void,
    permission?: () => OriginalWorkerPermissionRead | undefined) {
    const check = () => {
      current()
      if (signal.aborted) throw denied()
      workAllowed?.()
      const original = permission?.()
      if (original && (!Number.isSafeInteger(original.deadlineAt) || Date.now() >= original.deadlineAt)) throw denied()
    }
    return { check, verify: async () => { check();await origin.verify(signal);check() } }
  }

  private async open(owner: object, id: string, request: Open, current: () => void, workAllowed: () => void,
    verifySource: VerifyPersonalWorkerSource): Promise<PersonalExternalWorkerResult> {
    workAllowed()
    if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id) || this.sessions.has(id)) throw denied()
    const presences = this.presences.list()
    // Only bound preflight here. reserve() still counts every durable slot until settlement.
    const abandoned = presences.filter(p => this.canRecheck(p))
    if (presences.length - abandoned.length + this.preparing.size >= 3) throw full()
    const abort = new AbortController(), signal = abort.signal
    this.preparing.set(abort, owner)
    let entry: Session | undefined
    let connection: VerifiedWorkerConnection | void
    try {
      const origin = await this.resolveOpen(request, signal)
      let permission: OriginalWorkerPermissionRead | undefined
      const { check, verify } = this.guard(origin, signal, () => {
        current()
        connection?.current()
      }, workAllowed, () => permission)
      await verify()
      check()
      permission = await origin.permissionRead(request, signal)
      check()
      await verifySource('check', permission, signal)
      check()
      const pending = this.rechecking ?? this.recheckExits(abandoned, signal)
      if (pending) {
        const completed = await pending
        await verify()
        check()
        // A cancelled reader cannot settle its remaining records. Join or start one authorized pass.
        if (!completed) {
          await (this.rechecking ?? this.recheckExits(abandoned, signal))
          await verify()
          check()
        }
      }
      if (this.sessions.has(id)) throw denied()
      const { worker_id, incarnation_id, impl } = request
      const presence = this.presences.reserve({ worker_id, incarnation_id, impl })
      this.preparing.delete(abort)
      entry = { id, owner, presence, origin, abort, inFlight: true, dispatchAttempted: false, stopAttempted: false }
      this.sessions.set(id, entry)
      connection = await verifySource('claim', permission, signal, presence)
      check()
      if (!!permission.provider !== !!connection || (connection && connection.presence_id !== presence.presence_id)) throw denied()
      await origin.claimOpen(signal)
      await verify()
      check()
      // Another open may have begun a receipt check while this source was being claimed.
      if (this.rechecking) {
        await this.rechecking
        await verify()
        check()
      }
      // A busy writer has not attempted the mark. Keep this reservation cancellable.
      if (this.pendingRelease) throw unknown()
      // A failed persistent mark can already have reached disk. Never cancel a possibly dispatched entry.
      entry.dispatchAttempted = true
      if (!this.presences.markDispatching(presence, check)) {
        // Only the slot was returned. Keep the original claim consumed and its outcome unknown.
        this.sessions.delete(id)
        entry = undefined
        throw unknown()
      }
      entry.native = await origin.launch(Object.freeze({ ...presence, phase: 'dispatching' }), verify, signal, connection?.connection)
      connection = undefined
      await verify()
      check()
      const result = { session_id: id, session_ref: entry.native.session_ref,
        ...(entry.native.initial_input === undefined ? {} : { initial_input: entry.native.initial_input }) }
      return parsePersonalExternalWorkerResult(request, result)
    } catch (error) {
      connection = undefined
      abort.abort()
      if (entry) {
        entry.inFlight = false
        entry.openFailed = true
        const cleanup = this.retire(entry)
        if (this.pendingRelease) {
          void cleanup.catch(() => {})
          throw unknown()
        }
        try { await cleanup } catch { throw unknown() }
      }
      throw entry?.dispatchAttempted ? unknown() : preflightError(error)
    } finally {
      this.preparing.delete(abort)
      if (entry) entry.inFlight = false
    }
  }

  private sessionFor(presenceId: string): Session | undefined {
    return [...this.sessions.values()].find(entry => entry.presence.presence_id === presenceId)
  }

  private canRecheck(presence: UserExternalWorkerPresence): boolean {
    if (presence.phase !== 'dispatching') return false
    const entry = this.sessionFor(presence.presence_id)
    if (!entry) return true // The installation reopened under its original exclusive writer.
    if (entry.inFlight || entry.cleanup || (entry.native && !entry.stopAttempted)) return false
    return entry.openFailed === true || this.revoked.has(entry.owner)
  }

  private recheckExits(abandoned: UserExternalWorkerPresence[], signal: AbortSignal): Promise<boolean> | undefined {
    if (!abandoned.length || this.pendingRelease) return
    // The same bounded writer serves concurrent opens. Never close a native handle again here.
    const pending = Promise.resolve().then(() => this.settleAbandoned(abandoned, signal)).finally(() => {
      this.rechecking = undefined
      if (this.pendingRelease === pending) this.pendingRelease = undefined
    })
    this.rechecking = pending
    this.pendingRelease = pending
    return pending
  }

  private async settleAbandoned(abandoned: UserExternalWorkerPresence[], signal: AbortSignal): Promise<boolean> {
    for (const { presence_id: id } of abandoned) {
      if (signal.aborted) return false
      const original = this.presences.list().find(p => p.presence_id === id)
      if (!original || !this.canRecheck(original)) continue
      const entry = this.sessionFor(id)
      const settlement = this.presences.settleExited(id, signal)
      // Concurrent opens can share this check. An ordinary close is still excluded by canRecheck.
      if (entry) entry.lateCheck = settlement
      try {
        await settlement
        if (entry) this.sessions.delete(entry.id)
      } catch {
        // Missing evidence holds just this slot. A lost writer or uncertain save blocks the batch.
        this.presences.list()
      } finally {
        if (entry) entry.lateCheck = undefined
      }
    }
    return !signal.aborted
  }

  private async retireAll(entries: Session[]): Promise<void> {
    // The installation has at most three entries and a single durable writer for exit settlement.
    for (const entry of entries) {
      try { await this.retire(entry) } catch { /* The original record still occupies its slot. */ }
    }
  }

  private async releasePresence(entry: Session): Promise<void> {
    const previous = this.pendingRelease
    const callerCanRetry = !entry.openFailed && !this.draining && !this.revoked.has(entry.owner)
    if (previous && callerCanRetry) throw unknown()
    const release = () => {
      if (!entry.dispatchAttempted) return this.presences.cancelPrepared(entry.presence.presence_id)
      return this.presences.settleExited(entry.presence.presence_id, new AbortController().signal)
    }
    // A failed open never returned a handle. Like a revoked session, it has no caller to retry cleanup.
    const pending = previous ? previous.catch(() => {}).then(release) : release()
    if (!pending) return
    this.pendingRelease = pending
    try {
      await pending
    } finally {
      if (this.pendingRelease === pending) this.pendingRelease = undefined
    }
  }

  private retire(entry: Session): Promise<void> {
    entry.abort.abort()
    if (entry.inFlight) return Promise.reject(unknown())
    if (entry.cleanup) return entry.cleanup
    if (entry.lateCheck) return entry.lateCheck
    entry.cleanup = Promise.resolve().then(async () => {
      if (entry.native && !entry.stopAttempted) {
        entry.stopAttempted = true
        try { await entry.native.close() } catch { /* Only the native exit proof can settle this presence. */ }
      }
      await this.releasePresence(entry)
      if (this.sessions.get(entry.id) === entry) this.sessions.delete(entry.id)
    }).catch(() => { throw unknown() }).finally(() => { entry.cleanup = undefined })
    return entry.cleanup
  }
}
