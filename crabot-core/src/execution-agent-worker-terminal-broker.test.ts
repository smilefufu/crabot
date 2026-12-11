import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentWorkerTerminalRequest } from 'crabot-shared/dist/agent-worker-terminal.js'
import { ExecutionAgentWorkerTerminalBroker } from './execution-agent-worker-terminal-broker.js'
import { ExecutionControlError } from './execution-control-protocol.js'
import * as terminal from './execution-worker-terminal.js'

const owner = { instance_id: 'a'.repeat(64), runtime_id: 'b'.repeat(64) }
const request = {
  operation: 'open', incarnation_id: '11111111-1111-4111-8111-111111111111', executor: 'codex',
  task_workspace: { layout: 'default_task', worker_id: 'w-22222222-2222-4222-8222-222222222222', device: '1', inode: '12' },
  worker_runtime: { device: '1', inode: '13' }, args: ['example'], env: {},
} satisfies AgentWorkerTerminalRequest

function fixture(executors: Array<'codex' | 'claude-code'> = ['codex']) {
  const channel = {
    request: vi.fn(async () => ({ id: 2, ok: true, result: { accepted: true } } as const)),
    close: vi.fn(async () => {}),
  }
  const connect = vi.fn(async (): Promise<never> => { throw new Error('Unexpected connection') })
  const opened = vi.spyOn(terminal, 'openExecutionWorkerTerminal').mockResolvedValue(channel as unknown as terminal.ExecutionWorkerTerminal)
  const broker = new ExecutionAgentWorkerTerminalBroker(connect, owner, executors)
  const agent = {}, neighbor = {}, current = vi.fn(() => {}), allowed = vi.fn(() => {})
  return { broker, channel, opened, agent, neighbor, current, allowed }
}

afterEach(() => vi.restoreAllMocks())

for (const executor of ['codex', 'claude-code'] as const) it('an empty system executor set refuses ' + executor + ' before opening any domain', async () => {
  const f = fixture([])
  await expect(f.broker.call(f.agent, { ...request, executor }, f.current, f.allowed)).rejects.toHaveProperty('code', 'NOT_READY')
  expect(f.opened).not.toHaveBeenCalled();expect(f.channel.request).not.toHaveBeenCalled()
})

