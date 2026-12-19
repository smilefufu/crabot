import { createHash, randomUUID } from 'node:crypto'
import { PassThrough } from 'node:stream'
import { afterEach, expect, it, vi } from 'vitest'
import { BUILTIN_FILE_DOMAIN_CALLS, WORKSPACE_GIT_OUTPUT_BYTES } from 'crabot-shared'
import { ExecutionAgentBuiltinFileBroker } from './execution-agent-builtin-file-broker.js'
import { ExecutionDomainChannel } from './execution-domain-channel.js'

const attempt_id = 'c1e3cd4a-a49c-4e62-813d-485945ec8de7'
const task_workspace = { layout: 'default_task', worker_id: 'w-fb734490-5915-47d2-9e35-42a633ea91b2', device: '17', inode: '100' }
const input_json = '{"input":{"file_path":"/workspace/file.txt","content":"本人工作区"}}\n'
const owner = { instance_id: 'a'.repeat(64), runtime_id: 'b'.repeat(64) }
const prepare = { operation: 'prepare', attempt_id, task_workspace, stdin_bytes: Buffer.byteLength(input_json),
  input_sha256: createHash('sha256').update(input_json).digest('hex') }
const start = { operation: 'start', attempt_id, input_json }
const incarnation_id = '40d6f507-9ed3-4d9d-9ba0-e36365ac2811'

function streamCall(attempt: string, workspace = task_workspace, incarnation = incarnation_id) {
  const body = JSON.stringify({ call_id: attempt, input: { file_path: '/workspace/report.txt' } }) + '\n'
  const answer = Buffer.from(JSON.stringify({ protocol_version: 1, call_id: attempt, ok: true, result: { output: '完成', isError: false } }) + '\n')
  return {
    prepare: { operation: 'prepare', attempt_id: attempt, task_workspace: workspace, incarnation_id: incarnation,
      stdin_bytes: Buffer.byteLength(body), input_sha256: createHash('sha256').update(body).digest('hex') },
    start: { operation: 'start', attempt_id: attempt, input_json: body },
    read: { operation: 'read', attempt_id: attempt, offset: 0 },
    answer,
  }
}

function fixture() {
  const child = {}, current = vi.fn(), allowed = vi.fn()
  const rpc = { call: vi.fn(), close: vi.fn() }
  const channel = { stdout: new PassThrough(), stderr: new PassThrough(), stdin: new PassThrough(),
    domainId: undefined as string | undefined,
    assertCurrent: vi.fn(async () => {}), revokeInput: vi.fn(), close: vi.fn(async () => {}), exitCode: null as number | null }
  const open = vi.spyOn(ExecutionDomainChannel, 'open').mockResolvedValue(channel as unknown as ExecutionDomainChannel)
  const broker = new ExecutionAgentBuiltinFileBroker(async () => rpc as never, owner)
  return { channel, open, current, allowed, rpc, broker, child, call: (request: unknown) => broker.call(child, request, current, allowed) }
}

afterEach(() => vi.restoreAllMocks())

function gitCall(line = '{}\n') {
  return {
    prepare: { ...prepare, inspection: 'workspace_git', stdin_bytes: Buffer.byteLength(line),
      input_sha256: createHash('sha256').update(line).digest('hex') },
    start: { ...start, input_json: line },
  }
}

it('opens only the single-use Git helper for the original workspace and separately confirms its exit', async () => {
  const f = fixture(), git = gitCall(JSON.stringify({ head: 'a'.repeat(40) }) + '\n')
  await expect(f.call({ ...git.prepare, incarnation_id })).rejects.toHaveProperty('code', 'INVALID_PARAMS')
  expect(f.open).not.toHaveBeenCalled()
  expect(await f.call(git.prepare)).toEqual({ prepared: true })
  expect(f.open.mock.calls[0][2]).toEqual({ execution_id: 'workspace-git-' + attempt_id, profile_id: 'workspace-git-v1',
    workspace_id: 'default', task_workspace })
  expect(f.open.mock.calls[0][3]).toEqual({ version: 2, cwd: '/workspace', env: {}, stdin_bytes: git.prepare.stdin_bytes,
    argv: ['/opt/crabot-runtime/bin/node', '/opt/crabot-runtime/crabot-agent/dist/workers/harness/workspace-git-helper.js'] })
  await expect(f.broker.call({}, git.start, f.current, f.allowed)).rejects.toHaveProperty('code', 'FORBIDDEN')
  expect(await f.call(git.start)).toEqual({ started: true })
  expect(f.channel.stdin.read()).toEqual(Buffer.from(git.start.input_json))
  await expect(f.call(git.start)).rejects.toHaveProperty('code', 'NOT_READY')
  const reply = Buffer.from('{"head":null}\n')
  f.channel.exitCode = 0
  f.channel.stdout.end(reply)
  f.channel.stderr.end()
  const read = { operation: 'read', attempt_id, offset: 0 }
  expect(await f.call(read)).toMatchObject({ output: { data_base64: reply.toString('base64') } })
  await vi.waitFor(async () => expect(await f.call({ ...read, offset: reply.length })).toMatchObject({
    output: { outcome: 'exited', exit_code: 0, cleanup: 'complete' },
  }))
  expect(f.channel.close).toHaveBeenCalledOnce()
})

