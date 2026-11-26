import { createHash } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ExecutionStartupControl } from './execution-startup-control.js'
import { parseExecutionStartupRequest } from './execution-startup-protocol.js'
import type { LinuxExecutionManagedCoreLauncher } from './execution-managed-core-launcher.js'
import type { LinuxExecutionManagedCoreRecord } from './execution-managed-core-types.js'

afterEach(()=>{vi.restoreAllMocks()})
const generation='a0000000-0000-4000-8000-000000000001',startup='b0000000-0000-4000-8000-000000000001'
const base={version:1,id:1,generation,method:'get_core',uid:62001}
function fixture() {
  vi.spyOn(process,'platform','get').mockReturnValue('linux');vi.spyOn(process,'getuid').mockReturnValue(0)
  const accounts=[62001,62002].map(uid=>({uid,data_dir:'/srv/u'+uid,enabled:true}))
  const instance=(uid:number)=>createHash('sha256').update(uid+'\0/srv/u'+uid).digest('hex')
  const peer={pid:123,parent:12,owner:'62001',started:'original',executable:'/opt/crabot/node'}
  const records=accounts.map(a=>({version:1,baseline_id:generation,instance_id:instance(a.uid),uid:a.uid,phase:'idle',launch:null,birth:null})) as LinuxExecutionManagedCoreRecord[]
  const calls:string[]=[],launchers=new Map(accounts.map((a,i)=>[a.uid,{
    snapshot:()=>structuredClone(records[i]),
    start:vi.fn(async()=>{calls.push('start'+a.uid);records[i].phase='running';records[i].launch={startup_id:startup} as never;return {} as never}),
    stop:vi.fn(async()=>{calls.push('stop'+a.uid);records[i].phase='idle';records[i].launch=null;records[i].birth=null}),
    checkController:vi.fn(()=>({verified:true,instance_id:instance(a.uid),startup_id:startup})),
  } as unknown as LinuxExecutionManagedCoreLauncher]))
  let open=true,held=false,leased=false,pending=false
  const native={inspectProcess:vi.fn(()=>({...peer}))}
  const coordinator={hasWork:()=>pending,stopInstance:vi.fn(async(id:string)=>{calls.push('work'+id);held=false;leased=false})}
  const dependencies={native,accounts:()=>accounts,launchers,
    ledger:{persistenceBlocked:false,snapshot:()=>({version:2 as const,baselines:[],commitments:held?[{owner:{instance_id:instance(62001)}} as never]:[]})},
    domains:{persistenceBlocked:false,snapshot:()=>({version:1 as const,domains:[]})},
    slots:{persistenceBlocked:false,snapshot:()=>({version:1 as const,slots:leased?[{instance_id:instance(62001),lease:{}} as never]:[]})},
    coordinator,assertOwner:vi.fn(()=>{}),assertAvailable:vi.fn(()=>{}),assertControlProtection:vi.fn(()=>{})}
  const control=new ExecutionStartupControl(dependencies)
  const context=()=>({...control.authorize(peer),isCurrent:()=>open})
  const call=(value:object)=>control.call(context(),parseExecutionStartupRequest({...base,...value}))
  return {control,dependencies,peer,records,accounts,launchers,coordinator,calls,instance,call,
    expire:()=>{open=false},held:()=>{held=true},leased:()=>{leased=true},pending:()=>{pending=true}}
}

