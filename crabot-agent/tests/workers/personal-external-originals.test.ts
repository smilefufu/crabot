import { createHash, randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { CODEX_ADMIN_PROVIDER_KEY_ENV } from 'crabot-shared/dist/agent-worker-terminal.js'
import { workerConnectionPrefix } from 'crabot-shared/dist/runtime-rpc.js'
import type { ResolvedPermissions, ChannelMessage } from '../../src/types.js'
import { TrustedHumanInputStore } from '../../src/manager/trusted-human-input-store.js'
import { ConversationRequestStore } from '../../src/manager/conversation-request-store.js'
import { LedgerStore, managerKeyToFilename } from '../../src/workers/harness/ledger-store.js'
import { WorkerContextStore } from '../../src/workers/harness/context-store.js'
import { WorkspaceManager } from '../../src/workers/harness/workspace-manager.js'
import { workspaceGitBridgeEnv } from '../../src/workers/workspace-git-capability.js'
import { writeMetaAtomic } from '../../src/workers/meta-store.js'
import { QueryReceiptStore } from '../../src/workers/harness/query-receipt-store.js'
import { InputDeliveryStore, INPUT_DELIVERY_TIMEOUT_MS } from '../../src/workers/harness/input-delivery-store.js'
import { PersonalExternalWorkerSources } from '../../src/workers/personal-external-source.js'
import { PersonalExternalWorkerSourceChecks, type VerifyPersonalWorkerSource } from '../../../crabot-core/src/user-external-worker-private-check.js'
import { UserExternalWorkerExecutionOwner } from '../../../crabot-core/src/user-external-worker-owner.js'
import { initializeUserExternalWorkerPresence } from '../../../crabot-core/src/user-external-worker-presence.js'
import { installedWorkerOpen } from '../../../crabot-core/src/user-external-worker-originals.js'
import { PersonalExternalWorkerOriginals } from '../../src/workers/personal-external-originals.js'

const key = 'qa::group'
const worker = 'w-request-' + 'a'.repeat(64)
const at = new Date().toISOString()
const permissions: ResolvedPermissions = {
  tool_access: { memory: false, messaging: false, task: false, mcp_skill: false, file_io: true, browser: false, shell: true, remote_exec: false, desktop: false },
  cli_access: { provider: 'none', agent: 'none', mcp: 'none', skill: 'none', schedule: 'none', channel: 'none', friend: 'none', permission: 'none', config: 'none', undo: 'none' },
  storage: { scope: 'all', access: 'readwrite' }, memory_scopes: [],
}
let root: string, data: string, instance: string, workspaceRoot: string, ledgerFile: string, sourceFile: string
let originals: PersonalExternalWorkerOriginals, active: boolean
const signal = new AbortController().signal
async function writePolicy(connection: object) {
  const dir = path.join(data, 'admin', 'config')
  await fs.mkdir(dir, { recursive: true, mode: 0o700 })
  await fs.writeFile(path.join(dir, 'worker-implementations.json'), JSON.stringify({
    revision: 7, default_impl: 'builtin', implementations: { builtin: { enabled: true }, codex: { enabled: true, connection }, 'claude-code': { enabled: false } },
  }), { mode: 0o600 })
}
beforeEach(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'original-personal-task-')))
  data = path.join(root, 'data'); await fs.mkdir(data, { mode: 0o700 })
  await writePolicy({ mode: 'native_account' })
  const agent = path.join(data, 'agent'), managers = path.join(agent, 'managers'), workers = path.join(agent, 'workers')
  const workspaces = new WorkspaceManager(path.join(data, 'workspaces'), data), work = await workspaces.resolve(worker)
  const captured = new TrustedHumanInputStore(managers, { now: () => at, resolveSender: async () => null })
  const requests = new ConversationRequestStore(managers, captured, {
now: () => at, resolveSources: async () => ({
      group: { kind: 'group', subject_id: key, is_master: false, resolved: permissions }, friend: null,
    })
})
  const input: ChannelMessage = {
platform_message_id: 'original-message', session: { channel_id: 'qa', session_id: 'group', type: 'group' },
    sender: { platform_user_id: 'original-person', platform_display_name: 'Fixture' }, content: { type: 'text', text: 'Synthetic request' },
    features: { is_mention_crab: true }, platform_timestamp: at
}
  const received = await captured.capture(key, [input])
  const request = await requests.forInputs(key, received).create({ source_id: received[0].source_id, delivery: 'origin' })
  await requests.attachWorker(key, request.request_id, worker)
  const binding = { schema_version: 1 as const, request_id: request.request_id, source_sha256: request.source_sha256, execution_scope: 'group' as const }
  instance = randomUUID()
  await new LedgerStore(path.join(agent, 'worker-ledgers')).upsertWorker(key, worker, () => ({
    worker_id: worker, workspace_id: work.workspace_id, manager_key: key, task: { id: worker, title: 'Synthetic', status: 'queued', created_at: at },
    origin: { trigger_type: 'message', request: binding }, report_to: { channel_id: 'qa', session_id: 'group' }, updated_at: at,
    incarnations: [{
impl: 'codex', seq: 1, incarnation_id: instance, state: 'running', session_ref: '', workspace: work.root, started_at: at,
      workspace_instructions: { source: 'absent', captured_at: at }
}],
  }))
  await new WorkerContextStore(workers).write(worker, {
schema_version: 2, manager_key: key, request: binding,
    target_session: input.session, principal_permissions: permissions
})
  ledgerFile = path.join(agent, 'worker-ledgers', managerKeyToFilename(key))
  sourceFile = path.join(managers, encodeURIComponent(key), 'request-sources.json')
  workspaceRoot = work.root; active = true
  originals = new PersonalExternalWorkerOriginals(() => { if (!active) throw Error('selection revoked'); return data })
})
afterEach(async () => { await fs.rm(root, { recursive: true, force: true }) })

