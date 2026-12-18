import { createHash } from 'node:crypto'
import { PassThrough } from 'node:stream'
import { afterEach, expect, it, vi } from 'vitest'
import { ExecutionAgentBuiltinShellBroker } from './execution-agent-builtin-shell-broker.js'
import { ExecutionDomainChannel } from './execution-domain-channel.js'

const domainId = '4eea7301-1f5f-4429-8d5d-985248847016'
const attempt = 'c1e3cd4a-a49c-4e62-813d-485945ec8de7'
const task = { layout: 'default_task', worker_id: 'w-fb734490-5915-47d2-9e35-42a633ea91b2', device: '17', inode: '100' }
const source = "printf '%s\\n' '工作区'; exit 7"
const prepare = { operation: 'prepare', attempt_id: attempt, task_workspace: task,
  stdin_bytes: Buffer.byteLength(source), source_sha256: createHash('sha256').update(source).digest('hex') }
const start = { operation: 'start', attempt_id: attempt, source }
const owner = { instance_id: 'a'.repeat(64), runtime_id: 'b'.repeat(64) }

function fixture() {
  const child = {}, current = vi.fn(), allowed = vi.fn()
  const rpc = { call: vi.fn(), close: vi.fn() }
  const channel = { stdout: new PassThrough(), stderr: new PassThrough(), stdin: new PassThrough(),
    assertCurrent: vi.fn(async () => {}), revokeInput: vi.fn(), close: vi.fn(async () => {}), domainId, exitCode: null as number | null }
  const open = vi.spyOn(ExecutionDomainChannel, 'open').mockResolvedValue(channel as unknown as ExecutionDomainChannel)
  const broker = new ExecutionAgentBuiltinShellBroker(async () => rpc as never, owner)
  return { channel, open, current, allowed, rpc, broker, child, call: (request: unknown) => broker.call(child, request, current, allowed) }
}

afterEach(() => { vi.restoreAllMocks() })

it('dispatches the original bound work once and keeps both real exit and original cleanup separate', async () => {
  const f = fixture()
  expect(await f.call(prepare)).toEqual({ prepared: true, domain: { domain_id: domainId, execution_id: 'builtin-shell-' + attempt } })
  const [, , creation, launch] = f.open.mock.calls[0]
  expect(creation).toEqual({ execution_id: 'builtin-shell-' + attempt, workspace_id: 'default', task_workspace: task, profile_id: 'builtin-shell-v1' })
  expect(launch).toMatchObject({ version: 2, cwd: '/workspace', env: {}, stdin_bytes: prepare.stdin_bytes })
  expect(launch.argv.join(' ')).not.toContain(source)
  expect(await f.call(start)).toEqual({ started: true })
  expect(f.channel.stdin.read()).toEqual(Buffer.from(source))
  await expect(f.call(start)).rejects.toHaveProperty('code', 'NOT_READY')
  f.channel.exitCode = 7
  f.channel.stdout.end(Buffer.from('工作区'))
  f.channel.stderr.end(Buffer.from('诊断'))
  const first = await f.call({ operation: 'read', attempt_id: attempt, offset: 0 })
  expect(first).toEqual({ output: { chunks: [
    { stream: 'stdout', data_base64: Buffer.from('工作区').toString('base64') },
    { stream: 'stderr', data_base64: Buffer.from('诊断').toString('base64') },
  ], next_offset: 15, outcome: 'running', exit_code: 7, cleanup: 'pending' } })
  await vi.waitFor(async () => expect(await f.call({ operation: 'read', attempt_id: attempt, offset: 15 }))
    .toMatchObject({ output: { outcome: 'exited', exit_code: 7 } }))
  expect(await f.call({ operation: 'cancel', attempt_id: attempt })).toEqual({ stopped: true })
  expect(f.channel.close).toHaveBeenCalledOnce()
  expect(f.open).toHaveBeenCalledOnce()
})

