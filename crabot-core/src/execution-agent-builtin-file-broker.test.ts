import { createHash } from 'node:crypto'
import { PassThrough } from 'node:stream'
import { afterEach, expect, it, vi } from 'vitest'
import { ExecutionAgentBuiltinFileBroker } from './execution-agent-builtin-file-broker.js'
import { ExecutionDomainChannel } from './execution-domain-channel.js'

const attempt_id = 'c1e3cd4a-a49c-4e62-813d-485945ec8de7'
const task_workspace = { layout: 'default_task', worker_id: 'w-fb734490-5915-47d2-9e35-42a633ea91b2', device: '17', inode: '100' }
const input_json = '{"input":{"file_path":"/workspace/file.txt","content":"本人工作区"}}\n'
const prepare = { operation: 'prepare', attempt_id, task_workspace, stdin_bytes: Buffer.byteLength(input_json),
  input_sha256: createHash('sha256').update(input_json).digest('hex') }
const start = { operation: 'start', attempt_id, input_json }

function fixture() {
  const child = {}, current = vi.fn(), allowed = vi.fn()
  const rpc = { close: vi.fn() }
  const channel = { stdout: new PassThrough(), stderr: new PassThrough(), stdin: new PassThrough(),
    assertCurrent: vi.fn(async () => {}), revokeInput: vi.fn(), close: vi.fn(async () => {}), exitCode: null as number | null }
  const open = vi.spyOn(ExecutionDomainChannel, 'open').mockResolvedValue(channel as unknown as ExecutionDomainChannel)
  const broker = new ExecutionAgentBuiltinFileBroker(async () => rpc as never, { instance_id: 'a'.repeat(64), runtime_id: 'b'.repeat(64) })
  return { channel, open, current, allowed, broker, child, call: (request: unknown) => broker.call(child, request, current, allowed) }
}

afterEach(() => vi.restoreAllMocks())

it('runs the fixed helper on the original mount and returns only bounded stdout', async () => {
  const f = fixture()
  expect(await f.call(prepare)).toEqual({ prepared: true })
  expect(f.open.mock.calls[0][2]).toEqual({ execution_id: 'builtin-file-' + attempt_id, profile_id: 'builtin-file-v1',
    workspace_id: 'default', task_workspace })
  expect(f.open.mock.calls[0][3]).toEqual({ version: 2, cwd: '/workspace', env: {}, stdin_bytes: prepare.stdin_bytes,
    argv: ['/opt/crabot-runtime/bin/node', '/opt/crabot-runtime/crabot-agent/dist/engine/tools/local-host-helper.js', '--task-workspace'] })
  expect(await f.call(start)).toEqual({ started: true })
  expect(f.channel.stdin.read()).toEqual(Buffer.from(input_json))
  await expect(f.call(start)).rejects.toHaveProperty('code', 'NOT_READY')
  const reply = Buffer.from('文件已写入')
  f.channel.exitCode = 0
  f.channel.stdout.end(reply)
  f.channel.stderr.end(Buffer.from('进程诊断'))
  expect(await f.call({ operation: 'read', attempt_id, offset: 0 })).toMatchObject({
    output: { data_base64: reply.toString('base64'), next_offset: reply.length },
  })
  await vi.waitFor(async () => expect(await f.call({ operation: 'read', attempt_id, offset: reply.length }))
    .toMatchObject({ output: { outcome: 'exited', exit_code: 0, cleanup: 'complete' } }))
  expect(f.channel.close).toHaveBeenCalledOnce()
})

it('keeps changed bytes and a different Agent child out of the helper stdin', async () => {
  const f = fixture()
  await f.call(prepare)
  await expect(f.broker.call({}, start, f.current, f.allowed)).rejects.toHaveProperty('code', 'FORBIDDEN')
  await expect(f.call({ ...start, input_json: input_json.replace('file.txt', 'next.txt') })).rejects.toHaveProperty('code', 'INVALID_PARAMS')
  await f.broker.drain()
  expect(f.channel.stdin.read()).toBeNull()
  expect(f.channel.close).toHaveBeenCalledOnce()
})

it('withdraws a revoked child before writing and leaves uncertain cleanup visible', async () => {
  const f = fixture()
  let checked!: () => void
  f.channel.assertCurrent.mockImplementationOnce(() => new Promise<void>(resolve => { checked = resolve }))
  f.channel.close.mockRejectedValueOnce(new Error('unverified settlement'))
  await f.call(prepare)
  const dispatched = expect(f.call(start)).rejects.toHaveProperty('code', 'OUTCOME_UNKNOWN')
  await vi.waitFor(() => expect(checked).toBeTypeOf('function'))
  f.broker.revokeOwner(f.child)
  checked()
  await dispatched
  expect(await f.call({ operation: 'cancel', attempt_id })).toEqual({ stopped: false })
  expect(f.channel.stdin.read()).toBeNull()
})
