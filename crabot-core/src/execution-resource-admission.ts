import { ExecutionResourceLedger } from './execution-resource-ledger.js'
import type { ExecutionResourceCommitment, ExecutionResourceOwner, ExecutionResourceVector } from './execution-resource-types.js'

/** Root-private in-memory capability. Never a client-supplied function or serialized plan field. */
export type ExecutionResourceAllocator = Pick<ExecutionResourceLedger, 'reserve'>

interface WaitingRequest {
  owner: ExecutionResourceOwner
  execution_id: string
  resources: ExecutionResourceVector
  allocator?: ExecutionResourceAllocator
  resolve: (value: ExecutionResourceCommitment) => void
  reject: (error: Error) => void
  timer?: ReturnType<typeof setTimeout>
  signal?: AbortSignal
  abort?: () => void
}

/** Finite, instance-fair reservation queue; dispatch and durable commit remain the owner's responsibility. */
export class ExecutionResourceAdmission {
  private readonly pending = new Set<WaitingRequest>()
  private readonly queues = new Map<string, WaitingRequest[]>()
  private turns: string[] = []
  private scheduled = false
  private closed = false

  constructor(private readonly allocator: ExecutionResourceAllocator, private readonly maxPending: number, private readonly maxPendingPerInstance: number) {
    if (![maxPending, maxPendingPerInstance].every(value => Number.isSafeInteger(value) && value > 0)) {
      throw new Error('Resource admission requires finite queue limits')
    }
  }

  async acquire(owner: ExecutionResourceOwner, execution_id: string, resources: ExecutionResourceVector, timeout_ms: number, signal?: AbortSignal,
    allocator?: ExecutionResourceAllocator): Promise<ExecutionResourceCommitment> {
    if (this.closed) throw new Error('Resource admission is closed')
    if (!Number.isSafeInteger(timeout_ms) || timeout_ms <= 0 || timeout_ms > 2147483647) throw new Error('Resource wait requires a finite deadline')
    if (signal?.aborted) throw new Error('Resource wait cancelled')
    if (this.pending.size >= this.maxPending || (this.queues.get(owner.instance_id)?.length ?? 0) >= this.maxPendingPerInstance) {
      throw new Error('Resource admission queue is full')
    }
    for (const item of this.pending) {
      if (item.owner.instance_id === owner.instance_id && item.owner.runtime_id === owner.runtime_id && item.execution_id === execution_id) {
        throw new Error('Execution already waiting for resources')
      }
    }
    return new Promise((resolve, reject) => {
      const request: WaitingRequest = { owner: { ...owner }, execution_id, resources: { ...resources }, allocator, resolve, reject, signal }
      const queue = this.queues.get(owner.instance_id)
      if (queue) queue.push(request)
      else { this.queues.set(owner.instance_id, [request]); this.turns.push(owner.instance_id) }
      this.pending.add(request)
      request.abort = () => { this.finish(request, new Error('Resource wait cancelled')); this.notifyCapacityChanged() }
      request.timer = setTimeout(() => { this.finish(request, new Error('Resource wait timed out')); this.notifyCapacityChanged() }, timeout_ms)
      request.timer.unref()
      signal?.addEventListener('abort', request.abort, { once: true })
      this.notifyCapacityChanged()
    })
  }

  /** Called after actual readback/confirmed release; does not increase any limits by itself. */
  notifyCapacityChanged(): void {
    if (this.closed || this.scheduled) return
    this.scheduled = true
    queueMicrotask(() => { this.scheduled = false; this.drain() })
  }

  cancelOwner(owner: ExecutionResourceOwner): void {
    for (const request of Array.from(this.pending)) {
      if (request.owner.instance_id === owner.instance_id && request.owner.runtime_id === owner.runtime_id) {
        this.finish(request, new Error('Execution resource owner is no longer current'))
      }
    }
    this.notifyCapacityChanged()
  }

  close(): void {
    this.closed = true
    for (const request of Array.from(this.pending)) this.finish(request, new Error('Resource admission is closed'))
  }

  private drain(): void {
    if (this.closed) return
    let progressed: boolean
    do {
      progressed = false
      for (const instance of [...this.turns]) {
        const request = this.queues.get(instance)?.[0]
        if (!request) continue
        try {
          const result = (request.allocator ?? this.allocator).reserve(request.owner, request.execution_id, request.resources)
          if (result.status === 'capacity_wait') continue
          this.finish(request, undefined, result.commitment)
          // Persist the next turn even when only one grant fits this round.
          this.turns = this.turns.filter(value => value !== instance)
          if (this.queues.has(instance)) this.turns.push(instance)
        } catch (error) {
          this.finish(request, error instanceof Error ? error : new Error('Invalid resource request'))
        }
        progressed = true
      }
    } while (progressed && this.pending.size > 0)
  }

  private finish(request: WaitingRequest, error?: Error, commitment?: ExecutionResourceCommitment): void {
    if (!this.pending.delete(request)) return
    clearTimeout(request.timer)
    if (request.abort) request.signal?.removeEventListener('abort', request.abort)
    const instance = request.owner.instance_id, queue = this.queues.get(instance)!
    queue.splice(queue.indexOf(request), 1)
    if (!queue.length) { this.queues.delete(instance); this.turns = this.turns.filter(value => value !== instance) }
    if (error) request.reject(error)
    else request.resolve(commitment!)
  }
}