async function versions(dir: string): Promise<string[]> {
  const entries = await fs.readdir(dir, { withFileTypes: true }), result: string[] = []
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const file = path.join(dir, entry.name), stat = await fs.lstat(file, { bigint: true })
    result.push([file, stat.ino, stat.mode, stat.mtimeNs, stat.ctimeNs].join(':'))
    if (entry.isDirectory()) result.push(...await versions(file))
  }
  return result
}
it('reads the original request, source, Manager, current incarnation and registered workspace without modifying any original', async () => {
  const before = await versions(data)
  const selected = await originals.task(worker, instance, 'codex', signal)
  expect(selected).toMatchObject({
source: { channel_id: 'qa', platform_user_id: 'original-person', platform_message_id: 'original-message' },
    permissionSources: { group: { kind: 'group', subject_id: key }, friend: null }, scope: 'group', manager: key, workspace: { root: workspaceRoot, workspace_id: 'default' },
    reportTo: { channel_id: 'qa', session_id: 'group' }, principal: permissions, phase: 'opening'
})
  expect(await versions(data)).toEqual(before)
})
it.each(['lost', 'changed-identity', 'link', 'another-account', 'another-impl', 'replaced-root', 'revoked', 'traversal', 'unknown-workspace', 'crashed', 'exited'] as const)(
  'rejects %s without repairing, migrating or consuming an original', async mode => {
    let id = worker, impl: 'claude-code' | 'codex' = 'codex'
    if (mode === 'lost') await fs.unlink(sourceFile)
    if (mode === 'link') { await fs.rename(sourceFile, sourceFile + '.original'); await fs.symlink(sourceFile + '.original', sourceFile) }
    if (mode === 'changed-identity') {
      const saved = JSON.parse(await fs.readFile(sourceFile, 'utf8'))
      saved.inputs[0].message.sender.platform_user_id = 'replacement'
      await fs.writeFile(sourceFile, JSON.stringify(saved))
    }
    if (mode === 'crashed' || mode === 'exited') {
      const file = JSON.parse(await fs.readFile(ledgerFile, 'utf8')), record = file.ledger.workers[0]
      record.task.status = 'halted'
      record.task.halt = { halt_reason: mode === 'crashed' ? 'crashed' : 'turn_end', halted_at: at }
      Object.assign(record.incarnations[0], { session_ref: 'known-session', state: mode === 'crashed' ? 'idle' : 'exited' })
      await fs.writeFile(ledgerFile, JSON.stringify(file))
    }
    if (mode === 'another-account' || mode === 'unknown-workspace') {
      const file = JSON.parse(await fs.readFile(ledgerFile, 'utf8'))
      if (mode === 'another-account') file.ledger.workers[0].report_to.session_id = 'another'
      else file.ledger.workers[0].workspace_id = randomUUID()
      await fs.writeFile(ledgerFile, JSON.stringify(file))
    }
    if (mode === 'replaced-root') {
      await fs.rename(data, data + '.original')
      await fs.cp(data + '.original', data, { recursive: true })
    }
    if (mode === 'revoked') active = false
    if (mode === 'traversal') id = '../' + worker
    if (mode === 'another-impl') impl = 'claude-code'
    const before = await versions(root)
    await expect(originals.task(id, instance, impl, signal)).rejects.toMatchObject({ code: 'FORBIDDEN' })
    expect(await versions(root)).toEqual(before)
  })


