import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { Duplex, PassThrough } from 'node:stream'
import { afterEach, expect, it, vi } from 'vitest'
import { ExecutionControlWire } from './execution-control-wire.js'
import { createExecutionRpcSession } from './execution-rpc-session.js'
import { parseExecutionControlRequest } from './execution-control-protocol.js'
import type { ExecutionControlDescriptor, ExecutionControlRequest, ExecutionControlResult } from './execution-control-types.js'
import { MacUserGuestChannels } from './macos-user-guest-channels.js'
import { MacUserGuestWorkRelay } from './macos-user-guest-work-relay.js'

const dispose: Array<() => void> = []
afterEach(() => { for (const close of dispose.splice(0).reverse()) close() })
function pair() {
  const read = new PassThrough(), write = new PassThrough()
  const ends = [Duplex.from({ readable: read, writable: write }), Duplex.from({ readable: write, writable: read })]
  for (const end of ends) { end.on('error', () => {}); dispose.push(() => end.destroy()) }
  return ends
}
const limits = { inFlight: 4, frameBytes: 65536, pendingBytes: 131080, requestMs: 2000 }
const owner = { instance_id: '1'.repeat(64), runtime_id: '2'.repeat(64) }
function descriptor(): ExecutionControlDescriptor {
  const generation = randomUUID()
  return { version: 1, generation, socket_name: 's-' + generation + '.sock',
    server: { owner: '0', pid: 20, parent: 1, started: 'boot:20', executable: '/opt/root/node' } }
}
function setup(onRequest?: (r: ExecutionControlRequest, wire: ExecutionControlWire) => void) {
  const physical = pair(), vm = randomUUID(), original = descriptor(), current = { value: original }
  const requests: ExecutionControlRequest[] = [], roots: Duplex[] = []
  const open = vi.fn(async () => {
    const root = current.value, [stream, service] = pair()
    roots.push(service)
    const wire = new ExecutionControlWire(service, limits.frameBytes, limits.pendingBytes, value => {
      const request = parseExecutionControlRequest(value)
      requests.push(request)
      if (onRequest) onRequest(request, wire)
      else void wire.send({ version: 1, id: request.id, ok: true, result: request.method === 'get_status'
        ? { owner, state: 'ready', reason_codes: [] } : null }).catch(() => {})
    }, () => {})
    return { stream, descriptor: root, current: () => root === current.value }
  })
  const relay = new MacUserGuestWorkRelay(physical[1], vm, () => true, limits, owner.instance_id, open)
  const host = MacUserGuestChannels.host(physical[0], () => true)
  dispose.push(() => host.close(), () => relay.close())
  const client = async () => createExecutionRpcSession<ExecutionControlRequest, ExecutionControlResult>(
    await host.open(), vm, () => true, limits, parseExecutionControlRequest, r => r.method === 'stop_domain')
  return { vm, original, current, requests, roots, open, host, client }
}
it('does not relay personal Linux setting requests into a Mac guest after verification', async () => {
  const f = setup(), client = await f.client()
  await client.call({ method: 'get_status' })
  await expect(client.call({ method: 'read_user_sandbox_setting' })).rejects.toThrow()
  expect(f.requests.map(r => r.method)).toEqual(['get_status'])
})
it('preserves the per-connection request ids and scope, substitutes only the original Root generation and closes channels independently', async () => {
  const f = setup(), left = await f.client(), right = await f.client()
  const status = { owner, state: 'ready', reason_codes: [] }
  expect(await left.call({ method: 'get_status' })).toEqual(status)
  expect(await right.call({ method: 'get_status' })).toEqual(status)
  expect(await left.call({ method: 'inspect_execution', execution_id: 'first' })).toBeNull()
  left.close()
  expect(await right.call({ method: 'inspect_execution', execution_id: 'second' })).toBeNull()
  expect(f.requests.map(({ id, method, generation }) => [id, method, generation])).toEqual([
    [1,'get_status',f.original.generation], [1,'get_status',f.original.generation],
    [2,'inspect_execution',f.original.generation], [2,'inspect_execution',f.original.generation]])
  expect(f.requests[2]).toMatchObject({ execution_id: 'first' }); expect(f.open).toHaveBeenCalledTimes(2)
})
it('keeps the original Root binding across channels and refuses a replacement even after the last channel closed', async () => {
  const f = setup(), client = await f.client()
  await client.call({ method: 'get_status' }); client.close()
  f.current.value = descriptor()
  await expect(f.host.open()).rejects.toThrow()
  expect(f.requests).toHaveLength(1)
  await expect(f.host.open()).rejects.toThrow()
})
it.each(['bad-id','extra-status','wrong-execution','management-method','early-business','lost-root'] as const)('rejects %s with no replay', async fault => {
  const f = setup((r, wire) => {
    const status = { owner, state: 'ready', reason_codes: [] }
    if (r.method === 'get_status') void wire.send({ version: 1, id: fault === 'bad-id' ? r.id+1 : r.id,
      ok: true, result: fault === 'extra-status' ? { ...status, admin: true } : status }).catch(() => {})
    else if (fault === 'wrong-execution') void wire.send({ version: 1, id: r.id, ok: true, result:
      { domain_id: 'domain', execution_id: 'other', state: 'ready', stop_requested: false, prior_runtime: false } }).catch(() => {})
  })
  const stream = await f.host.open()
  if (fault === 'early-business' || fault === 'management-method') {
    const close = once(stream, 'close').catch(() => {})
    const body = Buffer.from(JSON.stringify({version:1, id:1, generation:f.vm, method:fault === 'management-method'?'start_core':'stop_domain', domain_id:'domain'}))
    const head = Buffer.alloc(4); head.writeUInt32BE(body.length)
    stream.write(Buffer.concat([head,body])); await close
    expect(f.requests).toEqual([]); return
  }
  const client=createExecutionRpcSession<ExecutionControlRequest, ExecutionControlResult>(stream,f.vm,()=>true,limits,parseExecutionControlRequest,r=>r.method==='stop_domain')
  const status=client.call({method:'get_status'})
  if (fault==='bad-id'||fault==='extra-status') { await expect(status).rejects.toThrow();return }
  await status
  if (fault==='wrong-execution') { await expect(client.call({method:'inspect_execution', execution_id:'original'})).rejects.toThrow();return }
  const request=client.call({method:'stop_domain',domain_id:'d'})
  const failure=expect(request).rejects.toMatchObject({code:'OUTCOME_UNKNOWN'})
  await vi.waitFor(()=>expect(f.requests).toHaveLength(2))
  f.current.value=descriptor()
  await expect(f.host.open()).rejects.toThrow()
  await failure
  expect(f.requests.filter(r=>r.method==='stop_domain')).toHaveLength(1)
})
