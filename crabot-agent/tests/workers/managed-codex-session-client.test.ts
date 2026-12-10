import { expect, it, vi } from 'vitest'
import { RuntimeRpcError } from 'crabot-shared'
import type { AgentManagedCodexSessionRequest, AgentManagedCodexSessionResult } from 'crabot-shared/dist/agent-managed-codex-session.js'
import { openManagedCodexSession } from '../../src/workers/codex/managed-session-client.js'

const session_id = '11111111-1111-4111-8111-111111111111'
const thread_id = '22222222-2222-4222-8222-222222222222'
const turn_id = '33333333-3333-4333-8333-333333333333'
const approval_id = '44444444-4444-4444-8444-444444444444'
const observation = { turn: { id: turn_id, status: 'completed' as const }, approval: null, output: '原回合输出' }
function fixture() {
  const input = { operation: 'open' as const, incarnation_id: '55555555-5555-4555-8555-555555555555',
    task_workspace: { layout: 'default_task' as const, worker_id: 'w-66666666-6666-4666-8666-666666666666', device: '1', inode: '2' },
    worker_runtime: { device: '1', inode: '3' }, provider_hostname: 'api.example.com', provider_key: 'private-fixture-provider-key' }
  let sequence = 1
  const rpc = vi.fn(async (request: AgentManagedCodexSessionRequest): Promise<AgentManagedCodexSessionResult> => {
    if (request.operation === 'open') return { session_id, thread_id }
    if (request.operation === 'close') return { stopped: true }
    const result = request.command.operation === 'submit' ? { turn_id }
      : request.command.operation === 'observe' ? { observation } : { accepted: true as const }
    return { reply: { id: ++sequence, ok: true, result } }
  })
  const verify = vi.fn(async () => {})
  return { input, rpc, verify }
}

it('uses only the original closed session operations and does not expose a way to approve', async () => {
  const f = fixture(), session = await openManagedCodexSession(f.rpc, f.input, f.verify)
  expect(session.thread_id).toBe(thread_id)
  expect(session).not.toHaveProperty('answer')
  expect(JSON.stringify(session)).not.toContain(f.input.provider_key)
  expect(await session.submit('原任务正文')).toBe(turn_id)
  expect(await session.observe()).toEqual(observation)
  await session.decline(approval_id)
  await session.interrupt()
  await session.close()
  expect(f.rpc.mock.calls.map(([request]) => request)).toEqual([f.input,
    { operation: 'call', session_id, command: { operation: 'submit', text: '原任务正文' } },
    { operation: 'call', session_id, command: { operation: 'observe' } },
    { operation: 'call', session_id, command: { operation: 'answer', approval_id, decision: 'decline' } },
    { operation: 'call', session_id, command: { operation: 'interrupt' } }, { operation: 'close', session_id },
  ])
})

it('captures the original input before an asynchronous authority check', async () => {
  const f = fixture()
  f.verify.mockImplementationOnce(async () => { f.input.task_workspace.inode = '99'; f.input.provider_key = 'replacement' })
  const session = await openManagedCodexSession(f.rpc, f.input, f.verify)
  expect(f.rpc.mock.calls[0][0]).toMatchObject({ task_workspace: { inode: '2' }, provider_key: 'private-fixture-provider-key' })
  await session.close()
})

it('rejects invalid opens and revoked authority before a domain can be requested', async () => {
  const f = fixture()
  await expect(openManagedCodexSession(f.rpc, { ...f.input, cwd: '/other' } as never, f.verify)).rejects.toHaveProperty('code', 'INVALID_PARAMS')
  f.verify.mockRejectedValueOnce(new RuntimeRpcError('FORBIDDEN', 'revoked'))
  await expect(openManagedCodexSession(f.rpc, f.input, f.verify)).rejects.toHaveProperty('code', 'FORBIDDEN')
  expect(f.rpc).not.toHaveBeenCalled()
})