it.each(['native_account', 'existing_host'] as const)('binds the original registered task to the private challenge, first delivery and subsequent input for %s', async mode => {
  await writePolicy({ mode })
  const firstId = randomUUID(), followupId = randomUUID(), deadline = Date.parse(at) + INPUT_DELIVERY_TIMEOUT_MS
  const writers: string[] = []
  const request = {
    operation: 'open' as const, worker_id: worker, incarnation_id: instance, impl: 'codex' as const,
    source: { kind: 'spawn' as const }, initial: { kind: 'delivery' as const, delivery_id: firstId, text: 'original' }
  }
  const open = installedWorkerOpen(originals, async (_request, workspace) => {
    expect(workspace.root).toBe(workspaceRoot)
    return {
      verifyConnection: async selected => { expect(selected).toBe(mode) },
      verify: async () => { }, claimOpen: async () => { writers.push('claim-open') }, claimInput: async id => { writers.push(id) },
      launch: async (_slot, _check, _signal, injection) => {
        expect(injection).toEqual({ env: {} })
        return {
          session_ref: 'original-tool-session', inputIfOrdinary: async () => ({ disposition: 'accepted' as const, control_state: 'waiting_text' as const }),
          observe: async () => { throw Error('unused') }, interrupt: async () => { }, close: async () => { }
        }
      },
    }
  })
  const origin = await open(request, signal)
  const first = await origin.permissionRead(request, signal)
  expect(first.provider).toBeUndefined()
  if (!('sources' in first)) throw Error('expected original sources')
  const original = await originals.task(worker, instance, 'codex', signal)
  const permission = first.sources.match({ target: 1, source: 'crabot-agent', method: 'resolve_request_permission_source', params: { kind: 'group', source: original.source } })!
  expect(permission.params).toEqual({ kind: 'group', source: original.source })
  expect(permission.permits({ source: original.permissionSources.group })).toBe(true)
  expect(permission.permits({ source: { ...original.permissionSources.group, resolved: { ...permissions, tool_access: { ...permissions.tool_access, shell: false } } } })).toBe(false)
  expect(first.deadlineAt).toBe(deadline)
  const store = new InputDeliveryStore(path.join(data, 'agent', 'workers'))
  const publish = (id: string, deadlineAt: number, text: string) => store.create({
    delivery_id: id, worker_id: worker, manager_key: key, raw: false,
    text_preview: text, created_at: at, updated_at: at, deadline_at: new Date(deadlineAt).toISOString(), state: 'pending', phase: 'attempting', manager_notification: { status: 'not_required' }
  })
  const before = await versions(data)
  await expect(origin.claimOpen(signal)).rejects.toMatchObject({ code: 'FORBIDDEN' })
  expect(await versions(data)).toEqual(before)
  expect(writers).toEqual([])
  await publish(firstId, deadline, request.initial.text)
  await expect(open(request, signal)).rejects.toMatchObject({ code: 'FORBIDDEN' })
  await origin.claimOpen(signal)
  await origin.launch({ presence_id: randomUUID(), worker_id: worker, incarnation_id: instance, impl: 'codex', phase: 'dispatching' }, async () => { }, signal)
  const ledger = new LedgerStore(path.join(data, 'agent', 'worker-ledgers'))
  await ledger.upsertWorker(key, worker, current => {
    const record = current!
    const initial = record.incarnations[0]
    if (initial.impl === 'legacy') throw Error('invalid fixture')
    return {
...record, task: { ...record.task, status: 'halted', halt: { halt_reason: 'turn_end', halted_at: at } },
      incarnations: [{ ...initial, state: 'idle', session_ref: 'original-tool-session', stop_evidence: { halt: { halt_reason: 'turn_end', halted_at: at }, background: [] } }]
}
  })
  const input = { operation: 'input' as const, session_id: randomUUID(), delivery_id: followupId, text: 'original followup' }
  await expect(origin.permissionRead(input, signal)).rejects.toMatchObject({ code: 'FORBIDDEN' })
  await publish(followupId, deadline - 100, input.text)
  await expect(origin.permissionRead({ ...input, text: 'other input' }, signal)).rejects.toMatchObject({ code: 'FORBIDDEN' })
  const stable = await versions(data)
  expect((await origin.permissionRead(input, signal)).deadlineAt).toBe(deadline - 100)
  await origin.claimInput(followupId, input.text, signal)
  await expect(origin.claimInput(followupId, input.text, signal)).rejects.toMatchObject({ code: 'FORBIDDEN' })
  expect(await versions(data)).toEqual(stable)
  expect(writers).toEqual(['claim-open', followupId])
  await store.settleDelivered(worker, followupId, at)
  await expect(origin.permissionRead(input, signal)).rejects.toMatchObject({ code: 'FORBIDDEN' })
  await expect(origin.permissionRead({ ...input, delivery_id: firstId }, signal)).rejects.toMatchObject({ code: 'FORBIDDEN' })
  await expect(open({ ...request, source: { kind: 'resume', parent_incarnation_id: randomUUID() } }, signal)).rejects.toMatchObject({ code: 'FORBIDDEN' })
})

