import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { Socket } from 'node:net'
import type { WorkerProcessIdentity } from 'crabot-shared'
import { isUserSandboxOwnerConfirmation } from 'crabot-shared/dist/user-sandbox-setting.js'
import type { ExecutionControlAuthority } from './execution-control-authority.js'
import { ExecutionControlDispatch, type ExecutionControlContext, type ExecutionSettingCheck } from './execution-control-dispatch.js'
import { controlErrorCode, controlUuid, ExecutionControlError, parseExecutionControlRequest } from './execution-control-protocol.js'
import type { ExecutionControlConfirmedSave, ExecutionControlHumanCheck, ExecutionControlHumanReply,
  ExecutionControlOwnerCheck, ExecutionControlRequest, ExecutionControlResponse } from './execution-control-types.js'
import { ExecutionControlWire } from './execution-control-wire.js'

export interface ExecutionControlLimits {
  connections: number
  connectionsPerUid: number
  inFlight: number
  inFlightPerUid: number
  inFlightPerConnection: number
  frameBytes: number
  pendingBytes: number
  requestMs: number
  idleMs: number
  requestsPerSecond: number
  requestsPerUidSecond: number
}
interface UidUsage { connections: number; active: number; requests: number }
const mutation = (request: ExecutionControlRequest) => ['create_domain','stop_domain','retire_domain','write_input','save_user_sandbox_setting','confirm_disable_user_sandbox'].includes(request.method)
const limitKeys:ReadonlyArray<keyof ExecutionControlLimits>=['connections','connectionsPerUid','inFlight','inFlightPerUid','inFlightPerConnection',
  'frameBytes','pendingBytes','requestMs','idleMs','requestsPerSecond','requestsPerUidSecond']

/** Root listener supplies accepted sockets. Timed-out work remains charged until real settlement. */
export class ExecutionControlServer {
  private closed = false
  private active = 0
  private readonly sessions = new Set<() => void>()
  private readonly uids = new Map<number,UidUsage>()
  private readonly tasks = new Set<Promise<void>>()
  private rateStart = Date.now()
  private requests = 0

  constructor(readonly generation: string, private readonly authority: Pick<ExecutionControlAuthority, "authorize" | "revalidate">,
    private readonly inspectPeer: (fd: number) => WorkerProcessIdentity | null, private readonly dispatch: ExecutionControlDispatch,
    private readonly limits: ExecutionControlLimits) {
    if (!controlUuid(generation) || limitKeys.some(key => !Number.isSafeInteger(limits[key]) || limits[key] < 1)
      || limits.frameBytes > 1024*1024 || limits.pendingBytes < limits.frameBytes+4) throw new Error('Finite execution control limits required')
  }