it('does not accept a different valid RPC operation through the open-only entry', async () => {
  const f = fixture()
  for (const request of [{ operation: 'close', session_id }, { operation: 'call', session_id, command: { operation: 'interrupt' } }]) {
    await expect(openManagedCodexSession(f.rpc, request as never, f.verify)).rejects.toHaveProperty('code', 'INVALID_PARAMS')
  }
  expect(f.verify).not.toHaveBeenCalled()
  expect(f.rpc).not.toHaveBeenCalled()
})

it('closes the captured original session if authority changes during open', async () => {
  const f = fixture()
  f.verify.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new RuntimeRpcError('FORBIDDEN', 'revoked'))
  await expect(openManagedCodexSession(f.rpc, f.input, f.verify)).rejects.toHaveProperty('code', 'FORBIDDEN')
  expect(f.rpc.mock.calls.slice(1)).toEqual([[{ operation: 'close', session_id }]])
})

it('requires a valid original open receipt and never guesses a cleanup handle', async () => {
  for (const result of [{ session_id, thread_id, extra: true }, { session_id, thread_id: 'wrong' }]) {
    const f = fixture(); f.rpc.mockResolvedValueOnce(result as never)
    await expect(openManagedCodexSession(f.rpc, f.input, f.verify)).rejects.toHaveProperty('code', 'OUTCOME_UNKNOWN')
    expect(f.rpc).toHaveBeenCalledTimes(1)
  }
})

it('keeps a lost open receipt unknown without resending or leaking the transport error', async () => {
  const f = fixture(); f.rpc.mockRejectedValueOnce(new Error(f.input.provider_key))
  const error = await openManagedCodexSession(f.rpc, f.input, f.verify).catch(value => value)
  expect(error.code).toBe('OUTCOME_UNKNOWN')
  expect(error.message).not.toContain(f.input.provider_key)
  expect(f.rpc).toHaveBeenCalledTimes(1)
})

it('rejects invalid command text locally and leaves the original session usable', async () => {
  const f = fixture(), session = await openManagedCodexSession(f.rpc, f.input, f.verify)
  for (const text of ['', 'bad\0text', '中'.repeat(4001)]) await expect(session.submit(text)).rejects.toHaveProperty('code', 'INVALID_PARAMS')
  expect(f.rpc).toHaveBeenCalledTimes(1)
  expect(await session.observe()).toEqual(observation)
  await session.close()
})

it('serializes the original session before asynchronous checks and never queues another input', async () => {
  const f = fixture(), session = await openManagedCodexSession(f.rpc, f.input, f.verify)
  let finish!: () => void
  f.verify.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve }))
  const pending = session.submit('only once')
  await expect(session.submit('not queued')).rejects.toHaveProperty('code', 'CAPACITY_WAIT')
  expect(f.rpc).toHaveBeenCalledTimes(1)
  finish(); await pending
  await session.close()
  expect(f.rpc.mock.calls.filter(([request]) => request.operation === 'call')).toHaveLength(1)
})

it('preserves known capacity refusal without retiring or repeating a command', async () => {
  const f = fixture(), session = await openManagedCodexSession(f.rpc, f.input, f.verify)
  f.rpc.mockRejectedValueOnce(new RuntimeRpcError('CAPACITY_WAIT', 'private detail'))
  await expect(session.submit('one attempt')).rejects.toHaveProperty('code', 'CAPACITY_WAIT')
  expect(f.rpc).toHaveBeenCalledTimes(2)
  expect(await session.observe()).toEqual(observation)
  await session.close()
})

it('preserves a closed NOT_READY receipt and accepts later monotonically newer observations', async () => {
  const f = fixture(), session = await openManagedCodexSession(f.rpc, f.input, f.verify)
  f.rpc.mockResolvedValueOnce({ reply: { id: 2, ok: false, error: 'NOT_READY' } })
  await expect(session.submit('one attempt')).rejects.toHaveProperty('code', 'NOT_READY')
  f.rpc.mockResolvedValueOnce({ reply: { id: 8, ok: true, result: { observation } } })
  expect(await session.observe()).toEqual(observation)
  await session.close()
})

