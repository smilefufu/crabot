import { PassThrough, Writable } from 'node:stream'
import { afterEach, expect, it, vi } from 'vitest'
import { encodeExecutionFrame } from 'crabot-shared/dist/execution-frames.js'
import { parseManagedCodexRequest, type ManagedCodexObservation, type ManagedCodexRequest } from 'crabot-shared/dist/managed-codex-session.js'
import { ExecutionAgentManagedCodexBroker } from './execution-agent-managed-codex-broker.js'
import { ExecutionDomainChannel } from './execution-domain-channel.js'

const id = '11111111-1111-4111-8111-111111111111'
const nextId = '33333333-3333-4333-8333-333333333333'
const worker = 'w-22222222-2222-4222-8222-222222222222'
const original = { worker_id: worker, incarnation_id: id }
const drains: Array<() => Promise<void>> = []

async function fixture() {
  const stdout = new PassThrough(), stderr = new PassThrough()
  let observation: ManagedCodexObservation = { turn: { id, status: 'running' }, approval: { id, command: 'printf approved > result.txt' }, output: '' }
  let dropAnswer = false
  const actions = vi.fn((request: ManagedCodexRequest) => {
    if (request.operation === 'open') return { thread_id: id }
    if (request.operation === 'observe') return { observation }
    if (request.operation === 'retire') return { retired: true }
    if (request.operation === 'submit') return { turn_id: id }
    return { accepted: true }
  })
  const channel = { stdout, stderr, setOutputReadEnabled: vi.fn(),
    stdin: new Writable({ write(frame: Buffer, _, done) {
      const request = parseManagedCodexRequest(frame.subarray(4))
      const result = actions(request)
      if (dropAnswer && request.operation === 'answer') stdout.end()
      else stdout.write(encodeExecutionFrame({ id: request.id, ok: true, result }))
      done()
    } }),
    close: vi.fn(async () => { stdout.end(); stderr.end() }),
  }
  vi.spyOn(ExecutionDomainChannel, 'open').mockResolvedValue(channel as unknown as ExecutionDomainChannel)
  const broker = new ExecutionAgentManagedCodexBroker(async () => ({ close() {} }) as never,
    { instance_id: 'a'.repeat(64), runtime_id: 'b'.repeat(64) }, true)
  const agent = {}, current = vi.fn(() => {}), allowed = vi.fn(() => {})
  const started = await broker.call(agent, { operation: 'open', incarnation_id: id,
    task_workspace: { layout: 'default_task', worker_id: worker, device: '4', inode: '12' },
    worker_runtime: { device: '4', inode: '13' }, provider_hostname: 'api.example.com', provider_key: 'fixture' }, current, allowed)
  if (!('session_id' in started)) throw new Error('Expected original session')
  const human = { admin: {}, human_session: 'c'.repeat(64), verify: vi.fn(async () => {}) }
  drains.push(() => broker.drain())
  return { broker, agent, current, allowed, human, actions, channel, session: started.session_id,
    answers: () => actions.mock.calls.filter(([request]) => request.operation === 'answer'),
    change: () => { observation = { ...observation, approval: { id: nextId, command: 'printf changed' } } },
    changeTurn: () => { observation = { ...observation, turn: { id: nextId, status: 'running' } } },
    clearApproval: () => { observation = { ...observation, approval: null } },
    loseAnswer: () => { dropAnswer = true },
  }
}

async function observe(f: Awaited<ReturnType<typeof fixture>>) {
  const result = await f.broker.callHuman(f.human, { operation: 'observe', ...original })
  if (!('approval' in result) || !result.approval) throw new Error('Expected real pending approval')
  return result.approval
}

afterEach(async () => { await Promise.allSettled(drains.splice(0).map(drain => drain())); vi.useRealTimers(); vi.restoreAllMocks() })

