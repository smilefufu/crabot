import { PassThrough, Writable } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ExecutionTaskWorkspaceBinding } from 'crabot-shared'
import {
  encodeExecutionTerminalFrame, parseExecutionTerminalRequest,
  type ExecutionTerminalRequest, type ExecutionTerminalResponse,
} from 'crabot-shared/dist/execution-terminal.js'
import { ExecutionControlError, parseExecutionDomainCreation } from './execution-control-protocol.js'
import { ExecutionDomainChannel } from './execution-domain-channel.js'
import { ExecutionWorkerTerminal, openExecutionWorkerTerminal } from './execution-worker-terminal.js'

const workload = { version: 1 as const, argv: ['/workspace/bin/tool', '中文'], cwd: '/workspace', env: {} }
const owner = { instance_id: 'a'.repeat(64), runtime_id: 'b'.repeat(64) }
const binding = { layout: 'default_task', worker_id: 'w-11111111-1111-4111-8111-111111111111', device: '2', inode: '73' } satisfies ExecutionTaskWorkspaceBinding
const bindings = { incarnation_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', task_workspace: binding,
  worker_runtime: { device: '2', inode: '41' } }
const accepted = (id: number): ExecutionTerminalResponse => ({ id, ok: true, result: { accepted: true } })
const answerStarted = (id: number): ExecutionTerminalResponse => ({ id, ok: true, result: { started: true } })

