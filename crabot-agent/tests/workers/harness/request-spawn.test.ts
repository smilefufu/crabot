import { ClaudeCodeAdapter } from '../../../src/workers/claude-code/adapter.js'
import { CodexWorkerAdapter } from '../../../src/workers/codex/adapter.js'
import { TmuxDriver } from '../../../src/workers/tmux/driver.js'
import { WorkerNotReadyError } from '../../../src/workers/implementation-selection.js'
import { createHash, randomUUID } from 'node:crypto'
import { execFileSync, spawnSync, spawn as startChild, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { PersonalWorkerPresences, currentWorkerLaunch } from '../../../src/workers/harness/personal-worker-presence.js'
import { RpcCallError, sha256CanonicalJson } from 'crabot-shared'
import type { PersonalExternalWorkerRequest } from 'crabot-shared/dist/personal-external-worker.js'
import { buildWorkerTools } from '../../../src/manager/tools/worker-tools.js'
import { QueryReceiptStore } from '../../../src/workers/harness/query-receipt-store.js'
import { InputDeliveryStore } from '../../../src/workers/harness/input-delivery-store.js'
import { callPersonalExternalWorker } from '../../../src/workers/personal-external-client.js'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { WorkerHarness, type SpawnWorkerParams } from '../../../src/workers/harness/harness.js'
import { PersonalTaskAdmission } from '../../../src/workers/harness/personal-task-admission.js'
import { LedgerStore } from '../../../src/workers/harness/ledger-store.js'
import { WorkerContextStore } from '../../../src/workers/harness/context-store.js'
import { WorkspaceManager } from '../../../src/workers/harness/workspace-manager.js'
import { WorkerRequestGuard } from '../../../src/workers/harness/request-guard.js'
import { boundedRequestPermissions } from '../../../src/workers/harness/request-permissions.js'
import { TrustedHumanInputStore } from '../../../src/manager/trusted-human-input-store.js'
import { ConversationRequestStore } from '../../../src/manager/conversation-request-store.js'
import { ConversationRequestAuthority } from '../../../src/manager/conversation-request-authority.js'
import { checkFileAccess } from '../../../src/permissions/tool-authorization.js'
import { assertExecutionPolicy } from '../../../src/workers/execution-policy.js'
import * as executionPolicy from '../../../src/workers/execution-policy.js'
import type { IncarnationHandle, WorkerAdapter, SpawnSpec } from '../../../src/workers/types.js'
import type { RequestPermissionSource, ConversationRequestSource } from '../../../src/manager/request-permission-sources.js'
import type { ResolvedPermissions, ChannelMessage } from '../../../src/types.js'

const key = 'voice::shared' as const
const time = '2026-10-16T00:00:00.000Z'
describe('request spawn binds before any carrier side effect', () => {
  let root: string, ledger: LedgerStore, contexts: WorkerContextStore, requests: ConversationRequestStore, guard: WorkerRequestGuard, harness: WorkerHarness, workspaces: WorkspaceManager
  let source: ConversationRequestSource, recordId: string, caller: ConversationRequestAuthority, params: SpawnWorkerParams
  let group: RequestPermissionSource, friend: RequestPermissionSource | null
  let trustedInputs: TrustedHumanInputStore
  let originalResolve: WorkspaceManager['resolve']
  let provision: ReturnType<typeof vi.fn>, spawn: ReturnType<typeof vi.fn>, resolve: ReturnType<typeof vi.spyOn>, connection: ReturnType<typeof vi.fn>
  beforeEach(async () => {
    root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'request-spawn-'))); await fs.mkdir(path.join(root, 'a')); await fs.mkdir(path.join(root, 'b'))
    await fs.mkdir(path.join(root, 'data'), { mode: 0o700 }); await fs.mkdir(path.join(root, 'workspaces'), { mode: 0o700 })
    const permissions: ResolvedPermissions = { tool_access: { memory: true, messaging: true, task: true, mcp_skill: true, file_io: true, browser: true, shell: true, remote_exec: false, desktop: true }, cli_access: { provider: 'write', agent: 'write', mcp: 'write', skill: 'write', schedule: 'write', channel: 'write', friend: 'write', permission: 'write', config: 'write', undo: 'write' }, storage: { workspace_path: path.join(root, 'a'), access: 'read' }, memory_scopes: [] }
    group = { kind: 'group', subject_id: key, is_master: false, resolved: structuredClone(permissions) }
    friend = { kind: 'friend', subject_id: 'actual-owner', is_master: true, resolved: { ...structuredClone(permissions), storage: { workspace_path: path.join(root, 'b'), access: 'readwrite' } } }
    const current = async (kind: 'group' | 'friend') => structuredClone(kind === 'group' ? group : friend)
    trustedInputs = new TrustedHumanInputStore(path.join(root, 'managers'), { now: () => time, resolveSender: async () => ({ id: 'actual-owner', display_name: 'Owner', permission: 'master', channel_identities: [{ channel_id: 'voice', platform_user_id: 'actual-speaker' }], created_at: time, updated_at: time }) })
    requests = new ConversationRequestStore(path.join(root, 'managers'), trustedInputs, { now: () => time, resolveSources: async origin => { source = origin; return { group: structuredClone(group), friend: structuredClone(friend) } } })
    const message: ChannelMessage = { platform_message_id: 'real-message', session: { channel_id: 'voice', session_id: 'shared', type: 'group' }, sender: { platform_user_id: 'actual-speaker', platform_display_name: 'Owner', friend_id: 'forged' }, content: { type: 'text', text: '在已授权目录完成任务，回原会话。' }, features: { is_mention_crab: true }, platform_timestamp: time }
    const admitted = await trustedInputs.capture(key, [message]), record = await requests.forInputs(key, admitted).create({ source_id: admitted[0].source_id, delivery: 'origin' }); recordId = record.request_id
    caller = new ConversationRequestAuthority(requests, key, recordId, 'request', current)
    ledger = new LedgerStore(path.join(root, 'ledgers')); contexts = new WorkerContextStore(path.join(root, 'workers'))
    guard = new WorkerRequestGuard(ledger, contexts, requests, current)
    workspaces = new WorkspaceManager(path.join(root, 'workspaces'), path.join(root, 'data')); originalResolve = workspaces.resolve.bind(workspaces); resolve = vi.spyOn(workspaces, 'resolve')
    provision = vi.fn(async () => {}); spawn = vi.fn(async (spec: SpawnSpec) => ({ worker_id: spec.worker_id, incarnation_id: spec.incarnation_id, seq: 1, impl: 'builtin', session_ref: 'actual-session' }))
    const adapter = { implId: 'builtin', provision, spawn, capabilities: () => ({ fork: true, revive: true, goalMode: false, subagent: false, structuredTrace: true }), state: async () => 'running', readTrace: async () => ({ events: [], nextCursor: { offset: 0 } }) } as unknown as WorkerAdapter
    connection = vi.fn(async () => ({ env: {}, dispose: vi.fn(async () => {}) }))
    harness = new WorkerHarness({ adapters: new Map([['builtin', adapter]]), defaultImpl: 'builtin', ledger, workspaces, workersDir: path.join(root, 'workers'), now: () => time, requestGuard: () => guard, assertExecutionPolicy, admitWorkerConnection: connection })
    params = { managerKey: key, title: 'owner task', prompt: '完整要求', workspace: path.join(root, 'b'), origin: { trigger_type: 'system', creator_friend_id: 'forged' }, report_to: { channel_id: 'wrong', session_id: 'wrong' }, target_session: { channel_id: 'wrong', session_id: 'wrong', type: 'private' }, principal_permissions: permissions }
  })
  afterEach(async () => { vi.restoreAllMocks(); await fs.rm(root, { recursive: true, force: true }) })

  it.skipIf(process.platform === 'win32' || spawnSync('tmux', ['-V']).status !== 0).each([
    ['codex', 'admin'], ['claude-code', 'admin'], ['codex', 'self'], ['claude-code', 'self'],
  ] as const)(
    'delivers an authorized original request to the real %s adapter through its private terminal (%s)', async (impl, mode) => {
      const deps = (harness as any).deps
      deps.now = () => new Date().toISOString()
      friend!.resolved.storage = { workspace_path: '/', access: 'readwrite' }
      const tmux: TmuxDriver = new TmuxDriver({
        privateScope: { socketPath: path.join(root, 'worker.sock'), libraryPath: '' },
        original: name => owner.verifiedTerminal(name),
      })
      const owner = new PersonalWorkerPresences(ledger, async () => {}, tmux)
      deps.getPersonalWorkerPresences = () => owner
      const task = randomUUID(), desktop = randomUUID(), model = randomUUID()
      const field = impl === 'codex' ? 'CRABOT_WORKER_ADMIN_PROVIDER_KEY' : 'ANTHROPIC_AUTH_TOKEN'
      const received = path.join(root, 'received.json'), dataDir = path.join(root, 'adapter')
      const binary = path.join(root, 'test cli'), cli = path.resolve(__dirname, '../fixtures/mock-cli.mjs')
      const rollout = path.join(root, 'cli-home', 'sessions', 'rollout-2026-12-17T08-12-00-' + randomUUID() + '.jsonl')
      await fs.writeFile(binary, '#!' + process.execPath + '\n' + [
        "const keys = [" + JSON.stringify(field) + ", 'CRABOT_TOKEN', 'CRABOT_COMPUTER_USE_TOKEN']",
        "const digest = require('node:crypto').createHash('sha256').update(keys.map(k => process.env[k]).join('-')).digest('hex')",
        "require('node:fs').writeFileSync(" + JSON.stringify(received) + ", JSON.stringify({pid:process.pid,digest,actor:process.env.CRABOT_ACTOR,token:'CRABOT_TOKEN' in process.env}))",
        "process.env.MOCK_CLI_SCRIPT = JSON.stringify([{output:'accepted'}])",
        "if (process.env.CODEX_HOME) process.env.MOCK_CLI_ROLLOUT_FILE = " + JSON.stringify(rollout),
        "import(" + JSON.stringify(cli) + ")",
      ].join('\n'), { mode: 0o700 })
      const cliHome = path.join(root, 'cli-home')
      await fs.mkdir(cliHome, { mode: 0o700 })
      await fs.writeFile(path.join(cliHome, 'config.toml'), 'model = "test"\n')
      deps.issueAgentCliCredential = vi.fn(async () => ({ token: task, expires_at: new Date(Date.now() + 30000).toISOString() }))
      deps.computerUseEnv = async () => ({ CRABOT_COMPUTER_USE_TOKEN: desktop })
      const recheck = vi.fn()
      deps.admitWorkerConnection = async () => ({
        env: mode === 'self' ? {} : { [field]: model, ...(impl === 'codex' ? { CODEX_HOME: cliHome } : {}) },
        assertCurrent: recheck, dispose: async () => {},
      })
      const shared = { dataDir, tmux, resolveUserLevelBinary: async () => ({ binary, global_detected: false }) }
      const adapter = impl === 'codex'
        ? new CodexWorkerAdapter({ ...shared, codexHomeSource: path.join(root, 'isolated-codex'), sessionDiscoveryTimeoutMs: 1000 })
        : new ClaudeCodeAdapter({ ...shared, claudeConfigPath: path.join(root, 'isolated-claude.json'), claudeProjectsDir: path.join(root, 'projects') })
      deps.adapters.set(impl, adapter)
      try {
        const { worker } = await harness.spawnRequestWorker({ ...params, impl }, caller)
        expect(worker.external_presences?.[0].carrier).toMatchObject({ kind: 'tmux' })
        const carrier = await tmux.readProcessCarrier('crabot-w-' + worker.worker_id + '-1')
        expect(JSON.parse(await fs.readFile(received, 'utf8'))).toEqual({
          pid: carrier.pane_pid, actor: 'agent', token: false,
          digest: createHash('sha256').update([mode === 'self' ? '' : model, '', desktop].join('-')).digest('hex'),
        })
        expect(deps.issueAgentCliCredential).not.toHaveBeenCalled()
        await expect(harness.authorizeAgentCliExecution({ kind: 'worker', worker_id: worker.worker_id,
          incarnation_id: worker.incarnations[0].incarnation_id! }, 'schedule')).rejects.toThrow('FORBIDDEN')
        const receipts = await new InputDeliveryStore(path.join(root, 'workers')).list(worker.worker_id)
        expect(receipts).toEqual([expect.objectContaining({ state: 'delivered', manager_key: key })])
        expect((await guard.load(worker.worker_id))!.source.sender_friend_id).toBe('actual-owner')
        expect(recheck.mock.calls.length).toBeGreaterThanOrEqual(3)
        for (const value of [model, task, desktop]) expect(JSON.stringify({ worker, receipts })).not.toContain(value)
      } finally {
        for (const { worker } of await ledger.listAllWorkers()) await tmux.killSession('crabot-w-' + worker.worker_id + '-1')
        await adapter.dispose()
      }
    }, 20000,
  )

  function nativeWorkers() {
    const deps = (harness as any).deps
    const owner = new PersonalWorkerPresences(ledger, async () => {})
    deps.getPersonalWorkerPresences = () => owner
    deps.assertExecutionPolicy = (_impl: string, permissions: ResolvedPermissions) => {
      if (permissions.storage?.access !== 'readwrite') throw Error('owner required')
    }
    deps.now = () => new Date().toISOString()
    const children: ChildProcess[] = []
    const native = vi.fn(async (spec: SpawnSpec) => {
      const launch = currentWorkerLaunch()!
      await launch.dispatch()
      const child = startChild(process.execPath, ['-e', 'process.stdin.resume()'], { env: {}, stdio: ['pipe','ignore','ignore'] })
      children.push(child)
      await launch.bindProcess(child)
      return { worker_id: spec.worker_id, incarnation_id: spec.incarnation_id, seq: 1, impl: 'codex', session_ref: randomUUID(),
        initial_input: { disposition: 'accepted', control_state: 'running' } }
    })
    deps.adapters.set('codex', { ...deps.adapters.get('builtin'), implId: 'codex', spawn: native })
    const dispose = () => Promise.all(children.map(async child => {
      if (child.exitCode !== null || child.signalCode !== null) return
      const exited = once(child, 'exit')
      child.kill()
      await exited
    }))
    return { deps, owner, children, native, dispose }
  }

  it('owns a native resume and independent query without reviving or replaying the first delivery', async () => {
    const { children, native, deps, dispose } = nativeWorkers()
    friend!.resolved.storage = { workspace_path: '/', access: 'readwrite' }
    deps.issueAgentCliCredential = vi.fn(async () => ({ token: randomUUID() }))
    const adapter = deps.adapters.get('codex')
    const open = async (parent: { worker_id: string; seq: number }, text: string, options: { incarnation_id: string; query_id?: string }) => {
      const result = await native({ worker_id: parent.worker_id, incarnation_id: options.incarnation_id } as SpawnSpec)
      return { ...result, seq: parent.seq + 1, query_id: options.query_id }
    }
    adapter.resume = vi.fn(open)
    adapter.fork = vi.fn(open)
    try {
      const { worker } = await harness.spawnRequestWorker({ ...params, impl: 'codex' }, caller)
      const [first] = worker.incarnations
      const exited = once(children[0], 'exit')
      children[0].kill()
      await exited
      ;(harness as any).fireIncarnationTerminal({ ...first, worker_id: worker.worker_id })
      await (harness as any).reviveIncarnation(key, worker, first, adapter, 'continue only')
      await harness.queryWorker(worker.worker_id, 'only this question')
      const latest = (await ledger.findWorker(worker.worker_id))!.worker
      const [, resumed, fork] = latest.incarnations
      expect(fork.forked_from).toBe(resumed.incarnation_id)
      expect(latest.external_presences?.map(row => row.incarnation_id)).toEqual([resumed.incarnation_id, fork.incarnation_id])
      expect(adapter.resume.mock.calls[0][1]).toContain('continue only')
      expect(adapter.fork.mock.calls[0][1]).toContain('only this question')
      expect(adapter.resume.mock.calls[0][2].execution_env).toEqual({ CRABOT_ACTOR: 'agent' })
      expect(adapter.fork.mock.calls[0][2].execution_env).toEqual({ CRABOT_ACTOR: 'agent' })
      expect(deps.issueAgentCliCredential).not.toHaveBeenCalled()
      expect(native).toHaveBeenCalledTimes(3)
      expect(await new InputDeliveryStore(path.join(root, 'workers')).list(worker.worker_id)).toEqual([
        expect.objectContaining({ state: 'delivered' }),
      ])
    } finally { await dispose() }
  }, 30000)

  it.each(['resume', 'query', 'handoff'] as const)('protects all three slots before a native %s or a source teardown', async operation => {
    const { deps, native, dispose } = nativeWorkers()
    friend!.resolved.storage = { workspace_path: '/', access: 'readwrite' }
    const adapter = deps.adapters.get('codex'), entered = vi.fn(() => { throw Error('must not enter') })
    Object.assign(adapter, { resume: entered, fork: entered })
    const original = deps.adapters.get('builtin')
    original.kill = entered
    try {
      const { worker } = await harness.spawnRequestWorker({ ...params, impl: 'codex' }, caller)
      for (const title of ['second', 'third']) await harness.spawnRequestWorker({ ...params, title, impl: 'codex' }, caller)
      if (operation === 'handoff') {
        const { worker: sourceWorker } = await harness.spawnRequestWorker({ ...params, title: 'original' }, caller)
        await expect((harness as any).handoffIncarnation(key, sourceWorker, sourceWorker.incarnations[0], 'codex', 'switch'))
          .rejects.toMatchObject({ code: 'CAPACITY_WAIT' })
        expect((await ledger.findWorker(sourceWorker.worker_id))!.worker.incarnations).toEqual(sourceWorker.incarnations)
      } else if (operation === 'resume') {
        await expect((harness as any).reviveIncarnation(key, worker, worker.incarnations[0], adapter, 'continue'))
          .rejects.toMatchObject({ code: 'CAPACITY_WAIT' })
      } else {
        await expect(harness.queryWorker(worker.worker_id, 'only this question')).rejects.toThrow(/三个外部 Worker/)
      }
      expect(entered).not.toHaveBeenCalled()
      expect(native).toHaveBeenCalledTimes(3)
      expect((await ledger.listAllWorkers()).flatMap(x => x.worker.external_presences ?? [])).toHaveLength(3)
      expect((await ledger.findWorker(worker.worker_id))!.worker.capacity_wait).toBeUndefined()
    } finally { await dispose() }
  }, 30000)

  it('keeps three external entities separate from five working mainlines and reuses only an exited entity', async () => {
    const { deps, native, children, dispose } = nativeWorkers()
    const tasks = new PersonalTaskAdmission(() => 5, () => 'normal')
    deps.personalTasks = tasks
    const open = (title: string, impl: 'codex' | 'builtin') => harness.spawnRequestWorker({ ...params, title, impl }, caller)
    try {
      const { worker } = await open('first', 'codex')
      for (const title of ['second', 'third']) await open(title, 'codex')
      for (const title of ['fourth', 'fifth']) await open(title, 'builtin')
      expect(tasks.count).toBe(5)
      await expect(open('over limit', 'builtin')).rejects.toThrow(/主任务.*未启动/)
      expect((await requests.get(key, recordId))!.record.worker_ids).toHaveLength(5)
      const first = { ...worker.incarnations[0], worker_id: worker.worker_id } as IncarnationHandle
      harness.handleStateChange(first, 'idle')
      await vi.waitFor(() => expect(tasks.count).toBe(4))
      await expect(open('waiting', 'codex')).rejects.toMatchObject({ code: 'CAPACITY_WAIT' })
      expect(tasks.count).toBe(4)
      expect(native).toHaveBeenCalledTimes(3)
      expect(spawn).toHaveBeenCalledTimes(2)
      const exited = once(children[0], 'exit')
      children[0].kill()
      await exited
      const retry = await open('waiting', 'codex')
      expect(retry.status).toBe('spawned')
      expect(native).toHaveBeenCalledTimes(4)
      expect(tasks.count).toBe(5)
      expect((await ledger.findWorker(worker.worker_id))!.worker.external_presences).toBeUndefined()
      expect((await requests.get(key, recordId))!.record.worker_ids).toHaveLength(6)
    } finally { await dispose() }
  }, 30000)

  it('checks the original builtin schedule authority online and rejects a revoked or stale execution', async () => {
    const deps = (harness as any).deps
    const owner = new PersonalWorkerPresences(ledger, async () => {})
    deps.getPersonalWorkerPresences = () => owner
    const token = randomUUID()
    deps.issueAgentCliCredential = vi.fn(async () => ({ token }))
    group.resolved.cli_access.schedule = 'none'
    const { worker } = await harness.spawnRequestWorker({ ...params, impl: 'builtin' }, caller)
    const execution = { kind: 'worker' as const, worker_id: worker.worker_id, incarnation_id: worker.incarnations[0].incarnation_id! }
    expect(deps.issueAgentCliCredential).toHaveBeenCalledWith(expect.objectContaining({ execution, manager_key: key }))
    expect(spawn.mock.calls[0][0].execution_env).toEqual({ CRABOT_TOKEN: token, CRABOT_ACTOR: 'agent' })
    const authorize = () => harness.authorizeAgentCliExecution(execution, 'schedule', 'read')
    await expect(authorize()).resolves.toMatchObject({ valid: true, shell: true, cli_access: 'read', request_verified: true })
    await expect(harness.authorizeAgentCliExecution({ ...execution, incarnation_id: randomUUID() }, 'schedule', 'read')).rejects.toThrow('FORBIDDEN')
    friend!.resolved.cli_access.schedule = 'none'
    await expect(authorize()).rejects.toThrow('PERMISSION_DENIED')
    friend!.resolved.cli_access.schedule = 'write'
    friend!.resolved.tool_access.shell = false
    await expect(authorize()).rejects.toThrow('PERMISSION_DENIED')
    expect(spawn).toHaveBeenCalledOnce()
  })

  it('keeps the original scoped CLI grant for a development checkout', async () => {
    const deps = (harness as any).deps
    const token = randomUUID()
    friend!.resolved.storage = { workspace_path: '/', access: 'readwrite' }
    deps.issueAgentCliCredential = vi.fn(async () => ({ token }))
    spawn.mockImplementationOnce(async (spec: SpawnSpec) => ({ worker_id: spec.worker_id,
      incarnation_id: spec.incarnation_id, seq: 1, impl: 'claude-code', session_ref: 'actual-session' }))
    deps.adapters.set('claude-code', { ...deps.adapters.get('builtin'), implId: 'claude-code' })
    const { worker } = await harness.spawnRequestWorker({ ...params, impl: 'claude-code' }, caller)
    expect(spawn.mock.calls[0][0].execution_env).toEqual({ CRABOT_TOKEN: token, CRABOT_ACTOR: 'agent' })
    await expect(harness.authorizeAgentCliExecution({ kind: 'worker', worker_id: worker.worker_id,
      incarnation_id: worker.incarnations[0].incarnation_id! }, 'schedule')).resolves.toMatchObject({ valid: true })
  })

  it.each(['message', 'scheduled'] as const)('refuses a full direct %s before creating a Worker and admits it after confirmed exit', async trigger_type => {
    const { native, children, dispose } = nativeWorkers()
    const destination = { channel_id: 'voice', session_id: 'private' }
    const direct: SpawnWorkerParams = {
      ...params, managerKey: 'voice::private', impl: 'codex', principal_permissions: friend!.resolved,
      origin: { trigger_type, creator_friend_id: 'actual-owner' }, report_to: destination, target_session: { ...destination, type: 'private' },
    }
    try {
      for (const title of ['first', 'second', 'third']) await harness.spawnRequestWorker({ ...params, title, impl: 'codex' }, caller)
      const original = await ledger.listAllWorkers()
      await expect(harness.spawnWorker(direct)).rejects.toMatchObject({ code: 'CAPACITY_WAIT' })
      expect(await ledger.listAllWorkers()).toEqual(original)
      expect(connection).toHaveBeenCalledTimes(3)
      expect(provision).toHaveBeenCalledTimes(3)
      expect(native).toHaveBeenCalledTimes(3)
      const exited = once(children[0], 'exit')
      children[0].kill()
      await exited
      const worker = await harness.spawnWorker(direct)
      expect(worker.origin).toEqual(direct.origin)
      expect(worker.report_to).toEqual(destination)
      expect(worker.incarnations).toMatchObject([{ impl: 'codex', state: 'running' }])
      expect(native).toHaveBeenCalledTimes(4)
    } finally { await dispose() }
  }, 30000)

  describe('withdraws exactly the original personal capacity wait', () => {
    let active: ReturnType<typeof nativeWorkers>
    let held: Awaited<ReturnType<typeof waitForCapacity>>

    async function waitForCapacity() {
      const paramsForTool = { ...params, impl: 'codex' as const }
      for (const title of ['first', 'second', 'third']) {
        await harness.spawnRequestWorker({ ...paramsForTool, title }, caller)
      }
      const retry = () => harness.spawnRequestWorker(paramsForTool, caller)
      await expect(retry()).rejects.toMatchObject({ code: 'CAPACITY_WAIT' })
      const original = await ledger.listAllWorkers()
      const waiting = original.find(entry => entry.worker.capacity_wait)!.worker
      const worker_id = waiting.worker_id
      const stop = buildWorkerTools({
        harness, requestGuard: guard, requestControl: { scope: 'request', authority: async () => caller },
        context: () => ({ managerKey: key, reportTo: waiting.report_to, principalPermissions: friend?.resolved }),
      }).find(tool => tool.name === 'request_worker_stop')!
      const withdraw = () => stop.call({ worker_id }, {} as never)
      const releaseOne = async () => {
        const first = active.children[0]
        const exited = once(first, 'exit')
        first.kill()
        await exited
      }
      const read = async () => (await new LedgerStore(path.join(root, 'ledgers')).findWorker(worker_id))!.worker
      const assertClosed = async () => {
        const persisted = await read()
        expect(persisted.task).toMatchObject({ status: 'closed', closed: { by: 'manager_stop' } })
        expect(persisted.incarnations).toEqual([])
        expect(persisted.capacity_wait).toBeUndefined()
        expect(await new InputDeliveryStore(path.join(root, 'workers')).list(worker_id)).toEqual([])
        const peers = original.filter(entry => entry.worker.worker_id !== worker_id)
        expect((await ledger.listAllWorkers()).filter(entry => entry.worker.worker_id !== worker_id)).toEqual(peers)
        harness = new WorkerHarness({ ...active.deps, ledger: new LedgerStore(path.join(root, 'ledgers')) })
        await expect(retry()).rejects.toThrow('REQUEST_SPAWN_RECOVERY_REQUIRED')
        expect(active.native).toHaveBeenCalledTimes(3)
      }
      return { worker_id, original, retry, withdraw, read, releaseOne, assertClosed, runtimeStop: vi.spyOn(harness, 'requestWorkerStop') }
    }

    beforeEach(async () => {
      active = nativeWorkers()
      held = await waitForCapacity()
    })
    afterEach(async () => {
      await active.dispose()
      expect(held.runtimeStop).not.toHaveBeenCalled()
    })

    it('consumes one proof once and cannot restart a withdrawn request', async () => {
      const pair = await Promise.all([held.withdraw(), held.withdraw()])
      expect(pair.filter(result => !result.isError)).toHaveLength(1)
      expect(JSON.parse(pair.find(result => !result.isError)!.output)).toEqual({ withdrawn: true, worker_id: held.worker_id })
      await held.assertClosed()
    })

    it('does not stop the process if a concurrent retry won', async () => {
      await held.releaseOne()
      const check = guard.authorizeLoadedControl.bind(guard)
      vi.spyOn(guard, 'authorizeLoadedControl').mockImplementationOnce(async (...args) => {
        await check(...args)
        await held.retry()
      })
      expect((await held.withdraw()).isError).toBe(true)
      expect((await held.read()).task.status).toBe('running')
      expect(active.native).toHaveBeenCalledTimes(4)
    })

    it('does not dispatch a concurrent retry if withdrawal won', async () => {
      await held.releaseOne()
      connection.mockImplementationOnce(async () => {
        expect(JSON.parse((await held.withdraw()).output)).toEqual({ withdrawn: true, worker_id: held.worker_id })
        return { env: {}, dispose: async () => {} }
      })
      await expect(held.retry()).rejects.toThrow('REQUEST_SPAWN_RECOVERY_REQUIRED')
      await held.assertClosed()
    })

    it.each(['revoked', 'revoked during verification', 'owner gone', 'write failed'] as const)('keeps the proof on %s', async scenario => {
      if (scenario === 'revoked') friend = null
      if (scenario === 'revoked during verification') {
        const verify = active.owner.verifyNoPresence.bind(active.owner)
        vi.spyOn(active.owner, 'verifyNoPresence').mockImplementationOnce(async id => {
          await verify(id)
          friend = null
        })
      }
      if (scenario === 'owner gone') active.deps.getPersonalWorkerPresences = () => undefined
      if (scenario === 'write failed') vi.spyOn(ledger, 'upsertWorker').mockRejectedValueOnce(new Error('disk unavailable'))
      expect((await held.withdraw()).isError).toBe(true)
      expect(await ledger.listAllWorkers()).toEqual(held.original)
      expect(active.native).toHaveBeenCalledTimes(3)
    })

    it('does not acknowledge an uncertain write or replay after reopening', async () => {
      const upsert = ledger.upsertWorker.bind(ledger)
      vi.spyOn(ledger, 'upsertWorker').mockImplementationOnce(async (...args) => {
        await upsert(...args)
        throw new Error('missing confirmation')
      })
      expect((await held.withdraw()).isError).toBe(true)
      await held.assertClosed()
    })
  })

  it('uses one original native delivery across a full personal instance, contention, and a freed slot', async () => {
    const { children, native, dispose } = nativeWorkers()
    const receipts = new InputDeliveryStore(path.join(root, 'workers'))
    const p = { ...params, impl: 'codex' as const }
    try {
      for (const title of ['first', 'second', 'third']) await harness.spawnRequestWorker({ ...p, title }, caller)
      await expect(harness.spawnRequestWorker(p, caller)).rejects.toMatchObject({ code: 'CAPACITY_WAIT' })
      expect(native).toHaveBeenCalledTimes(3)
      const waiting = (await ledger.listAllWorkers()).find(item => item.worker.task.title === p.title)!.worker
      expect(waiting.task.status).toBe('queued')
      expect(waiting.incarnations).toEqual([])
      expect(waiting.capacity_wait?.initial?.delivery_id).toBeTruthy()
      expect(await receipts.list(waiting.worker_id)).toEqual([])
      const exited = once(children[0], 'exit')
      children[0].kill()
      await exited
      // Observing a full ledger must never reclaim even a now-exited slot.
      expect(await harness.personalExternalWorkersFull()).toBe(true)
      expect((await ledger.listAllWorkers()).flatMap(entry => entry.worker.external_presences ?? [])).toHaveLength(3)
      const attempts = await Promise.all([harness.spawnRequestWorker(p, caller), harness.spawnRequestWorker(p, caller)])
      expect(attempts.map(result => result.status).sort()).toEqual(['existing', 'spawned'])
      expect(native).toHaveBeenCalledTimes(4)
      const latest = (await ledger.findWorker(waiting.worker_id))!.worker
      expect(latest.origin).toEqual(waiting.origin)
      expect(latest.report_to).toEqual(waiting.report_to)
      expect(latest.capacity_wait).toBeUndefined()
      expect(latest.external_presences).toMatchObject([{ impl: 'codex', phase: 'dispatching' }])
      expect(await receipts.list(waiting.worker_id)).toMatchObject([{ state: 'delivered', delivery_id: waiting.capacity_wait!.initial!.delivery_id }])
    } finally {
      await dispose()
    }
  }, 30000)

  it.each(['accepted', 'pending_in_ui', 'not_pasted', 'lost', 'revoked', 'selection-revoked', 'revoked-during-connection', 'close-unselected', 'full', 'false-full', 'expired', 'record-failed','pending-manager-notice'] as const)(
    'binds private first input to the real request, current authority and one original receipt: %s', async outcome => {
      const deps = (harness as any).deps
      deps.now = () => new Date(Date.now()).toISOString()
      const adapter = deps.adapters.get('builtin'), preflight = vi.fn(async () => {})
      const hostStop = vi.fn(async () => { throw Error('unrelated process') })
      deps.adapters.set('codex', { ...adapter, implId: 'codex', preflightProvision: preflight, stop:hostStop })
      deps.assertExecutionPolicy = (_impl: string, permissions: ResolvedPermissions) => {
        if (permissions.storage?.access !== 'readwrite') throw Error('owner required')
      }
      const p = { ...params, impl: 'codex' as const }
      const receipts = new InputDeliveryStore(path.join(root, 'workers'))
      const opens: Array<Extract<PersonalExternalWorkerRequest, {operation:'open'}>> = []
      const actionCounts: string[] = []
      const nativeSession = randomUUID()
      const deadlines: number[] = []
      let closeCalls = 0
      const permissions = vi.fn(async (proof, challengeId: string) => {
        expect(challengeId).toMatch(/^[a-f0-9-]{36}$/)
        expect(proof).toEqual({kind: 'friend', source})
        return {source: structuredClone(friend)}
      })
      const wire = vi.fn(async (_method: string, open: typeof opens[number] | {operation:'close';session_id:string}) => {
        if (open.operation === 'close') {
          expect(open.session_id).toBe(nativeSession)
          closeCalls++
          if (outcome === 'full') throw new RpcCallError('OUTCOME_UNKNOWN','tree not settled')
          return {stopped:true}
        }
        opens.push(open)
        expect(open.source).toEqual({kind:'spawn'})
        expect(open.initial).toMatchObject({kind:'delivery',text:expect.stringContaining(params.prompt)})
        if ((outcome === 'full' || outcome === 'expired') && opens.length === 1) throw new RpcCallError('CAPACITY_WAIT','three live private sessions')
        const check = {challenge_id: randomUUID(), request_sha256: sha256CanonicalJson(open), action:'check'}
        await harness.verifyPersonalExternalSource(check)
        expect(await receipts.list(open.worker_id)).toEqual([])
        if (outcome === 'revoked') friend = null
        if (outcome === 'selection-revoked') deps.getPersonalExternalWorker = () => undefined
        await harness.verifyPersonalExternalSource({...check, action:'claim', challenge_id:randomUUID()})
        const [receipt] = await receipts.list(open.worker_id)
        expect(receipt).toMatchObject({delivery_id: (open.initial as {delivery_id:string}).delivery_id, manager_key:key,
          worker_id:open.worker_id, state:'pending',phase:'attempting'})
        const incarnation = (await ledger.findWorker(open.worker_id))!.worker.incarnations[0]
        expect(Date.parse(receipt.deadline_at)).toBe(Date.parse(incarnation.started_at) + 120_000)
        await expect(harness.verifyPersonalExternalSource({...check, action:'claim', challenge_id:randomUUID()})).rejects.toMatchObject({code:'FORBIDDEN'})
        actionCounts.push('native')
        if (outcome === 'lost') throw new RpcCallError('SERVICE_UNAVAILABLE','reply lost')
        if (outcome === 'false-full') throw new RpcCallError('CAPACITY_WAIT','invalid after claim')
        const disposition = outcome === 'full' || outcome === 'record-failed' || outcome === 'close-unselected' ? 'accepted' : outcome
        return {session_id:nativeSession,session_ref:'original-native-reference',initial_input:{
          control_state:disposition==='accepted'?'running':'waiting_action', disposition}}
      })
      const claimConnection = vi.fn(async (impl: string, challenge: string) => {
        expect(impl).toBe('codex')
        expect(permissions.mock.calls.at(-1)?.[1]).toBe(challenge)
        expect(await receipts.list(opens.at(-1)!.worker_id)).toEqual([])
        if (outcome === 'revoked-during-connection') friend = null
      })
      const transport = {connection: claimConnection, permission: permissions, call: (request:PersonalExternalWorkerRequest,deadline:number) => {
        if (request.operation === 'open') deadlines.push(deadline)
        return callPersonalExternalWorker({callModuleManagerSensitive:wire as any},'test-original',request,deadline)
      }}
      deps.getPersonalExternalWorker = () => transport
      if (outcome === 'pending-manager-notice') {
        const create = InputDeliveryStore.prototype.create
        const writeFailure = InputDeliveryStore.prototype.settleFailed
        const savedFailure = Promise.withResolvers<void>()
        let sweep: Promise<void> | undefined
        vi.spyOn(InputDeliveryStore.prototype, 'settleFailed').mockImplementationOnce(async function(this: InputDeliveryStore, ...args) {
          const result = await writeFailure.apply(this, args)
          savedFailure.resolve()
          return result
        })
        vi.spyOn(InputDeliveryStore.prototype, 'create').mockImplementationOnce(async function(this: InputDeliveryStore, value) {
          const original = await create.call(this, value)
          vi.spyOn(Date, 'now').mockReturnValue(Date.parse(original.deadline_at) + 1)
          sweep = harness.sweepLiveness()
          await savedFailure.promise
          expect(await this.get(original.worker_id,original.delivery_id)).toMatchObject({
            state:'failed', manager_notification:{status:'pending'},
          })
          return original
        })
        await expect(harness.spawnRequestWorker(p,caller)).rejects.toMatchObject({code:'OUTCOME_UNKNOWN'})
        await sweep
        expect(actionCounts).toEqual([])
        expect(spawn).not.toHaveBeenCalled()
        const [saved] = await ledger.listAllWorkers()
        expect(await new InputDeliveryStore(path.join(root,'workers')).list(saved.worker.worker_id)).toMatchObject([{
          state:'failed', failure:{reason_code:'submission_unconfirmed_timeout'}, manager_notification:{status:'pending'},
        }])
        return
      }
      if (outcome === 'record-failed') vi.spyOn(InputDeliveryStore.prototype, 'settleDelivered').mockRejectedValueOnce(Error('receipt could not be saved'))
      if (outcome === 'full' || outcome === 'expired') {
        await expect(harness.spawnRequestWorker(p,caller)).rejects.toMatchObject({code:'CAPACITY_WAIT'})
        const [waiting] = await ledger.listAllWorkers()
        expect(waiting.worker.capacity_wait?.initial?.delivery_id).toBe((opens[0].initial as {delivery_id:string}).delivery_id)
        expect(await receipts.list(waiting.worker.worker_id)).toEqual([])
        vi.spyOn(Date, 'now').mockReturnValue(deadlines[0] + 300_000)
        if (outcome === 'expired') {
          const first = opens[0].initial as { delivery_id: string; text: string }
          const old = await receipts.create({ delivery_id:first.delivery_id, worker_id:waiting.worker.worker_id, manager_key:key,
            raw:false,text_preview:first.text,created_at:time,updated_at:time,deadline_at:time,state:'pending',manager_notification:{status:'not_required'} })
          await expect(harness.spawnRequestWorker(p,caller)).rejects.toThrow('REQUEST_SPAWN_RECOVERY_REQUIRED')
          expect(await receipts.get(waiting.worker.worker_id,first.delivery_id)).toEqual(old)
          expect((await ledger.findWorker(waiting.worker.worker_id))!.worker.capacity_wait).toEqual(waiting.worker.capacity_wait)
          expect(opens).toHaveLength(1)
          expect(actionCounts).toEqual([])
          return
        }
      }
      const operation = harness.spawnRequestWorker(p,caller)
      const revokedBefore = outcome === 'revoked' || outcome === 'selection-revoked'
      const revoked = revokedBefore || outcome === 'revoked-during-connection'
      const uncertain = outcome === 'lost' || outcome === 'false-full' || outcome === 'record-failed'
      if (uncertain) await expect(operation).rejects.toMatchObject({code:'OUTCOME_UNKNOWN'})
      else if (revoked) await expect(operation).rejects.toThrow()
      else expect((await operation).worker.incarnations[0].session_ref).toBe('original-native-reference')
      expect(opens).toHaveLength(outcome === 'full' ? 2 : 1)
      if (outcome === 'full') {
        expect(opens[0].initial).toEqual(opens[1].initial)
        expect(opens[0].incarnation_id).not.toBe(opens[1].incarnation_id)
        expect(deadlines[1]).toBe(Date.now() + 120_000)
      }
      expect(spawn).not.toHaveBeenCalled()
      expect(provision).not.toHaveBeenCalled()
      expect(preflight).toHaveBeenCalled()
      const [original] = await ledger.listAllWorkers()
      expect(original.worker.capacity_wait).toBeUndefined()
      const stored = await receipts.list(original.worker.worker_id)
      expect(claimConnection).toHaveBeenCalledTimes(revokedBefore ? 0 : 1)
      expect(actionCounts).toHaveLength(revoked ? 0 : 1)
      if (revoked) expect(stored).toEqual([])
      else if (outcome==='pending_in_ui') expect(stored).toMatchObject([{state:'pending',phase:'pending_in_ui'}])
      else if (outcome==='not_pasted') expect(stored).toMatchObject([{state:'failed',failure:{certainty:'not_delivered'}}])
      else if (uncertain) expect(stored).toMatchObject([{state:'failed',failure:{certainty:'unknown'}}])
      else expect(stored).toMatchObject([{state:'delivered'}])
      if (uncertain) {
        expect(original.worker.incarnations[0].ended_reason).toBeUndefined()
        await expect(harness.spawnRequestWorker(p,caller)).rejects.toThrow('REQUEST_SPAWN_RECOVERY_REQUIRED')
      }
      if (outcome==='accepted'||outcome==='full'||outcome==='close-unselected') {
        if (outcome === 'close-unselected') deps.getPersonalExternalWorker = () => { throw new Error('original installation no longer selected') }
        const stopped = await harness.requestWorkerStop(original.worker.worker_id)
        expect(stopped.status).toBe(outcome==='accepted'?'succeeded':'unknown')
        const task = (await ledger.findWorker(original.worker.worker_id))!.worker.task
        if (outcome !== 'accepted') expect(task).toMatchObject({status:'halted', halt:{halt_reason:'unknown',stop_unverified:true}})
        else expect(task.status).toBe('closed')
        expect(closeCalls).toBe(outcome === 'close-unselected' ? 0 : 1)
        expect(hostStop).not.toHaveBeenCalled()
      }
    })

  it.each([
    // outcome, private RPCs, verified claims, expected receipt (or failure certainty)
    ['accepted', 1, 1, 'delivered'], ['accepted-idle', 1, 1, 'delivered'],
    ['not_pasted', 1, 1, 'not_delivered'], ['pending_in_ui', 1, 1, 'unknown'], ['lost', 1, 1, 'unknown'],
    ['missing-caller', 0, 0, 'not_delivered'], ['raw', 0, 0, 'not_delivered'], ['redirect', 0, 0, 'not_delivered'],
    ['revoked', 1, 0, 'not_delivered'], ['selection-lost', 1, 0, 'not_delivered'], ['session-changed', 1, 0, 'not_delivered'],
    ['target-before-input', 0, 0, 'not_delivered'], ['other-permission', 0, 0, 'not_delivered'], ['expired-before-claim', 1, 0, 'unknown'],
  ] as const)('delivers ordinary managed input on its existing receipt and current caller: %s', async (outcome, calls, verified, expected) => {
      const deps = (harness as any).deps
      deps.now = () => new Date().toISOString()
      const hostSend = vi.fn(async () => {})
      deps.adapters.set('codex', { ...deps.adapters.get('builtin'), implId: 'codex', sendInput: hostSend, preflightProvision: async () => {} })
      const permitted = (p?: ResolvedPermissions | null) => p?.storage?.access === 'readwrite'
      deps.assertExecutionPolicy = (_impl: string, p?: ResolvedPermissions) => { if (!permitted(p)) throw Error('original permission required') }
      vi.spyOn(executionPolicy, 'executionAdmission').mockImplementation((_impl, p) =>
        ({ status: permitted(p) ? 'allowed' : 'blocked', reasons: [] }))
      const sessionId = randomUUID(), receipts = new InputDeliveryStore(path.join(root,'workers'))
      const inputs: string[] = [], claims: string[] = []
      const text = 'a'.repeat(202) + ' original input'
      const deadline = new Date(Date.now() + 40_000).toISOString()
      const wire = vi.fn(async (_method:string, request:PersonalExternalWorkerRequest) => {
        const check = { request_sha256:sha256CanonicalJson(request), challenge_id:randomUUID(), action:'claim' }
        if (request.operation === 'open') {
          await harness.verifyPersonalExternalSource({ ...check, action:'check' })
          await harness.verifyPersonalExternalSource({ ...check, challenge_id:randomUUID() })
          return { session_id:sessionId,session_ref:'original-session',initial_input:{control_state:'running',disposition:'accepted'} }
        }
        if (request.operation !== 'input') throw Error('unexpected operation')
        expect(request.session_id).toBe(sessionId)
        expect(request.text).toBe(text)
        const [worker] = await ledger.listAllWorkers()
        const original = await receipts.get(worker.worker.worker_id,request.delivery_id)
        expect(original).toMatchObject({delivery_id:request.delivery_id,manager_key:key,state:'pending',phase:'attempting',deadline_at:deadline})
        expect(original!.text_preview).not.toContain('original input')
        await expect(harness.verifyPersonalExternalSource({...check, request_sha256:sha256CanonicalJson({...request,text:text+' changed'})}))
          .rejects.toMatchObject({code:'FORBIDDEN'})
        if (outcome === 'revoked') friend = null
        if (outcome === 'selection-lost') deps.getPersonalExternalWorker = () => undefined
        if (outcome === 'session-changed') await ledger.upsertWorker(key,worker.worker.worker_id,previous => previous && ({
          ...previous, incarnations: previous.incarnations.map(inc => inc.impl === 'codex' ? { ...inc, session_ref:'changed' } : inc),
        }))
        if (outcome === 'expired-before-claim') {
          const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.parse(deadline) + 1)
          try { return await harness.verifyPersonalExternalSource(check) } finally { clock.mockRestore() }
        }
        await harness.verifyPersonalExternalSource(check)
        await expect(harness.verifyPersonalExternalSource({...check,challenge_id:randomUUID()})).rejects.toMatchObject({code:'FORBIDDEN'})
        claims.push(request.delivery_id)
        if (outcome === 'lost') throw new RpcCallError('SERVICE_UNAVAILABLE','original response lost')
        const accepted = outcome === 'accepted' || outcome === 'accepted-idle'
        if (accepted) inputs.push(request.delivery_id)
        if (accepted) return { input: { control_state: outcome === 'accepted-idle' ? 'waiting_text' : 'running', disposition: 'accepted' } }
        return { input: { control_state: 'waiting_action', disposition: outcome } }
      })
      const claimConnection = vi.fn(async () => {})
      const transport = { connection: claimConnection, permission:async (params:unknown) => {
        expect(params).toEqual({kind:'friend',source}); return {source:structuredClone(friend)}
      }, call:(request:PersonalExternalWorkerRequest,end:number) => callPersonalExternalWorker({callModuleManagerSensitive:wire as any},'original',request,end) }
      deps.getPersonalExternalWorker = () => transport
      const { worker } = await harness.spawnRequestWorker({...params,impl:'codex'},caller)
      if (outcome === 'other-permission') {
        // Only the group could execute now. The original session used the human's individual grant.
        vi.mocked(executionPolicy.executionAdmission).mockImplementation((_impl, p) =>
          ({ status: p?.storage?.access === 'read' ? 'allowed' : 'blocked', reasons: [] }))
      }
      if (outcome === 'target-before-input') await ledger.upsertWorker(key,worker.worker_id,previous => previous && ({
        ...previous, report_to: { ...previous.report_to, session_id: 'changed-target' },
      }))
      const result = await harness.sendToWorker(worker.worker_id, text, {managerKey:key, deadline_at:deadline,
        authorize:async()=>{ await guard.authorizeControl(worker.worker_id,caller,async()=>({allowed:true})) },
        ...(outcome === 'missing-caller' ? {} : {requestCaller:caller}), raw: outcome === 'raw', immediate_redirect: outcome === 'redirect' })
      expect(hostSend).not.toHaveBeenCalled()
      expect(claimConnection).toHaveBeenCalledOnce()
      const accepted = expected === 'delivered'
      expect(result.status).toBe(accepted ? 'delivered' : 'failed')
      if (result.status === 'failed') expect(result.certainty).toBe(expected)
      expect(claims).toEqual(verified ? [result.delivery_id] : [])
      expect(inputs).toEqual(accepted ? [result.delivery_id] : [])
      if (outcome === 'accepted-idle') expect((await ledger.findWorker(worker.worker_id))!.worker.incarnations[0].state).toBe('idle')
      expect(await receipts.get(worker.worker_id,result.delivery_id)).toMatchObject({deadline_at:deadline,state:result.status,manager_key:key})
      await (harness as any).flushInbox(worker.worker_id)
      expect(wire.mock.calls.filter(([,r])=>r.operation==='input')).toHaveLength(calls)
    })

  it.each([
    ['fork', 'ok'], ['resume', 'ok'], ['fork', 'other-request'], ['resume', 'revoked'],
    ['fork', 'no-receipt'], ['resume', 'missing-meta'], ['fork', 'not_pasted'], ['resume', 'full'],
    ['fork', 'expired'], ['resume', 'lost-reply'], ['resume', 'not_pasted'], ['resume', 'no-revive'], ['resume', 'replaced-parent'], ['resume', 'replaced-impl'],
  ] as const)('opens one original personal %s through its private source: %s', async (kind, outcome) => {
    const data = path.join(root, 'data')
    const deps = { ...(harness as any).deps, workersDir: path.join(data, 'agent', 'workers') }
    contexts = new WorkerContextStore(deps.workersDir)
    guard = new WorkerRequestGuard(ledger, contexts, requests, async kind => structuredClone(kind === 'group' ? group : friend))
    harness = new WorkerHarness(deps)
    deps.now = () => new Date().toISOString()
    const native = vi.fn(async () => { throw Error('ordinary host adapter called') })
    deps.adapters.set('codex', { ...deps.adapters.get('builtin'), implId: 'codex', preflightProvision: async () => {},
      provision: native, fork: native, resume: native, kill: native, readTerminal: native })
    const admitted = (p?: ResolvedPermissions | null) => p?.storage?.access === 'readwrite'
    deps.assertExecutionPolicy = (_: string, p?: ResolvedPermissions) => { if (!admitted(p)) throw Error('original permission required') }
    vi.spyOn(executionPolicy, 'executionAdmission').mockImplementation((_, p) =>
      ({ status: admitted(p) ? 'allowed' : 'blocked', reasons: [] }))
    const parentRef = 'original-provider', childRef = kind === 'resume' ? parentRef : 'forked-provider'
    const close: string[] = [], opens: Extract<PersonalExternalWorkerRequest, { operation: 'open' }>[] = []
    const receiptFiles = new InputDeliveryStore(deps.workersDir), queries = new QueryReceiptStore(deps.workersDir)
    const deadlines = new Map<string, number>()
    const question = 'synthetic second question', sid = randomUUID(), childSid = randomUUID()
    const wire = async (_method: string, req: PersonalExternalWorkerRequest) => {
      if (req.operation === 'close') { close.push(req.session_id); return { stopped: true } }
      if (req.operation !== 'open' || !req.initial) throw Error('unexpected operation')
      const check = { request_sha256: sha256CanonicalJson(req), action: 'check', challenge_id: randomUUID() }
      if (req.source.kind !== 'spawn' && outcome === 'full') throw new RpcCallError('CAPACITY_WAIT','original Core capacity')
      if (req.source.kind !== 'spawn') {
        const receipt = req.initial.kind === 'query' ? await queries.get(req.worker_id, req.initial.query_id)
          : await receiptFiles.get(req.worker_id, req.initial.delivery_id)
        expect(receipt).toBeDefined()
        const originalEnd = receipt && ('establishment_deadline_at' in receipt ? receipt.establishment_deadline_at : receipt.deadline_at)
        expect(deadlines.get(req.incarnation_id)).toBe(Date.parse(originalEnd!))
      }
      await harness.verifyPersonalExternalSource(check)
      if (req.source.kind !== 'spawn' && outcome === 'expired') vi.spyOn(Date,'now').mockReturnValue(deadlines.get(req.incarnation_id)! + 1)
      if (req.source.kind !== 'spawn' && outcome === 'revoked') friend = null
      if (req.source.kind === 'fork' && outcome === 'no-receipt') {
        await queries.settleFailed(req.worker_id,req.source.query_id,{reason_code:'query_submit_failed',phase:'establishment',certainty:'unknown',reason:'original failed'},deps.now())
      }
      await harness.verifyPersonalExternalSource({ ...check, action:'claim', challenge_id: randomUUID() })
      const dir = path.join(data,'agent','worker-adapters','codex',req.worker_id)
      await fs.mkdir(dir,{recursive:true,mode:0o700})
      const seq = req.source.kind === 'spawn' ? 1 : 9
      const ref = req.source.kind === 'spawn' ? parentRef : childRef
      const obs = JSON.parse(req.initial.text.split('<workspace-git-observation>\n').at(-1)!.split('\n</workspace-git-observation>')[0])
      await fs.writeFile(path.join(dir,'workspace-git-'+seq+'.json'), JSON.stringify({worker_id:req.worker_id,
        incarnation_id:req.incarnation_id,workspace_root:obs.workspace_root,baseline:obs}),{mode:0o600})
      const saved = (await ledger.findWorker(req.worker_id))!.worker
      const workspace = await workspaces.resolveExisting(req.worker_id,saved.incarnations[0].workspace,saved.workspace_id)
      if (req.source.kind === 'spawn' || outcome !== 'missing-meta') {
        await fs.writeFile(path.join(dir,'meta-'+seq+'.json'),JSON.stringify({seq,state:'running',session_id:ref,
          workspace_root:workspace.root,runtime_root:workspace.runtime_root,workspace_id:workspace.workspace_id}),{mode:0o600})
      }
      if (req.source.kind !== 'spawn') {
        opens.push(req)
        if (outcome === 'lost-reply') throw new RpcCallError('OUTCOME_UNKNOWN', 'synthetic return lost')
      }
      return {session_id:req.source.kind === 'spawn' ? sid : childSid,session_ref:ref,
        initial_input:{control_state:'running',disposition:req.source.kind !== 'spawn' && outcome==='not_pasted' ? 'not_pasted' : 'accepted'}}
    }
    const connections = new Set<string>()
    const transport = {
      connection: async (impl: string, challenge: string) => {
        expect(impl).toBe('codex')
        expect(connections.has(challenge)).toBe(false)
        connections.add(challenge)
      },
      permission: async (params: unknown) => { expect(params).toEqual({kind:'friend', source}); return {source:structuredClone(friend)} },
      call: (req: PersonalExternalWorkerRequest, end: number) => {
        if (req.operation === 'open') deadlines.set(req.incarnation_id, end)
        return callPersonalExternalWorker({callModuleManagerSensitive:wire as any},'test-only',req,end)
      },
    }
    deps.getPersonalExternalWorker = () => transport
    const {worker} = await harness.spawnRequestWorker({...params,impl:'codex'},caller)
    const parent = worker.incarnations[0]
    if (kind === 'resume') await ledger.upsertWorker(key,worker.worker_id,prev => prev && ({...prev,
      task:{...prev.task,status:'halted',halt:{halt_reason:'turn_end',halted_at:deps.now()}},
      incarnations:prev.incarnations.map(i => i.impl === 'codex' ? {...i,state:'exited',ended_reason:'completed',ended_at:deps.now()} : i)}))
    const selectOther = vi.fn(() => { throw Error('must not select another implementation') })
    if (outcome === 'no-revive') {
      const adapter = deps.adapters.get('codex')
      adapter.capabilities = () => ({ fork: true, revive: false })
      deps.selectWorkerImpl = selectOther
    }
    if (outcome === 'replaced-parent' || outcome === 'replaced-impl') {
      deps.adapters.get('builtin').sendInput = native
      const store: InputDeliveryStore = (harness as any).inputDeliveryStore
      const originalUpdate = store.updatePendingPhase.bind(store)
      vi.spyOn(store, 'updatePendingPhase').mockImplementation(async (...args) => {
        const result = await originalUpdate(...args)
        if (args[2] === 'continuing') {
          await ledger.upsertWorker(key, worker.worker_id, prev => prev && ({ ...prev, incarnations: [...prev.incarnations,
            { ...parent, seq: 2, impl: outcome === 'replaced-impl' ? 'builtin' : 'codex', state: 'running', incarnation_id: randomUUID(), session_ref: 'new-parent' } ] }))
        }
        return result
      })
    }
    let originalCaller = caller
    if (outcome === 'other-request') {
      const original = (await requests.get(key, recordId))!.source.message
      const second = await trustedInputs.capture(key, [{ ...original, platform_message_id: 'second-original-message' }])
      const other = await requests.forInputs(key, second).create({ source_id: second[0].source_id, delivery: 'origin' })
      expect(other.request_id).not.toBe(recordId)
      originalCaller = new ConversationRequestAuthority(requests, key, other.request_id, 'request',
        async kind => structuredClone(kind === 'group' ? group : friend))
    }
    const tools = buildWorkerTools({
      harness, requestGuard: guard, requestControl: { scope: 'request', authority: async () => originalCaller },
      context: () => ({ managerKey: key, episodeId: 'synthetic-episode', creatorFriendId: 'actual-owner',
        reportTo: worker.report_to, principalPermissions: params.principal_permissions }),
    })
    if (kind === 'fork') {
      const reply = await tools.find(tool => tool.name === 'query_worker')!.call({worker_id:worker.worker_id, question}, {} as any)
      expect(reply.isError).toBe(outcome !== 'ok')
      if (outcome === 'ok') {
        const returned = JSON.parse(reply.output as string)
        expect(returned).toMatchObject({status:'started',fork_seq:9,query_id:(opens[0].source as any).query_id})
        expect(await queries.get(worker.worker_id,returned.query_id)).toMatchObject({state:'running',fork_seq:9})
      }
    } else {
      const reply = await tools.find(tool => tool.name === 'send_to_worker')!.call({worker_id:worker.worker_id,text:question}, {} as any)
      expect(reply.isError).toBe(false)
      const result = JSON.parse(reply.output as string)
      expect(result.status).toBe(outcome === 'ok' ? 'delivered' : 'failed')
      if (result.status === 'failed') expect(result.certainty).toBe(['missing-meta','lost-reply'].includes(outcome) ? 'unknown' : 'not_delivered')
      const saved = await receiptFiles.get(worker.worker_id,result.delivery_id)
      expect(saved?.state).toBe(result.status)
      if (outcome === 'ok') expect(opens[0].initial).toMatchObject({kind:'delivery',delivery_id:result.delivery_id})
      await (harness as any).flushInbox(worker.worker_id)
    }
    expect(native).not.toHaveBeenCalled()
    expect(selectOther).not.toHaveBeenCalled()
    expect(opens).toHaveLength(['ok', 'not_pasted', 'missing-meta', 'lost-reply'].includes(outcome) ? 1 : 0)
    expect(connections.size).toBe(1 + opens.length)
    expect(close).toEqual(outcome === 'missing-meta' || (kind === 'fork' && outcome === 'not_pasted') ? [childSid] : [])
    const current = (await ledger.findWorker(worker.worker_id))!.worker
    if (outcome === 'ok' || (kind === 'resume' && outcome === 'not_pasted')) {
      expect(opens[0].source).toMatchObject({kind,parent_incarnation_id:parent.incarnation_id})
      expect(opens[0].initial!.text.startsWith(question+'\n\n<workspace-git-observation>')).toBe(true)
      expect(current.incarnations.at(-1)).toMatchObject({seq:9,session_ref:childRef,incarnation_id:opens[0].incarnation_id})
    } else expect(current.incarnations).toHaveLength(['replaced-parent', 'replaced-impl'].includes(outcome) ? 2 : 1)
  })

  it.each(['original', 'exited', 'denied-before', 'denied-after', 'replaced-after', 'selection-lost', 'read-failed'] as const)(
    'observes only the authorized, original personal terminal: %s', async scenario => {
      const deps = (harness as any).deps
      deps.now = () => new Date().toISOString()
      deps.assertExecutionPolicy = () => {}
      const historical = vi.fn(async () => ({ kind: 'final_terminal', text: 'archive', captured_at: time }))
      deps.adapters.set('codex', { ...deps.adapters.get('builtin'), implId: 'codex', preflightProvision: async () => {}, readTerminal: historical })
      const sessionId = randomUUID()
      const observed: string[] = []
      let ownerAllowed = true
      let workerId: string
      const transport = {
        connection: async () => {},
        permission: async () => ({ source: structuredClone(friend) }),
        call: async (request: PersonalExternalWorkerRequest) => {
          if (request.operation === 'open') {
            const check = { challenge_id: randomUUID(), request_sha256: sha256CanonicalJson(request) }
            await harness.verifyPersonalExternalSource({ ...check, action: 'claim' })
            return { session_id: sessionId, session_ref: 'original-ref', initial_input: { control_state: 'running', disposition: 'accepted' } }
          }
          if (request.operation !== 'observe') throw Error('unexpected operation')
          observed.push(request.session_id)
          if (scenario === 'denied-after') ownerAllowed = false
          if (scenario === 'replaced-after') {
            await ledger.upsertWorker(key, workerId, w => w && ({ ...w, incarnations: w.incarnations.map(i => ({ ...i, session_ref: 'replacement' })) }))
          }
          if (scenario === 'read-failed') throw new RpcCallError('NOT_READY', 'unavailable')
          return { state: scenario === 'exited' ? 'exited' : 'running', terminal: { kind: 'headless_text', text: 'original view' } }
        },
      }
      deps.getPersonalExternalWorker = () => transport
      const { worker } = await harness.spawnRequestWorker({ ...params, impl: 'codex' }, caller)
      workerId = worker.worker_id
      // Existing history RPC has no local Manager authorization and cannot invoke the private reader.
      await expect(harness.getWorkerTerminal(workerId)).resolves.toMatchObject({ text: 'archive' })
      expect(observed).toEqual([])
      historical.mockClear()
      if (scenario === 'selection-lost') deps.getPersonalExternalWorker = () => undefined
      if (scenario === 'denied-before') ownerAllowed = false
      const authorize = async () => {
        if (!ownerAllowed) throw Error('PERMISSION_DENIED')
        await guard.authorizeControl(workerId, caller, async () => ({ allowed: true }))
        return (await ledger.findWorker(workerId))!.worker
      }
      const read = harness.getWorkerTerminal(workerId, { seq: worker.incarnations[0].seq, authorize })
      if (scenario === 'original' || scenario === 'exited') {
        await expect(read).resolves.toEqual({ kind: 'headless_text', text: 'original view' })
        expect((await ledger.findWorker(workerId))!.worker).toEqual(worker)
      } else await expect(read).rejects.toThrow()
      expect(observed).toEqual(scenario === 'selection-lost' || scenario === 'denied-before' ? [] : [sessionId])
      expect(historical).not.toHaveBeenCalled()
    })

  it('keeps a proven original first-open refusal queued without starting any incarnation or crash recovery', async () => {
    // This stand-in has no platform launcher. The actual private client, request/permission stores and ledger run unchanged.
    const original = (harness as any).deps.adapters.get('builtin')
    ;(harness as any).deps.adapters.set('codex', { ...original, implId: 'codex' })
    ;(harness as any).deps.assertExecutionPolicy = (impl: string, permission: ResolvedPermissions) => {
      if (impl !== 'codex' || permission.storage?.access !== 'readwrite') throw Error('owner required')
    }
    const deliveryId = randomUUID()
    let actualText = ''
    const callModuleManagerSensitive = vi.fn().mockRejectedValue(new RpcCallError('CAPACITY_WAIT', 'fixture full'))
    spawn.mockImplementation(async (spec: SpawnSpec) => {
      actualText = spec.prompt
      return callPersonalExternalWorker({ callModuleManagerSensitive }, 'fixture', {
        operation: 'open', source: { kind: 'spawn' }, worker_id: spec.worker_id, incarnation_id: spec.incarnation_id!,
        impl: 'codex', initial: { kind: 'delivery', delivery_id: deliveryId, text: spec.prompt },
      }, Date.now() + 3000)
    })
    await expect(harness.spawnRequestWorker({ ...params, impl: 'codex' }, caller)).rejects.toMatchObject({ code: 'CAPACITY_WAIT' })
    const [entry] = await new LedgerStore(path.join(root, 'ledgers')).listAllWorkers()
    expect(entry.worker.task.status).toBe('queued')
    expect(entry.worker.incarnations).toEqual([])
    expect(entry.worker.capacity_wait).toEqual({ incarnation_id: callModuleManagerSensitive.mock.calls[0][1].incarnation_id, impl: 'codex',
      request_sha256: expect.stringMatching(/^[0-9a-f]{64}$/), initial: { delivery_id: deliveryId, sha256: createHash('sha256').update(actualText).digest('hex') } })
    expect(entry.worker.recovery_notices).toBeUndefined()
    expect(entry.worker.origin.request?.request_id).toBe(recordId)
    expect(JSON.stringify(entry.worker)).not.toContain('<workspace-git-observation>')
    expect(spawn).toHaveBeenCalledOnce()
    await harness.reconcileOnStartup()
    expect(spawn).toHaveBeenCalledOnce()
    expect((await ledger.findWorker(entry.worker.worker_id))?.worker.capacity_wait).toEqual(entry.worker.capacity_wait)
  })

  it.each(['same', 'changed-thread', 'changed-file', 'same-file', 'changed-git', 'revoked', 'missing-provider', 'new-agent', 'lost-worker',
    'full-again', 'wrong-receipt', 'unpublished', 'lost-after-consumption'] as const)('checks original contents and consumes just once: %s', async scenario => {
    const deps = (harness as any).deps
    deps.adapters.set('codex', { ...deps.adapters.get('builtin'), implId: 'codex' })
    deps.assertExecutionPolicy = (_impl: string, permission: ResolvedPermissions) => {
      if (permission.storage?.access !== 'readwrite') throw Error('owner required')
    }
    const originalDelivery = randomUUID(), accepted = { disposition: 'accepted', control_state: 'running' }
    const actual: Array<{ id: string; text: string; incarnation: string }> = []
    const wire = vi.fn().mockRejectedValueOnce(new RpcCallError('CAPACITY_WAIT', 'fixture full'))
    const start = async (spec: SpawnSpec, delivery: string) => {
      const original = { id: delivery, text: spec.prompt, incarnation: spec.incarnation_id! }
      actual.push(original)
      const response = await callPersonalExternalWorker({ callModuleManagerSensitive: wire }, 'fixture', { operation: 'open',
        worker_id: spec.worker_id, incarnation_id: original.incarnation, impl: 'codex', source: { kind: 'spawn' },
        initial: { kind: 'delivery', delivery_id: delivery, text: spec.prompt } }, Date.now() + 3000)
      if (!('session_ref' in response)) throw Error('expected original handle')
      return { worker_id: spec.worker_id, incarnation_id: spec.incarnation_id, seq: 1, impl: 'codex', session_ref: response.session_ref,
        initial_input: response.initial_input }
    }
    spawn.mockImplementation((spec: SpawnSpec) => start(spec, originalDelivery))
    deps.openPersonalExternalSpawn = vi.fn(async (spec: SpawnSpec, original: { initial: { delivery_id: string } }) => {
      const persisted = (await ledger.findWorker(spec.worker_id))!.worker
      expect(persisted.capacity_wait).toBeUndefined()
      expect(persisted.incarnations[0].incarnation_id).toBe(spec.incarnation_id)
      return start(spec, scenario === 'wrong-receipt' ? randomUUID() : original.initial.delivery_id)
    })
    const fileBacked = scenario === 'changed-file' || scenario === 'same-file'
    const history = Array.from({ length: fileBacked ? 20 : 1 }, (_, i) => ({
      platform_message_id: `m${i}`, platform_timestamp: new Date(Date.parse(time) + i * 1000).toISOString(),
      sender: { platform_user_id: 'u1' }, content: { type: 'text', text: fileBacked ? 'original text '.repeat(65) : 'original text' },
    }))
    deps.fetchThreadHistory = async () => history
    const p = { ...params, ...(fileBacked ? { workspace: undefined } : {}), impl: 'codex' as const, thread_id: 'original-thread' }
    await expect(harness.spawnRequestWorker(p, caller)).rejects.toMatchObject({ code: 'CAPACITY_WAIT' })
    const [{ worker }] = await ledger.listAllWorkers()
    const proof = worker.capacity_wait
    expect(proof?.initial?.delivery_id).toBe(originalDelivery)
    expect(actual[0].text).toContain('original text')
    const originalFile = fileBacked ? actual[0].text.match(/ file="([^"]+)"/)?.[1] : undefined
    if (fileBacked) expect(originalFile).toBeTruthy()
    const originalFileBytes = originalFile && await fs.readFile(originalFile)
    if (scenario === 'changed-git') {
      execFileSync('git', ['-C', params.workspace!, 'init', '--quiet', '--template='], {
        env: { HOME: root, PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1' },
      })
    }
    if (scenario === 'changed-thread' || scenario === 'changed-file') history[0].content.text = 'newer private text'
    if (scenario === 'same-file') history.reverse()
    if (scenario === 'revoked') await requests.close(key, recordId)
    if (scenario === 'missing-provider') delete deps.openPersonalExternalSpawn
    if (scenario === 'new-agent') harness = new WorkerHarness({ ...deps, ledger: new LedgerStore(path.join(root, 'ledgers')) })
    if (scenario === 'lost-worker') {
      const [file] = await fs.readdir(path.join(root, 'ledgers'))
      await fs.unlink(path.join(root, 'ledgers', file))
      harness = new WorkerHarness({ ...deps, ledger: new LedgerStore(path.join(root, 'ledgers')) })
      await expect(harness.spawnRequestWorker(p, caller)).rejects.toThrow('REQUEST_SPAWN_RECOVERY_REQUIRED')
      expect(actual).toHaveLength(1)
      expect((await requests.get(key, recordId))?.record.worker_ids).toEqual([worker.worker_id])
      return
    }
    if (scenario === 'unpublished') {
      const open = fs.open.bind(fs)
      vi.spyOn(fs, 'open').mockImplementation(async (file, ...options) => {
        const handle = await open(file, ...options)
        if (file === path.join(root, 'ledgers')) {
          handle.sync = async () => { throw new Error('original directory sync failed') }
        }
        return handle
      })
    }
    if (scenario === 'full-again') {
      wire.mockRejectedValueOnce(new RpcCallError('CAPACITY_WAIT', 'another admission won'))
      await expect(harness.spawnRequestWorker(p, caller)).rejects.toMatchObject({ code: 'CAPACITY_WAIT' })
      const next = (await ledger.findWorker(worker.worker_id))!.worker
      expect(next.task.status).toBe('queued')
      expect(next.incarnations).toHaveLength(0)
      expect(next.capacity_wait).toEqual({ ...proof, incarnation_id: actual[1].incarnation })
      expect(actual[1].incarnation).not.toBe(actual[0].incarnation)
      expect(actual[1].id).toBe(actual[0].id)
    } else if (scenario === 'lost-after-consumption' || scenario === 'wrong-receipt') {
      wire.mockRejectedValueOnce(scenario === 'wrong-receipt'
        ? new RpcCallError('CAPACITY_WAIT', 'different initial delivery')
        : new RpcCallError('SERVICE_UNAVAILABLE', 'fixture disconnected'))
      await expect(harness.spawnRequestWorker(p, caller)).rejects.toMatchObject({ code: 'OUTCOME_UNKNOWN' })
      await expect(harness.spawnRequestWorker(p, caller)).rejects.toThrow('REQUEST_SPAWN_RECOVERY_REQUIRED')
      expect((await ledger.findWorker(worker.worker_id))?.worker.capacity_wait).toBeUndefined()
      expect(actual).toHaveLength(2)
    } else if (scenario === 'same' || scenario === 'same-file') {
      wire.mockResolvedValueOnce({ session_id: randomUUID(), session_ref: 'same-work', initial_input: accepted })
      const [first, duplicate] = await Promise.all([harness.spawnRequestWorker(p, caller), harness.spawnRequestWorker(p, caller)])
      expect([first.status, duplicate.status].sort()).toEqual(['existing', 'spawned'])
      expect(first.worker.task.created_at).toBe(worker.task.created_at)
      expect(actual).toHaveLength(2)
      expect(actual[1].incarnation).not.toBe(actual[0].incarnation)
      expect({ ...actual[1], incarnation: actual[0].incarnation }).toEqual(actual[0])
    } else {
      await expect(harness.spawnRequestWorker(p, caller)).rejects.toThrow()
      expect((await ledger.findWorker(worker.worker_id))?.worker.capacity_wait).toEqual(proof)
      expect(actual).toHaveLength(1)
    }
    if (originalFile) expect(await fs.readFile(originalFile)).toEqual(originalFileBytes)
    expect(spawn).toHaveBeenCalledOnce()
  })

  it('refuses before binding, then reuses the same authorized request without rechecking an existing dispatch', async () => {
    const pressure = vi.fn((): 'pressure' | 'normal' => 'pressure')
    const tasks = new PersonalTaskAdmission(() => 1, pressure)
    ;(harness as any).deps.personalTasks = tasks
    await expect(harness.spawnRequestWorker(params, caller)).rejects.toThrow(/内存.*未启动.*稍后重试/)
    expect((await requests.get(key, recordId))!.record.worker_ids).toEqual([])
    expect(connection).not.toHaveBeenCalled()
    pressure.mockReturnValueOnce('normal')
    const result = await harness.spawnRequestWorker(params, caller)
    expect(await harness.spawnRequestWorker(params, caller)).toMatchObject({ status: 'existing', worker: { worker_id: result.worker.worker_id } })
    expect(tasks.count).toBe(1)
    expect(pressure).toHaveBeenCalledTimes(2)
    expect(spawn).toHaveBeenCalledOnce()
  })

  it('fixes actual origin, both bindings and separate request ceilings before workspace/provision/spawn', async () => {
    const original = originalResolve
    resolve.mockImplementation(async (id, requested) => { expect((await requests.get(key, recordId))!.record.worker_ids).toContain(id); return original(id, requested) })
    provision.mockImplementation(async () => { const all = await ledger.listAllWorkers(); expect(all).toHaveLength(1); expect((await guard.load(all[0].worker.worker_id))!.source.sender_friend_id).toBe('actual-owner') })
    const result = await harness.spawnRequestWorker(params, caller)
    expect(result.status).toBe('spawned')
    expect(result.worker.origin).toMatchObject({ trigger_type: 'message', creator_friend_id: 'actual-owner', request: { request_id: recordId, execution_scope: 'request' } })
    expect(result.worker.report_to).toEqual({ channel_id: 'voice', session_id: 'shared' })
    const context = await contexts.read(result.worker.worker_id)
    expect(context).toMatchObject({ schema_version: 2, creator_friend_id: 'actual-owner', manager_key: key, target_session: { channel_id: 'voice', session_id: 'shared', type: 'group' }, principal_permissions: { storage: { workspace_path: await fs.realpath(path.join(root, 'b')), access: 'readwrite' } } })
    expect(context!.request).toEqual(result.worker.origin.request)
    expect(provision).toHaveBeenCalledOnce(); expect(spawn).toHaveBeenCalledOnce()
  })

  it('concurrent exact plan retries return the original Worker without creating another workspace or carrier', async () => {
    const results = await Promise.all(Array.from({ length: 4 }, () => harness.spawnRequestWorker(params, caller)))
    expect(new Set(results.map(result => result.worker.worker_id)).size).toBe(1)
    expect(results.map(result => result.status).filter(status => status === 'spawned')).toHaveLength(1)
    expect(spawn).toHaveBeenCalledOnce(); expect(provision).toHaveBeenCalledOnce(); expect(resolve).toHaveBeenCalledOnce(); expect(connection).toHaveBeenCalledOnce()
    expect((await requests.get(key, recordId))!.record.worker_ids).toEqual([results[0].worker.worker_id])
  })

  it('refuses to attach new authority through the old spawn entry or to a different manager', async () => {
    await expect(harness.spawnWorker({ ...params, origin: { ...params.origin, request: { schema_version: 1, request_id: recordId, source_sha256: 'a'.repeat(64), execution_scope: 'request' } } })).rejects.toThrow('BOUND_ADMISSION')
    await expect(harness.spawnRequestWorker({ ...params, managerKey: 'voice::other' }, caller)).rejects.toThrow('manager mismatch')
    expect(connection).not.toHaveBeenCalled(); expect(resolve).not.toHaveBeenCalled(); expect(spawn).not.toHaveBeenCalled()
  })

  it('does not prepare a connection or workspace when durable request association fails', async () => {
    vi.spyOn(requests, 'attachWorker').mockRejectedValue(new Error('disk full'))
    await expect(harness.spawnRequestWorker(params, caller)).rejects.toThrow('disk full')
    expect(connection).not.toHaveBeenCalled(); expect(resolve).not.toHaveBeenCalled(); expect(provision).not.toHaveBeenCalled(); expect(spawn).not.toHaveBeenCalled()
    expect((await ledger.getLedger(key)).workers).toHaveLength(0)
  })

  it.each(['workspace', 'provision'] as const)('rechecks revocation after %s and never starts a carrier', async point => {
    const tasks = new PersonalTaskAdmission(() => 1, () => 'normal')
    ;(harness as any).deps.personalTasks = tasks
    if (point === 'workspace') { const original = originalResolve; resolve.mockImplementation(async (id, requested) => { const value = await original(id, requested); friend = null; return value }) }
    else provision.mockImplementation(async () => { friend = null })
    await expect(harness.spawnRequestWorker(params, caller)).rejects.toThrow(/PERMISSION_DENIED|CAPABILITY_UNKNOWN/)
    expect(tasks.count).toBe(0)
    expect(spawn).not.toHaveBeenCalled()
    if (point === 'workspace') expect(provision).not.toHaveBeenCalled()
  })

  it('cannot use a host-supplied custom runtime to bypass the resource guard', async () => {
    await expect(harness.spawnRequestWorker({ ...params, builtin: {} as never }, caller)).rejects.toThrow('HOST_CONFIGURED')
    expect(provision).not.toHaveBeenCalled(); expect(spawn).not.toHaveBeenCalled()
  })
  it.each(['read', 'null'] as const)('admits an omitted workspace with %s extra storage and preserves the request', async storage => {
    if (storage === 'null') {
      // Keep the original ceilings; revoke only the extra range, not file_io.
      group.resolved.storage = null
      friend!.resolved.storage = null
    }
    const { worker } = await harness.spawnRequestWorker({ ...params, workspace: undefined }, caller)
    expect(worker.origin.creator_friend_id).toBe('actual-owner')
    expect(worker.report_to).toEqual({ channel_id: 'voice', session_id: 'shared' })
    const workspace = worker.incarnations[0].workspace!
    expect(workspace).toBe(path.join(await fs.realpath(root), 'workspaces/default/tasks', worker.worker_id))
    expect((await contexts.read(worker.worker_id))!.principal_permissions!.storage).toEqual(storage === 'null' ? null : { workspace_path: await fs.realpath(path.join(root, 'a')), access: 'read' })
    expect(provision).toHaveBeenCalledOnce(); expect(spawn).toHaveBeenCalledOnce()
  })

  it('rechecks both file_io switches for actual default writes after revocation', async () => {
    const { worker } = await harness.spawnRequestWorker({ ...params, workspace: undefined }, caller)
    const workspace = worker.incarnations[0].workspace!, file = path.join(workspace, 'result.txt')
    const managed = harness.managedWorkspaceScope(worker.worker_id, workspace)
    const write = () => guard.runResource(worker.worker_id, source => checkFileAccess(source.resolved, file, '/', true, managed), async () => fs.writeFile(file, 'OWNED'))
    await write(); expect(await fs.readFile(file, 'utf8')).toBe('OWNED')
    group.resolved.tool_access.file_io = false; friend!.resolved.tool_access.file_io = false
    await expect(write()).rejects.toThrow('PERMISSION_DENIED')
    expect(await fs.readFile(file, 'utf8')).toBe('OWNED')
  })

  it('releases connection admission and activation fence on a preparation denial', async () => {
    const release = vi.fn()
    ;(harness as any).deps.acquireWorkerFence = () => ({ release })
    await fs.writeFile(path.join(root, 'a/AGENTS.md'), 'rules')
    const publicCaller = new ConversationRequestAuthority(requests, key, recordId, 'group', async () => structuredClone(group))
    await expect(harness.spawnRequestWorker({ ...params, workspace: path.join(root, 'a') }, publicCaller)).rejects.toThrow('PERMISSION_DENIED')
    expect(release).toHaveBeenCalledOnce()
    expect((await connection.mock.results[0].value).dispose).toHaveBeenCalledOnce()
    expect(provision).not.toHaveBeenCalled(); expect(spawn).not.toHaveBeenCalled()
  })

  it('workspace instruction normalization cannot create a link through a read-only source', async () => {
    await fs.writeFile(path.join(root, 'a/AGENTS.md'), 'rules')
    const publicCaller = new ConversationRequestAuthority(requests, key, recordId, 'group', async () => structuredClone(group))
    await expect(harness.spawnRequestWorker({ ...params, workspace: path.join(root, 'a') }, publicCaller)).rejects.toThrow(/PERMISSION_DENIED/)
    expect(await fs.lstat(path.join(root, 'a/CLAUDE.md')).catch(() => null)).toBeNull()
    expect(provision).not.toHaveBeenCalled(); expect(spawn).not.toHaveBeenCalled()
  })
  it.each(['input', 'resume', 'handoff', 'query', 'branch'] as const)('refuses %s with a closed original request even though the legacy snapshot would permit it', async operation => {
    const { worker } = await harness.spawnRequestWorker(params, caller)
    const mainline = worker.incarnations[0], adapter = (harness as any).deps.adapters.get('builtin')
    const action = vi.fn(); Object.assign(adapter, { sendInput: action, resume: action, fork: action, respondToUi: action })
    await requests.close(key, recordId)
    if (operation === 'input') await expect((harness as any).attemptInput(adapter, { worker_id: worker.worker_id, impl: 'builtin', seq: 1, session_ref: 'actual-session' }, 'redirect', false)).rejects.toThrow('closed')
    if (operation === 'resume') await expect((harness as any).reviveIncarnation(key, worker, mainline, adapter, 'resume')).rejects.toThrow('closed')
    if (operation === 'handoff') await expect((harness as any).handoffIncarnation(key, worker, mainline, 'codex', 'handoff')).rejects.toThrow('closed')
    if (operation === 'query') await expect(harness.queryWorker(worker.worker_id, 'query')).rejects.toThrow('closed')
    if (operation === 'branch') {
      const fork = { ...mainline, incarnation_id: 'fork-inc', seq: 2, forked_from: mainline.incarnation_id, query_id: 'fork-query' }
      await ledger.upsertWorker(key, worker.worker_id, prev => ({ ...prev!, incarnations: [...prev!.incarnations, fork] }))
      const receipts = (harness as any).queryReceiptStore
      await receipts.create({ worker_id: worker.worker_id, manager_key: key, query_id: 'fork-query', question_preview: 'query', created_at: time, updated_at: time, establishment_deadline_at: '2026-10-16T00:00:10Z', state: 'starting', manager_notification: { status: 'not_required' } })
      await receipts.markRunning(worker.worker_id, 'fork-query', 2, time)
      await expect(harness.sendToExecutionBranch(worker.worker_id, 'fork-inc', 'branch', 'delivery', async () => {})).rejects.toThrow('closed')
    }
    expect(action).not.toHaveBeenCalled()
  })
  it('a denied UI confirmation does not consume the snapshot or send a native key', async () => {
    const { worker } = await harness.spawnRequestWorker(params, caller)
    const mainline = worker.incarnations[0], adapter = (harness as any).deps.adapters.get('builtin')
    const action = vi.fn(); adapter.respondToUi = action
    const store = (harness as any).uiSnapshotStore
    const snapshot = await store.prepare({ worker_id: worker.worker_id, manager_key: key, incarnation_id: mainline.incarnation_id,
      impl: 'builtin', seq: 1, fingerprint: 'confirm-1', actions: [{ action_id: 'confirm', kind: 'keys', keys: ['Enter'] }], created_at: time }, true, time)
    await requests.close(key, recordId)
    await expect(harness.respondToWorkerUi(worker.worker_id, snapshot.snapshot_id, 'confirm')).rejects.toThrow('closed')
    expect((await store.get(worker.worker_id, snapshot.snapshot_id)).status).toBe('active')
    expect(action).not.toHaveBeenCalled()
  })
  it('current full-host grants admit a native handoff for the same original identity', async () => {
    const { worker } = await harness.spawnRequestWorker(params, caller)
    friend!.resolved.storage = { workspace_path: '/', access: 'readwrite' }
    expect((await harness.currentWorkerPermissions(worker.worker_id, 'codex')).storage).toEqual({ workspace_path: '/', access: 'readwrite' })
    expect((await guard.load(worker.worker_id))!.source.sender_friend_id).toBe('actual-owner')
    await expect((harness as any).handoffIncarnation(key, worker, worker.incarnations[0], 'codex', 'switch')).rejects.toThrow('no adapter registered')
    expect(connection).toHaveBeenCalledTimes(2)
    expect((await connection.mock.results[1].value).dispose).toHaveBeenCalledOnce()
  })
  it('startup reconciliation preserves a broken binding and never probes it as a legacy Worker', async () => {
    const { worker } = await harness.spawnRequestWorker(params, caller)
    const adapter = (harness as any).deps.adapters.get('builtin'), state = vi.fn(async () => 'running')
    adapter.state = state
    await fs.rm(path.join(root, 'workers', worker.worker_id, 'context.json'))
    const report = await harness.reconcileOnStartup()
    expect(report.failed).toContain(worker.worker_id); expect(state).not.toHaveBeenCalled()
    expect((await ledger.findWorker(worker.worker_id))!.worker.origin.request).toEqual(worker.origin.request)
  })
  it('a queued input rechecks its verified caller before delivery after that identity is revoked', async () => {
    const { worker } = await harness.spawnRequestWorker(params, caller)
    const adapter = (harness as any).deps.adapters.get('builtin'), action = vi.fn()
    adapter.sendInput = action
    const inbox = (harness as any).getInbox(worker.worker_id)
    inbox.hold('fixture-pause')
    const authorize = vi.fn(() => guard.authorizeControl(worker.worker_id, caller, async () => ({ allowed: true })))
    await harness.sendToWorker(worker.worker_id, 'queued owner command', { authorize })
    expect(inbox.pending).toBe(1); expect(action).not.toHaveBeenCalled()
    friend = null
    inbox.release('fixture-pause')
    await expect((harness as any).flushInbox(worker.worker_id)).rejects.toThrow('PERMISSION_DENIED')
    expect(authorize).toHaveBeenCalled(); expect(action).not.toHaveBeenCalled()
    expect(inbox.pending).toBe(1)
  })
  it('preserves implementation readiness details without masking them as missing personal permission', async () => {
    const failure = new WorkerNotReadyError('builtin', [], { builtin: 'model unavailable' })
    ;(harness as any).deps.selectWorkerImpl = () => { throw failure }
    await expect(harness.spawnRequestWorker(params, caller)).rejects.toBe(failure)
    expect(connection).not.toHaveBeenCalled(); expect(resolve).not.toHaveBeenCalled()
  })
  it('a group-specific implementation rejection still permits a whole valid friend source', async () => {
    ;(harness as any).deps.selectWorkerImpl = (_impl: unknown, _excluded: unknown, permissions: ResolvedPermissions) => {
      if (permissions.storage?.access === 'read') throw new WorkerNotReadyError(undefined, ['builtin'], {})
      return 'builtin'
    }
    expect((await harness.spawnRequestWorker(params, caller)).status).toBe('spawned')
  })
  it('preserves a failed half-written binding and refuses to restart its original plan', async () => {
    const write = fs.writeFile.bind(fs)
    const fail = vi.spyOn(fs, 'writeFile').mockImplementation(async (file, ...args) => { if (String(file).includes('.context.json.tmp-')) throw new Error('context write failed'); return (write as any)(file, ...args) })
    await expect(harness.spawnRequestWorker(params, caller)).rejects.toThrow('context write failed')
    fail.mockRestore()
    await expect(harness.spawnRequestWorker(params, caller)).rejects.toThrow(/binding|context/i)
    expect(spawn).not.toHaveBeenCalled(); expect(provision).not.toHaveBeenCalled(); expect(connection).toHaveBeenCalledOnce()
  })

  it('uses same-source current storage and CLI grants while rejecting different identities', async () => {
    await expect(boundedRequestPermissions(group, friend!)).rejects.toThrow('different request permission sources')
    const moved = structuredClone(friend!); moved.resolved.storage = { workspace_path: path.join(root, 'a'), access: 'read' }; moved.resolved.cli_access.provider = 'read'
    const narrowed = await boundedRequestPermissions(friend!, moved)
    expect(narrowed.storage).toEqual(moved.resolved.storage); expect(narrowed.cli_access.provider).toBe(moved.resolved.cli_access.provider)
    moved.resolved.storage = { workspace_path: path.join(root, 'b'), access: 'read' }
    expect((await boundedRequestPermissions(friend!, moved)).storage?.access).toBe('read')
  })
  it('an unauthorized explicit local directory fails before Worker creation and says no task executed', async () => {
    await expect(harness.spawnRequestWorker({ ...params, workspace: path.join(root, 'unapproved') }, caller)).rejects.toThrow('Worker 未创建，任务未执行')
    expect(provision).not.toHaveBeenCalled(); expect(spawn).not.toHaveBeenCalled()
    expect((await ledger.getLedger(key)).workers).toHaveLength(0)
  })

})