it.each(['lost', 'wrong operation', 'repeated frame', 'extra envelope'])('closes only the original session on %s', async scenario => {
  const f = fixture(), session = await openManagedCodexSession(f.rpc, f.input, f.verify)
  if (scenario === 'lost') f.rpc.mockRejectedValueOnce(new Error(f.input.provider_key))
  else if (scenario === 'wrong operation') f.rpc.mockResolvedValueOnce({ reply: { id: 2, ok: true, result: { accepted: true } } })
  else if (scenario === 'repeated frame') f.rpc.mockResolvedValueOnce({ reply: { id: 1, ok: true, result: { turn_id } } })
  else f.rpc.mockResolvedValueOnce({ reply: { id: 2, ok: true, result: { turn_id } }, session_id: thread_id } as never)
  const error = await session.submit('one attempt').catch(value => value)
  expect(error.code).toBe('OUTCOME_UNKNOWN')
  expect(error.message).not.toContain(f.input.provider_key)
  await session.close()
  await expect(session.submit('never sent')).rejects.toHaveProperty('code', 'NOT_READY')
  expect(f.rpc.mock.calls.slice(1).map(([request]) => request)).toEqual([
    { operation: 'call', session_id, command: { operation: 'submit', text: 'one attempt' } }, { operation: 'close', session_id },
  ])
})

it('checks current authority before input and stops without sending a revoked command', async () => {
  const f = fixture(), session = await openManagedCodexSession(f.rpc, f.input, f.verify)
  f.verify.mockRejectedValueOnce(new RuntimeRpcError('FORBIDDEN', 'revoked'))
  await expect(session.submit('never sent')).rejects.toHaveProperty('code', 'FORBIDDEN')
  expect(f.rpc.mock.calls.slice(1)).toEqual([[{ operation: 'close', session_id }]])
})

it('keeps the dispatched result unknown when authority changes during its receipt', async () => {
  const f = fixture(), session = await openManagedCodexSession(f.rpc, f.input, f.verify)
  f.verify.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new RuntimeRpcError('FORBIDDEN', 'revoked'))
  await expect(session.submit('one attempt')).rejects.toHaveProperty('code', 'OUTCOME_UNKNOWN')
  await session.close()
  expect(f.rpc.mock.calls.filter(([request]) => request.operation === 'call')).toHaveLength(1)
})

it('does not report closed until the one original Core stop receipt is complete', async () => {
  const f = fixture(), session = await openManagedCodexSession(f.rpc, f.input, f.verify)
  let finish!: (value: AgentManagedCodexSessionResult) => void
  f.rpc.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  const closing = session.close()
  expect(session.close()).toBe(closing)
  await expect(session.observe()).rejects.toHaveProperty('code', 'NOT_READY')
  finish({ stopped: true }); await closing
  expect(f.rpc.mock.calls.slice(1)).toEqual([[{ operation: 'close', session_id }]])
})

it('retains unknown close failures without manufacturing an exit proof or automatically retrying', async () => {
  const f = fixture(), session = await openManagedCodexSession(f.rpc, f.input, f.verify)
  f.rpc.mockResolvedValueOnce({ stopped: true, extra: 'not a closed receipt' } as never)
  await expect(session.close()).rejects.toHaveProperty('code', 'OUTCOME_UNKNOWN')
  await expect(session.close()).rejects.toHaveProperty('code', 'OUTCOME_UNKNOWN')
  expect(f.rpc.mock.calls.slice(1)).toEqual([[{ operation: 'close', session_id }]])
})

it('discards late input receipts after original cleanup and never opens a replacement session', async () => {
  const f = fixture(), session = await openManagedCodexSession(f.rpc, f.input, f.verify)
  let finish!: (value: AgentManagedCodexSessionResult) => void
  let markStarted!: () => void
  const started = new Promise<void>(resolve => { markStarted = resolve })
  f.rpc.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; markStarted() }))
  const pending = session.submit('one attempt').catch(value => value)
  await started
  await session.close()
  finish({ reply: { id: 2, ok: true, result: { turn_id } } })
  expect(await pending).toHaveProperty('code', 'OUTCOME_UNKNOWN')
  expect(f.rpc).toHaveBeenCalledTimes(3)
})
