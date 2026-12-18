import type { Socket } from 'node:net'
import type { WorkerProcessIdentity } from 'crabot-shared'
import type { ExecutionControlLimits } from './execution-control-server.js'
import { controlErrorCode, controlUuid, ExecutionControlError } from './execution-control-protocol.js'
import { ExecutionControlWire } from './execution-control-wire.js'
import { executionStartupMutation, parseExecutionStartupRequest } from './execution-startup-protocol.js'
import { ExecutionStartupControl, type ExecutionStartupContext } from './execution-startup-control.js'

/** Separate CLI/controller surface; it never accepts business-domain methods. */
export class ExecutionStartupServer {
  private closed = false
  private active = 0
  private mutations = 0
  private requests = 0
  private rateStart = Date.now()
  private readonly sessions = new Set<() => void>()
  private readonly tasks = new Set<Promise<void>>()
  private readonly uids = new Map<number, { connections: number; active: number; mutations: number; requests: number }>()
  constructor(readonly generation: string, private readonly control: ExecutionStartupControl,
    private readonly inspectPeer: (fd: number) => WorkerProcessIdentity | null, private readonly limits: ExecutionControlLimits) {
    const keys: ReadonlyArray<keyof ExecutionControlLimits> = ['connections','connectionsPerUid','inFlight','inFlightPerUid','inFlightPerConnection',
      'frameBytes','pendingBytes','requestMs','idleMs','requestsPerSecond','requestsPerUidSecond']
    if (!controlUuid(generation) || keys.some(key => !Number.isSafeInteger(limits[key]) || limits[key] < 1)
      || limits.frameBytes > 1048576 || limits.pendingBytes < limits.frameBytes + 4) throw new Error('Finite startup limits required')
    if (limits.inFlight < 2 || limits.inFlightPerUid < 2 || limits.connections < limits.inFlight || limits.connectionsPerUid < limits.inFlightPerUid) {
      throw new Error('Startup observation capacity must remain available')
    }
  }
  accept(socket: Socket): void {
    socket.on('error', () => {})
    if (this.closed || this.sessions.size >= this.limits.connections) { socket.destroy();return }
    let actor
    try {
      const fd = (socket as Socket & { _handle?: { fd?: number } })._handle?.fd
      if (!Number.isSafeInteger(fd) || fd! < 0) throw new Error('peer')
      const peer = this.inspectPeer(fd!)
      if (!peer) throw new Error('peer')
      actor = this.control.authorize(peer)
    } catch { socket.destroy();return }
    this.resetRate()
    let usage = this.uids.get(actor.uid)
    if (!usage) { usage = { connections: 0, active: 0, mutations: 0, requests: 0 };this.uids.set(actor.uid, usage) }
    if (usage.connections >= this.limits.connectionsPerUid) { socket.destroy();return }
    usage.connections++
    let open = true, lastId = 0, active = 0
    const context: ExecutionStartupContext = Object.freeze({ ...actor, isCurrent: () => {
      if (!open || this.closed) return false
      try { this.control.revalidate(actor);return true } catch { return false }
    } })
    const close = () => wire.close()
    const wire = new ExecutionControlWire(socket, this.limits.frameBytes, this.limits.pendingBytes, value => {
      let request
      try { request = parseExecutionStartupRequest(value) } catch { close();return }
      if (request.generation !== this.generation || request.id !== lastId + 1 || !context.isCurrent()) { close();return }
      lastId = request.id;this.resetRate()
      const send = (frame: object) => { void wire.send(frame).catch(close) }
      const failure = (code: string) => send({ version: 1, id: request.id, ok: false, error: { code } })
      const mutation = executionStartupMutation(request.method)
      if (++this.requests > this.limits.requestsPerSecond || ++usage!.requests > this.limits.requestsPerUidSecond
        || this.active >= this.limits.inFlight || usage!.active >= this.limits.inFlightPerUid || active >= this.limits.inFlightPerConnection
        || mutation && (this.mutations >= this.limits.inFlight - 1 || usage!.mutations >= this.limits.inFlightPerUid - 1)) {
        failure('CAPACITY_WAIT');return
      }
      this.active++;usage!.active++;active++
      if (mutation) { this.mutations++;usage!.mutations++ }
      let replied = false
      const requestContext = Object.freeze({ ...context, isCurrent: () => !replied && context.isCurrent() })
      const timer = setTimeout(() => { replied = true;if (open) failure(mutation ? 'OUTCOME_UNKNOWN' : 'SERVICE_UNAVAILABLE') }, this.limits.requestMs)
      // The actual operation stays charged after timeout/disconnection. Its durable owner records the outcome.
      const task = Promise.resolve().then(() => this.control.call(requestContext, request)).then(result => {
        if (!replied && open) send({ version: 1, id: request.id, ok: true, result })
      }, error => {
        if (!replied && open) failure(error instanceof ExecutionControlError && controlErrorCode(error.code) ? error.code : mutation ? 'OUTCOME_UNKNOWN' : 'SERVICE_UNAVAILABLE')
      }).finally(() => {
        clearTimeout(timer);this.active--;usage!.active--;active--;this.tasks.delete(task)
        if (mutation) { this.mutations--;usage!.mutations-- }
      })
      this.tasks.add(task)
    }, () => { if (open) { open = false;usage!.connections--;this.sessions.delete(close) } })
    this.sessions.add(close);socket.setTimeout(this.limits.idleMs, close)
  }
  async close(): Promise<void> {
    this.closed = true
    for (const close of [...this.sessions]) close()
    await Promise.allSettled([...this.tasks])
  }
  private resetRate(): void {
    if (Date.now() - this.rateStart < 1000) return
    this.rateStart = Date.now();this.requests = 0
    for (const [uid, usage] of this.uids) {
      if (!usage.connections && !usage.active) this.uids.delete(uid)
      else usage.requests = 0
    }
  }
}
