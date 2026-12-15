import { afterEach, describe, expect, it, vi } from 'vitest'
import { ExecutionDomainChannel } from './execution-domain-channel.js'
import { ExecutionControlError } from './execution-control-protocol.js'
import type { connectExecutionControl } from './execution-control-client.js'
import type { ExecutionControlDomain, ExecutionControlOutput, ExecutionControlRequest } from './execution-control-types.js'

const owner = { instance_id: 'a'.repeat(64), runtime_id: 'b'.repeat(64) }
const create = { execution_id: 'mcp-one', profile_id: 'mcp-fixed', workspace_id: 'default' }
const launch = { version: 1 as const, argv: ['node', 'mcp.js'], cwd: '/workspace', env: { PRIVATE: 'never-log-this' } }
const limits = { inputBytes: 131072, outputBytes: 65536, pollMs: 5, openMs: 500, closeMs: 100, checks: 4 }
type Client = Awaited<ReturnType<typeof connectExecutionControl>>
type Command = Parameters<Client['call']>[0]
const channels: ExecutionDomainChannel[] = []
afterEach(async () => {
  vi.useRealTimers()
  await Promise.all(channels.splice(0).map(channel => channel.close().catch(() => {})))
})

function fixture() {
  let ready = true, currentOwner = { ...owner }
  let domain: ExecutionControlDomain = { domain_id: 'domain-one', execution_id: create.execution_id, state: 'ready', stop_requested: false, prior_runtime: false }
  let output: ExecutionControlOutput = { chunks: [], next_offset: 0, eof: false, exit_code: null }
  const call = vi.fn(async (request: Command): Promise<any> => {
    switch (request.method) {
      case 'get_status': return { owner: { ...currentOwner }, state: ready ? 'ready' : 'not_ready', reason_codes: ready ? [] : ['BACKEND_UNAVAILABLE'] }
      case 'create_domain': case 'get_domain': return { ...domain }
      case 'write_input': return { accepted: true, input_sequence: request.input_sequence }
      case 'read_output': return { ...output, chunks: [...output.chunks] }
      case 'stop_domain': domain = { ...domain, state: 'stopped', stop_requested: true }; return { ...domain }
      default: throw new Error('unexpected operation')
    }
  })
  const client = { call, close: vi.fn() } as unknown as Client
  const open = async (profile = limits, signal?: AbortSignal, verifyInput?: () => void) => {
    const channel = await ExecutionDomainChannel.open(client, owner, create, launch, profile, signal, undefined, verifyInput)
    channels.push(channel)
    return channel
  }
  return { client, call, open, setReady: (value: boolean) => { ready = value }, setOwner: (value: typeof owner) => { currentOwner = value },
    setDomain: (value: Partial<ExecutionControlDomain>) => { domain = { ...domain, ...value } },
    setOutput: (value: ExecutionControlOutput) => { output = value } }
}
const write = (channel: ExecutionDomainChannel, bytes: Buffer) => new Promise<void>((resolve, reject) => {
  channel.stdin.write(bytes, error => error ? reject(error) : resolve())
})
const writes = (f: ReturnType<typeof fixture>) => f.call.mock.calls.map(([request]) => request).filter((r): r is Extract<Command, { method: 'write_input' }> => r.method === 'write_input')
const count = (f: ReturnType<typeof fixture>, method: ExecutionControlRequest['method']) => f.call.mock.calls.filter(([r]) => r.method === method).length
const fakeClock = () => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] })

