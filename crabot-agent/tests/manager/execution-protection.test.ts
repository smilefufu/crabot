import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest'
import {promises as fs} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {ManagerRegistry,type ManagerRegistryDeps} from '../../src/manager/registry.js'
import {ManagerSessionStore} from '../../src/manager/session-store.js'
import type {WakeEvent} from '../../src/manager/loop.js'
import type {WorkerHarness} from '../../src/workers/harness/harness.js'
import type {LedgerStore} from '../../src/workers/harness/ledger-store.js'
import type {ChannelMessage} from '../../src/types.js'
import type {LLMAdapter,LLMStreamParams} from '../../src/engine/index.js'
import {chunksFromContent} from '../engine/helpers/mock-stream.js'

function makeAdapter(){
  const calls:LLMStreamParams[]=[]
  const adapter:LLMAdapter={async *stream(params){calls.push({...params,messages:[...params.messages]});yield* chunksFromContent([],'end_turn')},updateConfig(){}}
  return {adapter,calls}
}
function makeChannelMessage(text:string):ChannelMessage{return {
  platform_message_id:'original-input',session:{session_id:'protected',channel_id:'wechat',type:'private'},
  sender:{platform_user_id:'original-human',platform_display_name:'Human'},content:{type:'text',text},
  features:{is_mention_crab:false},platform_timestamp:'2026-11-27T00:00:00Z',
}}
function deferred(){let resolve!:()=>void;const promise=new Promise<void>(done=>{resolve=done});return {promise,resolve}}
function scheduleWake(p:{scheduleId:string;title:string;description:string;targetSession?:{channel_id:string;session_id:string;type:'private'|'group'}}){
  return {...p,triggerId:'original-trigger',scheduleName:'original-schedule',targetSession:p.targetSession??{channel_id:'admin-web',session_id:'system-tasks',type:'private' as const}}
}