it('uses just the fixed Claude provider fields and rejects a change to the login scope', () => {
  const connection = { format: 'anthropic' as const, endpoint: 'https://fixture.invalid', model_id: 'fixture-model', apikey: randomUUID() }
  expect(originals.injection('claude-code', 'admin_provider', connection)).toEqual({ env: {
    ANTHROPIC_BASE_URL: connection.endpoint, ANTHROPIC_MODEL: connection.model_id, ANTHROPIC_AUTH_TOKEN: connection.apikey,
  } })
  expect(() => originals.injection('claude-code', 'existing_host', connection)).toThrow()
  expect(() => originals.injection('codex', 'admin_provider', connection)).toThrow()
})

it('clears a provider injection even when its qualified carrier fails before returning', async () => {
  await writePolicy({ mode: 'admin_provider', provider_id: 'fixture', model_id: 'test-model' })
  const request = {
    operation: 'open' as const, worker_id: worker, incarnation_id: instance, impl: 'codex' as const,
    source: { kind: 'spawn' as const }, initial: { kind: 'delivery' as const, delivery_id: randomUUID(), text: 'initial' },
  }
  const token = randomUUID()
  let env: Record<string, string> | undefined
  const origin = await installedWorkerOpen(originals, async () => ({
    verifyConnection: async () => {}, verify: async () => {}, claimOpen: async () => {}, claimInput: async () => {},
    launch: async (_slot, _check, _signal, injection) => {
      env = injection.env
      expect(env).toEqual({ [CODEX_ADMIN_PROVIDER_KEY_ENV]: token })
      throw Error('synthetic carrier failed')
    },
  }))(request, signal)
  await expect(origin.launch({ presence_id: randomUUID(), worker_id: worker, incarnation_id: instance, impl: 'codex', phase: 'dispatching' },
    async () => {}, signal, { format: 'openai-responses', endpoint: 'https://fixture.invalid', model_id: 'test-model', apikey: token },
  )).rejects.toThrow('synthetic carrier failed')
  expect(env).toEqual({})
})

