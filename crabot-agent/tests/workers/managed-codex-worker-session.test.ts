import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { parse } from 'smol-toml'
import { RuntimeRpcError } from 'crabot-shared'
import { CODEX_ADMIN_PROVIDER_KEY_ENV } from 'crabot-shared/dist/agent-worker-terminal.js'
import type { AgentManagedCodexSessionRequest, AgentManagedCodexSessionResult } from 'crabot-shared/dist/agent-managed-codex-session.js'
import { openManagedCodexWorkerSession, type ManagedCodexWorkerSession } from '../../src/workers/codex/managed-worker-session.js'

// Real temporary files in both environments. Only Linux can qualify the original /proc descriptor walk.
vi.mock('../../src/workers/provision/managed-native-files.js', async original => {
  const actual = await original<typeof import('../../src/workers/provision/managed-native-files.js')>()
  if (process.platform === 'linux') return actual
  return { ...actual,
    openManagedNativeFile: (_root: string, _binding: object, file: string) => fs.open(file, 'r'),
    withManagedNativeDirectory: (_root: string, _binding: object, directory: string, visit: (path: string) => unknown) => visit(directory),
  }
})
const worker_id = 'w-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const incarnation_id = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const session_id = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const thread_id = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
const roots: string[] = [], sessions: ManagedCodexWorkerSession[] = []
afterEach(async () => {
  await Promise.allSettled(sessions.splice(0).map(session => session.close()))
  vi.unstubAllEnvs(); vi.restoreAllMocks()
  await Promise.all(roots.splice(0).map(root => fs.rm(root, { recursive: true, force: true })))
})
async function fixture(layout: 'default_task' | 'legacy_task' = 'default_task') {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'crabot-codex-session-')))
  roots.push(root)
  const agent = path.join(root, 'agent')
  vi.stubEnv('CRABOT_AGENT_DATA_DIR', agent)
  vi.spyOn(process, 'platform', 'get').mockReturnValue('linux')
  const workspace = { workspace_id: 'default', root: layout === 'default_task'
    ? path.join(root, 'workspaces', 'default', 'tasks', worker_id) : path.join(root, 'workspaces', worker_id),
    runtime_root: path.join(agent, 'worker-runtime', worker_id) }
  const connectionHome = path.join(agent, 'worker-impls', 'runtime', worker_id)
  for (const directory of [workspace.root, workspace.runtime_root, connectionHome]) await fs.mkdir(directory, { recursive: true, mode: 0o700 })
  const connection = path.join(connectionHome, 'config.toml')
  await fs.writeFile(connection, [
    'model_provider = "crabot-admin"', 'model = "selected-model"', 'notify = ["unapproved"]',
    '[model_providers.crabot-admin]', 'name = "crabot-admin"', 'wire_api = "responses"',
    'base_url = "https://api.example.com/v1"', 'env_key = "' + CODEX_ADMIN_PROVIDER_KEY_ENV + '"',
  ].join('\n'), { mode: 0o600 })
  const spec = { worker_id, incarnation_id, workspace, connection_env: {
    CODEX_HOME: connectionHome, [CODEX_ADMIN_PROVIDER_KEY_ENV]: 'private-fixture-provider-key', UNRELATED: 'not-for-work',
  } }
  let sequence = 1
  const rpc = vi.fn(async (request: AgentManagedCodexSessionRequest): Promise<AgentManagedCodexSessionResult> => {
    if (request.operation === 'open') return { session_id, thread_id }
    if (request.operation === 'close') return { stopped: true }
    return { reply: { id: ++sequence, ok: true, result: request.command.operation === 'submit'
      ? { turn_id: thread_id } : { observation: { turn: null, approval: null, output: '' } } } }
  })
  const verify = vi.fn(async () => {})
  const open = async () => { const session = await openManagedCodexWorkerSession(rpc, spec, verify); sessions.push(session); return session }
  return { root, spec, connection, rpc, verify, open, config: path.join(workspace.runtime_root, '.codex', 'config.toml') }
}

it.each(['default_task', 'legacy_task'] as const)('binds actual %s directories and sends only the original App Server request', async layout => {
  const f = await fixture(layout), session = await f.open()
  const task = await fs.lstat(f.spec.workspace.root, { bigint: true }), runtime = await fs.lstat(f.spec.workspace.runtime_root, { bigint: true })
  expect(f.rpc.mock.calls[0][0]).toEqual({ operation: 'open', incarnation_id,
    task_workspace: { worker_id, layout, device: String(task.dev), inode: String(task.ino) },
    worker_runtime: { device: String(runtime.dev), inode: String(runtime.ino) },
    provider_hostname: 'api.example.com', provider_key: 'private-fixture-provider-key' })
  expect(session.worker_runtime).toEqual({ device: String(runtime.dev), inode: String(runtime.ino) })
  expect(Object.isFrozen(session.worker_runtime)).toBe(true)
  const config = await fs.readFile(f.config, 'utf8')
  expect(parse(config)).toEqual({ model_provider: 'crabot-admin', model: 'selected-model', model_providers: {
    'crabot-admin': { name: 'crabot-admin', wire_api: 'responses', base_url: 'https://api.example.com/v1', env_key: CODEX_ADMIN_PROVIDER_KEY_ENV },
  }, projects: { '/workspace': { trust_level: 'untrusted' } } })
  expect(config).not.toContain('private-fixture-provider-key')
  expect(config).not.toContain('unapproved')
  expect(await session.submit('原任务')).toBe(thread_id)
  await session.close()
})

