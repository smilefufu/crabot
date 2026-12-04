import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { parse } from 'smol-toml'
import { RuntimeRpcError } from 'crabot-shared'
import { CODEX_ADMIN_PROVIDER_KEY_ENV, type AgentWorkerTerminalRequest, type AgentWorkerTerminalResult } from 'crabot-shared/dist/agent-worker-terminal.js'
import { CodexWorkerAdapter } from '../../src/workers/codex/adapter.js'
import type { TmuxDriver } from '../../src/workers/tmux/driver.js'
import type { SpawnSpec } from '../../src/workers/types.js'

// Linux's descriptor walk is tested on the ARM64 guest. Use real files here to
// exercise the adapter and the typed Core request independently of that kernel API.
vi.mock('../../src/workers/provision/managed-native-files.js', () => ({
  openManagedNativeFile: (_root: string, _binding: object, file: string) => fs.open(file, 'r'),
  withManagedNativeDirectory: (_root: string, _binding: object, directory: string, visit: (path: string) => unknown) => visit(directory),
}))

const worker = 'w-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const incarnation = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const terminal = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const session = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
const roots: string[] = []
const adapters: CodexWorkerAdapter[] = []

afterEach(async () => {
  await Promise.allSettled(adapters.splice(0).map(adapter => adapter.dispose()))
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  await Promise.all(roots.splice(0).map(root => fs.rm(root, { recursive: true, force: true })))
})

async function fixture() {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'codex-managed-test-')))
  roots.push(root)
  const agent = path.join(root, 'agent')
  vi.stubEnv('CRABOT_AGENT_DATA_DIR', agent)
  vi.spyOn(process, 'platform', 'get').mockReturnValue('linux')
  const workspace = {
    root: path.join(root, 'workspaces', 'default', 'tasks', worker),
    runtime_root: path.join(agent, 'worker-runtime', worker),
    workspace_id: 'default',
  }
  const connectionHome = path.join(agent, 'worker-impls', 'runtime', worker)
  const home = path.join(workspace.runtime_root, '.codex')
  for (const dir of [workspace.root, workspace.runtime_root, connectionHome]) await fs.mkdir(dir, { recursive: true, mode: 0o700 })
  await fs.writeFile(path.join(connectionHome, 'config.toml'), [
    'model_provider = "crabot-admin"', 'model = "selected-model"',
    'notify = ["unapproved"]', '[model_providers.crabot-admin]',
    'name = "crabot-admin"', 'wire_api = "responses"', 'base_url = "https://api.openai.com/v1"',
    'env_key = "' + CODEX_ADMIN_PROVIDER_KEY_ENV + '"',
  ].join('\n'), { mode: 0o600 })
  const spec: SpawnSpec = { worker_id: worker, incarnation_id: incarnation, prompt: '核对资料', workspace,
    connection_env: { CODEX_HOME: connectionHome, [CODEX_ADMIN_PROVIDER_KEY_ENV]: 'temporary-auth-fixture' },
    execution_env: { CRABOT_TOKEN: 'unrelated-fixture' },
  }
  let composer = '', entered = false, commandId = 0
  const rpc = vi.fn(async (request: AgentWorkerTerminalRequest): Promise<AgentWorkerTerminalResult> => {
    if (request.operation === 'open') return { terminal_id: terminal }
    if (request.operation === 'close') return { stopped: true }
    const id = ++commandId
    switch (request.command.operation) {
      case 'read': {
        const text = '› ' + composer + (entered ? '\nWorking (esc to interrupt)' : '\n? for shortcuts')
        return { reply: { id, ok: true, result: { viewport: { text, styled_text: text, cursor: { x: 2, y: 0 }, alive: true } } } }
      }
      case 'readiness': return { reply: { id, ok: true, result: { readiness: { state: 'ready' } } } }
      case 'paste':
        composer = request.command.text
        break
      case 'enter': {
        composer = ''
        entered = true
        const sessions = path.join(home, 'sessions')
        await fs.mkdir(sessions, { recursive: true })
        await fs.writeFile(path.join(sessions, 'rollout-2026-12-04T03-00-00-' + session + '.jsonl'),
          JSON.stringify({ type: 'session_meta', payload: { id: session } }) + '\n')
        break
      }
    }
    return { reply: { id, ok: true, result: { accepted: true } } }
  })
  const host = vi.fn(() => { throw new Error('host carrier must remain unused') })
  const tmux = { newSession: host, capturePane: host, isAlive: host, killSession: host, sendKeys: host } as unknown as TmuxDriver
  const verify = vi.fn(async () => {})
  const dataDir = path.join(agent, 'adapter')
  const deps = { dataDir, tmux, managedTerminal: { rpc, verify }, sessionDiscoveryTimeoutMs: 120 }
  const adapter = new CodexWorkerAdapter(deps)
  adapters.push(adapter)
  return { deps, adapter, spec, home, tmux, host, rpc, dataDir }
}

