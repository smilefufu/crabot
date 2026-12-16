import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import ModuleManager from './index.js'

const dirs: string[] = []
afterEach(() => { for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }) })

function fixture(eligible = true) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crabot-original-chat-intake-'))
  dirs.push(dir)
  const manager = new ModuleManager({ port: 19980, modules: [] }, dir, {
    transport: 'ipc', systemExecutionTurn: eligible ? vi.fn() : undefined,
  }) as any
  const attach = (id: string, type: string, port: number) => {
    const child = { pid: process.pid, connected: true, exitCode: null, signalCode: null }
    const peer = { call: vi.fn(async (): Promise<unknown> => ({ state: 'received' })) }
    const state = { moduleId: id, child, rootPid: child.pid, reachedRunning: true, runtimeId: id + '-original',
      mcpIdentity: require('../../scripts/lib/process-identity.cjs').inspectProcess(process.pid) }
    manager.modules.set(id, { module_id: id, module_type: type, status: 'running', pid: child.pid, port })
    manager.processes.set(id, child); manager.runtimePeers.set(child, peer); manager.childStates.set(child, state)
    return { child, state, peer }
  }
  const admin = attach('admin-web','admin',20000), agent = attach('crabot-agent','agent',20001)
  const query = { target: 20001, method: 'get_system_admin_chat_intake', source: 'untrusted-label',
    params: { manager_key: 'admin-web::admin-chat', request_id: 'r', payload_sha256: 'a'.repeat(64) } }
  return { manager, admin, agent, query }
}

it('only the original Admin reads its current Agent in managed system mode, including management-only; no execution turn is requested', async () => {
  const { manager, admin, agent, query } = fixture()
  manager.managementOnly = true
  for (const bad of [undefined, agent.child, { ...admin.child }]) {
    await expect(manager.dispatchRuntimeCall(query, undefined, bad)).rejects.toHaveProperty('code','FORBIDDEN')
  }
  await expect(manager.dispatchRuntimeCall({ ...query, target: 19980 }, undefined, admin.child)).rejects.toHaveProperty('code','FORBIDDEN')
  await expect(manager.dispatchRuntimeCall({ ...query, params: { ...query.params, text: 'extra' } }, undefined, admin.child)).rejects.toHaveProperty('code','INVALID_PARAMS')
  expect(agent.peer.call).not.toHaveBeenCalled()
  await expect(manager.dispatchRuntimeCall(query, undefined, admin.child)).resolves.toEqual({ state: 'received' })
  expect(agent.peer.call).toHaveBeenCalledWith({ ...query, source:'admin-web' }, 2000)
  expect(manager.systemExecutionTurn).not.toHaveBeenCalled()
  const other = fixture(false)
  await expect(other.manager.dispatchRuntimeCall(other.query,undefined,other.admin.child)).rejects.toHaveProperty('code','FORBIDDEN')
})

it.each(['admin','agent'] as const)('rejects late answers after the original %s disconnects without accepting extra reply fields', async changed => {
  const f = fixture()
  const call = () => f.manager.dispatchRuntimeCall(f.query, undefined, f.admin.child)
  f.agent.peer.call.mockResolvedValueOnce({ state: 'received', text: 'private' })
  await expect(call()).rejects.toHaveProperty('code','SERVICE_UNAVAILABLE')
  f.agent.peer.call.mockResolvedValueOnce({ state: 'unconfirmed', active_turn:{ runtime_id:'other', episode_id:'e' } })
  await expect(call()).rejects.toHaveProperty('code','SERVICE_UNAVAILABLE')
  let reply!: (result: unknown) => void
  f.agent.peer.call.mockImplementationOnce(() => new Promise(resolve => { reply = resolve }))
  const pending = call()
  f[changed].child.connected = false
  reply({ state: 'received' })
  await expect(pending).rejects.toHaveProperty('code','FORBIDDEN')
})

it('never proxies channel submissions or Core-only callbacks through an arbitrary module target', async () => {
  const f = fixture()
  for (const method of ['system_channel_intake','system_channel_handoff','accept_system_channel_intake','receive_system_channel_handoff']) {
    await expect(f.manager.dispatchRuntimeCall({ ...f.query, method }, undefined, f.admin.child)).rejects.toHaveProperty('code','FORBIDDEN')
  }
  expect(f.agent.peer.call).not.toHaveBeenCalled()
})
