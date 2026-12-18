import { expect, it, vi } from 'vitest'
import { createHash } from 'node:crypto'
import type { AgentBuiltinFileRequest, AgentBuiltinFileResult } from 'crabot-shared'
import type { WorkspaceGitObservation } from '../../../src/workers/types.js'
import { inspectManagedWorkspaceGit } from '../../../src/workers/harness/managed-workspace-git.js'
import { createWorkspaceGitTool } from '../../../src/workers/workspace-git-capability.js'

const bind = vi.hoisted(() => vi.fn())
vi.mock('../../../src/engine/execution-task-workspace.js', () => ({ bindExecutionTaskWorkspace: bind }))
const worker_id = 'w-2fb04d56-6331-4a76-af9b-499f9af189be'
const incarnation_id = '90697033-7798-45ff-b871-416c27842913'
const cwd = '/owner/default/tasks/' + worker_id
const binding = { layout: 'default_task', worker_id, device: '8', inode: '123' }
const state = { status: 'repository' as const, repository_root: '/workspace', scope: 'repository' as const,
  linked_worktree: false, workspace_ignored: false, head: 'a'.repeat(40), branch: 'main',
  dirty: true, change_count: 1, changes: [{ path: 'a.txt', index_status: '?', worktree_status: '?' }],
  changes_truncated: false, unmerged_count: 0 }
const captured_at = new Date().toISOString()
const baseline: WorkspaceGitObservation = { workspace_root: cwd, captured_at, state: { ...state, repository_root: cwd, head: 'b'.repeat(40) } }
const original = { current: { workspace_root: '/workspace', captured_at, state }, commits: [state.head],
  commits_truncated: false, comparison: 'advanced' }

function fixture(reply: unknown = original) {
  bind.mockReset().mockResolvedValue(binding)
  const authorize = vi.fn(async () => true)
  const payload = Buffer.from(JSON.stringify(reply) + '\n')
  const rpc = vi.fn(async (req: AgentBuiltinFileRequest): Promise<AgentBuiltinFileResult> => {
    if (req.operation === 'prepare') return { prepared: true }
    if (req.operation === 'start') return { started: true }
    if (req.operation === 'cancel') return { stopped: true }
    return { output: { data_base64: payload.toString('base64'), next_offset: payload.length,
      outcome: 'exited', exit_code: 0, cleanup: 'complete' } }
  })
  return { worker_id, incarnation_id, authorize, rpc }
}

it('checks the original worker without a shell and sends no paths, file session or baseline contents', async () => {
  const access = fixture()
  const tool = createWorkspaceGitTool({ worker_id, incarnation_id, workspace_root: cwd, baseline })
  expect((await tool.call({ ref: 'main' }, { managedFile: access })).isError).toBe(true)
  expect(access.rpc).not.toHaveBeenCalled()
  const result = await tool.call({}, { managedFile: access })
  expect(JSON.parse(String(result.output))).toMatchObject({ worker_id, incarnation_id, git: {
    current: { workspace_root: cwd, state: { ...state, repository_root: cwd } }, baseline,
    comparison: 'advanced', commits: original.commits } })
  const input_json = JSON.stringify({ head: 'b'.repeat(40) }) + '\n'
  const [prepare, start] = access.rpc.mock.calls.map(([request]) => request)
  expect(prepare).toEqual({ operation: 'prepare', attempt_id: expect.any(String), task_workspace: binding,
    inspection: 'workspace_git', input_sha256: createHash('sha256').update(input_json).digest('hex'), stdin_bytes: Buffer.byteLength(input_json) })
  expect(start).toEqual({ operation: 'start', attempt_id: prepare.attempt_id, input_json })
  expect(access.authorize).toHaveBeenCalledTimes(3)
})

it('rechecks authorization and the original directory before disclosing any result', async () => {
  for (const phase of ['initial', 'prepared', 'returned', 'replaced']) {
    const access = fixture()
    if (phase === 'initial') access.authorize.mockResolvedValueOnce(false)
    if (phase === 'prepared') access.authorize.mockResolvedValueOnce(true).mockResolvedValueOnce(false)
    if (phase === 'returned') access.authorize.mockResolvedValueOnce(true).mockResolvedValueOnce(true).mockResolvedValueOnce(false)
    if (phase === 'replaced') bind.mockResolvedValueOnce(binding).mockResolvedValueOnce(binding).mockResolvedValueOnce({ ...binding, inode: '99' })
    const result = await inspectManagedWorkspaceGit(cwd, baseline, access)
    expect(result.current.state.status).toBe('error')
    expect(result.commits).toEqual([])
    if (phase === 'initial') expect(access.rpc).not.toHaveBeenCalled()
    if (phase === 'prepared') expect(access.rpc.mock.calls.map(([request]) => request.operation)).toEqual(['prepare', 'cancel'])
  }
})

it('does not confuse unknown, outside or malformed repository data with a clean workspace', async () => {
  for (const changes of [{ status: 'not_repository' }, { repository_root: '/' }, { linked_worktree: true },
    { changes: [{ ...state.changes[0], path: '../outside' }] }, { head: 'main' }]) {
    const access = fixture({ ...original, current: { ...original.current, state: { ...state, ...changes } } })
    expect((await inspectManagedWorkspaceGit(cwd, baseline, access)).current.state.status).toBe('error')
  }
  const access = fixture()
  access.rpc.mockRejectedValueOnce(Object.assign(new Error(), { code: 'CAPACITY_WAIT' }))
  expect((await inspectManagedWorkspaceGit(cwd, undefined, access)).comparison).toBe('unavailable')
  expect(access.rpc.mock.calls.map(([request]) => request.operation)).toEqual(['prepare', 'cancel'])
})
