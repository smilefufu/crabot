import { randomUUID } from 'node:crypto'
import { Duplex, PassThrough } from 'node:stream'
import { afterEach, expect, it, vi } from 'vitest'
import { MacUserGuestChannels } from './macos-user-guest-channels.js'
import { beginAgentMcpDomain } from './execution-agent-mcp-factory.js'
import type { ExecutionControlRequest } from './execution-control-types.js'
import { bindMacUserVmCoreWork } from './macos-user-vm-core-work.js'
import { macGuestWorkClient } from './macos-user-guest-work-client.js'
import { ExecutionControlWire } from './execution-control-wire.js'
import { parseExecutionControlRequest } from './execution-control-protocol.js'

const cleanup: Array<() => void> = []
afterEach(() => { for (const fn of cleanup.splice(0).reverse()) fn() })
const limits = { inFlight: 2, frameBytes: 65536, pendingBytes: 131080, requestMs: 1200 }
const owner = { instance_id: '1'.repeat(64), runtime_id: '2'.repeat(64) }
function setup(onGuestOpen?: () => void, rejectCreation?: (request: ExecutionControlRequest) => void) {
  const left = new PassThrough(), right = new PassThrough()
  const physical = [Duplex.from({ readable: left, writable: right }), Duplex.from({ readable: right, writable: left })]
  for (const stream of physical) { stream.on('error', () => {}); cleanup.push(() => stream.destroy()) }
  const statuses: unknown[] = [], requests: string[] = [], vm = randomUUID()
  const guest = MacUserGuestChannels.guest(physical[1], () => true, async channel => {
    onGuestOpen?.()
    const wire = new ExecutionControlWire(channel, limits.frameBytes, limits.pendingBytes, input => {
      const request = parseExecutionControlRequest(input)
      requests.push(request.method)
      expect(request.generation).toBe(vm)
      if (request.method === 'create_domain' && rejectCreation) {
        rejectCreation(request)
        void wire.send({ version: 1, id: request.id, ok: false, error: { code: 'CAPACITY_WAIT' } }).catch(() => {})
      } else {
        void wire.send({ version: 1, id: request.id, ok: true, result: statuses.shift() ?? null }).catch(() => {})
      }
    }, () => {})
    cleanup.push(() => wire.close())
  })
  const host = MacUserGuestChannels.host(physical[0], () => true)
  cleanup.push(() => guest.close(), () => host.close())
  return { open: macGuestWorkClient(host, vm, () => true), requests, statuses }
}
it('rejects invalid local RPC limits before opening a guest Root channel', async () => {
  const onGuestOpen = vi.fn(), f = setup(onGuestOpen)
  await expect(f.open({ ...limits, pendingBytes: limits.frameBytes })).rejects.toThrow('Finite execution client limits required')
  expect(onGuestOpen).not.toHaveBeenCalled()
  expect(f.requests).toEqual([])
})

it('keeps the limits accepted at open while the original guest channel is still binding', async () => {
  const f = setup(), supplied = { ...limits }
  f.statuses.push({ owner, state: 'not_ready', reason_codes: ['PROFILE_UNQUALIFIED'] })
  const pending = f.open(supplied)
  supplied.pendingBytes = supplied.frameBytes
  const { client, status } = await pending
  expect(status.state).toBe('not_ready')
  client.close()
  expect(f.requests).toEqual(['get_status'])
})

it('reads each Root status first and preserves a real not-ready result on both original channels', async () => {
  const f = setup(), status = { owner, state: 'not_ready', reason_codes: ['PROFILE_UNQUALIFIED'] }
  f.statuses.push(status, status)
  const a = await f.open(limits), b = await f.open(limits)
  expect(a.status).toEqual(status); expect(b.status).toEqual(status)
  a.client.close()
  expect(await b.client.call({ method: 'inspect_execution', execution_id: 'task1' })).toBeNull()
  expect(f.requests).toEqual(['get_status', 'get_status', 'inspect_execution'])
  b.client.close()
})
it.each(['new-account', 'new-runtime', 'malformed'] as const)('never admits a second client with %s', async fault => {
  const f = setup(), status = { owner, state: 'ready', reason_codes: [] }
  f.statuses.push(status, fault === 'malformed' ? { ...status, extra: [] } : {
    ...status, owner: { ...owner, [fault === 'new-account' ? 'instance_id' : 'runtime_id']: '3'.repeat(64) },
  })
  const first = await f.open(limits); first.client.close()
  await expect(f.open(limits)).rejects.toThrow()
  await expect(f.open(limits)).rejects.toThrow()
  expect(f.requests).toEqual(['get_status', 'get_status'])
})

it('binds the Mac Core only to a ready current Guest and rechecks the original connection on every use', async () => {
  const f = setup(), ready = { owner, state: 'ready', reason_codes: [] }
  f.statuses.push(ready, { owner, state: 'not_ready', reason_codes: ['PROFILE_UNQUALIFIED'] }, ready, ready)
  const work = await bindMacUserVmCoreWork(f.open, '1.2.3')
  expect(work?.owner).toEqual(owner)
  expect(f.requests).toEqual(['get_status'])
  const reading = await work!.observe()
  expect(reading).toMatchObject({ deployment_mode: 'user', state: 'not_ready', reason_codes: ['PROFILE_UNQUALIFIED'],
    core_version: '1.2.3', user_sandbox: { platform: 'darwin', running_policy: 'enabled' } })
  await work!.assertReady()
  const client = await work!.connectAgentDomain()
  expect(await client.call({ method: 'inspect_execution', execution_id: 'original' })).toBeNull()
  client.close()
  expect(f.requests).toEqual(['get_status','get_status','get_status','get_status','inspect_execution'])
  f.statuses.push({ ...ready, owner: { ...owner, runtime_id: '9'.repeat(64) } })
  await expect(work!.connectAgentDomain()).rejects.toThrow()
  expect(f.requests.filter(method => method !== 'get_status')).toEqual(['inspect_execution'])
  await expect(work!.assertReady()).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' })
})
it.each(['unknown','not_ready'])('keeps the Core in management on the initial Guest status %s', async state => {
  const f = setup()
  f.statuses.push({ owner, state, reason_codes: state === 'unknown' ? [] : ['PROFILE_UNQUALIFIED'] })
  expect(await bindMacUserVmCoreWork(f.open, '1.2.3')).toBeUndefined()
  expect(f.requests).toEqual(['get_status'])
})

it('takes the built-in LSP request through the original guest scope and respects a real protocol refusal before any input', async () => {
  const creations: ExecutionControlRequest[] = [], f = setup(undefined, request => creations.push(request))
  const ready = { owner, state: 'ready', reason_codes: [] }
  f.statuses.push(ready, ready, ready, ready)
  const work = (await bindMacUserVmCoreWork(f.open, '1.2.3'))!
  const lsp = beginAgentMcpDomain('/fixed/core', work.connectAgentDomain, {
    operation: 'open', preparation_id: randomUUID(), server_name: 'lsp', command: 'node',
    args: ['/fixed/core/crabot-mcp-tools/dist/lsp/main.js'], env: {},
  }, new AbortController().signal, work.owner, { memory_bytes: 1342177280, pids: 192 })
  expect(lsp.call_concurrency).toBe(2)
  await expect(lsp.channel).rejects.toMatchObject({ code: 'CAPACITY_WAIT' })
  expect(creations).toHaveLength(1)
  expect(creations[0]).toMatchObject({ profile_id: 'mcp-stdio-v1', workspace_id: 'default' })
  expect(f.requests).not.toContain('write_input')
})
