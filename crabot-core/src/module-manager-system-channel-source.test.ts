import path from 'node:path'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { afterEach, expect, it, vi } from 'vitest'
import { sha256CanonicalJson } from 'crabot-shared/dist/canonical-json.js'
import ModuleManager from './index.js'

const runtimeId = 'ordinary-channel-original'
const initial = {
  module_id: 'my-telegram', module_type: 'channel', entry: 'node "' + path.join(__dirname, 'channel-host.js') + '"',
  cwd: '/only-test/registered-plugin', auto_start:false,
  env: { CRABOT_CHANNEL_IMPLEMENTATION_ID:'channel-telegram', CRABOT_MODULE_ID:'my-telegram',
    CRABOT_CHANNEL_PLUGIN_PATH:'/only-test/registered-plugin/dist/main.js' },
}
const account = {platform_account_id:'test-bot'}
const openCall = {target:19980,method:'system_channel_intake',source:'a-claimed-id',params:{action:'open',account}}

const roots: Array<{root:string;flush:()=>Promise<void>}> = []
afterEach(async () => {
  for (const {root,flush} of roots.splice(0)) { await flush(); rmSync(root,{recursive:true,force:true}) }
})

function fixture(){
  const root = mkdtempSync(path.join(tmpdir(), 'cq-source-'))
  const manager=new ModuleManager({port:19980,modules:[],hotplug_allowed_types:['channel']},root,{transport:'ipc',systemExecutionTurn: vi.fn()}) as any
  roots.push({root,flush:()=>manager.portAllocator.flush()})
  manager.publishEvent=vi.fn(async()=>{})
  const attach=(id:string,type:string,port:number,runtimeId:string)=>{
    const child={pid:process.pid,connected:true,exitCode:null,signalCode:null}
    const peer={call:vi.fn(async ():Promise<unknown> => ({state:'ready'}))}
    let runtime=manager.modules.get(id)
    if(!runtime){runtime={module_id:id,module_type:type,port};manager.modules.set(id,runtime)}
    Object.assign(runtime,{status:'running',pid:child.pid})
    const state={moduleId:id,child,rootPid:child.pid,runtimeId,reachedRunning:true,
      mcpIdentity:require('../../scripts/lib/process-identity.cjs').inspectProcess(process.pid),systemChannel:undefined}
    manager.processes.set(id,child);manager.runtimePeers.set(child,peer);manager.childStates.set(child,state)
    return {runtime,child,peer,state}
  }
  const admin=attach('admin-web','admin',20000,'admin-original')
  const register=(child:unknown,def=initial)=>manager.dispatchRuntimeCall({method:'register_module_definition',target:19980,source:'admin-web',params:{module_definition:def}},undefined,child)
  const send=(child:unknown,req=openCall)=>manager.dispatchRuntimeCall(req,undefined,child)
  return {manager,admin,attach,register,send}
}

it('an ordinary channel and the selected plugin must be registered by the original Admin; another caller cannot grant or replace that selection',async()=>{
  const f=fixture()
  await f.register(undefined)
  const runtime=f.manager.modules.get(initial.module_id)
  expect(()=>f.manager.systemChannelForStart(runtime,undefined,{})).toThrow()
  // The real Admin re-registering exactly the already-installed definition can verify it.
  await expect(f.register(f.admin.child)).rejects.toHaveProperty('code','MODULE_MANAGER_DUPLICATE_ID')
  expect(f.manager.systemChannelForStart(runtime,undefined,{})).toBe('channel-telegram')
  await f.manager.dispatchRuntimeCall({target:19980,method:'update_module_definition',source:'admin-web',
    params:{module_id:initial.module_id,updates:{env:{...initial.env,CRABOT_MODULE_ID:'foreign-id'}}}},undefined,undefined)
  expect(()=>f.manager.systemChannelForStart(runtime,undefined,{})).toThrow()
  await expect(f.register(f.admin.child)).rejects.toHaveProperty('code','MODULE_MANAGER_DUPLICATE_ID')
  expect(()=>f.manager.systemChannelForStart(runtime,undefined,{})).toThrow()
})

it('only the current registered OS child can open the fixed Admin receipt channel; late ack and a copied origin are denied',async()=>{
  const f=fixture()
  await f.register(f.admin.child)
  const channel=f.attach('my-telegram','channel',20007,runtimeId)
  const implementation=f.manager.systemChannelForStart(channel.runtime,undefined,{})
  const origin = {channel_id:channel.runtime.module_id,implementation_id:implementation,runtime_id:runtimeId}
  channel.state.systemChannel={origin,definition:f.manager.systemChannels.get(channel.runtime)} as never
  await expect(f.send(f.admin.child)).rejects.toHaveProperty('code','FORBIDDEN')
  await expect(f.send({...channel.child})).rejects.toHaveProperty('code','FORBIDDEN')
  await expect(f.send(channel.child)).resolves.toEqual({state:'ready'})
  expect(f.admin.peer.call).toHaveBeenCalledWith({target:20000,source:'module-manager',method:'accept_system_channel_intake',
    params:{origin,intake:openCall.params}}, expect.any(Number))
  let reply!:(v:unknown)=>void
  f.admin.peer.call.mockImplementationOnce(()=>new Promise(done=>{reply=done}))
  const pending=f.send(channel.child)
  channel.state.runtimeId='replacement'
  reply({state:'ready'})
  await expect(pending).rejects.toHaveProperty('code','FORBIDDEN')
  expect(f.manager.systemExecutionTurn).not.toHaveBeenCalled()
})

