import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { WorkerHarness } from '../../../src/workers/harness/harness.js'
import { LedgerStore } from '../../../src/workers/harness/ledger-store.js'
import { WorkerContextStore } from '../../../src/workers/harness/context-store.js'
import { WorkspaceManager } from '../../../src/workers/harness/workspace-manager.js'
import { BUILTIN_WORKER_PERMISSIONS } from '../../../src/workers/builtin/runtime.js'
import { TrustedHumanInputStore } from '../../../src/manager/trusted-human-input-store.js'
import { ConversationRequestStore } from '../../../src/manager/conversation-request-store.js'
import { WorkerRequestGuard } from '../../../src/workers/harness/request-guard.js'
import type { RequestPermissionSource } from '../../../src/manager/request-permission-sources.js'

const worker = 'w-22222222-2222-4222-8222-222222222222'
const incarnation = '11111111-1111-4111-8111-111111111111'
const key = 'test::original', now = '2026-12-10T00:00:00.000Z'
let root: string
beforeEach(async () => { root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'codex-approval-worker-'))) })
afterEach(async () => { vi.restoreAllMocks(); await fs.rm(root, { recursive: true, force: true }) })

async function fixture() {
  const data = path.join(root, 'data'); await fs.mkdir(data, { mode: 0o700 })
  const workspaces = new WorkspaceManager(path.join(data, 'workspaces'), data)
  const workspace = await workspaces.resolve(worker)
  const ledger = new LedgerStore(path.join(root, 'ledger')), contexts = new WorkerContextStore(path.join(root, 'workers'))
  await ledger.upsertWorker(key, worker, () => ({ worker_id: worker, manager_key: key, workspace_id: 'default',
    task: { id: worker, title: 'original task', status: 'running', created_at: now },
    origin: { trigger_type: 'message', creator_friend_id: 'original-owner' }, report_to: { channel_id: 'test', session_id: 'original' },
    incarnations: [{ incarnation_id: incarnation, seq: 1, impl: 'codex', workspace: workspace.root,
      session_ref: 'original-session', state: 'idle', started_at: now }], updated_at: now,
  }))
  const permissions = structuredClone(BUILTIN_WORKER_PERMISSIONS)
  permissions.tool_access.file_io = true; permissions.tool_access.shell = true
  await contexts.write(worker, { manager_key: key, creator_friend_id: 'original-owner',
    target_session: { channel_id: 'test', session_id: 'original', type: 'private' }, principal_permissions: permissions })
  const resolve = vi.fn(async () => permissions), ready = vi.fn(async () => {})
  const deps = { ledger, workspaces, workersDir: path.join(root, 'workers'), adapters: new Map(), defaultImpl: 'codex' as const,
    now: () => now, resolvePermissions: resolve, assertExecutionProtectionReady: ready }
  const harness = new WorkerHarness(deps)
  return { harness, ledger, contexts, workspaces, workspace, permissions, resolve, ready, deps,
    verify: () => harness.verifyManagedCodexWorker({ worker_id: worker, incarnation_id: incarnation }) }
}

it('uses current original permissions and the real task workspace without dispatching or changing the ledger', async () => {
  const f = await fixture(), before = await f.ledger.findWorker(worker)
  await expect(f.verify()).resolves.toEqual({ verified: true })
  expect(f.resolve).toHaveBeenCalled()
  expect(f.ready).toHaveBeenCalled()
  expect(await f.ledger.findWorker(worker)).toEqual(before)
  expect(await fs.readdir(f.workspace.root)).toEqual([])
})

