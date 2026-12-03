import { PassThrough } from 'node:stream'
import { describe, expect, it, vi } from 'vitest'
import { ExecutionAgentMcpBroker, type AgentMcpPreparation } from './execution-agent-mcp-broker.js'
import { ExecutionAgentMcpRegistry } from './execution-agent-mcp-registry.js'
import type { AgentMcpRequest } from 'crabot-shared'

const id = (n = 1) => 'a0000000-0000-4000-8000-' + String(n).padStart(12, '0')
const request = (n = 1, name = 'service'): Extract<AgentMcpRequest, { operation: 'open' }> =>
  ({ operation: 'open', preparation_id: id(n), server_name: name, command: 'node', args: [], env: {} })
function fixture(maximum = 4) {
  const registry = new ExecutionAgentMcpRegistry(maximum), owner = {}, preparations: Array<ReturnType<typeof prepare>> = []
  let current = true, stopped = true, work = true
  function prepare() {
    const stdin = new PassThrough(), stdout = new PassThrough(), stderr = new PassThrough()
    const channel = { stdin, stdout, stderr, assertCurrent: vi.fn(async () => {}) }
    const result: AgentMcpPreparation = { call_concurrency: 1, channel: Promise.resolve(channel), revokeInput: vi.fn(), stop: vi.fn(async () => {}), observeStopped: vi.fn(async () => stopped) }
    return { result, channel }
  }
  const begin = vi.fn(() => { const p = prepare();preparations.push(p);return p.result })
  const broker = new ExecutionAgentMcpBroker(registry, begin, maximum, 8)
  const guard = () => { if (!current) throw Object.assign(new Error('old'), { code: 'FORBIDDEN' }) }
  const workAllowed = () => { if (!work) throw new Error('maintenance') }
  const call = (r: AgentMcpRequest, capability = owner) => broker.call(capability, r, guard, workAllowed)
  const open = async (n = 1) => {
    const r = await call(request(n));if (!('opened' in r)) throw new Error('fixture open')
    await call({ operation: 'verify', handle_id: r.handle_id });return r.handle_id
  }
  return { registry, owner, preparations, begin, broker, call, open, guard, workAllowed,
    revoke: () => { current = false }, unknown: () => { stopped = false }, confirmed: () => { stopped = true }, pause: () => { work = false } }
}

describe('Core Agent MCP bounded broker', () => {
  it('cancels the original preparation before an asynchronous observation can dispatch it', async () => {
    const f = fixture(), opening = f.call(request())
    expect(await f.call({ operation: 'cancel', preparation_id: id() })).toEqual({ cancelled: true })
    await expect(opening).rejects.toThrow();expect(f.begin).not.toHaveBeenCalled();expect(f.registry.size).toBe(0)
  })
  it('cleans an opened but unclaimed original when its reply was lost', async () => {
    const f = fixture(), opened = await f.call(request())
    expect(opened).toMatchObject({ opened: true, call_concurrency: 1 });expect(f.registry.size).toBe(1)
    await f.call({ operation: 'cancel', preparation_id: id() });await f.registry.drain()
    expect(f.preparations[0].result.stop).toHaveBeenCalledOnce();expect(f.registry.size).toBe(0)
  })
  it('does not turn late preparation cancellation into a published service reset', async () => {
    const f = fixture(), handle = await f.open()
    await f.call({ operation: 'cancel', preparation_id: id() })
    expect(f.preparations[0].result.stop).not.toHaveBeenCalled()
    await f.call({ operation: 'close', handle_id: handle });expect(f.registry.size).toBe(0)
  })
  it('binds handles to the original child and prevents duplicate input after an unknown write', async () => {
    const f = fixture(), handle = await f.open(), write: AgentMcpRequest = { operation: 'write', handle_id: handle, input_sequence: 1, data_base64: 'eA==' }
    await expect(f.call(write, {})).rejects.toHaveProperty('code', 'FORBIDDEN')
    expect(await f.call(write)).toEqual({ accepted: true, input_sequence: 1 })
    await expect(f.call(write)).rejects.toHaveProperty('code', 'OUTCOME_UNKNOWN')
    expect(f.preparations[0].channel.stdin.read().toString()).toBe('x')
    await f.call({ operation: 'close', handle_id: handle })
  })
  it('rechecks the original child after asynchronous proof and writes no late bytes', async () => {
    const f = fixture(), handle = await f.open();let release!: () => void
    f.preparations[0].channel.assertCurrent.mockImplementation(() => new Promise<void>(resolve => { release = resolve }))
    const writing = f.call({ operation: 'write', handle_id: handle, input_sequence: 1, data_base64: 'eA==' })
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));f.revoke();release()
    await expect(writing).rejects.toThrow();expect(f.preparations[0].channel.stdin.readableLength).toBe(0)
    f.registry.revokeOwner(f.owner);f.registry.retireOwner(f.owner);await f.registry.drain()
  })
  it('keeps read and exact close available during maintenance while refusing input', async () => {
    const f = fixture(), handle = await f.open();f.pause()
    f.preparations[0].channel.stdout.write('中')
    expect(await f.call({ operation: 'read', handle_id: handle, offset: 0, max_bytes: 3 })).toMatchObject({ next_offset: 3 })
    await expect(f.call({ operation: 'verify', handle_id: handle })).rejects.toThrow()
    await f.call({ operation: 'close', handle_id: handle });expect(f.registry.size).toBe(0)
  })
  it('keeps unknown original ownership, refuses a new Agent same-key, and does not replay stop', async () => {
    const f = fixture(), handle = await f.open();f.unknown()
    f.registry.revokeOwner(f.owner);expect(f.preparations[0].result.stop).not.toHaveBeenCalled()
    f.registry.retireOwner(f.owner);await f.registry.drain();expect(f.registry.size).toBe(1)
    await expect(f.call(request(2), {})).rejects.toThrow();expect(f.begin).toHaveBeenCalledOnce()
    f.confirmed();const replacement = await f.call(request(3), {})
    expect(replacement).toHaveProperty('opened');expect(f.preparations[0].result.stop).toHaveBeenCalledOnce()
    await expect(f.call({ operation: 'close', handle_id: handle }, {})).rejects.toHaveProperty('code', 'FORBIDDEN')
    expect(f.begin).toHaveBeenCalledTimes(2)
  })
  it('permits same-Agent candidates and bounds all preparing and unknown records', async () => {
    const f = fixture(2);await f.open();await f.open(2)
    await expect(f.call(request(3))).rejects.toHaveProperty('code', 'CAPACITY_WAIT')
    expect(f.registry.size).toBe(2)
  })
  it('reads independent streams with byte offsets and refuses replay of consumed output', async () => {
    const f = fixture(), handle = await f.open();f.preparations[0].channel.stdout.write('中');f.preparations[0].channel.stderr.write('err')
    const r = await f.call({ operation: 'read', handle_id: handle, offset: 0, max_bytes: 5 })
    expect(r).toMatchObject({ next_offset: 5, chunks: [{ stream: 'stdout', data_base64: Buffer.from('中').toString('base64') }, { stream: 'stderr', data_base64: Buffer.from('er').toString('base64') }] })
    await expect(f.call({ operation: 'read', handle_id: handle, offset: 0, max_bytes: 5 })).rejects.toHaveProperty('code', 'OUTCOME_UNKNOWN')
    await f.call({ operation: 'close', handle_id: handle })
  })
})
