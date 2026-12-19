import type { Duplex } from 'node:stream'
import { ExecutionControlWire } from './execution-control-wire.js'
import { controlErrorCode, ExecutionControlError } from './execution-control-error.js'
import type { ExecutionControlErrorCode, ExecutionControlRequestBase } from './execution-control-types.js'

type Command<T> = T extends ExecutionControlRequestBase ? Omit<T, 'version' | 'id' | 'generation'> : never
interface Pending<Result> { mutation: boolean; resolve(result: Result): void; reject(error: Error): void; timer: NodeJS.Timeout }
export interface ExecutionRpcLimits { inFlight: number; frameBytes: number; pendingBytes: number; requestMs: number }

export function validateExecutionRpcLimits(limits: ExecutionRpcLimits): void {
  if ([limits.inFlight, limits.frameBytes, limits.pendingBytes, limits.requestMs].some(value => !Number.isSafeInteger(value) || value < 1)
    || limits.frameBytes > 1024 * 1024 || limits.pendingBytes < limits.frameBytes + 4) throw new Error('Finite execution client limits required')
}

/** Bounded RPC after role-specific authentication. current is trusted local proof, never a frame claim. No reconnect or exit/refund proof. */
export function createExecutionRpcSession<Request extends ExecutionControlRequestBase, Result extends object | null>(
  transport: Duplex, generation: string, current: () => boolean, limits: ExecutionRpcLimits,
  parse: (value: unknown) => Request, isMutation: (request: Request) => boolean) {
  validateExecutionRpcLimits(limits)
  try {
    if (transport.destroyed || typeof generation !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(generation)
      || current() !== true) throw new Error('binding')
  } catch { transport.destroy(); throw new ExecutionControlError('SERVICE_UNAVAILABLE') }
  let closed = false, nextId = 1
  const pending = new Map<number, Pending<Result>>()
  const close = () => wire.close()
  const wire = new ExecutionControlWire(transport, limits.frameBytes, limits.pendingBytes, value => {
    try {
      if (current() !== true || !value || typeof value !== 'object' || Array.isArray(value)) throw new Error('response')
      const response = value as Record<string, unknown>, item = pending.get(response.id as number)
      if (response.version !== 1 || !item || typeof response.ok !== 'boolean') throw new Error('response')
      const keys = Object.keys(response).sort().join(',')
      if (response.ok) {
        if (keys !== 'id,ok,result,version' || response.result !== null && typeof response.result !== 'object') throw new Error('response')
        pending.delete(response.id as number); clearTimeout(item.timer); item.resolve(response.result as Result)
      } else {
        const error = response.error as { code: ExecutionControlErrorCode } | undefined
        if (keys !== 'error,id,ok,version' || !error || Object.keys(error).join(',') !== 'code' || !controlErrorCode(error.code)) throw new Error('response')
        pending.delete(response.id as number); clearTimeout(item.timer); item.reject(new ExecutionControlError(error.code))
      }
    } catch { close() }
  }, () => {
    if (closed) return
    closed = true
    for (const item of pending.values()) {
      clearTimeout(item.timer); item.reject(new ExecutionControlError(item.mutation ? 'OUTCOME_UNKNOWN' : 'SERVICE_UNAVAILABLE'))
    }
    pending.clear()
  })
  const call = (command: Command<Request>): Promise<Result> => {
    if (closed) return Promise.reject(new ExecutionControlError('SERVICE_UNAVAILABLE'))
    try { if (current() !== true) throw new Error('binding') }
    catch { close(); return Promise.reject(new ExecutionControlError('STALE_INSTANCE')) }
    if (pending.size >= limits.inFlight) return Promise.reject(new ExecutionControlError('CAPACITY_WAIT'))
    let request: Request
    try { request = parse({ ...command, version: 1, id: nextId, generation }) }
    catch (error) { return Promise.reject(error) }
    nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(close, limits.requestMs)
      pending.set(request.id, { mutation: isMutation(request), resolve, reject, timer })
      void wire.send(request).catch(close)
    })
  }
  return { close, call }
}
