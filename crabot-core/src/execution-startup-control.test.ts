import { createHash } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ExecutionStartupControl, hasUnsettledExecutionWork } from './execution-startup-control.js'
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
  const coordinator={hasWork:()=>pending,stopInstance:vi.fn(async(id:string)=>{calls.push('work'+id);held=false;leased=false}),notifyCapacityChanged:vi.fn(()=>{calls.push('capacity')})}
  const dependencies={native,accounts:()=>accounts,launchers,
    ledger:{persistenceBlocked:false,snapshot:()=>({version:3 as const,baselines:[],pool_baselines:[],leases:[],commitments:held?[{owner:{instance_id:instance(62001)}} as never]:[]})},
    domains:{persistenceBlocked:false,snapshot:()=>({version:1 as const,domains:[]})},
    slots:{persistenceBlocked:false,snapshot:()=>({version:1 as const,slots:leased?[{instance_id:instance(62001),lease:{}} as never]:[]})},
    coordinator,assertOwner:vi.fn(()=>{}),assertAvailable:vi.fn(()=>{}),assertControlProtection:vi.fn(()=>{}),
    prepareInstance:vi.fn(async(uid:number,current:()=>void)=>{current();return {uid,instance_id:instance(uid),prepared:true as const}}),
    recoverInstance:vi.fn(async(uid:number,current:()=>void)=>{current();return {uid,instance_id:instance(uid),settled:true as const,prepared:true}})}
  const control=new ExecutionStartupControl(dependencies)
  const context=()=>({...control.authorize(peer),isCurrent:()=>open})
  const call=(value:object)=>control.call(context(),parseExecutionStartupRequest({...base,...value}))
  return {control,dependencies,peer,records,accounts,launchers,coordinator,calls,instance,call,
    isCurrent:()=>open,expire:()=>{open=false},held:()=>{held=true},leased:()=>{leased=true},pending:()=>{pending=true}}
}

function pooledStartup() {
  const f = fixture(), originals = new Map(f.launchers), held = new Map<number, object>()
  f.launchers.clear()
  const snapshot = f.dependencies.ledger.snapshot
  f.dependencies.ledger.snapshot = () => ({ ...snapshot(), leases: [...held.values()] as never[] })
  const pool = {
    acquire: vi.fn((uid: number, current: () => void) => {
      current();f.calls.push('acquire' + uid)
      const core = originals.get(uid)!
      held.set(uid, { kind: 'control', instance_id: f.instance(uid), uid, state: 'committed' })
      f.launchers.set(uid, core);return core
    }),
    settleStopped: vi.fn(async (uid: number, current: () => void) => {
      current();expect(originals.get(uid)!.snapshot().phase).toBe('idle')
      expect(f.coordinator.stopInstance).toHaveBeenCalledWith(f.instance(uid), expect.any(Function))
      f.calls.push('park' + uid);held.delete(uid);f.launchers.delete(uid)
    }),
  }
  const control = new ExecutionStartupControl({ ...f.dependencies, controlPool: pool })
  const call = (value: object) => control.call({ ...control.authorize(f.peer), isCurrent: f.isCurrent }, parseExecutionStartupRequest({ ...base, ...value }))
  return { ...f, control, call, pool, reservations: held, originals }
}

