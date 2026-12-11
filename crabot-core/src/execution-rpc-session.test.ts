import { Duplex } from 'node:stream'
import { afterEach, expect, it, vi } from 'vitest'
import { createExecutionRpcSession } from './execution-rpc-session.js'
import { ExecutionControlError, parseExecutionControlRequest } from './execution-control-protocol.js'
import type { ExecutionControlRequest, ExecutionControlResult } from './execution-control-types.js'
import { ExecutionControlWire } from './execution-control-wire.js'
import { MacUserGuestChannels } from './macos-user-guest-channels.js'

const generation = 'aeeb87be-cab1-45c1-a0d0-55da19ba751e'
const limits = { inFlight: 2, frameBytes: 65536, pendingBytes: 131080, requestMs: 50 }
const mutation = (request: ExecutionControlRequest) => ['create_domain', 'stop_domain', 'write_input'].includes(request.method)
const create = { method: 'create_domain', execution_id: 'work', profile_id: 'mcp-stdio-v1', workspace_id: 'default' } as const
const status = { state: 'not_ready', reason_codes: ['PROFILE_UNQUALIFIED'] }
class Link extends Duplex {
  peer!: Link
  failWrites = false
  override _read() {}
  override _write(bytes: Buffer, _encoding: BufferEncoding, callback: (error?: Error | null) => void) {
    if (this.failWrites) { callback(new Error('private transport detail')); return }
    queueMicrotask(() => { if (!this.peer.destroyed) this.peer.push(Buffer.from(bytes)); callback() })
  }
  override _destroy(error: Error | null, callback: (error?: Error | null) => void) {
    queueMicrotask(() => this.peer.destroy()); callback(error)
  }
}
const cleanup: Array<() => void> = []
const tick = async () => { for (let i = 0; i < 4; i++) await new Promise<void>(resolve => setImmediate(resolve)) }
function pair() {
  const left = new Link(), right = new Link(); left.peer = right; right.peer = left
  left.on('error', () => {}); right.on('error', () => {})
  cleanup.push(() => left.destroy(), () => right.destroy())
  return { left, right }
}
function fixture(selected = limits) {
  const { left, right } = pair(), requests: ExecutionControlRequest[] = []
  let current = true
  const wire = new ExecutionControlWire(right, limits.frameBytes, limits.pendingBytes, value => { requests.push(parseExecutionControlRequest(value)) }, () => {})
  const client = createExecutionRpcSession<ExecutionControlRequest, ExecutionControlResult>(left, generation, () => current, selected, parseExecutionControlRequest, mutation)
  cleanup.push(client.close, wire.close)
  return { left, right, requests, client, wire, revoke: () => { current = false } }
}
afterEach(() => { for (const close of cleanup.splice(0)) close(); vi.useRealTimers() })