  accept(socket: Socket): void {
    socket.on('error',()=>{})
    if (this.closed || this.sessions.size >= this.limits.connections) { socket.destroy(); return }
    let actor
    try {
      const fd = (socket as Socket & {_handle?:{fd?:number}})._handle?.fd
      if (!Number.isSafeInteger(fd) || fd! < 0) throw new Error('peer')
      const peer = this.inspectPeer(fd!)
      if (!peer) throw new Error('peer')
      actor = this.authority.authorize(peer)
    } catch { socket.destroy(); return }
    this.resetRate()
    let usage = this.uids.get(actor.uid)
    if (!usage) { usage={connections:0,active:0,requests:0}; this.uids.set(actor.uid,usage) }
    if (usage.connections >= this.limits.connectionsPerUid) { socket.destroy(); return }
    usage.connections++
    let open = true, lastId = 0, active = 0
    let setting: AbortController | undefined
    let check: { expected: ExecutionControlHumanReply | ExecutionControlConfirmedSave; resolve(): void; reject(error: Error): void } | undefined
    const pending = new Map<ExecutionControlRequest,()=>void>()
    const context: ExecutionControlContext = Object.freeze({...actor, connection_id:randomUUID(), isCurrent:()=>{
      if (!open || this.closed) return false
      try { this.authority.revalidate(actor); return true } catch { return false }
    }})
    const send = (response: ExecutionControlResponse) => { void wire.send(response).catch(()=>wire.close()) }
    const disconnected = () => {
      if (!open) return
      open=false; usage!.connections--; this.sessions.delete(close)
      setting?.abort()
      check?.reject(new ExecutionControlError('UNAUTHORIZED'))
      check = undefined
      for (const unknown of pending.values()) unknown()
      try { this.dispatch.disconnected(context) } catch { this.closeConnections() }
    }
    const close = () => wire.close()
    const wire = new ExecutionControlWire(socket,this.limits.frameBytes,this.limits.pendingBytes,value=>{
      // A setting owns this connection. Only its next exact proof or confirmed save can advance it.
      if (setting) {
        if (!check || !context.isCurrent() || !isDeepStrictEqual(value, check.expected)) return close()
        check.resolve()
        check = undefined
        return
      }
      let request: ExecutionControlRequest
      try { request=parseExecutionControlRequest(value) } catch { wire.close(); return }
      if (request.generation!==this.generation || request.id!==lastId+1 || !context.isCurrent()) { wire.close(); return }
      lastId=request.id
      const disabling = request.method === 'confirm_disable_user_sandbox'
      const change = 'change' in request ? request.change : undefined
      if (change) setting = new AbortController()
      this.resetRate()
      // Half stays available for management. Reserve part of the turn budget for finishes.
      const turnShare = request.method === 'system_execution_turn' && request.turn.action === 'request' ? 3 / 8 : 1 / 2
      const turnBusy = request.method === 'system_execution_turn' && (
        this.requests >= Math.ceil(this.limits.requestsPerSecond * turnShare) || usage!.requests >= Math.ceil(this.limits.requestsPerUidSecond / 2)
        || this.active >= Math.ceil(this.limits.inFlight * turnShare) || usage!.active >= Math.ceil(this.limits.inFlightPerUid / 2))
      if (turnBusy || ++this.requests>this.limits.requestsPerSecond || ++usage!.requests>this.limits.requestsPerUidSecond
        || this.active>=this.limits.inFlight || usage!.active>=this.limits.inFlightPerUid || active>=this.limits.inFlightPerConnection) {
        send({version:1,id:request.id,ok:false,error:{code:'CAPACITY_WAIT'}}); return
      }
      this.active++; usage!.active++; active++
      let unknownRecorded=false, replied=false
      const requestContext: ExecutionControlContext = Object.freeze({...context,isCurrent:()=>!replied && context.isCurrent()})
      let proof: ExecutionSettingCheck | undefined
      if (setting && change) {
        const header = { version: 1 as const, id: request.id, generation: this.generation }
        const exchange = (ask: ExecutionControlHumanCheck | ExecutionControlOwnerCheck,
          expected: ExecutionControlHumanReply | ExecutionControlConfirmedSave) => new Promise<void>((resolve, reject) => {
          if (!requestContext.isCurrent() || check || change.expires_at <= Date.now()) throw new ExecutionControlError('UNAUTHORIZED')
          check = { resolve, reject, expected }
          void wire.send(ask).catch(close)
        })
        let checks = 0, required = disabling ? 2 : 1
        proof = { signal: setting.signal, verify: async () => {
          if (checks >= required) throw new ExecutionControlError('UNAUTHORIZED')
          const stamp = { ...header, check_id: randomUUID() }
          await exchange({ ...stamp, method: 'verify_user_sandbox_human', params: { challenge_id: change.challenge_id } },
            { ...stamp, result: { verified: true, human_session: change.human_session } })
          checks++
        } }
        if (disabling) proof.confirm = async confirmation => {
          if (checks !== 2 || required !== 2 || !isUserSandboxOwnerConfirmation(confirmation)
            || confirmation.challenge_id !== change.challenge_id) throw new ExecutionControlError('UNAUTHORIZED')
          await exchange({ ...header, method: 'confirm_disable_user_sandbox', confirmation },
            { ...header, method: 'save_user_sandbox_setting', change, confirmation })
          required = 3
        }
      }
      const unknown = () => {
        if (setting || unknownRecorded || !mutation(request)) return
        unknownRecorded=true
        try { this.dispatch.unknown(requestContext,request) } catch { this.closeConnections() }
      }
      pending.set(request,unknown)
      const deadline = setTimeout(()=>{
        replied=true; unknown()
        if (setting) return close()
        if (open) send({version:1,id:request.id,ok:false,error:{code:mutation(request)?'OUTCOME_UNKNOWN':'SERVICE_UNAVAILABLE'}})
      },change ? Math.max(1, Math.min(this.limits.requestMs, change.expires_at - Date.now())) : this.limits.requestMs)
      // Keep the actual promise charged after timeout/disconnect. No cancellation claims or replay.
      const task = Promise.resolve().then(()=>this.dispatch.call(requestContext,request,proof)).then(result=>{
        if (!replied && open) send({version:1,id:request.id,ok:true,result})
      },error=>{
        unknown()
        const code=error instanceof ExecutionControlError && controlErrorCode(error.code) ? error.code : mutation(request)?'OUTCOME_UNKNOWN':'SERVICE_UNAVAILABLE'
        if (!replied && open) send({version:1,id:request.id,ok:false,error:{code}})
      }).finally(()=>{
        clearTimeout(deadline); pending.delete(request)
        this.active--; usage!.active--; active--; this.tasks.delete(task)
      })
      this.tasks.add(task)
    },disconnected)
    this.sessions.add(close)
    socket.setTimeout(this.limits.idleMs,close)
  }

  /** Caller keeps its singleton lock until this resolves or the process exits. */
  async close(): Promise<void> {
    this.closeConnections()
    await Promise.allSettled(Array.from(this.tasks))
  }

  private closeConnections(): void {
    this.closed=true
    for (const close of Array.from(this.sessions)) close()
  }

  private resetRate(): void {
    if (Date.now()-this.rateStart < 1000) return
    this.rateStart=Date.now(); this.requests=0
    for (const [uid,usage] of this.uids) {
      if (!usage.connections && !usage.active) this.uids.delete(uid)
      else usage.requests=0
    }
  }
}