it('allows a current task check inside an owned Worker lock while the human RPC still waits for that lock', async () => {
  const f = await fixture(), before = await f.ledger.findWorker(worker)
  const locked = f.harness as unknown as { withLock<T>(id: string, fn: () => Promise<T>): Promise<T> }
  const locks = vi.spyOn(locked, 'withLock')
  let entered!: () => void, release!: () => void
  const reading = new Promise<void>(resolve => { entered = resolve })
  const held = new Promise<void>(resolve => { release = resolve })
  const owner = locked.withLock(worker, async () => {
    const result = await f.harness.verifyManagedCodexTask({ worker_id: worker, incarnation_id: incarnation })
    entered(); await held; return result
  })
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([reading, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('Task check tried to reacquire its owned lock')), 1000) })])
    let answered = false
    const human = f.verify().then(result => { answered = true; return result })
    expect(locks).toHaveBeenNthCalledWith(2, worker, expect.any(Function))
    await Promise.resolve()
    expect(answered).toBe(false)
    expect(f.resolve).toHaveBeenCalledTimes(1)
    release()
    await expect(owner).resolves.toEqual({ verified: true })
    await expect(human).resolves.toEqual({ verified: true })
    expect(await f.ledger.findWorker(worker)).toEqual(before)
  } finally { clearTimeout(timer); release() }
})

it.each(['shell', 'file_io', 'missing_live', 'old_incarnation', 'closed', 'bad_context', 'protection'] as const)(
  'keeps the internal current-task check closed for %s', async reason => {
    const f = await fixture()
    let harness = f.harness, target = incarnation
    if (reason === 'shell' || reason === 'file_io') f.permissions.tool_access[reason] = false
    if (reason === 'missing_live') {
      const { resolvePermissions: _, ...deps } = f.deps
      harness = new WorkerHarness(deps)
    }
    if (reason === 'old_incarnation') target = '33333333-3333-4333-8333-333333333333'
    if (reason === 'closed') await f.ledger.upsertWorker(key, worker, current => ({ ...current!, task: { ...current!.task, status: 'closed' } }))
    if (reason === 'bad_context') await fs.writeFile(path.join(root, 'workers', worker, 'context.json'), '{corrupt')
    if (reason === 'protection') f.ready.mockRejectedValueOnce(new Error('original protection unavailable'))
    const check = harness.verifyManagedCodexTask({ worker_id: worker, incarnation_id: target })
    if (reason === 'protection') await expect(check).rejects.toThrow('执行保护不可用')
    else await expect(check).rejects.toHaveProperty('code', ['missing_live', 'bad_context'].includes(reason) ? 'CAPABILITY_UNKNOWN' : 'FORBIDDEN')
  },
)

it.each(['shell', 'file_io'] as const)('rejects current %s revocation despite the saved creation permissions', async capability => {
  const f = await fixture(); f.permissions.tool_access[capability] = false
  await expect(f.verify()).rejects.toHaveProperty('code', 'FORBIDDEN')
})

it('does not use the creation snapshot when live permission resolution is unavailable', async () => {
  const f = await fixture(), { resolvePermissions: _, ...deps } = f.deps
  const harness = new WorkerHarness(deps)
  await expect(harness.verifyManagedCodexWorker({ worker_id: worker, incarnation_id: incarnation }))
    .rejects.toHaveProperty('code', 'CAPABILITY_UNKNOWN')
})

it('reports unavailable authority for corrupted context or a failed current permission service', async () => {
  const f = await fixture()
  f.resolve.mockRejectedValueOnce(new Error('current permission service offline'))
  await expect(f.verify()).rejects.toHaveProperty('code', 'CAPABILITY_UNKNOWN')
  await fs.writeFile(path.join(root, 'workers', worker, 'context.json'), '{corrupt')
  await expect(f.verify()).rejects.toHaveProperty('code', 'CAPABILITY_UNKNOWN')
})

it('rejects old incarnations, a closed task, and actual protection failure', async () => {
  const f = await fixture()
  await expect(f.harness.verifyManagedCodexWorker({ worker_id: worker,
    incarnation_id: '33333333-3333-4333-8333-333333333333' })).rejects.toHaveProperty('code', 'FORBIDDEN')
  f.ready.mockRejectedValueOnce(new Error('private engine failure'))
  await expect(f.verify()).rejects.toThrow('执行保护不可用')
  await f.ledger.upsertWorker(key, worker, current => ({ ...current!, task: { ...current!.task, status: 'closed' } }))
  await expect(f.verify()).rejects.toHaveProperty('code', 'FORBIDDEN')
})

