import { createHash } from 'node:crypto'
import { PassThrough, Writable } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ExecutionAgentScheduleBroker } from './execution-agent-schedule-broker.js'
import { ExecutionDomainChannel } from './execution-domain-channel.js'

const source = 'printf fixture'
const request = {
  operation: 'prepare',
  preparation_id: 'b0ab34cb-6341-41b4-84f3-8d7f6e22321f',
  stdin_bytes: Buffer.byteLength(source),
  source_sha256: createHash('sha256').update(source).digest('hex'),
  timeout_seconds: 4,
}
const domainId = '9d0c8248-a491-46cb-bce8-0fa3574181cb'

afterEach(() => vi.restoreAllMocks())

function fixture() {
  const owner = {}, current = vi.fn(), workAllowed = vi.fn(), written = vi.fn()
  const stdout = new PassThrough(), stderr = new PassThrough()
  stdout.on('error', () => {}); stderr.on('error', () => {})
  const channel = {
    domainId,
    exitCode: 0 as number | null,
    stdin: new Writable({ write(bytes, _encoding, done) { written(bytes); done() } }),
    stdout, stderr,
    close: vi.fn(async () => {}),
    assertCurrent: vi.fn(async () => {}),
    revokeInput: vi.fn(() => { stdout.destroy(); stderr.destroy() }),
  }
  const open = vi.spyOn(ExecutionDomainChannel, 'open').mockResolvedValue(channel as unknown as ExecutionDomainChannel)
  const call = vi.fn(), disconnect = vi.fn()
  const connect = vi.fn(async () => ({ call, close: disconnect }))
  const broker = new ExecutionAgentScheduleBroker(connect as never, { instance_id: 'a'.repeat(64), runtime_id: 'b'.repeat(64) })
  const prepare = async () => {
    const value = await broker.call(owner, request, current, workAllowed)
    if (!('prepared' in value)) throw new Error('Missing original domain')
    return value
  }
  return { broker, owner, current, workAllowed, written, channel, open, prepare, call, connect, disconnect }
}