describe('Core owned-domain byte channel', () => {
  it('consumes metadata only after stopped and I/O closure, using the remaining original deadline',async()=>{
    const f=fixture(),channel=await f.open(),started=Date.now()
    const consume=vi.fn(async(domain:ExecutionControlDomain,deadline:number)=>{
      expect(domain).toMatchObject({state:'stopped',stop_requested:true,prior_runtime:false})
      expect(channel.stdin.destroyed&&channel.stdout.destroyed&&channel.stderr.destroyed).toBe(true)
      expect(channel.stopConfirmed).toBe(false)
      expect(deadline).toBeLessThanOrEqual(started+limits.closeMs+5)
      expect(f.call.mock.calls.at(-1)![0].method).toBe('stop_domain')
    })
    f.client.consumeStopped=consume
    await channel.close();expect(consume).toHaveBeenCalledOnce();expect(f.client.close).toHaveBeenCalledOnce()
    expect(channel.stopConfirmed).toBe(true)
  })

  it('keeps a known stopped result successful when metadata confirmation fails',async()=>{
    const f=fixture(),channel=await f.open(),consume=vi.fn(async()=>{throw new Error('metadata only')})
    f.client.consumeStopped=consume
    await expect(channel.close()).resolves.toBeUndefined()
    expect(consume).toHaveBeenCalledOnce();expect(count(f,'stop_domain')).toBe(1);expect(count(f,'create_domain')).toBe(1)
    expect(channel.stopConfirmed).toBe(true)
  })

  it('never sends consumption confirmation for an unknown original stop',async()=>{
    const f=fixture(),channel=await f.open(),original=f.call.getMockImplementation()!,consume=vi.fn(async()=>{})
    f.client.consumeStopped=consume
    f.call.mockImplementation(request=>request.method==='stop_domain'?Promise.reject(new ExecutionControlError('OUTCOME_UNKNOWN')):original(request))
    await expect(channel.close()).rejects.toThrow('OUTCOME_UNKNOWN')
    expect(consume).not.toHaveBeenCalled()
    expect(channel.stopConfirmed).toBe(false)
  })

  it.each([{ prior_runtime: true }, { stop_requested: false }])('does not retain invalid stopped facts as a proof: %j', async changed => {
    const f=fixture(),channel=await f.open(),original=f.call.getMockImplementation()!
    f.call.mockImplementation(async request=>{
      const result=await original(request)
      return request.method==='stop_domain'?{...result,...changed}:result
    })
    await channel.close()
    expect(channel.stopConfirmed).toBe(false)
  })

  it('withdraws queued input without stopping the domain until a separate exact close', async () => {
    const f = fixture(), channel = await f.open(), original = f.call.getMockImplementation()!
    let finish!: () => void
    f.call.mockImplementation(async request => {
      if (request.method === 'get_status') await new Promise<void>(resolve => { finish = resolve })
      return original(request)
    })
    const pending = write(channel, Buffer.from('old Agent input'));void pending.catch(() => {})
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'))
    channel.revokeInput();finish()
    await expect(pending).rejects.toThrow()
    await expect(channel.assertCurrent()).rejects.toThrow()
    expect(writes(f)).toHaveLength(1);expect(count(f, 'stop_domain')).toBe(0)
    await channel.close();expect(count(f, 'stop_domain')).toBe(1)
  })
  it('creates once and sends a private structured launch before publishing stdin', async () => {
    const f = fixture(), channel = await f.open()
    expect(count(f, 'create_domain')).toBe(1)
    expect(f.call.mock.calls.find(([r]) => r.method === 'create_domain')![0]).toEqual({ method: 'create_domain', ...create })
    const first = writes(f)[0], bytes = Buffer.from(first.data_base64, 'base64')
    expect(first).toMatchObject({ domain_id: 'domain-one', input_sequence: 1 })
    expect(JSON.parse(bytes.subarray(4).toString())).toEqual(launch)
    expect(bytes.readUInt32BE()).toBe(bytes.length - 4)
    expect(channel.stdin.writableObjectMode).toBe(false)
    expect(count(f, 'read_output')).toBe(0)
  })

  it('checks the operation authorization again after the last async proof and before writing to Root', async () => {
    const f = fixture(), original = f.call.getMockImplementation()!
    let authorized = true
    const channel = await f.open(limits, undefined, () => {
      if (!authorized) throw new ExecutionControlError('STALE_INSTANCE')
    })
    f.call.mockImplementation(async request => {
      const result = await original(request)
      if (request.method === 'get_domain') authorized = false
      return result
    })
    await expect(write(channel, Buffer.from('withdrawn input'))).rejects.toHaveProperty('code', 'STALE_INSTANCE')
    expect(writes(f)).toHaveLength(1)
    await channel.close()
    expect(count(f, 'stop_domain')).toBe(1)
  })

  it('leaves an idle request/reply domain free of polling and resumes from its original cursor', async () => {
    const f = fixture(), channel = await f.open()
    fakeClock()
    channel.setOutputReadEnabled(false)
    channel.stdout.resume(); channel.stderr.resume()
    await vi.advanceTimersByTimeAsync(2200)
    expect(count(f, 'read_output')).toBe(0)
    const seen: Buffer[] = []
    channel.stdout.on('data', bytes => seen.push(bytes))
    f.setOutput({ chunks: [{ offset: 0, stream: 'stdout', data_base64: 'YQ==' }], next_offset: 1, eof: false, exit_code: null })
    const original = f.call.getMockImplementation()!
    f.call.mockImplementation(async request => {
      const response = await original(request)
      if (request.method === 'read_output') {
        f.setOutput({ chunks: [], next_offset: 1, eof: false, exit_code: null })
        if (request.offset === 0) channel.setOutputReadEnabled(false)
      }
      return response
    })
    channel.setOutputReadEnabled(true)
    await vi.advanceTimersByTimeAsync(2200)
    expect(seen.map(value => value.toString())).toEqual(['a'])
    expect(count(f, 'read_output')).toBe(1)
    channel.setOutputReadEnabled(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(f.call.mock.calls.at(-1)?.[0]).toMatchObject({ method: 'read_output', offset: 1 })
    channel.setOutputReadEnabled(false)
  })

  it('refuses a turn response mixed into a status read before opening a domain', async () => {
    const f = fixture()
    const extra = { turn: { state: 'ready', turn_id: 'aeeb87be-cab1-45c1-a0d0-55da19ba751e', valid_for_ms: 200 } }
    f.call.mockResolvedValueOnce({ owner, state: 'ready', reason_codes: [], ...extra })
    await expect(f.open()).rejects.toThrow()
    expect(count(f, 'create_domain')).toBe(0)
  })

  it('does not create or send business data if the original owner is not ready', async () => {
    const f = fixture(); f.setReady(false)
    await expect(f.open()).rejects.toThrow('NOT_READY')
    expect(count(f, 'create_domain')).toBe(0)
    expect(writes(f)).toHaveLength(0)
    expect(f.client.close).toHaveBeenCalledTimes(1)
  })

  it('does not send a launch after a creation wait changes the owner, and stops only that original domain', async () => {
    const f = fixture(), original = f.call.getMockImplementation()!
    f.call.mockImplementation(async request => {
      const result = await original(request)
      if (request.method === 'create_domain') f.setOwner({ ...owner, runtime_id: 'c'.repeat(64) })
      return result
    })
    await expect(f.open()).rejects.toThrow('STALE_INSTANCE')
    expect(writes(f)).toHaveLength(0)
    expect(count(f, 'stop_domain')).toBe(1)
  })

  it('observes preparing rather than creating a second domain', async () => {
    const f = fixture(); f.setDomain({ state: 'preparing' })
    const original = f.call.getMockImplementation()!
    f.call.mockImplementation(async request => {
      if (request.method === 'get_domain') f.setDomain({ state: 'ready' })
      return original(request)
    })
    await f.open()
    expect(count(f, 'create_domain')).toBe(1)
    expect(writes(f)).toHaveLength(1)
  })

  it('never reconnects, adopts or replays a creation with an unknown result', async () => {
    const f = fixture(), original = f.call.getMockImplementation()!
    f.call.mockImplementation(request => request.method === 'create_domain' ? Promise.reject(new ExecutionControlError('OUTCOME_UNKNOWN')) : original(request))
    await expect(f.open()).rejects.toThrow('OUTCOME_UNKNOWN')
    expect(count(f, 'create_domain')).toBe(1)
    expect(count(f, 'inspect_execution')).toBe(0)
    expect(writes(f)).toHaveLength(0)
    expect(f.client.close).toHaveBeenCalledTimes(1)
  })

  it('settles the exact recorded attempt when creation was rejected for capacity', async () => {
    const f = fixture(), original = f.call.getMockImplementation()!
    const domain_id = 'b226f13f-c4fa-469e-af76-a44e6e47d8a5'
    f.setDomain({ domain_id, state: 'unknown' })
    f.call.mockImplementation(async request => {
      if (request.method === 'create_domain') throw new ExecutionControlError('CAPACITY_WAIT')
      if (request.method === 'inspect_execution') {
        expect(request.execution_id).toBe(create.execution_id)
        return original({ method: 'get_domain', domain_id })
      }
      return original(request)
    })
    await expect(f.open()).rejects.toThrow('CAPACITY_WAIT')
    const methods = f.call.mock.calls.map(([request]) => request.method)
    expect(methods).toEqual(['get_status', 'create_domain', 'inspect_execution', 'stop_domain'])
    expect(f.call).toHaveBeenLastCalledWith({ method: 'stop_domain', domain_id })
    expect(f.client.close).toHaveBeenCalledTimes(1)
  })

  it.each([
    { execution_id: 'some-other-execution' },
    { prior_runtime: true },
    { stop_requested: true },
  ])('keeps the result unknown without stopping an unverified capacity record %o', async fields => {
    const f = fixture(), original = f.call.getMockImplementation()!
    f.call.mockImplementation(async request => {
      if (request.method === 'create_domain') throw new ExecutionControlError('CAPACITY_WAIT')
      if (request.method === 'inspect_execution') return {
        domain_id: 'b226f13f-c4fa-469e-af76-a44e6e47d8a5',
        execution_id: create.execution_id, prior_runtime: false, state: 'unknown', stop_requested: false, ...fields,
      }
      return original(request)
    })
    await expect(f.open()).rejects.toThrow('OUTCOME_UNKNOWN')
    expect(count(f, 'stop_domain')).toBe(0)
    expect(writes(f)).toHaveLength(0)
  })

  it('reports an ordinary capacity rejection when no attempt was recorded', async () => {
    const f = fixture(), original = f.call.getMockImplementation()!
    f.call.mockImplementation(async request => {
      if (request.method === 'create_domain') throw new ExecutionControlError('CAPACITY_WAIT')
      if (request.method === 'inspect_execution') return null
      return original(request)
    })
    await expect(f.open()).rejects.toThrow('CAPACITY_WAIT')
    expect(count(f, 'inspect_execution')).toBe(1)
    expect(count(f, 'stop_domain')).toBe(0)
  })

  it('accepts a known stopped capacity record without issuing another stop', async () => {
    const f = fixture(), original = f.call.getMockImplementation()!
    f.call.mockImplementation(async request => {
      if (request.method === 'create_domain') throw new ExecutionControlError('CAPACITY_WAIT')
      if (request.method === 'inspect_execution') return {
        domain_id: 'b226f13f-c4fa-469e-af76-a44e6e47d8a5',
        execution_id: create.execution_id, prior_runtime: false, state: 'stopped', stop_requested: true,
      }
      return original(request)
    })
    await expect(f.open()).rejects.toThrow('CAPACITY_WAIT')
    expect(count(f, 'stop_domain')).toBe(0)
  })

  it('keeps a stop failure after a recorded capacity rejection unknown', async () => {
    const f = fixture(), original = f.call.getMockImplementation()!
    f.call.mockImplementation(async request => {
      if (request.method === 'create_domain') throw new ExecutionControlError('CAPACITY_WAIT')
      if (request.method === 'inspect_execution') return {
        domain_id: 'b226f13f-c4fa-469e-af76-a44e6e47d8a5',
        execution_id: create.execution_id, prior_runtime: false, state: 'unknown', stop_requested: false,
      }
      if (request.method === 'stop_domain') throw new ExecutionControlError('OUTCOME_UNKNOWN')
      return original(request)
    })
    await expect(f.open()).rejects.toThrow('OUTCOME_UNKNOWN')
    expect(count(f, 'stop_domain')).toBe(1)
    expect(writes(f)).toHaveLength(0)
  })

  it('does not create from an already cancelled preparation', async () => {
    const f = fixture(), abort = new AbortController(); abort.abort('private-reason')
    await expect(f.open(limits, abort.signal)).rejects.toThrow('NOT_READY')
    expect(f.call).not.toHaveBeenCalled()
    expect(f.client.close).toHaveBeenCalledTimes(1)
  })

  it('cancels an in-flight creation without sending a late launch or replacing the original domain', async () => {
    const f = fixture(), abort = new AbortController(), original = f.call.getMockImplementation()!
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    f.call.mockImplementation(async request => { if (request.method === 'create_domain') await gate; return original(request) })
    const opening = f.open(limits, abort.signal), rejected = expect(opening).rejects.toThrow('NOT_READY')
    await vi.waitFor(() => expect(count(f, 'create_domain')).toBe(1))
    abort.abort('private-reason'); release(); await rejected
    expect(writes(f)).toHaveLength(0)
    expect(count(f, 'create_domain')).toBe(1)
    expect(count(f, 'stop_domain')).toBe(1)
  })

  it('cancels during post-creation verification before any launch bytes', async () => {
    const f = fixture(), abort = new AbortController(), original = f.call.getMockImplementation()!
    let release!: () => void, checks = 0
    const gate = new Promise<void>(resolve => { release = resolve })
    f.call.mockImplementation(async request => { if (request.method === 'get_status' && ++checks === 2) await gate; return original(request) })
    const opening = f.open(limits, abort.signal), rejected = expect(opening).rejects.toThrow('NOT_READY')
    await vi.waitFor(() => expect(checks).toBe(2))
    abort.abort(); release(); await rejected
    expect(writes(f)).toHaveLength(0)
    expect(count(f, 'stop_domain')).toBe(1)
  })

  it('retains an entered launch as unknown when preparation is cancelled before its acknowledgement', async () => {
    const f = fixture(), abort = new AbortController(), original = f.call.getMockImplementation()!
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    f.call.mockImplementation(async request => { if (request.method === 'write_input') await gate; return original(request) })
    const opening = f.open(limits, abort.signal), rejected = expect(opening).rejects.toThrow('OUTCOME_UNKNOWN')
    await vi.waitFor(() => expect(writes(f)).toHaveLength(1))
    abort.abort(); release(); await rejected
    expect(writes(f)).toHaveLength(1)
    expect(count(f, 'stop_domain')).toBe(1)
  })

  it('does not use a completed preparation signal to cancel the published service or its business calls', async () => {
    const f = fixture(), abort = new AbortController(), channel = await f.open(limits, abort.signal)
    abort.abort()
    await write(channel, Buffer.from('explicit business input'))
    expect(count(f, 'stop_domain')).toBe(0)
    expect(writes(f)).toHaveLength(2)
  })

  it('does not adopt or stop a prior-runtime domain returned as a new creation', async () => {
    const f = fixture(); f.setDomain({ prior_runtime: true })
    await expect(f.open()).rejects.toThrow('STALE_INSTANCE')
    expect(writes(f)).toHaveLength(0)
    expect(count(f, 'stop_domain')).toBe(0)
  })

  it('does not launch after the opening deadline even if the timer callback was delayed', async () => {
    const f = fixture(), original = f.call.getMockImplementation()!, clock = vi.spyOn(Date, 'now').mockReturnValue(1000)
    f.call.mockImplementation(async request => { const result = await original(request); if (request.method === 'create_domain') clock.mockReturnValue(1501); return result })
    try { await expect(f.open()).rejects.toThrow('OUTCOME_UNKNOWN') } finally { clock.mockRestore() }
    expect(writes(f)).toHaveLength(0)
    expect(count(f, 'stop_domain')).toBe(1)
  })

  it('does not publish a channel when its launch acknowledgement arrives after the opening deadline', async () => {
    const f = fixture(), original = f.call.getMockImplementation()!, clock = vi.spyOn(Date, 'now').mockReturnValue(1000)
    f.call.mockImplementation(async request => { const result = await original(request); if (request.method === 'write_input') clock.mockReturnValue(1501); return result })
    try { await expect(f.open()).rejects.toThrow('OUTCOME_UNKNOWN') } finally { clock.mockRestore() }
    expect(writes(f)).toHaveLength(1)
    expect(count(f, 'stop_domain')).toBe(1)
  })

  it.each([{ ...limits, inputBytes: 0 }, { ...limits, outputBytes: Infinity }, { ...limits, checks: 0 }, { ...limits, pollMs: 1001 }])('rejects an unbounded or missing capacity profile %# before any Root operation', async profile => {
    const f = fixture()
    await expect(f.open(profile)).rejects.toThrow('INVALID_REQUEST')
    expect(f.call).not.toHaveBeenCalled()
    expect(f.client.close).toHaveBeenCalledTimes(1)
  })

  it('splits byte input into ordered 32KiB writes and freshly checks each actual dispatch', async () => {
    const f = fixture(), channel = await f.open(), before = count(f, 'get_status')
    const bytes = Buffer.alloc(70000, 255)
    await write(channel, bytes)
    const sent = writes(f).slice(1)
    expect(sent.map(r => r.input_sequence)).toEqual([2, 3, 4])
    expect(sent.every(r => Buffer.from(r.data_base64, 'base64').length <= 32768)).toBe(true)
    expect(Buffer.concat(sent.map(r => Buffer.from(r.data_base64, 'base64')))).toEqual(bytes)
    expect(count(f, 'get_status') - before).toBeGreaterThanOrEqual(3)
  })

  it('counts writes waiting for verification toward the hard byte limit', async () => {
    const f = fixture(), channel = await f.open({ ...limits, inputBytes: 32768 }), original = f.call.getMockImplementation()!
    let release!: () => void
    const waiting = new Promise<void>(resolve => { release = resolve })
    f.call.mockImplementation(async request => { if (request.method === 'get_status') await waiting; return original(request) })
    const bytes = Buffer.alloc(32768)
    const writing = write(channel, bytes)
    bytes.fill(255)
    expect(() => channel.stdin.write(Buffer.from('extra'))).toThrow('CAPACITY_WAIT')
    expect(writes(f)).toHaveLength(1)
    release(); await writing
    expect(writes(f)).toHaveLength(2)
    expect(Buffer.from(writes(f)[1].data_base64, 'base64')).toEqual(Buffer.alloc(32768))
  })

  it('bounds fresh proof callers while reserving the private writer and keeping the service open', async () => {
    const f = fixture(), channel = await f.open(), original = f.call.getMockImplementation()!
    let release!: () => void
    const waiting = new Promise<void>(resolve => { release = resolve })
    f.call.mockImplementation(async request => { if (request.method === 'get_status') await waiting; return original(request) })
    const proofs = Array.from({ length: limits.checks }, () => channel.assertCurrent())
    await expect(channel.assertCurrent()).rejects.toThrow('CAPACITY_WAIT')
    const writing = write(channel, Buffer.from('one'))
    expect(channel.stdin.destroyed).toBe(false)
    release(); await Promise.all(proofs); await writing
    expect(writes(f)).toHaveLength(2)
    expect(count(f, 'stop_domain')).toBe(0)
  })

  it('never writes after close begins during verification, but still stops the original domain', async () => {
    const f = fixture(), channel = await f.open(), original = f.call.getMockImplementation()!
    let release!: () => void
    const waiting = new Promise<void>(resolve => { release = resolve })
    f.call.mockImplementation(async request => { if (request.method === 'get_status') await waiting; return original(request) })
    const writing = expect(write(channel, Buffer.from('late'))).rejects.toThrow()
    const closing = channel.close()
    release(); await writing; await closing
    expect(writes(f)).toHaveLength(1)
    expect(count(f, 'stop_domain')).toBe(1)
  })

  it('does not dispatch a paced proof or input after closing', async () => {
    fakeClock()
    const f = fixture(), channel = await f.open()
    const pending = expect(write(channel, Buffer.from('late input'))).rejects.toThrow('NOT_READY')
    await vi.advanceTimersByTimeAsync(1)
    const closing=channel.close()
    await vi.advanceTimersByTimeAsync(4 * limits.pollMs)
    await closing
    await pending
    expect(count(f, 'get_status')).toBe(2)
    expect(writes(f)).toHaveLength(1)
    expect(count(f, 'stop_domain')).toBe(1)
  })

  it('rejects a mismatched input acknowledgement without replay', async () => {
    const f = fixture(), channel = await f.open(), original = f.call.getMockImplementation()!
    f.call.mockImplementation(request => request.method === 'write_input' ? Promise.resolve({ accepted: true, input_sequence: 999 }) : original(request))
    await expect(write(channel, Buffer.from('one'))).rejects.toThrow('OUTCOME_UNKNOWN')
    expect(writes(f)).toHaveLength(2)
  })

  it('bounds stdout and stderr together and resumes after a consumer frees space', async () => {
    const f = fixture(), channel = await f.open({ ...limits, outputBytes: 8 }), original = f.call.getMockImplementation()!
    f.call.mockImplementation(async request => {
      if (request.method !== 'read_output') return original(request)
      if (request.offset === 0) return { chunks: [{ offset: 0, stream: 'stdout', data_base64: Buffer.from('out1').toString('base64') }, { offset: 4, stream: 'stderr', data_base64: Buffer.from('err1').toString('base64') }], next_offset: 8, eof: false, exit_code: null }
      return { chunks: [], next_offset: request.offset, eof: false, exit_code: null }
    })
    channel.stdout.read(0)
    await vi.waitFor(() => expect(channel.stdout.readableLength + channel.stderr.readableLength).toBe(8))
    const before = count(f, 'read_output')
    await new Promise(resolve => setTimeout(resolve, 15))
    expect(count(f, 'read_output')).toBe(before)
    expect(channel.stdout.read(4).toString()).toBe('out1')
    await vi.waitFor(() => expect(count(f, 'read_output')).toBeGreaterThan(before))
    expect(channel.stderr.read(4).toString()).toBe('err1')
  })

  it('backs off empty reads and wakes the same output cursor as soon as input is accepted', async () => {
    fakeClock()
    const f = fixture(), channel = await f.open({ ...limits, pollMs: 100 })
    channel.stdout.read(0)
    await vi.advanceTimersByTimeAsync(3200)
    const idleReads = count(f, 'read_output')
    expect(idleReads).toBeGreaterThanOrEqual(3)
    expect(idleReads).toBeLessThanOrEqual(7)

    await write(channel, Buffer.from('one accepted request'))
    await vi.advanceTimersByTimeAsync(0)
    expect(count(f, 'read_output')).toBe(idleReads + 1)
    const reads = f.call.mock.calls.map(([r]) => r).filter(r => r.method === 'read_output')
    expect(reads.every(r => r.offset === 0)).toBe(true)
    expect(writes(f)).toHaveLength(2)

    await channel.close()
    await vi.advanceTimersByTimeAsync(2500)
    expect(count(f, 'read_output')).toBe(idleReads + 1)
    expect(count(f, 'stop_domain')).toBe(1)
  })

  it('paces nonempty output reads and preserves their cursor across a consumer pause', async () => {
    fakeClock()
    const pollMs = 100
    const f = fixture()
    const channel = await f.open({ ...limits, pollMs })
    const original = f.call.getMockImplementation()!
    const reads: number[] = []
    f.call.mockImplementation(async request => {
      if (request.method !== 'read_output') return original(request)
      const offset = request.offset
      reads.push(offset)
      return {
        chunks: [{ offset, stream: 'stdout', data_base64: Buffer.from(String(offset)).toString('base64') }],
        next_offset: offset + 1, eof: offset === 2, exit_code: offset === 2 ? 0 : null,
      }
    })
    const received: string[] = []
    channel.stdout.on('data', (bytes: Buffer) => received.push(bytes.toString()))
    await vi.advanceTimersByTimeAsync(0)
    expect(reads).toEqual([0])

    channel.setOutputReadEnabled(false)
    await vi.advanceTimersByTimeAsync(pollMs - 1)
    channel.setOutputReadEnabled(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(reads).toEqual([0])

    await vi.advanceTimersByTimeAsync(1)
    expect(reads).toEqual([0, 1])
    await vi.advanceTimersByTimeAsync(pollMs)
    expect(reads).toEqual([0, 1, 2])
    expect(received).toEqual(['0', '1', '2'])
    expect(channel.exitCode).toBe(0)
    await channel.close()
    expect(count(f, 'stop_domain')).toBe(1)
  })

  it('keeps output in byte mode rather than counting decoded characters as bytes', async () => {
    const f = fixture(), channel = await f.open()
    expect(() => channel.stdout.setEncoding('utf8')).toThrow('INVALID_REQUEST')
    expect(() => channel.stderr.setEncoding('utf8')).toThrow('INVALID_REQUEST')
  })

  it('waits once on explicit output capacity refusal without retrying input or skipping bytes', async () => {
    fakeClock()
    const pollMs = 100
    const f = fixture(), channel = await f.open({ ...limits, pollMs }), original = f.call.getMockImplementation()!
    let refusals = 0
    f.call.mockImplementation(async request => {
      if (request.method === 'read_output' && refusals++ === 0) throw new ExecutionControlError('CAPACITY_WAIT')
      return original(request)
    })
    f.setOutput({ chunks: [{ offset: 0, stream: 'stdout', data_base64: 'eA==' }], next_offset: 1, eof: true, exit_code: 0 })
    channel.stdout.read(0)
    await vi.advanceTimersByTimeAsync(0)
    const sent = write(channel, Buffer.from('one input'))
    await vi.advanceTimersByTimeAsync(3 * pollMs)
    await sent
    await vi.advanceTimersByTimeAsync(999 - 3 * pollMs)
    expect(count(f, 'read_output')).toBe(1)
    expect(channel.stdout.destroyed).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    const reads = f.call.mock.calls.map(([r]) => r).filter(r => r.method === 'read_output')
    expect(reads.map(r => r.offset)).toEqual([0, 0])
    expect(channel.stdout.read(1).toString()).toBe('x')
    expect(writes(f)).toHaveLength(2)
    expect(count(f, 'create_domain')).toBe(1)
    expect(count(f, 'stop_domain')).toBe(0)
  })

  it('fails closed after a second explicit output rejection', async () => {
    vi.useFakeTimers()
    const f = fixture(), channel = await f.open({ ...limits, pollMs: 100 }), original = f.call.getMockImplementation()!
    f.call.mockImplementation(async request => {
      if (request.method === 'read_output') throw new ExecutionControlError('CAPACITY_WAIT')
      return original(request)
    })
    channel.stdout.read(0)
    await vi.advanceTimersByTimeAsync(4000)
    expect(count(f, 'read_output')).toBe(2)
    expect(channel.stdout.destroyed).toBe(true)
    expect(writes(f)).toHaveLength(1)
    expect(count(f, 'stop_domain')).toBe(0)
    await channel.close()
    expect(count(f, 'stop_domain')).toBe(1)
  })

  it.each(['get_status', 'get_domain'] as const)('checks the original owner and domain again after %s is rate limited', async method => {
    fakeClock()
    const f = fixture(), channel = await f.open(), original = f.call.getMockImplementation()!
    let refused = false
    f.call.mockClear()
    f.call.mockImplementation(request => {
      if (request.method === method && !refused) {
        refused = true
        return Promise.reject(new ExecutionControlError('CAPACITY_WAIT'))
      }
      return original(request)
    })
    const sent = write(channel, Buffer.from('one input')).catch(error => error.code)
    await vi.advanceTimersByTimeAsync(3 * limits.pollMs + 999)
    expect(refused).toBe(true)
    expect(writes(f)).toHaveLength(0)
    await vi.advanceTimersByTimeAsync(1)
    expect(await sent).toBeUndefined()
    const methods = f.call.mock.calls.map(([request]) => request.method)
    const firstCheck = method === 'get_status' ? ['get_status'] : ['get_status', 'get_domain']
    expect(methods).toEqual([...firstCheck, 'get_status', 'get_domain', 'write_input'])
    expect(writes(f)[0].input_sequence).toBe(2)
  })

  it('does not accept the pre-wait owner if it changes before a new proof', async () => {
    fakeClock()
    const f = fixture(), channel = await f.open(), original = f.call.getMockImplementation()!
    f.call.mockImplementation(request => request.method === 'get_domain'
      ? Promise.reject(new ExecutionControlError('CAPACITY_WAIT')) : original(request))
    const sent = write(channel, Buffer.from('must remain unissued')).catch(error => error.code)
    await vi.advanceTimersByTimeAsync(3 * limits.pollMs + 999)
    f.setOwner({ ...owner, runtime_id: 'c'.repeat(64) })
    await vi.advanceTimersByTimeAsync(1)
    expect(await sent).toBe('STALE_INSTANCE')
    expect(writes(f)).toHaveLength(1)
  })

  it('exposes a repeated proof refusal and does not retry a business write', async () => {
    fakeClock()
    const f = fixture(), channel = await f.open(), original = f.call.getMockImplementation()!
    f.call.mockClear()
    f.call.mockImplementation(request => ['get_status', 'write_input'].includes(request.method)
      ? Promise.reject(new ExecutionControlError('CAPACITY_WAIT')) : original(request))
    const verified = channel.assertCurrent().catch(error => error.code)
    await vi.advanceTimersByTimeAsync(4000)
    expect(await verified).toBe('CAPACITY_WAIT')
    expect(count(f, 'get_status')).toBe(2)
    expect(writes(f)).toHaveLength(0)
    f.call.mockImplementation(request => request.method === 'write_input'
      ? Promise.reject(new ExecutionControlError('CAPACITY_WAIT')) : original(request))
    expect(await write(channel, Buffer.from('no retry')).catch(error => error.code)).toBe('CAPACITY_WAIT')
    await vi.advanceTimersByTimeAsync(4000)
    expect(writes(f)).toHaveLength(1)
  })

  it('retains an observed exit code when a later output response reports it as unknown', async () => {
    const f = fixture(), channel = await f.open(), original = f.call.getMockImplementation()!
    f.call.mockImplementation(request => {
      if (request.method !== 'read_output') return original(request)
      const bytes = Buffer.from(request.offset === 0 ? 'a' : 'b')
      return Promise.resolve({ chunks: [{ offset: request.offset, stream: 'stdout', data_base64: bytes.toString('base64') }], next_offset: request.offset + 1, eof: request.offset !== 0, exit_code: request.offset === 0 ? 7 : null })
    })
    const chunks: Buffer[] = []
    await new Promise<void>(resolve => { channel.stdout.on('data', bytes => chunks.push(bytes)); channel.stdout.once('end', resolve) })
    expect(Buffer.concat(chunks).toString()).toBe('ab')
    expect(channel.exitCode).toBe(7)
    expect(count(f, 'stop_domain')).toBe(0)
  })

  it('retains EOF output without treating leader exit as domain/resource return', async () => {
    const f = fixture(), channel = await f.open()
    f.setOutput({ chunks: [{ offset: 0, stream: 'stdout', data_base64: Buffer.from('last').toString('base64') }], next_offset: 4, eof: true, exit_code: 0 })
    const chunks: Buffer[] = []
    await new Promise<void>(resolve => { channel.stdout.on('data', bytes => chunks.push(bytes)); channel.stdout.once('end', resolve) })
    expect(Buffer.concat(chunks).toString()).toBe('last')
    expect(count(f, 'stop_domain')).toBe(0)
    await channel.close()
    expect(count(f, 'stop_domain')).toBe(1)
  })

  it('fails on output gaps rather than silently skipping or repeating bytes', async () => {
    const f = fixture(), channel = await f.open()
    f.setOutput({ chunks: [{ offset: 1, stream: 'stdout', data_base64: 'eA==' }], next_offset: 2, eof: false, exit_code: null })
    channel.stdout.read(0)
    await vi.waitFor(() => expect(channel.stdout.destroyed).toBe(true))
    expect(count(f, 'read_output')).toBe(1)
    expect(writes(f)).toHaveLength(1)
  })

  it('fails a destroyed output instead of continuing to poll and discard its facts', async () => {
    const f = fixture(), channel = await f.open()
    channel.stderr.destroy()
    await vi.waitFor(() => expect(channel.stdout.destroyed).toBe(true))
    expect(count(f, 'read_output')).toBe(0)
    expect(count(f, 'stop_domain')).toBe(0)
  })

  it('does not let a failed business gate block exact close, which is idempotent', async () => {
    const f = fixture(), channel = await f.open(); f.setReady(false)
    const first = channel.close(), second = channel.close()
    expect(first).toBe(second)
    await first
    expect(count(f, 'stop_domain')).toBe(1)
    expect(f.client.close).toHaveBeenCalledTimes(1)
  })

  it('reports unknown stop instead of success or replay when the original domain cannot be proven stopped', async () => {
    const f = fixture(), channel = await f.open(), original = f.call.getMockImplementation()!
    f.call.mockImplementation(request => request.method === 'stop_domain' || request.method === 'get_domain'
      ? Promise.resolve({ domain_id: 'domain-one', execution_id: create.execution_id, state: 'unknown', stop_requested: true, prior_runtime: false }) : original(request))
    vi.useFakeTimers()
    const closing = expect(channel.close()).rejects.toThrow('OUTCOME_UNKNOWN')
    await vi.advanceTimersByTimeAsync(101); await closing
    expect(count(f, 'stop_domain')).toBe(1)
    expect(f.client.close).toHaveBeenCalledTimes(1)
  })

  it('does not pretend Writable.end sent a remote stdin EOF', async () => {
    const f = fixture(), channel = await f.open()
    const error = new Promise<Error>(resolve => channel.stdin.once('error', resolve))
    channel.stdin.end()
    expect(await error).toMatchObject({ code: 'NOT_READY' })
    expect(writes(f)).toHaveLength(1)
  })
})