it('rechecks the original incarnation after waiting for live permissions', async () => {
  const f = await fixture()
  f.resolve.mockImplementationOnce(async () => {
    await f.ledger.upsertWorker(key, worker, current => ({ ...current!, incarnations: current!.incarnations.map(item => ({ ...item, state: 'exited' as const })) }))
    return f.permissions
  })
  await expect(f.verify()).rejects.toHaveProperty('code', 'FORBIDDEN')
})

it('requires one complete current request source instead of combining friend Shell with group file access', async () => {
  const f = await fixture()
  const friend = { id: 'original-owner', display_name: 'owner', permission: 'normal' as const, created_at: now, updated_at: now,
    channel_identities: [{ channel_id: 'test', platform_user_id: 'original-owner' }] }
  const group: RequestPermissionSource = { kind: 'group', subject_id: key, is_master: false, resolved: structuredClone(f.permissions) }
  const personal: RequestPermissionSource = { kind: 'friend', subject_id: friend.id, is_master: false, resolved: structuredClone(f.permissions) }
  const resolve = vi.fn(async (kind: 'group' | 'friend') => kind === 'group' ? group : personal)
  const humans = new TrustedHumanInputStore(path.join(root, 'managers'), { now: () => now, resolveSender: async () => friend })
  const requests = new ConversationRequestStore(path.join(root, 'managers'), humans,
    { now: () => now, resolveSources: async () => ({ group, friend: personal }) })
  const [source] = await humans.capture(key, [{ platform_message_id: 'original-message',
    session: { channel_id: 'test', session_id: 'original', type: 'group' },
    sender: { platform_user_id: friend.id, platform_display_name: friend.display_name },
    content: { type: 'text', text: 'original task' }, features: { is_mention_crab: true }, platform_timestamp: now }])
  const record = await requests.forInputs(key, [source]).create({ source_id: source.source_id, delivery: 'origin' })
  await requests.attachWorker(key, record.request_id, worker)
  const binding = { schema_version: 1 as const, request_id: record.request_id, source_sha256: record.source_sha256, execution_scope: 'request' as const }
  const ledger = new LedgerStore(path.join(root, 'request-ledger'))
  const contexts = new WorkerContextStore(path.join(root, 'request-workers'))
  const original = (await f.ledger.findWorker(worker))!.worker
  await ledger.upsertWorker(key, worker, () => ({ ...original, origin: { ...original.origin, request: binding } }))
  await contexts.write(worker, { ...(await f.contexts.read(worker))!, schema_version: 2, request: binding,
    target_session: { channel_id: 'test', session_id: 'original', type: 'group' } })
  const guard = new WorkerRequestGuard(ledger, contexts, requests, resolve)
  const harness = new WorkerHarness({ ...f.deps, ledger, workersDir: path.join(root, 'request-workers'), requestGuard: () => guard })
  group.resolved.tool_access.shell = false
  personal.resolved.tool_access.file_io = false
  await expect(harness.verifyManagedCodexWorker({ worker_id: worker, incarnation_id: incarnation })).rejects.toHaveProperty('code', 'FORBIDDEN')
  personal.resolved.tool_access.file_io = true
  await expect(harness.verifyManagedCodexWorker({ worker_id: worker, incarnation_id: incarnation })).resolves.toEqual({ verified: true })
  const context = await contexts.read(worker)
  await fs.writeFile(path.join(root, 'request-workers', worker, 'context.json'),
    JSON.stringify({ ...context!, request: { ...binding, source_sha256: 'a'.repeat(64) } }), { mode: 0o600 })
  await expect(harness.verifyManagedCodexWorker({ worker_id: worker, incarnation_id: incarnation })).rejects.toHaveProperty('code', 'CAPABILITY_UNKNOWN')
})