it('binds request ids and the authenticated generation without granting an execution-ready result', async () => {
  const f = fixture(), reply = f.client.call({ method: 'get_status', version: 2, id: 99, generation: 'caller-selected' } as never)
  await tick(); expect(f.requests).toEqual([{ method: 'get_status', version: 1, id: 1, generation }])
  await f.wire.send({ version: 1, id: 1, ok: true, result: status })
  await expect(reply).resolves.toEqual(status)
  expect(f.client).not.toHaveProperty('execution_ready')
})
it('keeps one connection bounded and reuses only a completed request slot', async () => {
  const f = fixture({ ...limits, inFlight: 1 }), first = f.client.call({ method: 'get_status' })
  await expect(f.client.call(create)).rejects.toThrow('CAPACITY_WAIT')
  await tick(); expect(f.requests).toHaveLength(1)
  await f.wire.send({ version: 1, id: 1, ok: true, result: status }); await first
  const next = f.client.call({ method: 'get_status' }); await tick()
  expect(f.requests.map(r => r.id)).toEqual([1, 2])
  await f.wire.send({ version: 1, id: 2, ok: true, result: status }); await next
})
it('rejects invalid requests before assigning a sent id', async () => {
  const f = fixture()
  await expect(f.client.call({ method: 'free_arbitrary_owner' } as never)).rejects.toThrow('INVALID_REQUEST')
  await tick(); expect(f.requests).toHaveLength(0)
  const next = f.client.call({ method: 'get_status' }); await tick(); expect(f.requests[0].id).toBe(1)
  await f.wire.send({ version: 1, id: 1, ok: true, result: status }); await next
})
it('preserves the public typed Root rejection without closing a healthy session', async () => {
  const f = fixture(), result = f.client.call(create)
  const refusal = expect(result).rejects.toMatchObject({ code: 'CAPACITY_WAIT' })
  await tick(); await f.wire.send({ version: 1, id: 1, ok: false, error: { code: 'CAPACITY_WAIT' } }); await refusal
  try { await result } catch (error) { expect(error).toBeInstanceOf(ExecutionControlError) }
  expect(f.left.destroyed).toBe(false)
})
it('keeps mutation and observation failures distinct on original transport loss', async () => {
  const f = fixture(), changing = f.client.call(create), reading = f.client.call({ method: 'get_status' })
  const unknown = expect(changing).rejects.toThrow('OUTCOME_UNKNOWN'), unavailable = expect(reading).rejects.toThrow('SERVICE_UNAVAILABLE')
  await tick(); f.right.destroy(); await Promise.all([unknown, unavailable]); await tick()
  expect(f.requests).toHaveLength(2)
  await expect(f.client.call(create)).rejects.toThrow('SERVICE_UNAVAILABLE')
})
it('revalidates before dispatch and sends no request after revocation', async () => {
  const f = fixture(); f.revoke()
  await expect(f.client.call(create)).rejects.toThrow('STALE_INSTANCE')
  await tick(); expect(f.requests).toHaveLength(0); expect(f.left.destroyed).toBe(true)
})
it('rejects a late success after revocation as unknown without replaying', async () => {
  const f = fixture(), result = f.client.call(create), refusal = expect(result).rejects.toThrow('OUTCOME_UNKNOWN')
  await tick(); f.revoke(); await f.wire.send({ version: 1, id: 1, ok: true, result: {} }); await refusal
  expect(f.requests).toHaveLength(1)
})
it.each([
  { version: 2, id: 1, ok: true, result: {} },
  { version: 1, id: 9, ok: true, result: {} },
  { version: 1, id: 1, ok: true, result: {}, extra: true },
  { version: 1, id: 1, ok: true, result: 'private result' },
  { version: 1, id: 1, ok: false, error: { code: 'private error' } },
  { version: 1, id: 1, ok: false, error: { code: 'CAPACITY_WAIT', extra: true } },
])('keeps an uncertain mutation on a malformed or mismatched response %#', async response => {
  const f = fixture(), result = f.client.call(create), refusal = expect(result).rejects.toThrow('OUTCOME_UNKNOWN')
  await tick(); await f.wire.send(response); await refusal
  expect(f.left.destroyed).toBe(true); expect(f.requests).toHaveLength(1)
})
it('does not expose a failed physical write as a safe-to-retry mutation', async () => {
  const f = fixture(); f.left.failWrites = true
  await expect(f.client.call(create)).rejects.toThrow('OUTCOME_UNKNOWN')
  expect(f.requests).toHaveLength(0)
})
it('requires a current authenticated binding before installing a session', async () => {
  const { left, right } = pair(); let received = 0; right.on('data', bytes => { received += bytes.length })
  expect(() => createExecutionRpcSession(left, generation, () => false, limits, parseExecutionControlRequest, mutation)).toThrow('SERVICE_UNAVAILABLE')
  await tick(); expect(received).toBe(0); expect(left.destroyed).toBe(true)
})
it('times out only the original logical connection, keeping its sibling usable with no replay', async () => {
  const { left, right } = pair(), accepted: Duplex[] = [], requests: ExecutionControlRequest[] = []
  const host = MacUserGuestChannels.host(left, () => true)
  const guest = MacUserGuestChannels.guest(right, () => true, async stream => {
    accepted.push(stream)
    const wire = new ExecutionControlWire(stream, limits.frameBytes, limits.pendingBytes, value => {
      const request = parseExecutionControlRequest(value); requests.push(request)
      if (request.method === 'get_status') void wire.send({ version: 1, id: request.id, ok: true, result: status })
    }, () => {})
    cleanup.push(wire.close)
  })
  cleanup.push(() => host.close(), () => guest.close())
  const a = createExecutionRpcSession(await host.open(), generation, () => true, limits, parseExecutionControlRequest, mutation)
  const b = createExecutionRpcSession(await host.open(), generation, () => true, limits, parseExecutionControlRequest, mutation)
  cleanup.push(a.close, b.close)
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
  const pending = a.call(create), refusal = expect(pending).rejects.toThrow('OUTCOME_UNKNOWN')
  await tick(); await vi.advanceTimersByTimeAsync(51); await refusal; await tick()
  expect(accepted[0].destroyed).toBe(true); expect(accepted[1].destroyed).toBe(false)
  expect(left.destroyed).toBe(false); expect(right.destroyed).toBe(false)
  await expect(b.call({ method: 'get_status' })).resolves.toEqual(status)
  expect(accepted).toHaveLength(2); expect(requests.filter(r => r.method === 'create_domain')).toHaveLength(1)
})