it.each(['working-directory', 'original-task', 'login-scope', 'missing-policy'] as const)('detects replacement of the bound %s after authorization', async change => {
  const request = {
    operation: 'open' as const, worker_id: worker, incarnation_id: instance, impl: 'codex' as const,
    source: { kind: 'spawn' as const }, initial: { kind: 'delivery' as const, delivery_id: randomUUID(), text: 'initial' }
  }
  const origin = await installedWorkerOpen(originals, async () => ({
    verifyConnection: async () => { }, verify: async () => { }, claimOpen: async () => { }, claimInput: async () => { }, launch: async () => { throw Error('no launch') },
  }))(request, signal)
  if (change === 'login-scope') await writePolicy({ mode: 'existing_host' })
  else if (change === 'missing-policy') await fs.unlink(path.join(data, 'admin', 'config', 'worker-implementations.json'))
  else if (change === 'working-directory') {
    await fs.rename(workspaceRoot, workspaceRoot + '.original')
    await fs.mkdir(workspaceRoot, { mode: 0o700 })
  } else {
    const original = JSON.parse(await fs.readFile(ledgerFile, 'utf8'))
    original.ledger.workers[0].task.title = 'Another task with the same ID'
    await fs.writeFile(ledgerFile, JSON.stringify(original))
  }
  await expect(origin.verify(signal)).rejects.toMatchObject({ code: 'FORBIDDEN' })
})