it.each(['{"head":"HEAD"}\n', '{"path":"."}\n', input_json])('rejects non-canonical Git input even with matching digest %#', async line => {
  const f = fixture(), git = gitCall(line)
  await f.call(git.prepare)
  await expect(f.call(git.start)).rejects.toHaveProperty('code', 'INVALID_PARAMS')
  await vi.waitFor(() => expect(f.channel.close).toHaveBeenCalledOnce())
  expect(f.channel.stdin.read()).toBeNull()
})

it('limits the Git check itself to five seconds without claiming uncertain cleanup', async () => {
  vi.useFakeTimers()
  try {
    const f = fixture(), git = gitCall()
    f.channel.close.mockRejectedValueOnce(new Error('unconfirmed'))
    await f.call(git.prepare)
    await vi.advanceTimersByTimeAsync(1000)
    await f.call(git.start)
    await vi.advanceTimersByTimeAsync(4999)
    expect(f.channel.close).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(f.channel.close).toHaveBeenCalledOnce()
    expect(await f.call({ operation: 'read', attempt_id, offset: 0 })).toMatchObject({
      output: { outcome: 'outcome_unknown', cleanup: 'unknown', exit_code: null },
    })
  } finally { vi.useRealTimers() }
})

it('bounds Git stdout separately from ordinary file tools', async () => {
  const f = fixture(), git = gitCall()
  await f.call(git.prepare)
  await f.call(git.start)
  const chunk = Buffer.alloc(32768)
  for (let offset = 0; offset < WORKSPACE_GIT_OUTPUT_BYTES; offset += chunk.length) {
    f.channel.stdout.write(chunk)
    expect(await f.call({ operation: 'read', attempt_id, offset })).toMatchObject({
      output: { outcome: 'running', next_offset: offset + chunk.length },
    })
  }
  f.channel.stdout.write('x')
  expect(await f.call({ operation: 'read', attempt_id, offset: WORKSPACE_GIT_OUTPUT_BYTES })).toMatchObject({
    output: { outcome: 'outcome_unknown', next_offset: WORKSPACE_GIT_OUTPUT_BYTES, data_base64: '' },
  })
  await f.broker.drain()
  expect(f.channel.close).toHaveBeenCalledOnce()
})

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

it.each([false, true])('rechecks only the original stopped domain on a retained lease, current runtime %s', async sameRuntime => {
  vi.useFakeTimers()
  try {
    const f = fixture()
    const domain_id = '4eea7301-1f5f-4429-8d5d-985248847016'
    const original = { domain_id, execution_id: 'builtin-file-' + attempt_id, prior_runtime: false, stop_requested: true }
    f.channel.domainId = domain_id
    f.channel.close.mockRejectedValueOnce(new Error('original reclaim not yet confirmed'))
    f.rpc.call.mockResolvedValueOnce({ owner: sameRuntime ? owner : { ...owner, runtime_id: 'c'.repeat(64) },
      state: 'not_ready', reason_codes: ['BACKEND_UNAVAILABLE'] })
      .mockResolvedValueOnce({ ...original, state: 'unknown' })
      .mockResolvedValueOnce({ ...original, state: 'stopped' })
    await f.call(prepare)
    const aborting = f.call({ operation: 'cancel', attempt_id })
    await vi.advanceTimersByTimeAsync(1000)
    await expect(aborting).resolves.toEqual({ stopped: sameRuntime })
    expect(f.rpc.call.mock.calls.map(([request]) => request)).toEqual(sameRuntime ? [
      { method: 'get_status' }, { method: 'get_domain', domain_id }, { method: 'stop_domain', domain_id },
    ] : [{ method: 'get_status' }])
    expect(f.open).toHaveBeenCalledOnce()
    expect(f.channel.stdin.read()).toBeNull()
  } finally { vi.useRealTimers() }
})