describe('restricted root-owned startup surface',()=>{
  it('returns only the own fixed state without private launch or cgroup facts',async()=>{
    const f=fixture(),state=await f.call({})
    expect(state).toEqual({uid:62001,instance_id:f.instance(62001),phase:'idle',startup_id:null,controller:null,work_settled:true})
    expect(f.calls).toEqual([])
  })
  it('rejects a nonroot foreign UID before any operation',async()=>{
    const f=fixture()
    await expect(f.call({uid:62002,method:'start_core'})).rejects.toThrow('UNAUTHORIZED')
    expect(f.calls).toEqual([]);expect(f.dependencies.assertAvailable).not.toHaveBeenCalled()
  })
  it('allows the actual root peer to start a registered UID without an employee login',async()=>{
    const f=fixture();f.peer.owner='0'
    expect(await f.call({uid:62002,method:'start_core'})).toMatchObject({uid:62002,phase:'running'})
    expect(f.calls).toEqual(['start62002'])
    expect(f.dependencies.assertAvailable).toHaveBeenCalledWith(expect.objectContaining({owner:'0'}),62002,'start_core')
  })
  it('does not convert claimed root data or a replaced kernel peer into authorization',()=>{
    const f=fixture()
    expect(()=>f.control.authorize({...f.peer,owner:'0'})).toThrow('UNAUTHORIZED')
    const actor=f.control.authorize(f.peer);f.peer.started='replacement'
    expect(()=>f.control.revalidate(actor)).toThrow('UNAUTHORIZED')
  })
  it.each(['held','leased','pending'] as const)('does not launch over unsettled %s work',async kind=>{
    const f=fixture();f[kind]()
    await expect(f.call({method:'start_core'})).rejects.toThrow('NOT_READY');expect(f.calls).toEqual([])
  })
  it('does not let a readable operation id bypass the real maintenance check',async()=>{
    const f=fixture();f.dependencies.assertAvailable.mockImplementation(()=>{throw new Error('root maintenance busy')})
    await expect(f.call({method:'start_core'})).rejects.toThrow('NOT_READY');expect(f.calls).toEqual([])
    expect(()=>parseExecutionStartupRequest({...base,method:'start_core',operation_id:generation})).toThrow('INVALID_REQUEST')
  })
  it.each(['start_core','check_controller'])('refuses %s when the required control protection is unavailable',async method=>{
    const f=fixture();f.dependencies.assertControlProtection.mockImplementation(()=>{throw new Error('private network unavailable')})
    await expect(f.call({method})).rejects.toThrow()
    expect(f.launchers.get(62001)!.start).not.toHaveBeenCalled()
    expect(f.launchers.get(62001)!.checkController).not.toHaveBeenCalled();expect(f.calls).toEqual([])
  })
  it('keeps exact stop and read-only diagnosis available when control protection fails',async()=>{
    const f=fixture();await f.call({method:'start_core'});f.dependencies.assertControlProtection.mockClear()
    f.dependencies.assertControlProtection.mockImplementation(()=>{throw new Error('private network unavailable')})
    await expect(f.call({method:'get_core'})).resolves.toMatchObject({phase:'running'})
    await expect(f.call({method:'stop_core',startup_id:startup})).resolves.toMatchObject({phase:'idle',work_settled:true})
    expect(f.dependencies.assertControlProtection).not.toHaveBeenCalled()
    expect(f.calls).toEqual(['start62001','stop62001','work'+f.instance(62001)])
  })
  it('rechecks control protection at the launcher final dispatch boundary after asynchronous preparation',async()=>{
    const f=fixture(),start=f.launchers.get(62001)!.start
    vi.mocked(start).mockImplementationOnce(async assertCurrent=>{
      await Promise.resolve()
      f.dependencies.assertControlProtection.mockImplementation(()=>{throw new Error('control network lost during preparation')})
      assertCurrent!();f.calls.push('late-dispatch');return {} as never
    })
    await expect(f.call({method:'start_core'})).rejects.toThrow()
    expect(f.calls).toEqual([]);expect(f.records[0].phase).toBe('idle')
  })
  it('requires the internal control protection verifier at construction',()=>{
    const f=fixture(),dependencies={...f.dependencies,assertControlProtection:undefined} as unknown as ConstructorParameters<typeof ExecutionStartupControl>[0]
    expect(()=>new ExecutionStartupControl(dependencies)).toThrow('NOT_READY')
  })
  it('stops the exact original Core before owned work, then proves no lease or commitment remains',async()=>{
    const f=fixture();await f.call({method:'start_core'});f.held();f.leased()
    expect(await f.call({method:'stop_core',startup_id:startup})).toMatchObject({phase:'idle',work_settled:true})
    expect(f.calls).toEqual(['start62001','stop62001','work'+f.instance(62001)])
  })
  it('refuses a replacement startup id and never stops its Core or work',async()=>{
    const f=fixture();await f.call({method:'start_core'})
    await expect(f.call({method:'stop_core',startup_id:generation})).rejects.toThrow('STALE_INSTANCE')
    expect(f.calls).toEqual(['start62001'])
  })
  it('keeps an unknown work return unavailable for a replacement start',async()=>{
    const f=fixture();await f.call({method:'start_core'});f.held()
    f.coordinator.stopInstance.mockRejectedValueOnce(new Error('original work unknown'))
    await expect(f.call({method:'stop_core',startup_id:startup})).rejects.toThrow()
    await expect(f.call({method:'start_core'})).rejects.toThrow('NOT_READY')
    expect(f.calls).toEqual(['start62001','stop62001'])
  })
  it('reconciles idle original work without dispatching another Core stop',async()=>{
    const f=fixture();f.held()
    await f.call({method:'stop_core',startup_id:startup})
    expect(f.calls).toEqual(['work'+f.instance(62001)])
  })
  it('retains instance exclusion across actual work cleanup and lets the brother start',async()=>{
    const f=fixture();await f.call({method:'start_core'})
    let finish!:()=>void
    f.coordinator.stopInstance.mockImplementationOnce(()=>new Promise(resolve=>{finish=resolve}))
    const stop=f.call({method:'stop_core',startup_id:startup})
    await vi.waitFor(()=>expect(f.coordinator.stopInstance).toHaveBeenCalledOnce())
    await expect(f.call({method:'start_core'})).rejects.toThrow('OUTCOME_UNKNOWN')
    f.peer.owner='0';await f.call({uid:62002,method:'start_core'});f.peer.owner='62001'
    finish();await stop
    expect(f.calls).toContain('start62002')
  })
  it('rejects stale caller/registry facts after an asynchronous start without replay',async()=>{
    const f=fixture(),start=f.launchers.get(62001)!.start
    vi.mocked(start).mockImplementationOnce(async()=>{f.accounts[0].data_dir='/srv/replacement';return {} as never})
    await expect(f.call({method:'start_core'})).rejects.toThrow('STALE_INSTANCE')
    expect(start).toHaveBeenCalledOnce()
  })
  it('checks controller identity separately, and grants root no employee controller proof',async()=>{
    const f=fixture()
    expect(await f.call({method:'check_controller'})).toMatchObject({verified:true,instance_id:f.instance(62001)})
    f.peer.owner='0'
    await expect(f.call({method:'check_controller'})).rejects.toThrow('UNAUTHORIZED')
    expect(f.launchers.get(62001)!.start).not.toHaveBeenCalled()
  })
  it.each([{uid:0},{uid:'62001'},{uid:4294967295},{id:0},{generation:'old'},{method:'create_domain'},
    {method:'start_core',command:'id'},{method:'stop_core'},{method:'stop_core',startup_id:'old'},{path:'/tmp'}])('rejects malformed or expanded startup frames %j',change=>{
    expect(()=>parseExecutionStartupRequest({...base,...change})).toThrow('INVALID_REQUEST')
  })
})