it.each(['fork', 'resume'] as const)('qualifies the exact personal %s using the registered parent and original receipt', async kind => {
  const child = randomUUID(), id = randomUUID(), parentRef = randomUUID()
  const issued = new Date().toISOString(), deadline = Date.parse(issued) + (kind === 'fork' ? 30_000 : INPUT_DELIVERY_TIMEOUT_MS)
  const ledger = new LedgerStore(path.join(data, 'agent', 'worker-ledgers'))
  await ledger.upsertWorker(key, worker, item => {
    const record = item!, parent = record.incarnations[0]
    if (parent.impl === 'legacy') throw Error('unexpected legacy fixture')
    return { ...record, task: { ...record.task, status: 'halted', halt: { halted_at: at, halt_reason: 'turn_end' } },
      incarnations: [{ ...parent, session_ref: parentRef, ...(kind === 'fork' ? { state: 'idle' as const }
        : { state: 'exited' as const, ended_at: at, ended_reason: 'completed' as const }) }] }
  })
  const dir = path.join(data, 'agent', 'workers'), question = 'Original synthetic question'
  const query = new QueryReceiptStore(dir), deliveries = new InputDeliveryStore(dir)
  if (kind === 'fork') await query.create({ query_id: id, worker_id: worker, manager_key: key, question_preview: question,
    created_at: issued, updated_at: issued, establishment_deadline_at: new Date(deadline).toISOString(),
    state: 'starting', manager_notification: { status: 'not_required' } })
  else await deliveries.create({ delivery_id: id, worker_id: worker, manager_key: key, raw: false, text_preview: question,
    created_at: issued, updated_at: issued, deadline_at: new Date(deadline).toISOString(),
    state: 'pending', phase: 'continuing', manager_notification: { status: 'not_required' } })
  const request = { operation: 'open' as const, worker_id: worker, incarnation_id: child, impl: 'codex' as const,
    ...(kind === 'fork' ? { source: { kind, parent_incarnation_id: instance, query_id: id }, initial: { kind: 'query' as const, query_id: id, text: question } }
      : { source: { kind, parent_incarnation_id: instance }, initial: { kind: 'delivery' as const, delivery_id: id, text: question } }) }
  const token = randomUUID(), endpoint = 'https://fixture.invalid/v1'
  const policy = { mode: 'admin_provider', provider_id: 'fixture', model_id: 'fixture-model' }
  await writePolicy(policy)
  let handed: Record<string, string> | undefined
  let binds = 0, claims = 0, launches = 0, closes = 0, resolutions = 0
  const childRef = kind === 'fork' ? randomUUID() : parentRef
  const onlySpawn = async () => { throw Error('must not run the ordinary factory for a derived session') }
  await expect(installedWorkerOpen(originals, onlySpawn)(request, signal)).rejects.toMatchObject({ code: 'FORBIDDEN' })
  const open = installedWorkerOpen(originals, Object.assign(onlySpawn, { bindContinuation: async (
    _request: unknown, workspace: { root: string }, parent: { incarnation_id: string; session_ref: string; seq: number },
  ) => {
    expect(workspace.root).toBe(workspaceRoot)
    expect(parent).toEqual({ incarnation_id: instance, session_ref: parentRef, seq: 1 })
    binds++
    return { verify: async () => {}, verifyConnection: async (mode: string) => { expect(mode).toBe('admin_provider') },
      claimOpen: async () => { claims++ }, claimInput: async () => {}, launch: async (
        original: unknown, _verify: unknown, _signal: unknown, injection: { env: Record<string, string>; runtimeFiles?: Record<string, string> },
      ) => {
      expect(injection.env).toEqual({ [CODEX_ADMIN_PROVIDER_KEY_ENV]: token })
      expect(injection.runtimeFiles?.['config.toml']).toContain(endpoint)
      expect(JSON.stringify({ request, original, files: injection.runtimeFiles })).not.toContain(token)
      handed = injection.env
      const observed = execFileSync(process.execPath, ['-e', `
        const token = process.env[${JSON.stringify(CODEX_ADMIN_PROVIDER_KEY_ENV)}]
        const keys = Object.keys(process.env).filter(key => process.env[key].includes(token))
        process.stdout.write(JSON.stringify([keys, [...process.execArgv, ...process.argv].some(arg => arg.includes(token)),
          require('node:crypto').createHash('sha256').update(token).digest('hex')]))
      `], { cwd: workspace.root, env: injection.env, encoding: 'utf8' })
      const [keys, tokenInArgs, digest] = JSON.parse(observed)
      expect(keys).toEqual([CODEX_ADMIN_PROVIDER_KEY_ENV])
      expect(tokenInArgs).toBe(false)
      expect(digest).toBe(createHash('sha256').update(token).digest('hex'))
      launches++
      return { session_ref: childRef, initial_input: { disposition: 'accepted' as const, control_state: 'running' as const },
        observe: async () => ({ state: 'exited' as const, terminal: { kind: 'headless_text' as const, text: 'original' } }),
        inputIfOrdinary: async () => { throw Error('no ordinary input expected') }, interrupt: async () => {}, close: async () => { closes++ } }
    } }
  } }))
  const before = await versions(data)
  await expect(open({ ...request, source: { ...request.source, parent_incarnation_id: randomUUID() } }, signal)).rejects.toMatchObject({ code: 'FORBIDDEN' })
  await expect(open({ ...request, incarnation_id: instance }, signal)).rejects.toMatchObject({ code: 'FORBIDDEN' })
  await expect(open({ ...request, initial: { ...request.initial, text: 'Different synthetic question' } }, signal)).rejects.toMatchObject({ code: 'FORBIDDEN' })
  expect(binds).toBe(0)
  const origin = await open(request, signal)
  const permission = await origin.permissionRead(request, signal)
  expect(permission.deadlineAt).toBe(deadline)
  if (!('sources' in permission)) throw Error('expected original independent sources')
  const source = { source_id: JSON.parse(await fs.readFile(sourceFile, 'utf8')).inputs[0].source_id, channel_id: 'qa', session_id: 'group', session_type: 'group',
    platform_message_id: 'original-message', platform_user_id: 'original-person', sender_friend_id: null }
  const originalAccess = { kind: 'group', subject_id: key, is_master: false, resolved: permissions }
  const read = (params: Record<string, unknown>) => permission.sources.match({ source: 'crabot-agent', target: 7, method: 'resolve_request_permission_source', params })
  expect(read({ kind: 'group', source })?.permits({ source: originalAccess })).toBe(true)
  expect(read({ kind: 'group', source })?.permits({ source: { ...originalAccess, resolved: { ...permissions, tool_access: { ...permissions.tool_access, shell: false } } } })).toBe(false)
  expect(await versions(data)).toEqual(before)

  const privateDir = path.join(root, 'quota')
  await fs.mkdir(privateDir, { mode: 0o700 })
  const settled = new Set<string>()
  const presence = await initializeUserExternalWorkerPresence(privateDir, { installation_id: randomUUID(), owner: 'fixture-owner' }, {
    assertOwner: () => {}, assertInitialInventoryEmpty: async () => {}, confirmStopped: async original => settled.has(original.presence_id),
  })
  const other = [randomUUID(), randomUUID()].map(incarnation_id => {
    const slot = presence.reserve({ worker_id: 'other', incarnation_id, impl: 'codex' })
    return slot.presence_id
  })
  const owner = new UserExternalWorkerExecutionOwner(presence, open), agent = {}, session = randomUUID()
  const checks = new PersonalExternalWorkerSourceChecks(), authorized = new PersonalExternalWorkerSources()
  let correctRequest = false, allowed = true
  const verified = (target: typeof request): VerifyPersonalWorkerSource => (action, permission, abort, slot) => checks.verify(target, action, permission, {
    child: agent, bearer: 'synthetic-private-peer', adminPort: 7, current: () => {},
    readAdmin: async call => {
      if (call.method === 'resolve_worker_connection') {
        resolutions++
        return { policy_revision: 7, connection_revision: 'a'.repeat(64), connection: {
          provider_id: policy.provider_id, model_id: policy.model_id, format: 'openai-responses', endpoint, apikey: token,
        } }
      }
      return { source: allowed ? originalAccess : { ...originalAccess, resolved: { ...permissions, tool_access: { ...permissions.tool_access, shell: false } } } }
    },
    askAgent: check => authorized.verify(check),
  }, abort, slot)
  const issue = (target = request, sid = session, registered = target) => authorized.during(registered, deadline, async (challenge, action) => {
    if (action === 'claim') expect(presence.list()).toHaveLength(3)
    const result = await checks.read(challenge, agent, {
      target: 7, source: 'crabot-agent', method: 'resolve_request_permission_source', metadata: { authorizationBearer: 'synthetic-private-peer' },
      params: { kind: 'group', source: correctRequest ? source : { ...source, platform_message_id: 'another-request' } },
    })
    if (!result) throw Error('expected the original private reply')
    if (action === 'claim') await checks.read(workerConnectionPrefix + challenge, agent, {
      target: 7, source: 'crabot-agent', method: 'resolve_worker_connection', metadata: { authorizationBearer: 'synthetic-private-peer' },
      params: { impl: 'codex', expected_policy_revision: 7 },
    })
  }, () => owner.call(agent, target, () => {}, () => {}, sid, verified(target)))
  await expect(issue()).rejects.toMatchObject({ code: 'FORBIDDEN' })
  correctRequest = true
  allowed = false
  await expect(issue()).rejects.toMatchObject({ code: 'FORBIDDEN' })
  expect(presence.list().map(p => p.presence_id)).toEqual(other)
  expect(launches).toBe(0)
  expect(resolutions).toBe(0)
  allowed = true
  const samePreview = { ...request, initial: { ...request.initial, text: question.replace(' ', '  ') } }
  await expect(issue(samePreview, randomUUID(), request)).rejects.toMatchObject({ code: 'FORBIDDEN' })
  const expired = vi.spyOn(Date, 'now').mockReturnValue(deadline)
  try { await expect(open(request, signal)).rejects.toMatchObject({ code: 'FORBIDDEN' }) }
  finally { expired.mockRestore() }
  await expect(issue()).resolves.toMatchObject({ session_ref: childRef })
  expect(claims).toBe(1)
  expect(launches).toBe(1)
  expect(resolutions).toBe(1)
  expect(handed).toEqual({})
  const slot = presence.list().find(p => p.incarnation_id === child)!
  const another = { ...request, incarnation_id: randomUUID() }
  await expect(issue(another, randomUUID())).rejects.toMatchObject({ code: 'CAPACITY_WAIT' })
  await expect(owner.call({}, { operation: 'close', session_id: session }, () => {}, () => {}, session)).rejects.toMatchObject({ code: 'FORBIDDEN' })
  await expect(owner.call(agent, { operation: 'close', session_id: session }, () => {}, () => {}, session)).rejects.toMatchObject({ code: 'OUTCOME_UNKNOWN' })
  expect(presence.list()).toHaveLength(3)
  await expect(issue(another, randomUUID())).rejects.toMatchObject({ code: 'CAPACITY_WAIT' })
  expect(closes).toBe(1)
  settled.add(slot.presence_id)
  await expect(owner.call(agent, { operation: 'close', session_id: session }, () => {}, () => {}, session)).resolves.toEqual({ stopped: true })
  expect(presence.list().map(p => p.presence_id)).toEqual(other)
  expect(closes).toBe(1)
  await expect(owner.call(agent, { operation: 'close', session_id: session }, () => {}, () => {}, session)).rejects.toMatchObject({ code: 'FORBIDDEN' })
  expect(presence.list().map(p => p.presence_id)).toEqual(other)
  if (kind === 'fork') await query.settleFailed(worker, id, { reason_code: 'query_submit_failed', phase: 'establishment', certainty: 'unknown', reason: 'unknown' }, issued)
  else await deliveries.settleFailed(worker, id, { reason_code: 'delivery_attempt_failed', certainty: 'unknown', reason: 'unknown' }, issued)
  await expect(open(request, signal)).rejects.toMatchObject({ code: 'FORBIDDEN' })
  await expect(origin.claimOpen(signal)).rejects.toMatchObject({ code: 'FORBIDDEN' })
  expect(claims).toBe(1)
  expect(resolutions).toBe(1)
})

