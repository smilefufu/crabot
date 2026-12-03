import { expect, it, vi } from 'vitest'
import type { AgentBuiltinFileRequest, AgentBuiltinFileResult } from 'crabot-shared'
import { executeManagedFileTool } from '../../src/engine/managed-file-tool.js'
import type { LocalHostRequest } from '../../src/engine/tools/local-host-protocol.js'

const worker_id = 'w-fb734490-5915-47d2-9e35-42a633ea91b2'
const cwd = '/home/owner/.crabot/data/workspaces/default/tasks/' + worker_id
const binding = { layout: 'default_task', worker_id, device: '17', inode: '100' }
const bindWorkspace = vi.hoisted(() => vi.fn())
vi.mock('../../src/engine/execution-task-workspace.js', () => ({
  bindExecutionTaskWorkspace: bindWorkspace,
}))
bindWorkspace.mockImplementation(async () => binding)
const operation: LocalHostRequest = {
  protocol_version: 1, call_id: 'file-call', operation: 'write',
  input: { file_path: cwd + '/report.txt', content: '验收内容' }, context: { cwd, timezone: 'Asia/Shanghai' },
}

it('sends the unchanged content to the fixed workspace only after its original authorization is rechecked', async () => {
  const answer = Buffer.from('{"ok":true}\n')
  const rpc = vi.fn(async (request: AgentBuiltinFileRequest): Promise<AgentBuiltinFileResult> => {
    if (request.operation === 'prepare') return { prepared: true }
    if (request.operation === 'start') {
      const body = JSON.parse(request.input_json)
      expect(body.input).toEqual({ file_path: '/workspace/report.txt', content: operation.input.content })
      expect(body.context).toEqual({ cwd: '/workspace', display_cwd: cwd, timezone: 'Asia/Shanghai' })
      return { started: true }
    }
    if (request.operation === 'read') return { output: { data_base64: answer.toString('base64'),
      next_offset: answer.length, outcome: 'exited', exit_code: 0, cleanup: 'complete' } }
    return { stopped: true }
  })
  const authorize = vi.fn(async () => {
    expect(rpc.mock.calls.map(([request]) => request.operation)).toEqual(['prepare'])
    return true
  })
  expect(await executeManagedFileTool(operation, { worker_id, authorize, rpc })).toEqual({ stdout: answer.toString(), cleanupUnknown: false })
  expect(authorize).toHaveBeenCalledOnce()
})

it('does not send content after authority changes during preparation', async () => {
  const rpc = vi.fn(async (request: AgentBuiltinFileRequest): Promise<AgentBuiltinFileResult> =>
    request.operation === 'prepare' ? { prepared: true } : { stopped: true })
  expect(await executeManagedFileTool(operation, { worker_id, authorize: async () => false, rpc })).toMatchObject({
    error: expect.stringContaining('未执行'),
  })
  expect(rpc.mock.calls.map(([request]) => request.operation)).toEqual(['prepare', 'cancel'])
})

it('rechecks the original task directory after the reused domain is prepared', async () => {
  const incarnation_id = '40d6f507-9ed3-4d9d-9ba0-e36365ac2811'
  bindWorkspace.mockResolvedValueOnce(binding).mockResolvedValueOnce({ ...binding, inode: '101' })
  const rpc = vi.fn(async (request: AgentBuiltinFileRequest): Promise<AgentBuiltinFileResult> =>
    request.operation === 'prepare' ? { prepared: true } : { stopped: true })
  const result = await executeManagedFileTool(operation, { worker_id, incarnation_id, authorize: async () => true, rpc })
  expect(result).toMatchObject({ error: expect.stringContaining('工作目录已变化') })
  expect(rpc.mock.calls[0][0]).toMatchObject({ incarnation_id })
  expect(rpc.mock.calls.map(([request]) => request.operation)).toEqual(['prepare', 'cancel'])
})

it('keeps a complete original business result when cleanup still cannot be confirmed', async () => {
  const answer = Buffer.from('original file result')
  const rpc = vi.fn(async (request: AgentBuiltinFileRequest): Promise<AgentBuiltinFileResult> => {
    if (request.operation === 'prepare') return { prepared: true }
    if (request.operation === 'start') return { started: true }
    if (request.operation === 'read') return { output: { data_base64: answer.toString('base64'),
      next_offset: answer.length, outcome: 'exited', exit_code: 0, cleanup: 'unknown' } }
    return { stopped: false }
  })
  expect(await executeManagedFileTool(operation, { worker_id, authorize: async () => true, rpc }))
    .toEqual({ stdout: answer.toString(), cleanupUnknown: true })
  expect(rpc.mock.calls.map(([request]) => request.operation)).toEqual(['prepare', 'start', 'read'])
})

it('refuses an outside path or oversized operation without opening a domain', async () => {
  const rpc = vi.fn()
  const access = { worker_id, authorize: async () => true, rpc }
  expect(await executeManagedFileTool({ ...operation, input: { ...operation.input, file_path: cwd + '/../other/report.txt' } }, access))
    .toMatchObject({ error: expect.stringContaining('不在当前任务') })
  expect(await executeManagedFileTool({ ...operation, input: { ...operation.input, content: 'a'.repeat(65536) } }, access))
    .toMatchObject({ error: expect.stringContaining('64 KiB') })
  expect(rpc).not.toHaveBeenCalled()
})