it('binds one actual Work approval to the original human and never lets Agent accept it', async () => {
  const f = await fixture(), approval = await observe(f)
  expect(approval).toMatchObject({ ...original, command: 'printf approved > result.txt' })
  expect(approval.decision_id).not.toBe(id)
  expect(f.human.verify).toHaveBeenCalledWith({ ...original, session_id: f.session, thread_id: id })
  const input = { operation: 'answer', decision_id: approval.decision_id, decision: 'accept' }
  await expect(f.broker.call(f.agent, { operation: 'call', session_id: f.session,
    command: { operation: 'answer', approval_id: id, decision: 'accept' } }, f.current, f.allowed))
    .rejects.toHaveProperty('code', 'FORBIDDEN')
  await expect(f.broker.callHuman({ ...f.human, admin: {} }, input)).rejects.toHaveProperty('code', 'FORBIDDEN')
  await expect(f.broker.callHuman({ ...f.human, human_session: 'd'.repeat(64) }, input)).rejects.toHaveProperty('code', 'FORBIDDEN')
  expect(f.answers()).toHaveLength(0)
  await expect(f.broker.callHuman(f.human, input)).resolves.toEqual({ accepted: true })
  await expect(f.broker.callHuman(f.human, input)).rejects.toHaveProperty('code', 'FORBIDDEN')
  await expect(observe(f)).rejects.toHaveProperty('code', 'FORBIDDEN')
  expect(f.answers()).toHaveLength(1)
})

it.each(['change', 'changeTurn'] as const)('rechecks the actual original action before dispatch: %s', async change => {
  const f = await fixture(), approval = await observe(f)
  f[change]()
  await expect(f.broker.callHuman(f.human, { operation: 'answer', decision_id: approval.decision_id, decision: 'accept' }))
    .rejects.toHaveProperty('code', 'FORBIDDEN')
  expect(f.answers()).toHaveLength(0)
})

it('does not extend the original decision deadline when polled', async () => {
  const f = await fixture(), clock = vi.spyOn(Date, 'now').mockReturnValue(1_000_000)
  const first = await observe(f)
  clock.mockReturnValue(1_050_000)
  expect(await observe(f)).toEqual(first)
  clock.mockReturnValue(first.expires_at)
  await expect(f.broker.callHuman(f.human, { operation: 'answer', decision_id: first.decision_id, decision: 'accept' }))
    .rejects.toHaveProperty('code', 'FORBIDDEN')
  expect(f.answers()).toHaveLength(0)
})

it('rechecks current task authority and original Agent after reading Work', async () => {
  const f = await fixture(), approval = await observe(f)
  f.human.verify.mockResolvedValueOnce(undefined).mockRejectedValueOnce(Object.assign(new Error('revoked task'), { code: 'FORBIDDEN' }))
  const input = { operation: 'answer', decision_id: approval.decision_id, decision: 'accept' }
  await expect(f.broker.callHuman(f.human, input)).rejects.toHaveProperty('code', 'FORBIDDEN')
  await expect(f.broker.callHuman(f.human, input)).rejects.toHaveProperty('code', 'FORBIDDEN')
  expect(f.answers()).toHaveLength(0)
})

it('consumes the decision before dispatch and closes the original domain on a lost receipt', async () => {
  const f = await fixture(), approval = await observe(f)
  f.loseAnswer()
  const input = { operation: 'answer', decision_id: approval.decision_id, decision: 'accept' }
  await expect(f.broker.callHuman(f.human, input)).rejects.toHaveProperty('code', 'OUTCOME_UNKNOWN')
  await vi.waitFor(() => expect(f.channel.close).toHaveBeenCalledOnce())
  await expect(f.broker.callHuman(f.human, input)).rejects.toHaveProperty('code', 'FORBIDDEN')
  expect(f.answers()).toHaveLength(1)
})

it('does not manufacture approval from an absent Work action or a different Worker incarnation', async () => {
  const f = await fixture()
  await expect(f.broker.callHuman(f.human, { operation: 'observe', ...original, incarnation_id: nextId }))
    .rejects.toHaveProperty('code', 'FORBIDDEN')
  expect(f.actions.mock.calls.map(([request]) => request.operation)).toEqual(['open'])
  f.clearApproval()
  await expect(f.broker.callHuman(f.human, { operation: 'observe', ...original })).resolves.toEqual({ approval: null })
  expect(f.answers()).toHaveLength(0)
})

it('invalidates the old decision when a different current human fetches the original action', async () => {
  const f = await fixture(), old = await observe(f)
  const fresh = await f.broker.callHuman({ ...f.human, human_session: 'd'.repeat(64) }, { operation: 'observe', ...original })
  if (!('approval' in fresh) || !fresh.approval) throw new Error('Expected fresh current human decision')
  expect(fresh.approval.decision_id).not.toBe(old.decision_id)
  await expect(f.broker.callHuman(f.human, { operation: 'answer', decision_id: old.decision_id, decision: 'accept' }))
    .rejects.toHaveProperty('code', 'FORBIDDEN')
  expect(f.answers()).toHaveLength(0)
})