it('does not prepare or dispatch without original task authority', async () => {
  const f = await fixture(); f.verify.mockRejectedValueOnce(new RuntimeRpcError('FORBIDDEN', 'revoked'))
  await expect(f.open()).rejects.toHaveProperty('code', 'FORBIDDEN')
  expect(f.rpc).not.toHaveBeenCalled()
  await expect(fs.stat(f.config)).rejects.toHaveProperty('code', 'ENOENT')
})

it('captures the original paths and admission environment before asynchronous checks', async () => {
  const f = await fixture(), originalConfig = f.config
  f.verify.mockImplementationOnce(async () => {
    f.spec.workspace.root = path.join(f.root, 'other-task')
    f.spec.connection_env.CODEX_HOME = path.join(f.root, 'other-connection')
    f.spec.connection_env[CODEX_ADMIN_PROVIDER_KEY_ENV] = 'replacement'
  })
  const session = await f.open()
  expect(f.rpc.mock.calls[0][0]).toMatchObject({ provider_key: 'private-fixture-provider-key', task_workspace: { worker_id } })
  expect(await fs.readFile(originalConfig, 'utf8')).toContain('selected-model')
  await session.close()
})

it.each(['wide', 'linked'] as const)('rejects a %s private runtime before creating configuration or a Work domain', async kind => {
  const f = await fixture(), runtime = f.spec.workspace.runtime_root
  if (kind === 'wide') await fs.chmod(runtime, 0o750)
  else { await fs.rename(runtime, runtime + '-original'); await fs.symlink(runtime + '-original', runtime) }
  await expect(f.open()).rejects.toThrow()
  expect(f.rpc).not.toHaveBeenCalled()
  await expect(fs.stat(f.config)).rejects.toHaveProperty('code', 'ENOENT')
})

it.each(['task', 'connection'] as const)('rejects a different %s directory instead of falling back to host configuration', async kind => {
  const f = await fixture()
  if (kind === 'task') f.spec.workspace.root = path.join(f.root, 'other-task')
  else f.spec.connection_env.CODEX_HOME = path.join(f.root, 'other-connection')
  await expect(f.open()).rejects.toThrow()
  expect(f.rpc).not.toHaveBeenCalled()
  await expect(fs.stat(f.config)).rejects.toHaveProperty('code', 'ENOENT')
})

it('does not publish configuration into a private runtime replaced after its first binding', async () => {
  const f = await fixture(), runtime = f.spec.workspace.runtime_root
  f.verify.mockResolvedValueOnce(undefined).mockImplementationOnce(async () => {
    await fs.rename(runtime, runtime + '-original'); await fs.mkdir(runtime, { mode: 0o700 })
  })
  await expect(f.open()).rejects.toHaveProperty('code', 'NOT_READY')
  expect(await fs.readdir(runtime)).toEqual([])
  expect(f.rpc).not.toHaveBeenCalled()
})

it('rejects task replacement during preparation before the first Work request', async () => {
  const f = await fixture(), task = f.spec.workspace.root
  f.verify.mockResolvedValueOnce(undefined).mockImplementationOnce(async () => {
    await fs.rename(task, task + '-original'); await fs.mkdir(task, { mode: 0o700 })
    await fs.writeFile(path.join(task, 'human.txt'), 'preserve me')
  })
  await expect(f.open()).rejects.toHaveProperty('code', 'FORBIDDEN')
  expect(await fs.readFile(path.join(task, 'human.txt'), 'utf8')).toBe('preserve me')
  expect(f.rpc).not.toHaveBeenCalled()
})

it.each(['task', 'runtime'] as const)('stops only the original handle when its %s directory changes before input', async kind => {
  const f = await fixture(), session = await f.open()
  const directory = kind === 'task' ? f.spec.workspace.root : f.spec.workspace.runtime_root
  await fs.rename(directory, directory + '-original'); await fs.mkdir(directory, { mode: 0o700 })
  await expect(session.submit('never dispatched')).rejects.toHaveProperty('code', 'FORBIDDEN')
  expect(f.rpc.mock.calls.slice(1)).toEqual([[{ operation: 'close', session_id }]])
})

it('closes the created original session if authority is revoked while Core opens it', async () => {
  const f = await fixture()
  f.rpc.mockImplementationOnce(async () => {
    f.verify.mockRejectedValueOnce(new RuntimeRpcError('FORBIDDEN', 'revoked'))
    return { session_id, thread_id }
  })
  await expect(f.open()).rejects.toHaveProperty('code', 'FORBIDDEN')
  expect(f.rpc.mock.calls.slice(1)).toEqual([[{ operation: 'close', session_id }]])
})

it('can close the exact original session after its directories disappear', async () => {
  const f = await fixture(), session = await f.open()
  await fs.rm(f.spec.workspace.root, { recursive: true })
  await fs.rm(f.spec.workspace.runtime_root, { recursive: true })
  await session.close()
  expect(f.rpc.mock.calls.slice(1)).toEqual([[{ operation: 'close', session_id }]])
})