it.each(['codex','claude-code'] as const)('reads the real %s ordinal from its original adapter records', async impl => {
  const dir = path.join(data, 'agent', 'worker-adapters', impl, worker)
  await fs.mkdir(dir, {recursive:true, mode:0o700})
  const first = {worker_id:worker,incarnation_id:instance,seq:1,session_ref:'parent'}
  const workspace = {root:workspaceRoot,workspace_id:'default',runtime_root:path.join(data,'agent','worker-runtime',worker)}
  const git = {worker_id:worker,incarnation_id:randomUUID(),workspace_root:workspaceRoot,
    baseline:{workspace_root:workspaceRoot,captured_at:at,state:{status:'not_repository' as const}}}
  const put = async (seq: number, incarnation: string, ref: string, otherWorkspace=false) => {
    await workspaceGitBridgeEnv(dir,seq,{...git,incarnation_id:incarnation})
    await writeMetaAtomic(dir,seq,{seq,workspace_root:otherWorkspace?path.dirname(workspaceRoot):workspaceRoot,
      workspace_id:workspace.workspace_id,runtime_root:workspace.runtime_root,session_id:ref,state:'running'})
  }
  await put(1,instance,first.session_ref)
  await put(4,randomUUID(),'old')
  await expect(originals.prepareContinuation(impl,{...first,session_ref:'other-parent'},git,workspace)).rejects.toMatchObject({code:'FORBIDDEN'})
  const sequence = await originals.prepareContinuation(impl,first,git,workspace)
  await expect(sequence('original-child')).rejects.toMatchObject({code:'FORBIDDEN'})
  await put(5,randomUUID(),'original-child')
  await expect(sequence('original-child')).rejects.toMatchObject({code:'FORBIDDEN'})
  await put(7,git.incarnation_id,'original-child')
  const originalFiles=await versions(data)
  await expect(sequence('original-child')).resolves.toBe(7)
  await expect(sequence('other-ref')).rejects.toMatchObject({code:'FORBIDDEN'})
  expect(await versions(data)).toEqual(originalFiles)
  await workspaceGitBridgeEnv(dir,7,{...git,baseline:{...git.baseline,captured_at:new Date(Date.parse(at)+1).toISOString()}})
  await expect(sequence('original-child')).rejects.toMatchObject({code:'FORBIDDEN'})
  active = false
  await expect(sequence('original-child')).rejects.toMatchObject({code:'FORBIDDEN'})
  active = true
  await put(7,git.incarnation_id,'original-child',true)
  await expect(sequence('original-child')).rejects.toMatchObject({code:'FORBIDDEN'})
  await put(7,git.incarnation_id,'original-child')
  await put(9,git.incarnation_id,'original-child')
  await expect(sequence('original-child')).rejects.toMatchObject({code:'FORBIDDEN'})
  await fs.rm(path.join(dir,'meta-9.json'))
  await fs.rename(dir,dir+'-original')
  await fs.mkdir(dir,{mode:0o700})
  await put(7,git.incarnation_id,'original-child')
  await expect(sequence('original-child')).rejects.toMatchObject({code:'FORBIDDEN'})
})