describe('Root startup composition with on-demand control ownership (pool/native seams)', () => {
  it.each([true,false])('qualifies retired history before assigning a new control identity: ready=%s',async ready=>{
    const f=pooledStartup(),retireMetadata=vi.fn(async(uid:number,current:()=>void)=>{
      current();f.calls.push('metadata'+uid)
      if(!ready&&uid===62001)throw new Error('original metadata remains')
    })
    const control=new ExecutionStartupControl({...f.dependencies,controlPool:f.pool,retireMetadata})
    vi.spyOn(console,'warn').mockImplementation(()=>{})
    const call=(uid:number)=>control.call({...control.authorize(f.peer),isCurrent:f.isCurrent},parseExecutionStartupRequest({...base,method:'start_core',uid}))
    if(ready) {
      await expect(call(62001)).resolves.toMatchObject({phase:'running'})
      expect(f.calls).toEqual(['metadata62001','acquire62001','start62001'])
    }else {
      await expect(call(62001)).rejects.toThrow('NOT_READY')
      expect(f.pool.acquire).not.toHaveBeenCalled();expect(f.records[0].phase).toBe('idle')
      f.peer.owner='0';await expect(call(62002)).resolves.toMatchObject({uid:62002,phase:'running'})
      expect(f.reservations.has(62001)).toBe(false);expect(f.reservations.has(62002)).toBe(true)
    }
  })

  it.each(['success','metadata-failure','core-failure','work-failure'] as const)('keeps original stop semantics across metadata retirement: %s',async problem=>{
    const f=fixture(),retireMetadata=vi.fn(async(_uid:number,current:()=>void)=>{
      current();expect(f.records[0].phase).toBe('idle')
      expect(f.coordinator.stopInstance).toHaveBeenCalledWith(f.instance(62001),expect.any(Function))
      if(problem==='metadata-failure')throw new Error('record cleanup only')
    })
    const control=new ExecutionStartupControl({...f.dependencies,retireMetadata})
    f.records[0].phase='running';f.records[0].launch={startup_id:startup} as never
    if(problem==='core-failure')vi.mocked(f.launchers.get(62001)!.stop).mockRejectedValueOnce(new Error('original exit unknown'))
    if(problem==='work-failure')f.coordinator.stopInstance.mockRejectedValueOnce(new Error('original C remains'))
    vi.spyOn(console,'warn').mockImplementation(()=>{})
    const stopped=control.call({...control.authorize(f.peer),isCurrent:f.isCurrent},parseExecutionStartupRequest({...base,method:'stop_core',startup_id:startup}))
    if(problem==='core-failure'||problem==='work-failure') {
      await expect(stopped).rejects.toThrow('OUTCOME_UNKNOWN');expect(retireMetadata).not.toHaveBeenCalled()
    }else {
      await expect(stopped).resolves.toMatchObject({phase:'idle',work_settled:true})
      expect(retireMetadata).toHaveBeenCalledOnce();expect(f.records[0].phase).toBe('idle')
    }
  })

  it('reports unallocated registration without reserve and cannot prove a controller without a launcher', async () => {
    const f = pooledStartup()
    await expect(f.call({ method: 'get_core' })).resolves.toMatchObject({ uid: 62001, phase: 'idle', startup_id: null, controller: null, work_settled: true })
    await expect(f.call({ method: 'check_controller' })).rejects.toThrow('UNAUTHORIZED')
    expect(f.pool.acquire).not.toHaveBeenCalled();expect(f.reservations.size).toBe(0)
  })

  it('acquires after the normal gate and preserves real root batch startup of independent accounts', async () => {
    const f = pooledStartup();f.peer.owner = '0'
    f.dependencies.assertAvailable.mockImplementation(() => { f.calls.push('available') })
    await expect(f.call({ method: 'start_core' })).resolves.toMatchObject({ uid: 62001, phase: 'running' })
    await expect(f.call({ method: 'start_core', uid: 62002 })).resolves.toMatchObject({ uid: 62002, phase: 'running' })
    expect(f.calls).toEqual(['available', 'acquire62001', 'start62001', 'available', 'acquire62002', 'start62002'])
    expect(f.reservations.size).toBe(2)
  })

  it.each(['maintenance', 'network', 'account', 'context', 'work'])('does not reserve through a failed %s gate', async fault => {
    const f = pooledStartup()
    if (fault === 'maintenance') f.dependencies.assertAvailable.mockImplementation(() => { throw new Error('maintenance') })
    if (fault === 'network') f.dependencies.assertControlProtection.mockImplementation(() => { throw new Error('original network lost') })
    if (fault === 'account') f.dependencies.assertAvailable.mockImplementation(() => { f.accounts[0].data_dir = '/replacement' })
    if (fault === 'context') f.dependencies.assertAvailable.mockImplementation(() => { f.expire() })
    if (fault === 'work') f.held()
    await expect(f.call({ method: 'start_core' })).rejects.toThrow()
    expect(f.pool.acquire).not.toHaveBeenCalled();expect(f.reservations.size).toBe(0)
  })

  it('does not synthesize an idle Core when its original pool lease is held but its owner is unavailable', async () => {
    const f = pooledStartup();f.reservations.set(62001, { kind: 'control', instance_id: f.instance(62001), uid: 62001, state: 'unknown' })
    await expect(f.call({ method: 'get_core' })).rejects.toThrow('NOT_READY')
    await expect(f.call({ method: 'start_core' })).rejects.toThrow('NOT_READY')
    expect(f.pool.acquire).not.toHaveBeenCalled()
  })

  it('stops Core, settles its work, then parks and releases before returning an unallocated idle state', async () => {
    const f = pooledStartup();await f.call({ method: 'start_core' });f.calls.length = 0
    await expect(f.call({ method: 'stop_core', startup_id: startup })).resolves.toMatchObject({ phase: 'idle', startup_id: null, work_settled: true })
    expect(f.calls).toEqual(['stop62001', 'work' + f.instance(62001), 'park62001', 'capacity'])
    expect(f.reservations.size).toBe(0);expect(f.launchers.has(62001)).toBe(false)
  })

  it('does not claim settlement after failed park and still permits an independent sibling to start', async () => {
    const f = pooledStartup();await f.call({ method: 'start_core' })
    f.pool.settleStopped.mockRejectedValueOnce(new Error('original park unknown'))
    await expect(f.call({ method: 'stop_core', startup_id: startup })).rejects.toThrow('OUTCOME_UNKNOWN')
    expect(f.coordinator.notifyCapacityChanged).not.toHaveBeenCalled()
    expect(f.reservations.has(62001)).toBe(true);f.peer.owner = '0'
    await expect(f.call({ method: 'start_core', uid: 62002 })).resolves.toMatchObject({ uid: 62002, phase: 'running' })
    expect(f.reservations.size).toBe(2)
  })

  it('notifies confirmed capacity return even when the original client disappears before receiving the result', async () => {
    const f = pooledStartup();await f.call({ method: 'start_core' })
    const settle = f.pool.settleStopped.getMockImplementation()!
    f.pool.settleStopped.mockImplementationOnce(async (...args) => { await settle(...args);f.expire() })
    await expect(f.call({ method: 'stop_core', startup_id: startup })).rejects.toThrow()
    expect(f.reservations.size).toBe(0)
    expect(f.coordinator.notifyCapacityChanged).toHaveBeenCalledOnce()
  })

  it('drains a still-held idle control during shutdown, without assigning any never-started account', async () => {
    const f = pooledStartup();f.pool.acquire(62001, () => {});f.calls.length = 0
    f.control.suspendStarts()
    await expect(f.control.drainForShutdown(performance.now() + 1000, 2)).resolves.toEqual({ stopped: 1, unsettled: 0 })
    expect(f.calls).toEqual(['work' + f.instance(62001), 'park62001', 'capacity'])
    expect(f.pool.acquire).toHaveBeenCalledOnce();expect(f.reservations.size).toBe(0)
  })
})

