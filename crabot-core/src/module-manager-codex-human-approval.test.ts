import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { afterEach, expect, it, vi } from 'vitest'
import ModuleManager from './index.js'

const id = '11111111-1111-4111-8111-111111111111'
const target = { worker_id: 'w-' + id, incarnation_id: id, session_id: id, thread_id: id }
const bearer = 'fixture-original-human-login', human = createHash('sha256').update(bearer).digest('hex')
const fixtures: Array<{ manager: any; root: string }> = []

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-human-core-'))
  const broker = { callHuman: vi.fn(async (caller: any) => { await caller.verify(target); return { accepted: true } }),
    revokeOwner: vi.fn(), drain: vi.fn(async () => {}) }
  const manager = new ModuleManager({ port: 19999, modules: [], shutdown_timeout: 0.1 }, root,
    { transport: 'ipc', agentManagedCodexBroker: broker as never }) as any
  fixtures.push({ manager, root })
  const child = { pid: process.pid, exitCode: null, signalCode: null }
  const state = { child, rootPid: child.pid, moduleId: 'admin-web', runtimeId: 'original-admin', reachedRunning: true }
  manager.modules.set('admin-web', { module_type: 'admin', status: 'running', pid: child.pid })
  manager.processes.set('admin-web', child); manager.childStates.set(child, state)
  const agent = {}, peer = { call: vi.fn(async () => ({ verified: true })) }
  manager.modules.set('crabot-agent', { module_type: 'agent', port: 19998 })
  manager.processes.set('crabot-agent', agent); manager.runtimePeers.set(agent, peer)
  manager.runtimeBearers.set('crabot-agent', { token: 'internal-agent-only' })
  const current = vi.fn(() => {}), workAllowed = vi.fn(() => {})
  manager.agentExecutionCaller = vi.fn(() => ({ current, workAllowed }))
  const humanCall = vi.fn(async () => ({ verified: true, human_session: human }))
  manager.withCurrentAdminRpc = vi.fn(async (_timeout: number, action: any) => action({ call: humanCall }, async () => {}))
  const request = { target: 19999, source: 'admin-web', method: 'admin_managed_codex_approval',
    params: { operation: 'answer', decision_id: id, decision: 'accept' }, metadata: { authorizationBearer: bearer } }
  return { root, manager, child, state, agent, peer, broker, humanCall, current, workAllowed, request,
    call: () => manager.dispatchRuntimeCall(request, undefined, child) }
}
afterEach(async () => {
  for (const { manager, root } of fixtures.splice(0)) {
    manager.processes.clear(); manager.modules.clear(); await manager.stop()
    fs.rmSync(root, { recursive: true, force: true })
  }
  vi.restoreAllMocks()
})

it('requires the exact direct Admin carrier and never trusts a claimed source or a human bearer alone', async () => {
  const f = fixture()
  await expect(f.manager.dispatchRuntimeCall(f.request)).rejects.toHaveProperty('code', 'FORBIDDEN')
  await expect(f.manager.dispatchRuntimeCall(f.request, undefined, { ...f.child })).rejects.toHaveProperty('code', 'FORBIDDEN')
  expect(f.broker.callHuman).not.toHaveBeenCalled()
  await expect(f.call()).resolves.toEqual({ accepted: true })
  expect(f.broker.callHuman.mock.calls[0][0]).toMatchObject({ admin: f.state, human_session: human })
  expect(f.humanCall).toHaveBeenCalledWith('verify_managed_codex_human', {}, { authorizationBearer: bearer })
  expect(f.peer.call).toHaveBeenCalledWith({ target: 19998, source: 'module-manager', method: 'verify_managed_codex_worker',
    params: { worker_id: target.worker_id, incarnation_id: target.incarnation_id } }, 3000)
})

it('rejects a missing bearer or a different current human before checking task authority', async () => {
  const f = fixture()
  f.request.metadata.authorizationBearer = ''
  await expect(f.call()).rejects.toHaveProperty('code', 'FORBIDDEN')
  expect(f.broker.callHuman).not.toHaveBeenCalled()
  f.request.metadata.authorizationBearer = bearer
  f.humanCall.mockResolvedValueOnce({ verified: true, human_session: 'a'.repeat(64) })
  await expect(f.call()).rejects.toHaveProperty('code', 'FORBIDDEN')
  expect(f.peer.call).not.toHaveBeenCalled()
})

it('rechecks the original native Admin after awaiting its human login response', async () => {
  const f = fixture()
  f.humanCall.mockImplementationOnce(async () => { f.state.runtimeId = 'replacement'; return { verified: true, human_session: human } })
  await expect(f.call()).rejects.toHaveProperty('code', 'FORBIDDEN')
  expect(f.peer.call).not.toHaveBeenCalled()
})

it('rejects changed Agent transport, withdrawn task authority and extra proof fields', async () => {
  const f = fixture()
  for (const response of [{ verified: false }, { verified: true, cached: true }]) {
    f.peer.call.mockResolvedValueOnce(response as never)
    await expect(f.call()).rejects.toHaveProperty('code', 'FORBIDDEN')
  }
  f.peer.call.mockImplementationOnce(async () => { f.manager.runtimePeers.set(f.agent, {}); return { verified: true } })
  await expect(f.call()).rejects.toHaveProperty('code', 'FORBIDDEN')
})

it('does not forward private Core verification probes even when a module claims to be the manager', async () => {
  const f = fixture()
  Object.assign(f.agent, { pid: process.pid, exitCode: null, signalCode: null })
  Object.assign(f.manager.modules.get('crabot-agent'), { module_id: 'crabot-agent', status: 'running', pid: process.pid })
  for (const method of ['verify_managed_codex_human', 'verify_managed_codex_worker']) {
    await expect(f.manager.dispatchRuntimeCall({ target: 19998, source: 'module-manager', method, params: target }, undefined, f.child))
      .rejects.toHaveProperty('code', 'FORBIDDEN')
  }
  expect(f.peer.call).not.toHaveBeenCalled()
  expect(f.humanCall).not.toHaveBeenCalled()
})

it('cannot obtain the personal setting login proof through any module forwarding target or claimed source', async () => {
  const f = fixture()
  f.manager.modules.get('admin-web').port = 19997
  f.manager.runtimePeers.set(f.child, { call: f.humanCall })
  for (const target of [19999, 19997]) for (const source of ['admin-web', 'crabot-agent', 'module-manager']) {
    await expect(f.manager.dispatchRuntimeCall({ target, source, method: 'verify_user_sandbox_human', params: {},
      metadata: { authorizationBearer: bearer } }, undefined, f.child)).rejects.toHaveProperty('code', 'FORBIDDEN')
  }
  expect(f.humanCall).not.toHaveBeenCalled()
  expect(f.broker.callHuman).not.toHaveBeenCalled()
})
