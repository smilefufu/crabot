import * as fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import type { AgentWorkerTerminalRequest, AgentWorkerTerminalResult } from 'crabot-shared/dist/agent-worker-terminal.js'
import { openManagedWorkerTerminal } from '../../src/workers/tmux/managed-terminal-client.js'

const terminal_id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const worker_id = 'w-bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const incarnation_id = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const directories: string[] = []
afterEach(async () => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  await Promise.all(directories.splice(0).map(directory => fs.rm(directory, { recursive: true, force: true })))
})

async function fixture() {
  const directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'crabot-managed-terminal-')))
  directories.push(directory)
  vi.stubEnv('CRABOT_AGENT_DATA_DIR', path.join(directory, 'agent'))
  vi.spyOn(process, 'platform', 'get').mockReturnValue('linux')
  const root = path.join(directory, 'workspaces', 'default', 'tasks', worker_id)
  const runtime_root = path.join(directory, 'agent', 'worker-runtime', worker_id)
  await fs.mkdir(root, { recursive: true, mode: 0o700 })
  await fs.mkdir(runtime_root, { recursive: true, mode: 0o700 })
  const launch = { worker_id, incarnation_id, executor: 'codex' as const,
    workspace: { workspace_id: 'default', root, runtime_root }, args: ['--config=/run/crabot-worker/example'], env: {} }
  const rpc = vi.fn(async (input: AgentWorkerTerminalRequest): Promise<AgentWorkerTerminalResult> => {
    if (input.operation === 'open') return { terminal_id }
    if (input.operation === 'close') return { stopped: true }
    return { reply: { id: 2, ok: true, result: { accepted: true } } }
  })
  return { launch, rpc }
}

it('proves the original two local directories while sending only their identities to Core', async () => {
  const f = await fixture(), verify = vi.fn(async () => {})
  const session = await openManagedWorkerTerminal(f.rpc, f.launch, verify)
  const cached = await fs.lstat(f.launch.workspace.runtime_root, { bigint: true })
  const project = await fs.lstat(f.launch.workspace.root, { bigint: true })
  expect(f.rpc.mock.calls[0][0]).toEqual({ operation: 'open', incarnation_id, executor: 'codex',
    args: f.launch.args, env: {}, task_workspace: { layout: 'default_task', worker_id, device: String(project.dev), inode: String(project.ino) },
    worker_runtime: { device: String(cached.dev), inode: String(cached.ino) } })
  expect(verify).toHaveBeenCalledTimes(3)
  await session.request({ operation: 'paste', text: '中文\n多行' })
  await Promise.all([session.close(), session.close()])
  expect(f.rpc.mock.calls.slice(1).map(([request]) => request)).toEqual([
    { operation: 'command', terminal_id, command: { operation: 'paste', text: '中文\n多行' } },
    { operation: 'close', terminal_id },
  ])
  await expect(session.request({ operation: 'enter' })).rejects.toHaveProperty('code', 'NOT_READY')
})

it('rejects a different task runtime or a less private directory before Core can create a domain', async () => {
  const f = await fixture()
  await expect(openManagedWorkerTerminal(f.rpc, { ...f.launch, workspace: {
    ...f.launch.workspace, runtime_root: f.launch.workspace.root,
  } }, async () => {})).rejects.toHaveProperty('code', 'FORBIDDEN')
  await fs.chmod(f.launch.workspace.runtime_root, 0o750)
  await expect(openManagedWorkerTerminal(f.rpc, f.launch, async () => {})).rejects.toThrow()
  expect(f.rpc).not.toHaveBeenCalled()
})

it('retires a prepared original handle if the Worker loses authorization before the caller receives it', async () => {
  const f = await fixture()
  const denied = new Error('current authorization withdrawn')
  const verify = vi.fn(async () => {}).mockResolvedValueOnce(undefined).mockResolvedValueOnce(undefined).mockRejectedValueOnce(denied)
  await expect(openManagedWorkerTerminal(f.rpc, f.launch, verify)).rejects.toBe(denied)
  expect(f.rpc.mock.calls.at(-1)?.[0]).toEqual({ operation: 'close', terminal_id })
})
