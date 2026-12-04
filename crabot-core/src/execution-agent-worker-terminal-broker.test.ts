import fs from 'node:fs'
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

function fixture() {
  const installed = '/opt/fixed-release/worker-executors/bin/codex'
  const unrelated = new Error('missing')
  const lstat = fs.lstatSync, realpath = fs.realpathSync
  vi.spyOn(fs, 'lstatSync').mockImplementation(((file: string, ...rest: unknown[]) => file === installed
    ? { isFile: () => true, uid: 0, mode: 0o100755 } : Reflect.apply(lstat, fs, [file, ...rest])) as typeof fs.lstatSync)
  vi.spyOn(fs, 'realpathSync').mockImplementation(((file: string, ...rest: unknown[]) => file === installed
    ? file : Reflect.apply(realpath, fs, [file, ...rest])) as typeof fs.realpathSync)
  const channel = {
    request: vi.fn(async () => ({ id: 2, ok: true, result: { accepted: true } } as const)),
    close: vi.fn(async () => {}),
  }
  const connect = vi.fn(async (): Promise<never> => { throw unrelated })
  const opened = vi.spyOn(terminal, 'openExecutionWorkerTerminal').mockResolvedValue(channel as unknown as terminal.ExecutionWorkerTerminal)
  const broker = new ExecutionAgentWorkerTerminalBroker(connect, owner, '/opt/fixed-release')
  const agent = {}, neighbor = {}, current = vi.fn(() => {}), allowed = vi.fn(() => {})
  return { broker, channel, opened, agent, neighbor, current, allowed }
}

afterEach(() => vi.restoreAllMocks())

describe('an original Agent child and its worker terminal', () => {
  it('uses fixed CLI material and original directory bindings, and rejects anyone else holding the ID', async () => {
    const f = fixture()
    const launch = await f.broker.call(f.agent, request, f.current, f.allowed)
    if (!('terminal_id' in launch)) throw new Error('Expected terminal ID')
    expect(f.opened.mock.calls[0].slice(1, 4)).toEqual([owner, {
      incarnation_id: request.incarnation_id, task_workspace: request.task_workspace, worker_runtime: request.worker_runtime,
    }, { version: 1, argv: ['/opt/crabot-runtime/worker-executors/bin/codex', 'example'], cwd: '/workspace', env: {} }])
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