it('starts the original managed Codex, preserves the admitted connection, observes the turn, and closes exactly that terminal', async () => {
  const f = await fixture()
  await f.adapter.provision(f.spec.workspace, { skills: [], mcp_servers: [] })
  const handle = await f.adapter.spawn(f.spec)
  expect(handle).toMatchObject({ incarnation_id: incarnation, session_ref: session, initial_input: { disposition: 'accepted' } })
  expect(parse(await fs.readFile(path.join(f.home, 'config.toml'), 'utf8'))).toEqual({
    model_provider: 'crabot-admin', model: 'selected-model',
    model_providers: { 'crabot-admin': {
      name: 'crabot-admin', wire_api: 'responses', base_url: 'https://api.openai.com/v1', env_key: CODEX_ADMIN_PROVIDER_KEY_ENV,
    } },
    projects: { '/workspace': { trust_level: 'untrusted' } },
  })
  const request = f.rpc.mock.calls[0][0]
  expect(request).toMatchObject({
    operation: 'open', incarnation_id: incarnation, executor: 'codex', provider_hostname: 'api.openai.com',
    env: { [CODEX_ADMIN_PROVIDER_KEY_ENV]: 'temporary-auth-fixture' },
    task_workspace: { worker_id: worker, layout: 'default_task' },
    args: ['--sandbox', 'workspace-write', '--ask-for-approval', 'on-request',
      '-c', 'approvals_reviewer="auto_review"', '-c', 'sandbox_workspace_write.network_access=true'],
  })
  expect(JSON.stringify(request)).not.toContain('unrelated-fixture')
  const commands = f.rpc.mock.calls.map(([call]) => call).filter(call => call.operation === 'command')
  expect(commands.filter(call => ['paste', 'enter'].includes(call.command.operation)).map(call => call.command)).toEqual([
    { operation: 'paste', text: f.spec.prompt }, { operation: 'enter' },
  ])
  await fs.writeFile(path.join(f.home, 'events-cli.jsonl'), JSON.stringify({
    ts: '2026-12-04T03:00:00Z', kind: 'stop', raw: null, source: 'crabot_managed_codex_hook',
  }) + '\n')
  await expect(f.adapter.state(handle)).resolves.toBe('idle')
  await f.adapter.stop(handle)
  expect(f.rpc.mock.calls.map(([call]) => call).filter(call => call.operation === 'close')).toEqual([{ operation: 'close', terminal_id: terminal }])
  const cold = new CodexWorkerAdapter(f.deps)
  adapters.push(cold)
  await expect(cold.state(handle)).resolves.toBe('exited')
  expect(f.host).not.toHaveBeenCalled()
})

it('stops after a lost submit receipt without replaying it or attaching a host terminal', async () => {
  const f = await fixture()
  const original = f.rpc.getMockImplementation()!
  f.rpc.mockImplementation(async request => {
    if (request.operation === 'command' && request.command.operation === 'enter') throw new RuntimeRpcError('TIMEOUT', 'test lost response')
    return original(request)
  })
  await expect(f.adapter.spawn(f.spec)).rejects.toHaveProperty('code', 'OUTCOME_UNKNOWN')
  const requests = f.rpc.mock.calls.map(([call]) => call)
  expect(requests.filter(call => call.operation === 'command' && call.command.operation === 'enter')).toHaveLength(1)
  expect(requests.at(-1)).toEqual({ operation: 'close', terminal_id: terminal })
  expect(f.host).not.toHaveBeenCalled()
})

it('refuses a missing admitted connection and unsupported native capabilities before any terminal starts', async () => {
  const f = await fixture()
  await expect(f.adapter.spawn({ ...f.spec, connection_env: undefined })).rejects.toHaveProperty('code', 'NOT_READY')
  await expect(f.adapter.provision(f.spec.workspace, {
    skills: [{ id: 'fixture', name: 'fixture', skill_dir: '/fixture/skill' }], mcp_servers: [],
  })).rejects.toThrow('无法核验')
  expect(f.rpc).not.toHaveBeenCalled()
  expect(f.host).not.toHaveBeenCalled()
})
