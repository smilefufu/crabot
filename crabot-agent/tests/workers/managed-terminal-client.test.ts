import * as fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { RuntimeRpcError } from 'crabot-shared'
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
  expect(session.worker_runtime).toEqual({ device: String(cached.dev), inode: String(cached.ino) })
  expect(verify).toHaveBeenCalledTimes(3)
  await session.paste('中文\n多行')
  await Promise.all([session.close(), session.close()])
  expect(f.rpc.mock.calls.slice(1).map(([request]) => request)).toEqual([
    { operation: 'command', terminal_id, command: { operation: 'paste', text: '中文\n多行' } },
    { operation: 'close', terminal_id },
  ])
  await expect(session.enter()).rejects.toHaveProperty('code', 'NOT_READY')
})

it('rejects a different task runtime or a less private directory before Core can create a domain', async () => {
  const f = await fixture()
  await expect(openManagedWorkerTerminal(f.rpc, { ...f.launch, expected_worker_runtime: {
    device: '1', inode: '1',
  } }, async () => {})).rejects.toHaveProperty('code', 'FORBIDDEN')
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

it('reads readiness and viewport without fabricating a native process identity, and sends controls separately', async () => {
  const f = await fixture()
  const session = await openManagedWorkerTerminal(f.rpc, f.launch, async () => {})
  f.rpc.mockResolvedValueOnce({ reply: { id: 3, ok: true, result: { readiness: { state: 'ready', observed_at: '2026-12-04T02:30:00.000Z' } } } })
  await expect(session.getPasteReadiness()).resolves.toEqual({ state: 'ready', observed_at: '2026-12-04T02:30:00.000Z' })
  f.rpc.mockResolvedValueOnce({ reply: { id: 4, ok: true, result: {
    viewport: { text: '可用', styled_text: '\x1b[32m可用', cursor: { x: 4, y: 2 }, alive: true },
  } } })
  await expect(session.capturePane()).resolves.toMatchObject({ text: '可用', styled_text: '\x1b[32m可用', cursor: { x: 4, y: 2 }, dead: false })
  await session.paste('正文')
  await session.enter()
  await session.sendKeys(['Escape', 'Tab'])
  await session.interrupt()
  const commands = f.rpc.mock.calls.map(([input]) => input).filter(input => input.operation === 'command')
  expect(commands.map(input => input.command)).toEqual([
    { operation: 'readiness' }, { operation: 'read' }, { operation: 'paste', text: '正文' },
    { operation: 'enter' }, { operation: 'keys', keys: ['Escape', 'Tab'] }, { operation: 'interrupt' },
  ])
})

it('reports a refused paste without submitting or discarding the original terminal', async () => {
  const f = await fixture()
  const session = await openManagedWorkerTerminal(f.rpc, f.launch, async () => {})
  f.rpc.mockResolvedValueOnce({ reply: { id: 2, ok: false, error: 'NOT_READY' } })
  await expect(session.paste('暂存')).rejects.toHaveProperty('code', 'NOT_READY')
  expect(f.rpc.mock.calls.slice(1).map(([input]) => input)).toEqual([
    { operation: 'command', terminal_id, command: { operation: 'paste', text: '暂存' } },
  ])
  f.rpc.mockResolvedValueOnce({ reply: { id: 3, ok: true, result: { readiness: { state: 'unknown' } } } })
  await expect(session.getPasteReadiness()).resolves.toEqual({ state: 'unknown' })
})

it.each(['timeout', 'unexpected reply'])('keeps a %s after input unknown and stops the original terminal only once', async scenario => {
  const f = await fixture()
  const session = await openManagedWorkerTerminal(f.rpc, f.launch, async () => {})
  if (scenario === 'timeout') f.rpc.mockRejectedValueOnce(new RuntimeRpcError('RPC_TIMEOUT', 'fixture'))
  else f.rpc.mockResolvedValueOnce({ reply: { id: 2, ok: true, result: { readiness: { state: 'ready' } } } })
  await expect(session.paste('正文')).rejects.toHaveProperty('code', 'OUTCOME_UNKNOWN')
  await expect(session.enter()).rejects.toHaveProperty('code', 'NOT_READY')
  await session.close()
  expect(f.rpc.mock.calls.slice(1).map(([input]) => input)).toEqual([
    { operation: 'command', terminal_id, command: { operation: 'paste', text: '正文' } },
    { operation: 'close', terminal_id },
  ])
})