function fixture() {
  const stdout = new PassThrough(), stderr = new PassThrough()
  const received: ExecutionTerminalRequest[] = []
  const reply = (value: ExecutionTerminalResponse) => { stdout.write(encodeExecutionTerminalFrame(value)) }
  const writer = vi.fn((request: ExecutionTerminalRequest) => {
    if (request.operation === 'start') reply(answerStarted(request.id))
  })
  const stdin = new Writable({ write(chunk: Buffer, _encoding, done) {
    const request = parseExecutionTerminalRequest(chunk.subarray(4))
    received.push(request)
    writer(request)
    done()
  } })
  const close = vi.fn(async () => { stdout.destroy(); stdin.destroy(); stderr.destroy() })
  const verify = vi.fn(() => {})
  const domain = { stdin, stdout, stderr, close, setOutputReadEnabled: vi.fn() }
  const terminal = new ExecutionWorkerTerminal(domain, verify)
  return { domain, terminal, reply, received, writer, verify, close }
}

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('the Core connection to one original worker terminal', () => {
  it('binds the formal domain profile to its original task and fixed startup program', async () => {
    const f = fixture()
    f.domain.setOutputReadEnabled.mockClear()
    const closeClient = vi.fn()
    const client = { close: closeClient } as Awaited<ReturnType<Parameters<typeof openExecutionWorkerTerminal>[0]>>
    const open = vi.spyOn(ExecutionDomainChannel, 'open').mockResolvedValue(f.domain as unknown as ExecutionDomainChannel)
    const terminal = await openExecutionWorkerTerminal(async () => client, owner, bindings, workload, f.verify)
    const [, observedOwner, creation, launch, , , , verifyInput] = open.mock.calls[0]
    expect(observedOwner).toEqual(owner)
    expect(creation).toEqual({ execution_id: 'worker-terminal-' + bindings.incarnation_id, profile_id: 'worker-terminal-v1',
      workspace_id: 'default', task_workspace: bindings.task_workspace, worker_runtime: bindings.worker_runtime })
    expect(parseExecutionDomainCreation(creation)).toEqual(creation)
    const provider = { ...creation, provider_hostname: 'api.example.com' }
    expect(parseExecutionDomainCreation(provider)).toEqual(provider)
    expect(() => parseExecutionDomainCreation({ ...provider, profile_id: 'builtin-file-v1' })).toThrow('INVALID_REQUEST')
    expect(() => parseExecutionDomainCreation({ ...provider, provider_hostname: 'https://api.example.com' })).toThrow('INVALID_REQUEST')
    expect(() => parseExecutionDomainCreation({ ...provider, provider_hostname: '127.0.0.1' })).toThrow('INVALID_REQUEST')
    expect(() => parseExecutionDomainCreation({ ...creation, task_workspace: undefined })).toThrow('INVALID_REQUEST')
    expect(() => parseExecutionDomainCreation({ ...creation, worker_runtime: undefined })).toThrow('INVALID_REQUEST')
    expect(() => parseExecutionDomainCreation({ ...creation, worker_runtime: { ...bindings.worker_runtime, path: '/tmp' } })).toThrow('INVALID_REQUEST')
    expect(() => parseExecutionDomainCreation({ ...creation, profile_id: 'builtin-file-v1' })).toThrow('INVALID_REQUEST')
    expect(() => parseExecutionDomainCreation({ ...creation, workspace_id: '11111111-1111-4111-8111-111111111111' })).toThrow('INVALID_REQUEST')
    expect(launch).toEqual({
      version: 1, argv: ['/opt/crabot-runtime/bin/node', '/opt/crabot-runtime/crabot-agent/dist/workers/tmux/managed-terminal-main.js'],
      cwd: '/workspace', env: {},
    })
    expect(f.received[0]).toMatchObject({ id: 1, operation: 'start', workload })
    expect(f.domain.setOutputReadEnabled.mock.calls).toEqual([[false], [true], [false]])
    expect(verifyInput).toBeTypeOf('function')
    expect(closeClient).not.toHaveBeenCalled()
    await terminal.close()
  })

  it('uses the same Root execution ID after an uncertain opening without retrying automatically', async () => {
    const connect = vi.fn(async () => ({ close: vi.fn() } as Awaited<ReturnType<Parameters<typeof openExecutionWorkerTerminal>[0]>>))
    const open = vi.spyOn(ExecutionDomainChannel, 'open').mockRejectedValue(new ExecutionControlError('OUTCOME_UNKNOWN'))
    await expect(openExecutionWorkerTerminal(connect, owner, bindings, workload, () => {})).rejects.toHaveProperty('code', 'OUTCOME_UNKNOWN')
    expect(open).toHaveBeenCalledOnce()
    const equivalent = { ...bindings, incarnation_id: bindings.incarnation_id.toUpperCase() }
    await expect(openExecutionWorkerTerminal(connect, owner, equivalent, workload, () => {})).rejects.toHaveProperty('code', 'OUTCOME_UNKNOWN')
    expect(open.mock.calls.map(args => args[2].execution_id)).toEqual(Array(2).fill('worker-terminal-' + bindings.incarnation_id))
  })

  it('serializes only its original terminal and preserves the pre-paste retry result', async () => {
    const a = fixture(), b = fixture()
    await Promise.all([a.terminal.request({ operation: 'start', workload }), b.terminal.request({ operation: 'start', workload })])
    const kept = a.terminal.request({ operation: 'paste', text: '中文\n多行' })
    await expect(a.terminal.request({ operation: 'enter' })).rejects.toHaveProperty('code', 'CAPACITY_WAIT')
    const independent = b.terminal.request({ operation: 'enter' })
    b.reply(accepted(2))
    await expect(independent).resolves.toEqual(accepted(2))
    a.reply({ id: 2, ok: false, error: 'NOT_READY' })
    await expect(kept).resolves.toEqual({ id: 2, ok: false, error: 'NOT_READY' })
    const again = a.terminal.request({ operation: 'paste', text: '中文\n多行' })
    a.reply(accepted(3))
    await expect(again).resolves.toEqual(accepted(3))
    expect(a.received.map(request => request.operation)).toEqual(['start', 'paste', 'paste'])
    await Promise.all([a.terminal.close(), b.terminal.close()])
  })

  it('waits for the original whole-domain stop after receiving terminal retirement', async () => {
    const f = fixture()
    let observe!: () => void
    f.close.mockReturnValueOnce(new Promise<void>(resolve => { observe = resolve }))
    await f.terminal.request({ operation: 'start', workload })
    let settled = false
    const stop = f.terminal.request({ operation: 'stop' }).finally(() => { settled = true })
    f.reply({ id: 2, ok: true, result: { retired: true } })
    await vi.waitFor(() => expect(f.close).toHaveBeenCalledOnce())
    expect(settled).toBe(false)
    observe()
    await expect(stop).resolves.toEqual({ id: 2, ok: true, result: { retired: true } })
  })

  it('reports an uncertain close when the terminal exits but the root release cannot be verified', async () => {
    const f = fixture()
    await f.terminal.request({ operation: 'start', workload })
    f.close.mockRejectedValueOnce(new ExecutionControlError('OUTCOME_UNKNOWN'))
    const stop = f.terminal.request({ operation: 'stop' })
    f.reply({ id: 2, ok: true, result: { retired: true } })
    await expect(stop).rejects.toHaveProperty('code', 'OUTCOME_UNKNOWN')
    await expect(f.terminal.request({ operation: 'stop' })).rejects.toHaveProperty('code', 'NOT_READY')
    expect(f.received.map(request => request.operation)).toEqual(['start', 'stop'])
    expect(f.close).toHaveBeenCalledOnce()
  })

  it('withdraws the original domain without sending when authorization has expired', async () => {
    const f = fixture()
    await f.terminal.request({ operation: 'start', workload })
    f.verify.mockImplementation(() => { throw new ExecutionControlError('STALE_INSTANCE') })
    await expect(f.terminal.request({ operation: 'enter' })).rejects.toHaveProperty('code', 'STALE_INSTANCE')
    expect(f.received).toHaveLength(1)
    expect(f.close).toHaveBeenCalledOnce()
  })

  it('keeps a mismatched receipt or later authorization loss uncertain and never replays it', async () => {
    for (const invalid of ['receipt', 'authorization']) {
      const f = fixture()
      await f.terminal.request({ operation: 'start', workload })
      const action = f.terminal.request({ operation: 'enter' })
      if (invalid === 'authorization') f.verify.mockImplementation(() => { throw new ExecutionControlError('STALE_INSTANCE') })
      f.reply(accepted(invalid === 'receipt' ? 3 : 2))
      await expect(action).rejects.toHaveProperty('code', 'OUTCOME_UNKNOWN')
      await expect(f.terminal.request({ operation: 'enter' })).rejects.toHaveProperty('code', 'NOT_READY')
      expect(f.received.map(x => x.id)).toEqual([1, 2])
      expect(f.close).toHaveBeenCalledOnce()
    }
  })

  it('sets a deadline on both write and reply and leaves release to the original domain', async () => {
    vi.useFakeTimers()
    const f = fixture()
    await f.terminal.request({ operation: 'start', workload })
    const request = expect(f.terminal.request({ operation: 'read' })).rejects.toHaveProperty('code', 'OUTCOME_UNKNOWN')
    await vi.advanceTimersByTimeAsync(20000)
    await request
    expect(f.close).toHaveBeenCalledOnce()
  })
})