describe('restricted root-owned startup surface',()=>{
  it('permits only real root recovery of a registered instance before its launcher is published',async()=>{
    const f=fixture();f.launchers.delete(62001)
    await expect(f.call({method:'recover_instance'})).rejects.toThrow('UNAUTHORIZED')
    expect(f.dependencies.recoverInstance).not.toHaveBeenCalled()
    f.peer.owner='0'
    await expect(f.call({method:'recover_instance'})).resolves.toEqual({uid:62001,instance_id:f.instance(62001),settled:true,prepared:true})
    expect(f.dependencies.assertAvailable).toHaveBeenCalledWith(expect.objectContaining({owner:'0'}),62001,'recover_instance')
    expect(f.dependencies.prepareInstance).not.toHaveBeenCalled();expect(f.calls).toEqual([])
  })
  it('reports confirmed settlement with pending facilities without starting or stopping a Core',async()=>{
    const f=fixture();f.peer.owner='0'
    f.dependencies.recoverInstance.mockResolvedValueOnce({uid:62001,instance_id:f.instance(62001),settled:true,prepared:false})
    await expect(f.call({method:'recover_instance'})).resolves.toMatchObject({settled:true,prepared:false})
    expect(f.calls).toEqual([]);expect(f.dependencies.prepareInstance).not.toHaveBeenCalled()
  })
  it.each(['maintenance','shutdown','connection','account','network'] as const)('retains the original authority at recovery boundary: %s',async fault=>{
    const f=fixture();f.peer.owner='0'
    if(fault==='maintenance')f.dependencies.assertAvailable.mockImplementation(()=>{throw new Error('maintenance busy')})
    else f.dependencies.recoverInstance.mockImplementationOnce(async(uid,current)=>{
      if(fault==='shutdown')f.control.suspendStarts()
      if(fault==='connection')f.expire()
      if(fault==='account')f.accounts[0].data_dir='/replacement'
      if(fault==='network')f.dependencies.assertControlProtection.mockImplementation(()=>{throw new Error('network lost')})
      current();f.calls.push('recovery-effect');return {uid,instance_id:f.instance(uid),settled:true,prepared:true}
    })
    await expect(f.call({method:'recover_instance'})).rejects.toThrow()
    expect(f.calls).toEqual([])
    if(fault==='maintenance')expect(f.dependencies.recoverInstance).not.toHaveBeenCalled()
    else expect(f.dependencies.recoverInstance).toHaveBeenCalledOnce()
  })
  it('shares the UID mutation lock with recovery while another instance can start',async()=>{
    const f=fixture();f.peer.owner='0';let finish!:()=>void
    f.dependencies.recoverInstance.mockImplementationOnce(async(uid,current)=>{
      await new Promise<void>(resolve=>{finish=resolve});current();return {uid,instance_id:f.instance(uid),settled:true,prepared:true}
    })
    const recovery=f.call({method:'recover_instance'});await Promise.resolve()
    for(const request of [{method:'recover_instance'},{method:'prepare_instance'},{method:'start_core'},{method:'stop_core',startup_id:startup}]){
      await expect(f.call(request)).rejects.toThrow('OUTCOME_UNKNOWN')
    }
    await expect(f.call({method:'start_core',uid:62002})).resolves.toMatchObject({uid:62002,phase:'running'})
    finish();await recovery
    expect(f.dependencies.recoverInstance).toHaveBeenCalledOnce();expect(f.calls).toEqual(['start62002'])
  })
  it.each([{uid:62002},{settled:false},{prepared:'true'},{extra:'private'}])('rejects an invalid recovery result %j without redoing it',async change=>{
    const f=fixture();f.peer.owner='0'
    f.dependencies.recoverInstance.mockResolvedValueOnce({uid:62001,instance_id:f.instance(62001),settled:true,prepared:true,...change} as never)
    await expect(f.call({method:'recover_instance'})).rejects.toThrow('OUTCOME_UNKNOWN')
    expect(f.dependencies.recoverInstance).toHaveBeenCalledOnce();expect(f.calls).toEqual([])
    await expect(f.call({method:'prepare_instance'})).resolves.toMatchObject({prepared:true})
  })
  it('refuses recovery without its fixed Root handler and rejects client-selected cleanup inputs',async()=>{
    const f=fixture();f.peer.owner='0'
    const control=new ExecutionStartupControl({...f.dependencies,recoverInstance:undefined})
    await expect(control.call({...control.authorize(f.peer),isCurrent:()=>true},parseExecutionStartupRequest({...base,method:'recover_instance'}))).rejects.toThrow('NOT_READY')
    for(const change of [{path:'/root'},{pid:1},{container_id:'a'.repeat(64)},{operation_id:generation},{permit:'maintenance'}]){
      expect(()=>parseExecutionStartupRequest({...base,method:'recover_instance',...change})).toThrow('INVALID_REQUEST')
    }
    expect(f.dependencies.recoverInstance).not.toHaveBeenCalled();expect(f.calls).toEqual([])
  })
  it('suspends new starts and drains the exact managed birth before work reclamation',async()=>{
    const f=fixture();f.held();f.leased()
    f.records[0].phase='running';f.records[0].launch={startup_id:startup} as never
    await expect(f.control.drainForShutdown(performance.now()+2000,2)).rejects.toThrow('NOT_READY')
    f.control.suspendStarts()
    await expect(f.call({method:'start_core'})).rejects.toThrow('NOT_READY')
    f.peer.owner='0'
    await expect(f.call({method:'prepare_instance'})).rejects.toThrow('NOT_READY')
    expect(f.dependencies.prepareInstance).not.toHaveBeenCalled()
    await expect(f.control.drainForShutdown(performance.now()+2000,2)).resolves.toEqual({stopped:1,unsettled:0})
    expect(f.launchers.get(62001)?.stop).toHaveBeenCalledWith(startup,true)
    expect(f.calls).toEqual(['stop62001','work'+f.instance(62001)])
    expect(f.records[1].phase).toBe('idle')
  })
  it('retains the original work when the managed stop result is unknown',async()=>{
    const f=fixture();f.held();f.leased()
    f.records[0].phase='running';f.records[0].launch={startup_id:startup} as never
    vi.mocked(f.launchers.get(62001)!.stop).mockRejectedValueOnce(new Error('original stop not confirmed'))
    f.control.suspendStarts()
    await expect(f.control.drainForShutdown(performance.now()+2000,1)).resolves.toEqual({stopped:0,unsettled:1})
    expect(f.coordinator.stopInstance).not.toHaveBeenCalled()
    expect(f.dependencies.ledger.snapshot().commitments).toHaveLength(1)
    expect(f.dependencies.slots.snapshot().slots).toHaveLength(1)
  })
  it('lets only a real root peer prepare a registered instance before its launcher exists',async()=>{
    const f=fixture();f.launchers.delete(62001)
    await expect(f.call({method:'prepare_instance'})).rejects.toThrow('UNAUTHORIZED')
    expect(f.dependencies.prepareInstance).not.toHaveBeenCalled()
    f.peer.owner='0'
    await expect(f.call({method:'prepare_instance'})).resolves.toEqual({uid:62001,instance_id:f.instance(62001),prepared:true})
    expect(f.dependencies.assertAvailable).toHaveBeenCalledWith(expect.objectContaining({owner:'0'}),62001,'prepare_instance')
    expect(f.calls).toEqual([])
  })
  it.each(['account','connection','network'] as const)('rejects stale %s at the prepare dispatch boundary',async fault=>{
    const f=fixture();f.peer.owner='0'
    f.dependencies.prepareInstance.mockImplementationOnce(async(uid,current)=>{
      if(fault==='account')f.accounts[0].data_dir='/srv/replacement'
      if(fault==='connection')f.expire()
      if(fault==='network')f.dependencies.assertControlProtection.mockImplementation(()=>{throw new Error('network lost')})
      current();f.calls.push('prepare-side-effect');return {uid,instance_id:f.instance(uid),prepared:true}
    })
    await expect(f.call({method:'prepare_instance'})).rejects.toThrow()
    expect(f.calls).toEqual([])
  })
  it('shares one-UID mutation exclusion across preparation and start while B remains independent',async()=>{
    const f=fixture();f.peer.owner='0';let finish!:()=>void
    f.dependencies.prepareInstance.mockImplementationOnce(async(uid,current)=>{
      await new Promise<void>(resolve=>{finish=resolve});current();return {uid,instance_id:f.instance(uid),prepared:true}
    })
    const preparing=f.call({method:'prepare_instance'});await Promise.resolve()
    await expect(f.call({method:'prepare_instance'})).rejects.toThrow('OUTCOME_UNKNOWN')
    await expect(f.call({method:'start_core'})).rejects.toThrow('OUTCOME_UNKNOWN')
    await expect(f.call({method:'start_core',uid:62002})).resolves.toMatchObject({phase:'running',uid:62002})
    finish();await preparing
    expect(f.dependencies.prepareInstance).toHaveBeenCalledOnce();expect(f.calls).toEqual(['start62002'])
  })
  it('preserves capacity refusal and treats an invalid preparation receipt as unknown',async()=>{
    const f=fixture();f.peer.owner='0'
    const {ExecutionControlError}=await import('./execution-control-protocol.js')
    f.dependencies.prepareInstance.mockRejectedValueOnce(new ExecutionControlError('CAPACITY_WAIT'))
    await expect(f.call({method:'prepare_instance'})).rejects.toThrow('CAPACITY_WAIT')
    f.dependencies.prepareInstance.mockResolvedValueOnce({uid:62002,instance_id:f.instance(62002),prepared:true})
    await expect(f.call({method:'prepare_instance'})).rejects.toThrow('OUTCOME_UNKNOWN')
    expect(f.calls).toEqual([])
  })
  it('refuses preparation without its fixed internal handler and rejects caller-selected paths or budgets',async()=>{
    const f=fixture();f.peer.owner='0'
    const control=new ExecutionStartupControl({...f.dependencies,prepareInstance:undefined})
    const context={...control.authorize(f.peer),isCurrent:()=>true}
    await expect(control.call(context,parseExecutionStartupRequest({...base,method:'prepare_instance'}))).rejects.toThrow('NOT_READY')
    for(const change of [{path:'/root'},{memory_bytes:1},{uid:0},{method:'prepare_instance',sql:'SELECT 1'}]){
      expect(()=>parseExecutionStartupRequest({...base,method:'prepare_instance',...change})).toThrow('INVALID_REQUEST')
    }
    expect(f.dependencies.prepareInstance).not.toHaveBeenCalled();expect(f.calls).toEqual([])
  })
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
  it.each(['held','leased'] as const)('starts only personal management over %s work without returning any resources', async kind => {
    const f = fixture(), guard = { assertOwner: vi.fn(), release: vi.fn() }
    f[kind]()
    const retireMetadata = vi.fn(async () => {})
    const control = new ExecutionStartupControl({ ...f.dependencies, deployment_mode: 'user', acquireStartGuard: () => guard, retireMetadata })
    const call = (method: string) => control.call({ ...control.authorize(f.peer), isCurrent: f.isCurrent },
      parseExecutionStartupRequest({ ...base, method }))
    await expect(call('get_core')).resolves.toMatchObject({ phase: 'idle', work_settled: false })
    await expect(call('start_core')).resolves.toMatchObject({ phase: 'running', startup_id: startup, work_settled: false })
    await expect(call('get_core')).resolves.toMatchObject({ phase: 'running', work_settled: false })
    expect(f.calls).toEqual(['start62001'])
    expect(guard.assertOwner).toHaveBeenCalled()
    expect(guard.release).toHaveBeenCalledOnce()
    expect(f.coordinator.stopInstance).not.toHaveBeenCalled()
    expect(retireMetadata).not.toHaveBeenCalled()
  })
  it('keeps personal management available during a local retirement failure and preserves the verified stop', async () => {
    const f = fixture(), guard = { assertOwner: vi.fn(), release: vi.fn() }
    const retireMetadata = vi.fn(async () => { throw new Error('original domain plan unavailable') })
    const control = new ExecutionStartupControl({ ...f.dependencies, deployment_mode: 'user', acquireStartGuard: () => guard, retireMetadata })
    const call = (request: object) => control.call({ ...control.authorize(f.peer), isCurrent: f.isCurrent },
      parseExecutionStartupRequest({ ...base, ...request }))
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {})
    await expect(call({ method: 'start_core' })).resolves.toMatchObject({ phase: 'running', work_settled: true })
    expect(f.dependencies.assertAvailable).toHaveBeenCalledTimes(2)
    await expect(call({ method: 'stop_core', startup_id: startup })).resolves.toMatchObject({ phase: 'idle', work_settled: true })
    expect(f.calls).toEqual(['start62001', 'stop62001', 'work' + f.instance(62001)])
    expect(retireMetadata).toHaveBeenCalledTimes(2)
    expect(warning).toHaveBeenCalledTimes(2)
    expect(guard.release).toHaveBeenCalledOnce()
  })
  it.each(['installation', 'storage', 'network', 'peer', 'work', 'no-guard'] as const)(
    'refuses personal management when %s is unverified after retirement fails', async fault => {
      const f = fixture(), guard = { assertOwner: vi.fn(), release: vi.fn() }
      const unavailable = () => { throw new Error('original start authority unavailable') }
      const retireMetadata = vi.fn(async () => {
        if (fault === 'installation') f.dependencies.assertAvailable.mockImplementation(unavailable)
        if (fault === 'storage') f.dependencies.ledger.persistenceBlocked = true
        if (fault === 'network') f.dependencies.assertControlProtection.mockImplementation(unavailable)
        if (fault === 'peer') f.expire()
        if (fault === 'work') f.pending()
        throw new Error('original domain plan unavailable')
      })
      vi.spyOn(console, 'warn').mockImplementation(() => {})
      const control = new ExecutionStartupControl({ ...f.dependencies, deployment_mode: 'user',
        acquireStartGuard: fault === 'no-guard' ? undefined : () => guard, retireMetadata })
      const result = control.call({ ...control.authorize(f.peer), isCurrent: f.isCurrent },
        parseExecutionStartupRequest({ ...base, method: 'start_core' }))
      await expect(result).rejects.toThrow(fault === 'peer' ? 'STALE_INSTANCE' : 'NOT_READY')
      expect(retireMetadata).toHaveBeenCalledOnce()
      expect(f.calls).toEqual([])
    })
  it.each(['no-guard','pending','occupied','blocked','system'])('does not start management with %s', async problem => {
    const f = fixture(), guard = { assertOwner: vi.fn(), release: vi.fn() }
    f.held()
    if (problem === 'pending') f.pending()
    if (problem === 'occupied') f.records[0].phase = 'stopping'
    if (problem === 'blocked') f.dependencies.ledger.persistenceBlocked = true
    const control = new ExecutionStartupControl({ ...f.dependencies, deployment_mode: problem === 'system' ? 'system' : 'user',
      acquireStartGuard: problem === 'no-guard' ? undefined : () => guard })
    await expect(control.call({ ...control.authorize(f.peer), isCurrent: f.isCurrent },
      parseExecutionStartupRequest({ ...base, method: 'start_core' }))).rejects.toThrow('NOT_READY')
    expect(f.calls).toEqual([])
  })
  it.each(['domain','commitment','lease'] as const)('keeps old %s ownership separate from live work and siblings', kind => {
    const f = fixture(), owner = { instance_id: f.instance(62001), runtime_id: 'old' }
    const record = { owner, state: 'unknown' }
    if (kind === 'domain') f.dependencies.domains.snapshot = () => ({ version: 1, domains: [record as never] })
    if (kind === 'commitment') f.dependencies.ledger.snapshot = () =>
      ({ version: 3, baselines: [], pool_baselines: [], leases: [], commitments: [record as never] })
    if (kind === 'lease') f.dependencies.slots.snapshot = () =>
      ({ version: 1, slots: [{ instance_id: owner.instance_id, lease: record } as never] })
    expect(hasUnsettledExecutionWork(f.dependencies, owner.instance_id, 'new')).toBe(true)
    expect(hasUnsettledExecutionWork(f.dependencies, owner.instance_id, 'old')).toBe(false)
    expect(hasUnsettledExecutionWork(f.dependencies, f.instance(62002), 'new')).toBe(false)
    expect(hasUnsettledExecutionWork(f.dependencies, owner.instance_id)).toBe(true)
    if (kind === 'domain') {
      record.state = 'stopped'
      expect(hasUnsettledExecutionWork(f.dependencies, owner.instance_id, 'new')).toBe(false)
    }
    if (kind === 'commitment') f.dependencies.ledger.snapshot = () =>
      ({ version: 3, baselines: [], pool_baselines: [], leases: [], commitments: [] })
    if (kind === 'lease') f.dependencies.slots.snapshot = () => ({ version: 1, slots: [] })
    expect(hasUnsettledExecutionWork(f.dependencies, owner.instance_id, 'new')).toBe(false)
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
it('holds the personal preparation writer from before startup checks through verified birth, including failures', async () => {
  const f = fixture()
  let held = false
  const guard = {
    assertOwner: vi.fn(() => { if (!held) throw new Error('preparation writer lost') }),
    release: vi.fn(() => { held = false }),
  }
  const acquireStartGuard = vi.fn(() => {
    if (held) throw new Error('administrator is preparing')
    held = true
    return guard
  })
  const control = new ExecutionStartupControl({ ...f.dependencies, acquireStartGuard })
  const call = (method: 'get_core' | 'start_core') => control.call({ ...control.authorize(f.peer), isCurrent: f.isCurrent },
    parseExecutionStartupRequest({ ...base, method }))
  held = true
  await expect(call('get_core')).resolves.toMatchObject({ phase: 'idle' })
  await expect(call('start_core')).rejects.toThrow('NOT_READY')
  expect(f.launchers.get(62001)!.start).not.toHaveBeenCalled()
  expect(guard.release).not.toHaveBeenCalled()
  held = false
  f.dependencies.assertAvailable.mockImplementation(() => { expect(held).toBe(true) })
  vi.mocked(f.launchers.get(62001)!.start).mockImplementationOnce(async current => {
    expect(held).toBe(true)
    held = false
    current!()
    throw new Error('continued after failed writer verification')
  })
  await expect(call('start_core')).rejects.toThrow('OUTCOME_UNKNOWN')
  expect(guard.release).toHaveBeenCalledTimes(1)
  await expect(call('start_core')).resolves.toMatchObject({ phase: 'running' })
  expect(held).toBe(false)
  expect(guard.release).toHaveBeenCalledTimes(2)
})