it('reuses a completed file domain for the same execution, with distinct authorizations and results', async () => {
  const f = fixture()
  const one = streamCall(attempt_id)
  const two = streamCall('5957ae60-cc19-4820-8a5f-e66a12245f5b')
  expect(await f.call(one.prepare)).toEqual({ prepared: true })
  expect(f.open.mock.calls[0][3]).toMatchObject({ version: 1, argv: expect.arrayContaining(['--task-workspace-stream']) })
  expect(await f.call(one.start)).toEqual({ started: true })
  expect(f.channel.stdin.read()).toEqual(Buffer.from(one.start.input_json))
  f.channel.stdout.write(one.answer.subarray(0, 13))
  expect(await f.call(one.read)).toMatchObject({ output: { outcome: 'running', cleanup: 'pending', next_offset: 13 } })
  f.channel.stdout.write(one.answer.subarray(13))
  expect(await f.call({ ...one.read, offset: 13 })).toMatchObject({ output: {
    outcome: 'exited', exit_code: 0, cleanup: 'retained', next_offset: one.answer.length,
  } })
  await expect(f.call(one.prepare)).rejects.toHaveProperty('code', 'CAPACITY_WAIT')
  expect(await f.call(two.prepare)).toEqual({ prepared: true })
  expect(await f.call({ operation: 'cancel', attempt_id })).toEqual({ stopped: false })
  expect(await f.call(two.start)).toEqual({ started: true })
  expect(f.channel.stdin.read()).toEqual(Buffer.from(two.start.input_json))
  f.channel.stdout.write(two.answer)
  expect(await f.call(two.read)).toMatchObject({ output: {
    data_base64: two.answer.toString('base64'), outcome: 'exited', exit_code: 0, cleanup: 'retained',
  } })
  expect(f.open).toHaveBeenCalledOnce()
  expect(f.channel.assertCurrent).toHaveBeenCalledTimes(2)
  expect(f.channel.close).not.toHaveBeenCalled()
  await f.broker.drain()
  expect(f.channel.close).toHaveBeenCalledOnce()
})

it.each(['workspace', 'incarnation', 'agent'] as const)('never borrows an idle file domain across a changed %s', async changed => {
  const f = fixture()
  const nextChannel = { ...f.channel, stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), close: vi.fn(async () => {}) }
  const one = streamCall(attempt_id)
  const two = streamCall('5957ae60-cc19-4820-8a5f-e66a12245f5b',
    changed === 'workspace' ? { ...task_workspace, inode: '101' } : task_workspace,
    changed === 'incarnation' ? 'c118930c-4078-470c-bd31-cf05a6e189f6' : incarnation_id)
  await f.call(one.prepare)
  await f.call(one.start)
  f.channel.stdout.write(one.answer)
  expect(await f.call(one.read)).toMatchObject({ output: { cleanup: 'retained' } })
  f.open.mockResolvedValueOnce(nextChannel as unknown as ExecutionDomainChannel)
  await f.broker.call(changed === 'agent' ? {} : f.child, two.prepare, f.current, f.allowed)
  expect(f.open).toHaveBeenCalledTimes(2)
  expect(f.channel.close).not.toHaveBeenCalled()
  await f.broker.drain()
})

it('closes the idle domain at the time bound and keeps unexpected replies from being reused', async () => {
  vi.useFakeTimers()
  const clock = vi.spyOn(performance, 'now').mockImplementation(() => Date.now())
  try {
    const f = fixture()
    const one = streamCall(attempt_id)
    await f.call(one.prepare)
    await f.call(one.start)
    f.channel.stdout.write(one.answer)
    await f.call(one.read)
    await vi.advanceTimersByTimeAsync(5999)
    expect(f.channel.close).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(f.channel.close).toHaveBeenCalledOnce()
    const broken = fixture()
    await broken.call(one.prepare)
    await broken.call(one.start)
    broken.channel.stdout.write(one.answer.toString().replace(attempt_id, incarnation_id))
    expect(await broken.call(one.read)).toMatchObject({
      output: { outcome: 'outcome_unknown', data_base64: '', exit_code: null },
    })
    await broken.broker.drain()
    expect(broken.channel.close).toHaveBeenCalledOnce()
  } finally { clock.mockRestore();vi.useRealTimers() }
})

it('retires the domain after the last allowed operation and reports its actual cleanup', async () => {
  const f = fixture()
  for (let count = 1; count <= BUILTIN_FILE_DOMAIN_CALLS; count++) {
    const request = streamCall(randomUUID())
    await f.call(request.prepare)
    await f.call(request.start)
    f.channel.stdout.write(request.answer)
    const result = await f.call(request.read)
    const cleanup = count < BUILTIN_FILE_DOMAIN_CALLS ? 'retained' : 'pending'
    expect(result).toMatchObject({ output: { outcome: 'exited', exit_code: 0, cleanup } })
  }
  await f.broker.drain()
  expect(f.open).toHaveBeenCalledOnce()
  expect(f.channel.close).toHaveBeenCalledOnce()
})
