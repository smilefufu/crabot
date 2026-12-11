import { PassThrough, Writable } from 'node:stream'
import { afterEach, expect, it, vi } from 'vitest'
import type { AgentManagedCodexSessionRequest } from 'crabot-shared/dist/agent-managed-codex-session.js'
import { encodeExecutionFrame } from 'crabot-shared/dist/execution-frames.js'
import { parseManagedCodexRequest } from 'crabot-shared/dist/managed-codex-session.js'
import { ExecutionAgentManagedCodexBroker } from './execution-agent-managed-codex-broker.js'
import { ExecutionDomainChannel } from './execution-domain-channel.js'
import { ExecutionControlError } from './execution-control-protocol.js'

const owner = { instance_id: 'a'.repeat(64), runtime_id: 'b'.repeat(64) }
const id = '11111111-1111-4111-8111-111111111111'
const request = {
  operation: 'open', incarnation_id: id,
  task_workspace: { layout: 'default_task', worker_id: 'w-22222222-2222-4222-8222-222222222222', device: '4', inode: '12' },
  worker_runtime: { device: '4', inode: '13' }, provider_hostname: 'api.example.com', provider_key: 'fixture',
} satisfies AgentManagedCodexSessionRequest

function fixture(bundled = true) {
  const stdout = new PassThrough(), stderr = new PassThrough()
  const actions = vi.fn((kind: string) => {
    if (kind === 'open') return { thread_id: id }
    if (kind === 'observe') return { observation: { turn: null, approval: null, output: '' } }
    if (kind === 'retire') return { retired: true }
    return { accepted: true }
  })
  let wrongReply = false
  const channel = { stdout, stderr, setOutputReadEnabled: vi.fn(),
    stdin: new Writable({ write(frame: Buffer, _, callback) {
      const message = parseManagedCodexRequest(frame.subarray(4))
      const result = actions(message.operation)
      stdout.write(encodeExecutionFrame({ id: message.id + Number(wrongReply), ok: true, result }))
      callback()
    } }),
    close: vi.fn(async () => { stdout.end(); stderr.end() }),
  }
  const connection = { close: vi.fn() }
  const connect = vi.fn(async () => connection as never)
  const open = vi.spyOn(ExecutionDomainChannel, 'open').mockResolvedValue(channel as unknown as ExecutionDomainChannel)
  const broker = new ExecutionAgentManagedCodexBroker(connect, owner, bundled)
  return { connect, open, channel, broker, actions, current: vi.fn(() => {}), allowed: vi.fn(() => {}),
    agent: {}, spoof: {}, wrongReply: () => { wrongReply = true } }
}

afterEach(() => vi.restoreAllMocks())

it('a disabled system Codex entry never connects to Root or creates a session domain', async () => {
  const f = fixture(false)
  await expect(f.broker.call(f.agent, request, f.current, f.allowed)).rejects.toHaveProperty('code', 'NOT_READY')
  expect(f.connect).not.toHaveBeenCalled();expect(f.open).not.toHaveBeenCalled();expect(f.actions).not.toHaveBeenCalled()
})

it('uses the fixed guarded launch and only grants the original Agent a session', async () => {
  const f = fixture()
  const started = await f.broker.call(f.agent, request, f.current, f.allowed)
  if (!('session_id' in started)) throw new Error('Expected session')
  expect(started.thread_id).toBe(id)
  expect(f.open.mock.lastCall?.slice(1, 4)).toEqual([owner, {
    execution_id: 'worker-codex-' + request.task_workspace.worker_id + '-' + id,
    profile_id: 'worker-codex-v1', workspace_id: 'default',
    task_workspace: request.task_workspace, worker_runtime: request.worker_runtime,
    provider_hostname: request.provider_hostname,
  }, { version: 1, cwd: '/workspace',
    argv: ['/opt/crabot-runtime/bin/node', '/opt/crabot-runtime/crabot-agent/dist/workers/codex/managed-app-server-main.js'],
    env: { CRABOT_WORKER_ADMIN_PROVIDER_KEY: 'fixture' },
  }])
  const read = { operation: 'call', session_id: started.session_id, command: { operation: 'observe' } }
  await expect(f.broker.call(f.spoof, read, f.current, f.allowed)).rejects.toHaveProperty('code', 'FORBIDDEN')
  await expect(f.broker.call(f.agent, { ...read, command: { operation: 'answer', approval_id: id, decision: 'accept' } },
    f.current, f.allowed)).rejects.toHaveProperty('code', 'FORBIDDEN')
  expect(f.actions.mock.calls.map(([kind]) => kind)).toEqual(['open'])
  await expect(f.broker.call(f.agent, { ...request, incarnation_id: '33333333-3333-4333-8333-333333333333' },
    f.current, f.allowed)).rejects.toHaveProperty('code', 'CAPACITY_WAIT')
  expect(f.channel.setOutputReadEnabled.mock.lastCall).toEqual([false])
  await expect(f.broker.call(f.agent, read, f.current, f.allowed)).resolves.toEqual({
    reply: { id: 2, ok: true, result: { observation: { turn: null, approval: null, output: '' } } },
  })
  expect(f.channel.setOutputReadEnabled.mock.lastCall).toEqual([false])
  await expect(f.broker.call(f.agent, { operation: 'close', session_id: started.session_id }, f.current, f.allowed))
    .resolves.toEqual({ stopped: true })
  expect(f.actions).toHaveBeenLastCalledWith('retire')
  expect(f.channel.close).toHaveBeenCalledOnce()
})

it('does not reserve a domain without a bundled executor or closed launch request', async () => {
  const f = fixture(false)
  await expect(f.broker.call(f.agent, request, f.current, f.allowed)).rejects.toHaveProperty('code', 'NOT_READY')
  await expect(f.broker.call(f.agent, { ...request, argv: ['fixture'] }, f.current, f.allowed)).rejects.toHaveProperty('code', 'INVALID_PARAMS')
  expect(f.connect).not.toHaveBeenCalled()
})

it('retires the original domain after a mismatched receipt without resending', async () => {
  const f = fixture()
  const started = await f.broker.call(f.agent, request, f.current, f.allowed)
  if (!('session_id' in started)) throw new Error('Expected session')
  f.wrongReply()
  await expect(f.broker.call(f.agent, { operation: 'call', session_id: started.session_id, command: { operation: 'submit', text: '核验' } },
    f.current, f.allowed)).rejects.toHaveProperty('code', 'OUTCOME_UNKNOWN')
  await vi.waitFor(() => expect(f.channel.close).toHaveBeenCalledOnce())
  expect(f.actions.mock.calls.map(([kind]) => kind)).toEqual(['open', 'submit'])
})

it('never reports a released domain based on App Server retirement alone', async () => {
  const f = fixture()
  const started = await f.broker.call(f.agent, request, f.current, f.allowed)
  if (!('session_id' in started)) throw new Error('Expected session')
  f.channel.close.mockRejectedValue(new ExecutionControlError('OUTCOME_UNKNOWN'))
  await expect(f.broker.call(f.agent, { operation: 'close', session_id: started.session_id }, f.current, f.allowed))
    .rejects.toHaveProperty('code', 'OUTCOME_UNKNOWN')
  expect(f.actions.mock.calls.map(([kind]) => kind)).toEqual(['open', 'retire'])
})