describe('managed schedule script ownership and output', () => {
  it('prepares fixed Bash before sending the original bytes, then closes the original domain', async () => {
    const f = fixture(), prepared = await f.prepare()
    expect(f.open.mock.calls[0][2]).toMatchObject({ profile_id: 'schedule-script-v1', workspace_id: 'default' })
    expect(f.open.mock.calls[0][3]).toEqual({ version: 2, argv: ['/bin/bash', '--noprofile', '--norc', '-s'],
      cwd: '/workspace', env: {}, stdin_bytes: Buffer.byteLength(source) })
    expect(f.written).not.toHaveBeenCalled()
    const running = f.broker.call(f.owner, { operation: 'run', handle_id: prepared.handle_id, source }, f.current, f.workAllowed)
    await vi.waitFor(() => expect(f.written).toHaveBeenCalledWith(Buffer.from(source, 'utf8')))
    f.channel.stdout.end('fixture')
    f.channel.stderr.end('warning')
    await expect(running).resolves.toEqual({ outcome: { kind: 'exit', exit_code: 0, stdout_bytes: 7, stderr_bytes: 7,
      stdout_has_non_whitespace: true, output_tail: 'fixturewarning', cleanup: 'complete' } })
    expect(f.channel.close).toHaveBeenCalledOnce()
    await expect(f.broker.call(f.owner, { operation: 'run', handle_id: prepared.handle_id, source },
      f.current, f.workAllowed)).rejects.toMatchObject({ code: 'NOT_READY' })
    expect(f.written).toHaveBeenCalledOnce()
  })

  it('rejects another owner and detects changed source bytes before launch', async () => {
    const f = fixture(), prepared = await f.prepare()
    await expect(f.broker.call({}, { operation: 'run', handle_id: prepared.handle_id, source },
      f.current, f.workAllowed)).rejects.toMatchObject({ code: 'NOT_READY' })
    await f.broker.call({}, { operation: 'cancel', preparation_id: request.preparation_id }, f.current, f.workAllowed)
    expect(f.channel.close).not.toHaveBeenCalled()
    await expect(f.broker.call(f.owner, { operation: 'run', handle_id: prepared.handle_id, source: 'printf changed' },
      f.current, f.workAllowed)).rejects.toMatchObject({ code: 'INVALID_PARAMS' })
    await f.broker.drain()
    expect(f.written).not.toHaveBeenCalled()
    expect(f.channel.close).toHaveBeenCalledOnce()
  })

  it('stops preparation if the original Agent changes during the Root connection', async () => {
    const f = fixture()
    f.connect.mockImplementationOnce(async () => {
      f.current.mockImplementation(() => { throw Object.assign(new Error('Original Agent changed'), { code: 'FORBIDDEN' }) })
      return { call: f.call, close: f.disconnect }
    })
    await expect(f.prepare()).rejects.toMatchObject({ code: 'FORBIDDEN' })
    expect(f.open).not.toHaveBeenCalled()
    expect(f.disconnect).toHaveBeenCalledOnce()
  })

  it('keeps the real output tail bounded even with invalid UTF-8', async () => {
    const f = fixture(), prepared = await f.prepare()
    const running = f.broker.call(f.owner, { operation: 'run', handle_id: prepared.handle_id, source }, f.current, f.workAllowed)
    await vi.waitFor(() => expect(f.written).toHaveBeenCalledOnce())
    f.channel.stdout.end(Buffer.alloc(50000, 0xff))
    f.channel.stderr.end()
    const result = await running
    expect(result).toMatchObject({ outcome: { stdout_bytes: 50000, stdout_has_non_whitespace: true, cleanup: 'complete' } })
    if (!('outcome' in result)) throw new Error('Missing outcome')
    expect(Buffer.byteLength(result.outcome.output_tail, 'utf8')).toBeLessThanOrEqual(50000)
  })

  it('reconciles only the original domain and observes an existing stop intent', async () => {
    const f = fixture()
    const domain = { domain_id: domainId, execution_id: 'schedule-script-' + request.preparation_id }
    f.call.mockResolvedValueOnce({ ...domain, execution_id: 'mcp-other', state: 'ready', stop_requested: false })
      .mockResolvedValueOnce({ ...domain, state: 'unknown', stop_requested: true })
      .mockResolvedValueOnce({ ...domain, state: 'stopped', stop_requested: true })
      .mockRejectedValueOnce(Object.assign(new Error('Original work slot remains sealed'), { code: 'OUTCOME_UNKNOWN' }))
      .mockResolvedValueOnce({ ...domain, state: 'stopped', stop_requested: true })
      .mockResolvedValueOnce({ ...domain, state: 'stopped', stop_requested: true })
    const same = () => f.broker.call(f.owner, { operation: 'reconcile', domain }, f.current, f.workAllowed)
    await expect(same()).resolves.toEqual({ stopped: false })
    await expect(same()).resolves.toEqual({ stopped: false })
    await expect(same()).resolves.toEqual({ stopped: false })
    await expect(same()).resolves.toEqual({ stopped: true })
    expect(f.call.mock.calls.map(([req]) => req.method)).toEqual(['get_domain', 'get_domain', 'get_domain',
      'stop_domain', 'get_domain', 'stop_domain'])
  })

  it('confirms the original terminal retirement after a failed close without resending input', async () => {
    const f = fixture(), prepared = await f.prepare()
    const stopped = { ...prepared.domain, state: 'stopped', stop_requested: true }
    f.call.mockResolvedValue(stopped)
    f.channel.close.mockRejectedValueOnce(Object.assign(new Error('Retirement interrupted'), { code: 'OUTCOME_UNKNOWN' }))
    const pending = f.broker.call(f.owner, { operation: 'run', handle_id: prepared.handle_id, source }, f.current, f.workAllowed)
    await vi.waitFor(() => expect(f.written).toHaveBeenCalledOnce())
    f.channel.stdout.end()
    f.channel.stderr.end()
    await expect(pending).resolves.toMatchObject({ outcome: { kind: 'exit', cleanup: 'complete' } })
    expect(f.channel.close).toHaveBeenCalledOnce()
    expect(f.call.mock.calls.map(([req]) => req)).toEqual([
      { method: 'get_domain', domain_id: domainId }, { method: 'stop_domain', domain_id: domainId },
    ])
    expect(f.written).toHaveBeenCalledOnce()
  })
})