it('holds the same session against concurrent human answers and Agent commands during verification', async () => {
  const f = await fixture(), approval = await observe(f)
  let release!: () => void, entered!: () => void
  const pending = new Promise<void>(resolve => { release = resolve })
  const verifying = new Promise<void>(resolve => { entered = resolve })
  f.human.verify.mockImplementationOnce(async () => { entered(); await pending })
  const input = { operation: 'answer', decision_id: approval.decision_id, decision: 'accept' }
  const first = f.broker.callHuman(f.human, input)
  await verifying
  try {
    await expect(f.broker.callHuman(f.human, input)).rejects.toHaveProperty('code', 'CAPACITY_WAIT')
    await expect(f.broker.call(f.agent, { operation: 'call', session_id: f.session, command: { operation: 'observe' } },
      f.current, f.allowed)).rejects.toHaveProperty('code', 'CAPACITY_WAIT')
    expect(f.answers()).toHaveLength(0)
  } finally { release() }
  await expect(first).resolves.toEqual({ accepted: true })
  expect(f.answers()).toHaveLength(1)
})

it('rejects a decision that expires during the awaited task check', async () => {
  const f = await fixture(), clock = vi.spyOn(Date, 'now').mockReturnValue(1_000_000)
  const approval = await observe(f)
  f.human.verify.mockImplementationOnce(async () => { clock.mockReturnValue(approval.expires_at) })
  await expect(f.broker.callHuman(f.human, { operation: 'answer', decision_id: approval.decision_id, decision: 'accept' }))
    .rejects.toHaveProperty('code', 'FORBIDDEN')
  expect(f.answers()).toHaveLength(0)
})

it('rejects a changed Agent while awaiting the original human and task verification', async () => {
  const f = await fixture(), approval = await observe(f)
  f.human.verify.mockImplementationOnce(async () => {
    f.current.mockImplementation(() => { throw Object.assign(new Error('old Agent'), { code: 'FORBIDDEN' }) })
  })
  await expect(f.broker.callHuman(f.human, { operation: 'answer', decision_id: approval.decision_id, decision: 'accept' }))
    .rejects.toHaveProperty('code', 'FORBIDDEN')
  expect(f.answers()).toHaveLength(0)
})

it('reports unknown after dispatched approval when the current human can no longer be verified', async () => {
  const f = await fixture(), approval = await observe(f)
  f.human.verify.mockResolvedValueOnce(undefined).mockResolvedValueOnce(undefined)
    .mockRejectedValueOnce(Object.assign(new Error('logged out after dispatch'), { code: 'FORBIDDEN' }))
  await expect(f.broker.callHuman(f.human, { operation: 'answer', decision_id: approval.decision_id, decision: 'accept' }))
    .rejects.toHaveProperty('code', 'OUTCOME_UNKNOWN')
  await vi.waitFor(() => expect(f.channel.close).toHaveBeenCalledOnce())
  expect(f.answers()).toHaveLength(1)
})

it('sends decline to the same real action exactly once and keeps the private decision out of Agent observations', async () => {
  const f = await fixture(), approval = await observe(f)
  const read = await f.broker.call(f.agent, { operation: 'call', session_id: f.session, command: { operation: 'observe' } }, f.current, f.allowed)
  expect(JSON.stringify(read)).not.toContain(approval.decision_id)
  await expect(f.broker.callHuman(f.human, { operation: 'answer', decision_id: approval.decision_id, decision: 'decline' }))
    .resolves.toEqual({ accepted: true })
  expect(f.answers().map(([request]) => request)).toEqual([
    expect.objectContaining({ operation: 'answer', approval_id: id, decision: 'decline' }),
  ])
})

it('ends a stalled human/task check at the original deadline and never dispatches its late completion', async () => {
  const f = await fixture(), approval = await observe(f)
  vi.useFakeTimers()
  let finish!: () => void
  f.human.verify.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve }))
  const answer = f.broker.callHuman(f.human, { operation: 'answer', decision_id: approval.decision_id, decision: 'accept' })
  const rejected = expect(answer).rejects.toHaveProperty('code', 'FORBIDDEN')
  await vi.advanceTimersByTimeAsync(60_000)
  await rejected
  finish()
  await Promise.resolve()
  expect(f.answers()).toHaveLength(0)
})