describe('an original Agent child and its worker terminal', () => {
  it('uses fixed CLI material and original directory bindings, and rejects anyone else holding the ID', async () => {
    const f = fixture()
    const launch = await f.broker.call(f.agent, request, f.current, f.allowed)
    if (!('terminal_id' in launch)) throw new Error('Expected terminal ID')
    expect(f.opened.mock.calls[0].slice(1, 4)).toEqual([owner, {
      incarnation_id: request.incarnation_id, task_workspace: request.task_workspace, worker_runtime: request.worker_runtime,
    }, { version: 1, argv: ['/opt/crabot-runtime/worker-executors/bin/codex', 'example'], cwd: '/workspace', env: {
      HOME: '/run/crabot-worker', PATH: '/opt/crabot-runtime/bin:/usr/local/bin:/usr/bin:/bin', CODEX_HOME: '/run/crabot-worker/.codex',
      CRABOT_ACTOR: 'agent', CRABOT_CLI_EVENTS_FILE: '/run/crabot-worker/.codex/events-cli.jsonl',
    } }])
    const command = { operation: 'command', terminal_id: launch.terminal_id, command: { operation: 'enter' } }
    await expect(f.broker.call(f.neighbor, command, f.current, f.allowed)).rejects.toHaveProperty('code', 'FORBIDDEN')
    expect(f.channel.request).not.toHaveBeenCalled()
    await expect(f.broker.call(f.agent, command, f.current, f.allowed)).resolves.toEqual({
      reply: { id: 2, ok: true, result: { accepted: true } },
    })
    f.broker.revokeOwner(f.neighbor)
    expect(f.channel.close).not.toHaveBeenCalled()
    await expect(f.broker.call(f.agent, { operation: 'close', terminal_id: launch.terminal_id }, f.current, f.allowed))
      .resolves.toEqual({ stopped: true })
    expect(f.channel.request).toHaveBeenLastCalledWith({ operation: 'stop' })
    expect(f.channel.close).toHaveBeenCalledOnce()
    await expect(f.broker.call(f.agent, command, f.current, f.allowed)).rejects.toHaveProperty('code', 'FORBIDDEN')
  })

  it('fails closed before starting when the selected official executor material is unavailable', async () => {
    const f = fixture()
    await expect(f.broker.call(f.agent, { ...request, executor: 'claude-code' }, f.current, f.allowed))
      .rejects.toHaveProperty('code', 'NOT_READY')
    await expect(f.broker.call(f.agent, { ...request, executable: '/bin/bash' }, f.current, f.allowed))
      .rejects.toHaveProperty('code', 'INVALID_PARAMS')
    expect(f.opened).not.toHaveBeenCalled()
    expect(f.channel.request).not.toHaveBeenCalled()
  })

  it('gives each CLI a private in-domain home and only the current translator variables', async () => {
    const f = fixture(['codex', 'claude-code'])
    const config = { ANTHROPIC_BASE_URL: 'https://models.example', ANTHROPIC_AUTH_TOKEN: 'fixture', ANTHROPIC_MODEL: 'test-model' }
    await f.broker.call(f.agent, { ...request, executor: 'claude-code', env: config }, f.current, f.allowed)
    expect(f.opened.mock.calls[0][3]).toEqual({
      version: 1, argv: ['/opt/crabot-runtime/worker-executors/bin/claude', 'example'], cwd: '/workspace',
      env: { ...config, HOME: '/run/crabot-worker', PATH: '/opt/crabot-runtime/bin:/usr/local/bin:/usr/bin:/bin',
        CLAUDE_CONFIG_DIR: '/run/crabot-worker/.claude', DISABLE_UPDATES: '1',
        CRABOT_CLI_EVENTS_FILE: '/run/crabot-worker/.claude/events-cli.jsonl', CRABOT_ACTOR: 'agent' },
    })
    const codex = fixture()
    await codex.broker.call(codex.agent, { ...request, env: { CRABOT_WORKER_ADMIN_PROVIDER_KEY: 'fixture' } }, codex.current, codex.allowed)
    expect(codex.opened.mock.lastCall?.[3].env.CRABOT_WORKER_ADMIN_PROVIDER_KEY).toBe('fixture')
  })

  it('routes the original authorized Claude hostname and rejects an unrelated address', async () => {
    const f = fixture(['claude-code'])
    const env = { ANTHROPIC_BASE_URL: 'https://api.example.com/v1', ANTHROPIC_AUTH_TOKEN: 'fixture', ANTHROPIC_MODEL: 'model' }
    const launch = { ...request, executor: 'claude-code', provider_hostname: 'api.example.com', env }
    await expect(f.broker.call(f.agent, { ...launch, provider_hostname: 'other.example.com' }, f.current, f.allowed))
      .rejects.toHaveProperty('code', 'INVALID_PARAMS')
    await expect(f.broker.call(f.agent, { ...launch, env: {} }, f.current, f.allowed)).rejects.toHaveProperty('code', 'INVALID_PARAMS')
    expect(f.opened).not.toHaveBeenCalled()
    await f.broker.call(f.agent, launch, f.current, f.allowed)
    expect(f.opened.mock.calls[0][2]).toMatchObject({ provider_hostname: 'api.example.com' })
  })

  it('rejects host environment and incomplete or unrelated credentials before acquiring a domain', async () => {
    const f = fixture(['codex', 'claude-code'])
    for (const env of [{ PATH: '/home/example/bin' }, { CODEX_HOME: '/home/example/.codex' },
      { CRABOT_CORE_AGENT_RUNTIME_BEARER: 'fixture' }, { CRABOT_ACTOR: 'admin' },
      { CRABOT_WORKER_ADMIN_PROVIDER_KEY: ' ' }, { CRABOT_TOKEN: 'fixture' }]) {
      await expect(f.broker.call(f.agent, { ...request, env }, f.current, f.allowed))
        .rejects.toHaveProperty('code', 'INVALID_PARAMS')
    }
    await expect(f.broker.call(f.agent, { ...request, executor: 'claude-code', env: { ANTHROPIC_AUTH_TOKEN: 'fixture' } },
      f.current, f.allowed)).rejects.toHaveProperty('code', 'INVALID_PARAMS')
    expect(f.opened).not.toHaveBeenCalled()
  })

  it('rejects a duplicate preparation and retires a late original domain if its Agent is revoked', async () => {
    const f = fixture()
    let publish!: (value: terminal.ExecutionWorkerTerminal) => void
    f.opened.mockReturnValueOnce(new Promise(resolve => { publish = resolve }))
    const pending = expect(f.broker.call(f.agent, request, f.current, f.allowed)).rejects.toHaveProperty('code', 'NOT_READY')
    await expect(f.broker.call(f.agent, request, f.current, f.allowed)).rejects.toHaveProperty('code', 'CAPACITY_WAIT')
    f.broker.revokeOwner(f.agent)
    expect(f.opened.mock.calls[0][5]?.aborted).toBe(true)
    publish(f.channel as unknown as terminal.ExecutionWorkerTerminal)
    await pending
    expect(f.channel.close).toHaveBeenCalledOnce()
    expect(f.channel.request).not.toHaveBeenCalled()
  })

  it('allows exact close during a work pause but does not report unverified release', async () => {
    const f = fixture()
    const launch = await f.broker.call(f.agent, request, f.current, f.allowed)
    if (!('terminal_id' in launch)) throw new Error('Expected terminal ID')
    f.allowed.mockImplementation(() => { throw new ExecutionControlError('NOT_READY') })
    f.channel.request.mockRejectedValueOnce(new ExecutionControlError('NOT_READY'))
    f.channel.close.mockRejectedValueOnce(new ExecutionControlError('OUTCOME_UNKNOWN'))
    await expect(f.broker.call(f.agent, { operation: 'close', terminal_id: launch.terminal_id }, f.current, f.allowed))
      .rejects.toHaveProperty('code', 'OUTCOME_UNKNOWN')
    expect(f.channel.close).toHaveBeenCalledOnce()
  })
})