describe('Manager execution protection',()=>{
  let dataDir:string,store:ManagerSessionStore
  beforeEach(async()=>{dataDir=await fs.mkdtemp(join(tmpdir(),'manager-execution-proof-'));store=new ManagerSessionStore(join(dataDir,'sessions'))})
  afterEach(async()=>{await fs.rm(dataDir,{recursive:true,force:true})})
  function baseRegistryDeps(p:{adapter:LLMAdapter}&Partial<Omit<ManagerRegistryDeps,'adapter'>>):ManagerRegistryDeps{
    const {adapter,...rest}=p
    return {store,policy:{keepRecent:100,hardCapTokens:1_000_000},harness:{listWorkers:async()=>[]} as unknown as WorkerHarness,
      ledger:{findWorker:async()=>undefined} as unknown as LedgerStore,now:()=>new Date('2026-11-27T00:00:00Z'),
      readCurrentWorkboard:async key=>({manager_key:key,objectives:[],archive:[]}),managerKeyFor:key=>key,
      toolFace:()=>[],promptInputs:()=>({}),adapter:()=>adapter,model:()=> 'fixture-model',...rest}
  }
  it('refuses a Manager episode when the asynchronous execution-protection read fails', async () => {
    const {adapter,calls}=makeAdapter()
    const verify=vi.fn(async()=>{throw new Error('EXECUTION_UNAVAILABLE')})
    const registry=new ManagerRegistry(baseRegistryDeps({adapter,assertExecutionProtectionReady:verify}))
    try {
      await expect(registry.routeHumanMessages('wechat','protected',[makeChannelMessage('保留原输入')])).rejects.toThrow('EXECUTION_UNAVAILABLE')
      expect(verify).toHaveBeenCalledOnce();expect(calls).toHaveLength(0)
    } finally {registry.dispose()}
  })

  it('rechecks protection after asynchronous wake preparation and does not start a late episode', async () => {
    const {adapter,calls}=makeAdapter();let ready=true
    const verify=vi.fn(async()=>{if(!ready)throw new Error('EXECUTION_UNAVAILABLE')})
    const registry=new ManagerRegistry(baseRegistryDeps({adapter,assertExecutionProtectionReady:verify,beforeWake:async()=>{ready=false}}))
    try {
      await expect(registry.routeHumanMessages('wechat','protected',[makeChannelMessage('原消息')])).rejects.toThrow('EXECUTION_UNAVAILABLE')
      expect(verify).toHaveBeenCalledTimes(2);expect(calls).toHaveLength(0)
    } finally {registry.dispose()}
  })

  it('does not wake after registry disposal during the awaited final protection check', async () => {
    const {adapter,calls}=makeAdapter(),waiting=deferred()
    const verify=vi.fn(async()=>{}).mockImplementationOnce(async()=>{}).mockImplementationOnce(()=>waiting.promise)
    const registry=new ManagerRegistry(baseRegistryDeps({adapter,assertExecutionProtectionReady:verify}))
    const wake=registry.routeHumanMessages('wechat','protected',[makeChannelMessage('原消息')])
    const rejected=expect(wake).rejects.toThrow('AGENT_SHUTTING_DOWN')
    await vi.waitFor(()=>expect(verify).toHaveBeenCalledTimes(2));registry.dispose();waiting.resolve()
    await rejected;expect(calls).toHaveLength(0)
  })

  it('preserves the human route and original content when current protection is verified', async () => {
    const {adapter,calls}=makeAdapter(),verify=vi.fn(async()=>{})
    const registry=new ManagerRegistry(baseRegistryDeps({adapter,assertExecutionProtectionReady:verify}))
    try {
      await registry.routeHumanMessages('wechat','protected',[makeChannelMessage('原消息内容')])
      expect(verify.mock.calls.length).toBeGreaterThan(2);expect(calls.length).toBeGreaterThan(0)
      expect(JSON.stringify(calls[0].messages)).toContain('原消息内容')
      expect(registry.listActiveManagers().map(item=>item.key)).toContain('wechat::protected')
    } finally {registry.dispose()}
  })

  it('does not execute a queued schedule after protection fails during schedule authorization',async()=>{
    const {adapter,calls}=makeAdapter();let ready=true,authorizations=0
    const verify=vi.fn(async()=>{if(!ready)throw new Error('EXECUTION_UNAVAILABLE')})
    const registry=new ManagerRegistry(baseRegistryDeps({adapter,assertExecutionProtectionReady:verify,onScheduleWake:async()=>{
      if(++authorizations===2)ready=false;return null
    }}))
    try {
      await expect(registry.routeSchedule(scheduleWake({scheduleId:'protected',title:'scheduled input',description:'original schedule'}))).rejects.toThrow('EXECUTION_UNAVAILABLE')
      expect(verify).toHaveBeenCalledTimes(2);expect(calls).toHaveLength(0)
      expect(authorizations).toBe(2)
    } finally {registry.dispose()}
  })

  it('does not replay a refused wake when protection recovers; an explicit new wake rechecks it',async()=>{
    const {adapter,calls}=makeAdapter();let ready=false
    const verify=vi.fn(async()=>{if(!ready)throw new Error('EXECUTION_UNAVAILABLE')})
    const registry=new ManagerRegistry(baseRegistryDeps({adapter,assertExecutionProtectionReady:verify}))
    try {
      const message=makeChannelMessage('原任务')
      await expect(registry.routeHumanMessages('wechat','protected',[message])).rejects.toThrow('EXECUTION_UNAVAILABLE')
      ready=true;await new Promise<void>(resolve=>setImmediate(resolve));expect(calls).toHaveLength(0)
      await registry.routeHumanMessages('wechat','protected',[message])
      expect(verify.mock.calls.length).toBeGreaterThan(3);expect(calls.length).toBeGreaterThan(0)
    } finally {registry.dispose()}
  })

  it('keeps scheduled source and target semantics while awaiting protection',async()=>{
    const {adapter,calls}=makeAdapter(),verify=vi.fn(async()=>{}),wakes:WakeEvent[]=[]
    const registry=new ManagerRegistry(baseRegistryDeps({adapter,assertExecutionProtectionReady:verify,toolFace:(_key,_system,_identity,_human,_permissions,_hooks,wake)=>{
      if(wake)wakes.push(wake);return []
    }}))
    try {
      await registry.routeSchedule(scheduleWake({scheduleId:'protected',title:'original scheduled title',description:'original description',targetSession:{channel_id:'wechat',session_id:'protected',type:'private'}}))
      expect(verify.mock.calls.length).toBeGreaterThan(2);expect(calls.length).toBeGreaterThan(0)
      expect(wakes.some(wake=>wake.kind==='schedule'&&wake.scheduleId==='protected'&&wake.targetSession.session_id==='protected')).toBe(true)
      expect(JSON.stringify(calls[0].messages)).toContain('original scheduled title')
    } finally {registry.dispose()}
  })

  it('settles the original Admin Chat wake when protection fails at the model boundary', async () => {
    const {adapter,calls}=makeAdapter()
    const blocked=vi.fn(async()=>{})
    let ready=true
    const registry=new ManagerRegistry(baseRegistryDeps({
      adapter, observeTools:async()=>{ready=false},
      assertExecutionProtectionReady:async()=>{if(!ready)throw new Error('EXECUTION_UNAVAILABLE')},
      onAdminChatWakeProtectionBlocked:blocked,
    }))
    try {
      const message=makeChannelMessage('执行保护核验')
      await expect(registry.routeHumanMessages('admin-web','admin-chat',[{
        ...message,session:{...message.session,channel_id:'admin-web',session_id:'admin-chat'},
      }],undefined,{admin_chat_request_ids:['fixture-input']})).resolves.toMatchObject({
        outcome:'failed',executionProtectionBlocked:true,
      })
      expect(blocked).toHaveBeenCalledOnce()
      expect(blocked).toHaveBeenCalledWith('admin-web::admin-chat',['fixture-input'])
      expect(calls).toHaveLength(0)
    } finally {registry.dispose()}
  })

  it('passes the same current protection check through the real Manager loop to request dispatch',async()=>{
    const {adapter,calls}=makeAdapter();let ready=true
    const verify=vi.fn(async()=>{if(!ready)throw new Error('EXECUTION_UNAVAILABLE')})
    const registry=new ManagerRegistry(baseRegistryDeps({adapter,assertExecutionProtectionReady:verify,observeTools:async()=>{ready=false}}))
    try {
      await registry.routeHumanMessages('wechat','protected',[makeChannelMessage('原消息')])
      expect(calls).toHaveLength(0)
      expect(verify.mock.calls.length).toBeGreaterThan(2)
    } finally {registry.dispose()}
  })
})