it('rejects changed bytes or another Agent before the original command is written', async () => {
  const f = fixture()
  await f.call(prepare)
  await expect(f.broker.call({}, start, f.current, f.allowed)).rejects.toHaveProperty('code', 'FORBIDDEN')
  await expect(f.call({ ...start, source: source.replace('7', '8') })).rejects.toHaveProperty('code', 'INVALID_PARAMS')
  expect(f.channel.stdin.read()).toBeNull()
  await f.broker.drain()
  expect(f.channel.close).toHaveBeenCalledOnce()
})

it('withdraws the source while pre-dispatch verification is pending', async () => {
  const f = fixture()
  await f.call(prepare)
  let checked!: () => void
  f.channel.assertCurrent.mockImplementationOnce(() => new Promise<void>(resolve => { checked = resolve }))
  const pending = f.call(start)
  const guarded = expect(pending).rejects.toHaveProperty('code', 'OUTCOME_UNKNOWN')
  await vi.waitFor(() => expect(checked).toBeTypeOf('function'))
  f.broker.revokeOwner(f.child)
  checked()
  await guarded
  await f.broker.drain()
  expect(f.channel.stdin.read()).toBeNull()
})

it('does not claim cleanup until Root confirms the exact original execution', async () => {
  const f = fixture()
  await f.call(prepare)
  f.channel.close.mockRejectedValue(new Error('unobserved work slot'))
  expect(await f.call({ operation: 'cancel', attempt_id: attempt })).toEqual({ stopped: false })
  const domain = { domain_id: domainId, execution_id: 'builtin-shell-' + attempt }
  f.rpc.call.mockResolvedValueOnce({ ...domain, state: 'stopping', stop_requested: true })
  expect(await f.call({ operation: 'reconcile', domain })).toEqual({ stopped: false })
  expect(f.rpc.call).toHaveBeenCalledTimes(1)
  f.rpc.call.mockResolvedValue({ ...domain, state: 'stopped', stop_requested: true })
  expect(await f.call({ operation: 'reconcile', domain })).toEqual({ stopped: true })
  expect(f.rpc.call).toHaveBeenLastCalledWith({ method: 'stop_domain', domain_id: domainId })
})

it('applies the original Agent, work and source checks to a native shell and only accepts its confirmed stop', async () => {
  const f = fixture()
  const backend = { open: vi.fn(async () => f.channel), confirmStopped: vi.fn(async () => false) }
  const broker = new ExecutionAgentBuiltinShellBroker(backend, owner)
  const call = (request: unknown) => broker.call(f.child, request, f.current, f.allowed)
  const domain = { domain_id: domainId, execution_id: 'builtin-shell-' + attempt }
  f.allowed.mockImplementationOnce(() => { throw new Error('Work is suspended') })
  await expect(call(prepare)).rejects.toThrow()
  expect(backend.open).not.toHaveBeenCalled()
  expect(await call(prepare)).toEqual({ prepared: true, domain })
  expect(backend.open).toHaveBeenCalledWith(prepare, domain.execution_id, f.current, f.allowed, expect.any(AbortSignal))
  await expect(broker.call({}, start, f.current, f.allowed)).rejects.toHaveProperty('code', 'FORBIDDEN')
  expect(f.channel.stdin.read()).toBeNull()
  expect(await call(start)).toEqual({ started: true })
  expect(f.channel.stdin.read()).toEqual(Buffer.from(source))
  await expect(call(start)).rejects.toHaveProperty('code', 'NOT_READY')
  expect(await call({ operation: 'reconcile', domain })).toEqual({ stopped: false })
  backend.confirmStopped.mockResolvedValueOnce(true)
  expect(await call({ operation: 'reconcile', domain })).toEqual({ stopped: true })
  expect(backend.confirmStopped).toHaveBeenCalledWith(domain, f.current)
  await expect(call({ operation: 'read', attempt_id: attempt, offset: 0 })).rejects.toHaveProperty('code', 'FORBIDDEN')
  expect(f.open).not.toHaveBeenCalled()
  expect(f.rpc.call).not.toHaveBeenCalled()
})
