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

const channelReceipt = {
  receipt_id: '784d1ba0-0749-4a3b-93f0-b74cc805921a', original_sha256: '7'.repeat(64),
  channel_id: 'tg-local', account: { platform_account_id: 'bot-73' }, platform_session_id: 'private-2',
  session_id: 'private-2', platform_message_id: '53',
}

it('routes a fixed Admin channel read only to the same Agent, never treating an enqueued or stale answer as durable receipt', async () => {
  const f = fixture()
  f.manager.managementOnly = true
  const call = (child: unknown = f.admin.child) => f.manager.dispatchRuntimeCall({
    method:'system_channel_handoff', target:19980, source:'channel label', params:{ action:'read', ref:channelReceipt },
  },undefined,child)
  for (const child of [f.agent.child, { ...f.admin.child }]) await expect(call(child)).rejects.toHaveProperty('code','FORBIDDEN')
  expect(f.agent.peer.call).not.toHaveBeenCalled()
  f.agent.peer.call.mockResolvedValueOnce({ state:'recorded' })
  await expect(call()).resolves.toEqual({ state:'recorded' })
  expect(f.agent.peer.call).toHaveBeenCalledWith({ target:20001, source:'module-manager', method:'receive_system_channel_handoff',
    params:{ action:'read', ref:channelReceipt } },2000)
  f.agent.peer.call.mockResolvedValueOnce({ state:'enqueued' })
  await expect(call()).rejects.toHaveProperty('code','SERVICE_UNAVAILABLE')
  let reply!: (result: unknown) => void
  f.agent.peer.call.mockImplementationOnce(() => new Promise(resolve => { reply = resolve }))
  const pending = call()
  f.admin.state.runtimeId='new-admin'
  reply({ state:'recorded' })
  await expect(pending).rejects.toHaveProperty('code','FORBIDDEN')
  expect(f.manager.systemExecutionTurn).not.toHaveBeenCalled()
})

it.each(['submit', 'append'] as const)('checks current execution protection before %s and does not send across an Agent replacement', async action => {
  const f = fixture()
  const timestamp = '2026-12-16T00:00:00.000Z'
  const identity = { channel_id: channelReceipt.channel_id, platform_user_id: 'u', platform_display_name: 'User' }
  const authorized = {
    message: {
      platform_message_id: channelReceipt.platform_message_id,
      session: { channel_id: identity.channel_id, session_id: channelReceipt.session_id, type: 'private' },
      sender: { platform_user_id: 'u', platform_display_name: 'User', friend_id: 'f' },
      features: { is_mention_crab: false }, content: { type: 'text', text: 'synthetic' }, platform_timestamp: timestamp,
    },
    friend: { id: 'f', display_name: 'User', permission: 'normal', channel_identities: [identity], created_at: timestamp, updated_at: timestamp },
  }
  const params = { action, ref: channelReceipt, authorized, ...(action === 'append' ? { turn_id: 'active-turn' } : {}) }
  const send = () => f.manager.dispatchRuntimeCall({ target: 19980, source: 'admin-web', method: 'system_channel_handoff', params }, undefined, f.admin.child)
  f.manager.assertExecutionReady = vi.fn(async () => {})
  f.manager.managementOnly = true
  await expect(send()).rejects.toHaveProperty('code', 'EXECUTION_PROTECTION_UNAVAILABLE')
  expect(f.manager.assertExecutionReady).not.toHaveBeenCalled()
  f.manager.managementOnly = false
  f.manager.assertExecutionReady.mockRejectedValueOnce(new Error('not ready'))
  await expect(send()).rejects.toHaveProperty('code', 'EXECUTION_PROTECTION_UNAVAILABLE')
  expect(f.agent.peer.call).not.toHaveBeenCalled()
  f.agent.peer.call.mockResolvedValueOnce({ state: 'enqueued' })
  await expect(send()).resolves.toEqual({ state: 'enqueued' })
  expect(f.agent.peer.call).toHaveBeenCalledWith({ target: 20001, source: 'module-manager', method: 'receive_system_channel_handoff', params }, 2000)
  f.manager.assertExecutionReady.mockImplementationOnce(async () => { f.agent.state.runtimeId = 'replacement' })
  await expect(send()).rejects.toHaveProperty('code', 'FORBIDDEN')
  expect(f.agent.peer.call).toHaveBeenCalledTimes(1)
  expect(f.manager.systemExecutionTurn).not.toHaveBeenCalled()
})

it('forwards protected plain chat only from the official Admin to the original Agent when ready', async () => {
  const f = fixture()
  const call = {target:20001, source:'admin-web', method:'process_message', params:{
    source_type:'admin_chat', callback_info:{source_module_id:'admin-web', request_id:'q'},
    message:{content:{type:'text',text:'synthetic'}}, admin_chat_assertion:'synthetic-test-only',
  }}
  f.manager.assertExecutionReady = vi.fn(async () => {})
  await expect(f.manager.dispatchRuntimeCall(call,undefined,f.agent.child)).rejects.toHaveProperty('code','FORBIDDEN')
  f.manager.managementOnly = true
  await expect(f.manager.dispatchRuntimeCall(call,undefined,f.admin.child)).rejects.toHaveProperty('code','EXECUTION_PROTECTION_UNAVAILABLE')
  expect(f.agent.peer.call).not.toHaveBeenCalled()
  f.manager.managementOnly = false
  f.agent.peer.call.mockResolvedValueOnce({decision_types:[]})
  await expect(f.manager.dispatchRuntimeCall(call,undefined,f.admin.child)).resolves.toEqual({decision_types:[]})
  expect(f.agent.peer.call).toHaveBeenCalledOnce()
  f.manager.assertExecutionReady.mockImplementationOnce(async () => { f.agent.state.runtimeId='replacement' })
  await expect(f.manager.dispatchRuntimeCall(call,undefined,f.admin.child)).rejects.toHaveProperty('code','FORBIDDEN')
  expect(f.agent.peer.call).toHaveBeenCalledOnce()
  expect(f.manager.systemExecutionTurn).not.toHaveBeenCalled()
})

it('preserves ordinary user and attachment forwarding', async () => {
  for (const [exists,content] of [[false,{type:'text',text:'x'}],[true,{type:'image',media:[]}]] as const) {
    const f = fixture(exists)
    const req = { target:20001, source:'admin-web', method:'process_message', params:{source_type:'admin_chat',message:{content}} }
    f.agent.peer.call.mockResolvedValueOnce({decision_types:['legacy']})
    expect(await f.manager.dispatchRuntimeCall(req,undefined,f.admin.child)).toEqual({decision_types:['legacy']})
    expect(f.agent.peer.call).toHaveBeenCalledWith(req)
  }
})