it('a selected definition cannot authorize a changed executable, startup environment or wrong returned receipt',async()=>{
  const f=fixture()
  await f.register(f.admin.child)
  const runtime=f.manager.modules.get(initial.module_id)
  expect(()=>f.manager.systemChannelForStart(runtime,'different-entry',{})).toThrow()
  expect(()=>f.manager.systemChannelForStart(runtime,undefined,{CRABOT_CHANNEL_PLUGIN_PATH:'/other/entry.js'})).toThrow()
  expect(()=>f.manager.systemChannelForStart(runtime,undefined,{replacement:'unregistered'})).toThrow()
  const channel=f.attach(initial.module_id,'channel',20008,runtimeId)
  channel.state.systemChannel={origin:{channel_id:initial.module_id,implementation_id:'channel-telegram',runtime_id:runtimeId},definition:f.manager.systemChannels.get(runtime)} as never
  f.admin.peer.call.mockResolvedValueOnce({state:'accepted',receipt_id:'different',original_sha256:sha256CanonicalJson({})})
  await expect(f.send(channel.child)).rejects.toHaveProperty('code','SERVICE_UNAVAILABLE')
})


it('checks the registered channel response to the existing runtime identity query for the receiving Admin', async () => {
  const f = fixture()
  await f.register(f.admin.child)
  const ch = f.attach(initial.module_id,'channel',20012,runtimeId)
  const origin = {channel_id:initial.module_id,implementation_id:'channel-telegram',runtime_id:runtimeId}
  ch.state.systemChannel = {origin,definition:f.manager.systemChannels.get(ch.runtime)} as never
  f.manager.runtimeRegistry.getInstanceId = () => 'original-installation'
  const query = {target:ch.runtime.port,method:'get_runtime_identity',source:'call-site',params:{}}
  const read = () => f.manager.dispatchRuntimeCall(query,undefined,f.admin.child)
  const identity = {instance_id:'original-installation',module_id:initial.module_id,runtime_id:runtimeId}
  ch.peer.call.mockResolvedValueOnce({...identity,runtime_id:'other'})
  await expect(read()).rejects.toHaveProperty('code','FORBIDDEN')
  ch.peer.call.mockResolvedValueOnce(identity)
  await expect(read()).resolves.toEqual(identity)
  f.manager.systemChannels.delete(ch.runtime)
  await expect(read()).rejects.toHaveProperty('code','FORBIDDEN')
  expect(ch.peer.call).toHaveBeenCalledTimes(2)
})

it('preserves the registered voice path and rejects a later plugin path using its selected voice role', async () => {
  const f = fixture()
  const def = { ...initial, env: { ...initial.env, CRABOT_CHANNEL_IMPLEMENTATION_ID: 'channel-voice' } }
  await f.register(f.admin.child, def)
  const runtime = f.manager.modules.get(initial.module_id)
  expect(f.manager.systemChannelForStart(runtime)).toBe('channel-voice')
  const changed = { CRABOT_CHANNEL_PLUGIN_PATH: '/other/changed.js' }
  f.manager.rememberChannelStart(initial.module_id, changed, { runtimeChild: f.admin.child })
  expect(() => f.manager.systemChannelForStart(runtime, undefined, changed)).toThrow()
})

it('delivers ordinary authorization only to observers and preserves original system events from the current channel', async () => {
  const f = fixture()
  await f.register(f.admin.child)
  const channel = f.attach(initial.module_id, 'channel', 20012, runtimeId)
  const origin = { channel_id: initial.module_id, implementation_id: 'channel-telegram', runtime_id: runtimeId }
  channel.state.systemChannel = { origin, definition: f.manager.systemChannels.get(channel.runtime) } as never
  const agent = f.attach('crabot-agent', 'agent', 20013, 'original-agent')
  const observer = f.attach('watcher', 'other', 20014, 'original-observer')
  const event = (type: string, contentType: string) => ({
    id: 'local-original', type, source: type === 'channel.message_received' ? origin.channel_id : 'admin-web',
    payload: { channel_id: origin.channel_id, message: { session: { channel_id: origin.channel_id }, content: { type: contentType } } },
    timestamp: new Date().toISOString(),
  })
  for (const id of ['admin-web', 'crabot-agent', 'watcher']) {
    f.manager.subscriptions.push({ subscriber: id, eventTypes: ['channel.message_received', 'channel.message_authorized'] })
  }
  const publish = (input: ReturnType<typeof event>, child: unknown) => f.manager.dispatchRuntimeCall({
    target: 19980, method: 'publish_event', source: input.source, params: { event: input },
  }, undefined, child)
  const authorized = event('channel.message_authorized', 'text')
  await expect(publish(authorized, channel.child)).rejects.toHaveProperty('code', 'FORBIDDEN')
  await expect(f.manager.dispatchRuntimeCall({ target: agent.runtime.port, method: 'on_event', source: 'admin-web',
    params: { event: authorized } }, undefined, f.admin.child)).rejects.toHaveProperty('code', 'FORBIDDEN')
  await publish(authorized, f.admin.child)
  expect(agent.peer.call).not.toHaveBeenCalled()
  expect(observer.peer.call).toHaveBeenCalledTimes(1)
  const system = event('channel.message_received', 'system_event')
  await expect(publish(system, f.admin.child)).rejects.toHaveProperty('code', 'FORBIDDEN')
  await publish(system, channel.child)
  expect(f.admin.peer.call).toHaveBeenCalledWith(expect.objectContaining({ method: 'on_event', params: { event: system } }), expect.any(Number))
  await publish(event('channel.message_authorized', 'system_event'), f.admin.child)
  expect(agent.peer.call).toHaveBeenCalledWith(expect.objectContaining({ method: 'on_event',
    params: { event: expect.objectContaining({ type: 'channel.message_authorized' }) } }), expect.any(Number))
})
