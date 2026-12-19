/** Disposable VM qualification of the actual fixed-slot Linux factory. No engine or business input. */
const fs=require('node:fs'),path=require('node:path'),cp=require('node:child_process'),crypto=require('node:crypto'),assert=require('node:assert/strict')
const ROOT='/var/lib/crabot-qualification',TARGET=path.dirname(__filename),PREFIX='cqfactory20261126k',MIB=1048576
const {DurableExecutionResourceLedger}=require('./core/durable-execution-resource-ledger.js')
const {DurableExecutionDomainRegistry}=require('./core/durable-execution-domain-registry.js')
const {LinuxExecutionSlots}=require('./core/execution-linux-slots.js')
const {LinuxExecutionResourceSupervisor}=require('./core/execution-linux-resource-supervisor.js')
const {LinuxExecutionResources}=require('./core/execution-linux-resources.js')
const {ExecutionOpenSandboxBackend}=require('./core/execution-opensandbox-backend.js')
const environment={PATH:'/usr/bin:/bin:/usr/sbin:/sbin',LANG:'C'}
const read=file=>fs.readFileSync(file,'utf8').trim()
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms))
const command=(file,args,timeout=5000)=>cp.execFileSync(file,args,{env:environment,timeout,maxBuffer:16384,encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim()
const report={scope:'actual_fixed_slot_factory_preparation_and_durable_return_only',checks:[],cycles:[],engine_started:false,full_backend_qualified:false,full_service_qualified:false}
const slices=[],services=[],created=[]
let ledger,domains,slots,resources,backend
function facts(unit) {
  return Object.fromEntries(command('/usr/bin/systemctl',['show',unit,'--property=Id','--property=LoadState','--property=Transient',
    '--property=FragmentPath','--property=ControlGroup','--property=InvocationID','--property=Job','--property=ActiveState','--property=SubState',
    '--property=ExecMainCode','--property=ExecMainStatus','--property=ExecMainPID','--property=Result','--property=Description','--property=MemoryMax','--property=TasksMax']).split('\n').map(line=>{const i=line.indexOf('=');return [line.slice(0,i),line.slice(i+1)]}))
}
function sample(role) {
  const dir='/sys/fs/cgroup'+role.cgroup_path
  const flat=file=>Object.fromEntries(read(dir+'/'+file).split('\n').map(line=>line.split(' ')))
  return {memory:Number(read(dir+'/memory.current')),max:read(dir+'/memory.max'),pids:read(dir+'/pids.max'),events:flat('cgroup.events'),stat:flat('cgroup.stat')}
}
function createSlice(unit,memory,pids,nano) {
  const props=[['MemoryAccounting','b','true'],['CPUAccounting','b','true'],['TasksAccounting','b','true'],['MemoryMax','t',String(memory)],
    ['MemorySwapMax','t','0'],['TasksMax','t',String(pids)],['CPUWeight','t','100'],['CPUQuotaPerSecUSec','t',String(nano/1000)],
    ['CPUQuotaPeriodUSec','t','100000'],['StopWhenUnneeded','b','false'],['CollectMode','s','inactive-or-failed']]
  command('/usr/bin/busctl',['--system','call','org.freedesktop.systemd1','/org/freedesktop/systemd1','org.freedesktop.systemd1.Manager',
    'StartTransientUnit','ssa(sv)a(sa(sv))',unit,'fail',String(props.length),...props.flat(),'0'])
  command('/usr/bin/systemctl',['start',unit])
  const actual=facts(unit)
  assert.equal(actual.Transient,'yes');assert.equal(actual.FragmentPath,'/run/systemd/transient/'+unit);assert.ok(/^[a-f0-9]{32}$/.test(actual.InvocationID))
  const role={parent:unit,cgroup_path:actual.ControlGroup,memory_bytes:memory,nano_cpus:nano,pids}
  assert.equal(sample(role).max,String(memory));assert.equal(sample(role).pids,String(pids))
  slices.push({role,invocation:actual.InvocationID});return role
}
function identity(role) {
  return {boot_id:report.boot,cgroup_inode:fs.statSync('/sys/fs/cgroup'+role.cgroup_path,{bigint:true}).ino.toString(),invocation_id:facts(role.parent).InvocationID}
}
async function retired(unit,group) {
  const deadline=Date.now()+5000
  while(fs.existsSync('/sys/fs/cgroup'+group)||fs.existsSync('/run/systemd/transient/'+unit)||fs.existsSync('/run/systemd/transient/'+unit+'.d')) {
    assert.ok(Date.now()<deadline,'original unit metadata did not retire');await sleep(50)
  }
}
async function stopSlice(role) {
  assert.equal(sample(role).events.populated,'0')
  const original=slices.find(item=>item.role.parent===role.parent)
  assert.equal(facts(role.parent).InvocationID,original.invocation)
  command('/usr/bin/systemctl',['stop',role.parent]);await retired(role.parent,role.cgroup_path)
  slices.splice(slices.indexOf(original),1)
}
async function reusable(role) {
  const deadline=Date.now()+2000
  let nextSample=0
  for(;;) {
    const value=sample(role)
    if(value.events.populated==='0'&&value.stat.nr_descendants==='0'&&value.stat.nr_dying_descendants==='0')return value
    if(Date.now()>=nextSample){(report.retirement_samples??=[]).push({parent:role.parent,...value});nextSample=Date.now()+2000}
    if(Date.now()>=deadline)return false
    await sleep(50)
  }
}
async function startService(unit,parent,memory,pids,cpu,args,options={}) {
  const values=['--quiet','--no-block','--unit='+unit,'--slice='+parent.parent,'--property=MemoryMax='+memory,'--property=MemorySwapMax=0',
    '--property=TasksMax='+pids,'--property=CPUQuota='+cpu+'%','--property=NoNewPrivileges=yes','--property=Restart=no',
    '--property=TimeoutStopSec=2','--property=StandardOutput=append:'+TARGET+'/'+unit+'.out','--property=StandardError=append:'+TARGET+'/'+unit+'.err']
  if(options.oneshot)values.push('--property=Type=oneshot','--property=RemainAfterExit=yes','--property=TimeoutStartSec='+(options.timeout??15)+'s')
  else values.push('--property=Type=exec','--property=RuntimeMaxSec=120')
  if(options.cwd)values.push('--property=WorkingDirectory='+options.cwd)
  if(options.lock)values.push('--property=LimitMEMLOCK=16777216')
  if(options.helper)values.push('--property=CapabilityBoundingSet=','--property=UnsetEnvironment=NODE_OPTIONS NODE_PATH LD_PRELOAD LD_LIBRARY_PATH LD_AUDIT')
  command('/usr/bin/systemd-run',[...values,'--',...args])
  const deadline=Date.now()+5000
  for(;;) {
    const value=facts(unit)
    if(value.LoadState==='loaded'&&/^[a-f0-9]{32}$/.test(value.InvocationID)) {
      assert.equal(value.Transient,'yes');assert.equal(value.FragmentPath,'/run/systemd/transient/'+unit)
      assert.equal(value.ControlGroup,parent.cgroup_path+'/'+unit)
      const result={unit,group:value.ControlGroup,invocation:value.InvocationID};services.push(result);return result
    }
    assert.ok(Date.now()<deadline,'service generation unavailable');await sleep(20)
  }
}
async function exited(service,seconds=20) {
  const deadline=Date.now()+seconds*1000
  for(;;) {
    const value=facts(service.unit)
    assert.equal(value.LoadState,'loaded');assert.equal(value.InvocationID,service.invocation)
    if(value.Job===''&&['active','failed','inactive'].includes(value.ActiveState)&&value.SubState!=='running'
      &&(!fs.existsSync('/sys/fs/cgroup'+service.group)||read('/sys/fs/cgroup'+service.group+'/cgroup.events').split('\n').includes('populated 0'))) {
      assert.equal(value.ExecMainCode,'1');assert.equal(value.ExecMainStatus,'0');assert.equal(value.Result,'success');assert.ok(Number(value.ExecMainPID)>1)
      return value
    }
    assert.ok(Date.now()<deadline,'original helper has not exited');await sleep(50)
  }
}
async function stopService(service) {
  const actual=facts(service.unit);assert.equal(actual.LoadState,'loaded');assert.equal(actual.InvocationID,service.invocation)
  command('/usr/bin/systemctl',['stop',service.unit])
  if(actual.ActiveState==='failed')command('/usr/bin/systemctl',['reset-failed',service.unit])
  await retired(service.unit,service.group)
  services.splice(services.indexOf(service),1)
}
function processIdentity(service) {
  const value=facts(service.unit),pid=Number(value.ExecMainPID),status=read('/proc/'+pid+'/status')
  const stat=read('/proc/'+pid+'/stat'),start=stat.slice(stat.lastIndexOf(')')+2).split(' ')[19]
  return {pid,start,uid:status.split('\n').find(line=>line.startsWith('Uid:')).split(/\s+/).slice(1),group:read('/proc/'+pid+'/cgroup'),invocation:value.InvocationID}
}

async function main() {
  assert.equal(process.platform,'linux');assert.equal(process.getuid(),0)
  assert.equal(TARGET,ROOT+'/resource-factory-20261126k')
  assert.equal(read(ROOT+'/.guest-authorization'),'crabot-sandbox-qualification-phase1\n7b3bb9e4d16b48a98c6980471dfea91f')
  report.boot=read('/proc/sys/kernel/random/boot_id')
  assert.equal(read('/proc/self/cgroup'),'0::/'+PREFIX+'.slice/'+PREFIX+'-driver.service')
  assert.equal(read('/sys/fs/cgroup/'+PREFIX+'.slice/memory.max'),String(512*MIB))
  const helpers=createSlice(PREFIX+'-helpers.slice',128*MIB,64,500000000)
  const parents={a:createSlice(PREFIX+'-a.slice',100*MIB,32,500000000),b:createSlice(PREFIX+'-b.slice',128*MIB,32,500000000)}
  const configuration=[['a','a0000000-0000-4000-8000-000000000001','slot0'],['b','b0000000-0000-4000-8000-000000000001','slot0'],['b','b0000000-0000-4000-8000-000000000002','slot1']]
    .map(([instance_id,baseline_id,suffix])=>{const role=createSlice(parents[instance_id].parent.slice(0,-6)+'-'+suffix+'.slice',4*MIB,1,500000000);return {baseline_id,instance_id,parent:role,identity:identity(role)}})
  const baselines=configuration.map(slot=>({baseline_id:slot.baseline_id,instance_id:slot.instance_id,resources:{memory_bytes:4*MIB,pids:1}}))
  DurableExecutionResourceLedger.initialize(TARGET+'/state',baselines);DurableExecutionDomainRegistry.initialize(TARGET+'/state');LinuxExecutionSlots.initialize(TARGET+'/state',configuration)
  fs.mkdirSync(TARGET+'/state/plans',{mode:0o700})
  ledger=new DurableExecutionResourceLedger(TARGET+'/state',{memory_bytes:140*MIB,pids:35},new Map([['a',{memory_bytes:100*MIB,pids:17}],['b',{memory_bytes:128*MIB,pids:28}]]),32768,baselines)
  domains=new DurableExecutionDomainRegistry(TARGET+'/state',ledger,32768);slots=new LinuxExecutionSlots(TARGET+'/state',ledger,configuration,32768)
  const program=TARGET+'/core/execution-linux-resource-helper-main.js'
  const supervisorPolicy={parent:helpers,
    budget:{memory_bytes:96*MIB,nano_cpus:250000000,pids:16,timeout_ms:15000},max_in_flight:1,slots_max_bytes:32768,
    node_path:process.execPath,node_sha256:'41c1ec75816937af3893453a82b1535c566c65b682c67fbc59a0546b27c027bd',
    program_path:program,program_sha256:crypto.createHash('sha256').update(fs.readFileSync(program)).digest('hex')}
  const supervisor=new LinuxExecutionResourceSupervisor(TARGET+'/state',slots,supervisorPolicy)
  const runtime='/run/'+PREFIX;fs.mkdirSync(runtime,{mode:0o700})
  const workspaces=new Map()
  for(const [instance,uid]of [['a',62001],['b',62002]]){
    const volume=ROOT+'/resource-factory-storage-20261126k/workspaces/'+uid,work=volume+'/factory-20261126k'
    fs.mkdirSync(work,{mode:0o700});fs.chownSync(work,uid,uid)
    workspaces.set(instance,{uid,gid:uid,parent:parents[instance],workspaces:new Map([['default',{path:work,volume,max_bytes:256*MIB,max_inodes:65536}]])})
  }
  const profile=id=>({work:{memory_bytes:(id==='heavy'?64:24)*MIB,pids:8,nano_cpus:250000000},
    auxiliary:{memory_bytes:8*MIB,pids:4,nano_cpus:250000000},disk_bytes:32*MIB,runtime_bytes:4*MIB})
  const platform={createSandbox:async()=>{throw new Error('unexpected platform dispatch')},containers:async()=>{throw new Error('unexpected engine inventory')},close:()=>{}}
  const originalExpire=new Map()
  function wire(currentSupervisor){
    resources=new LinuxExecutionResources({runtime_directory:runtime,image:'sha256:'+'1'.repeat(64),arch:'arm64'},
      {account:id=>workspaces.get(id),profile:id=>['normal','heavy'].includes(id)?profile(id):undefined},platform,{inspectPeer:()=>null,inspectProcess:()=>null},slots,currentSupervisor)
    const originalPrepare=resources.prepare.bind(resources)
    resources.prepare=async(context,request)=>{
      const prepared=await originalPrepare(context,request),materialize=prepared.materialize
      return {...prepared,materialize:async(...args)=>{await materialize(...args);originalExpire.get(request.execution_id)()}}
    }
    backend=new ExecutionOpenSandboxBackend(TARGET+'/state/plans',platform,resources,()=>{})
  }
  function reopen(){
    backend.close()
    ledger=new DurableExecutionResourceLedger(TARGET+'/state',{memory_bytes:140*MIB,pids:35},new Map([['a',{memory_bytes:100*MIB,pids:17}],['b',{memory_bytes:128*MIB,pids:28}]]),32768,baselines)
    domains=new DurableExecutionDomainRegistry(TARGET+'/state',ledger,32768);slots=new LinuxExecutionSlots(TARGET+'/state',ledger,configuration,32768)
    wire(new LinuxExecutionResourceSupervisor(TARGET+'/state',slots,supervisorPolicy))
  }
  wire(supervisor)
  async function prepare(instance,name,kind='normal'){
    let current=true;originalExpire.set(name,()=>{current=false})
    const owner={instance_id:instance,runtime_id:'qualification'},context={uid:workspaces.get(instance).uid,owner,isCurrent:()=>current}
    const request={version:1,id:1,generation:'f0000000-0000-4000-8000-000000000001',method:'create_domain',execution_id:name,profile_id:kind,workspace_id:'default'}
    const prepared=await backend.prepare(context,request)
    try{
      const admitted=ledger.reserve(owner,name,prepared.resources);assert.equal(admitted.status,'reserved')
      const record=domains.register(admitted.commitment);ledger.commit(admitted.commitment)
      const item={record,plan:null};created.push(item)
      await assert.rejects(prepared.create(record,()=>{throw new Error('unexpected ID')},()=>assert(current)),{code:'STALE_INSTANCE'})
      item.plan=JSON.parse(read(TARGET+'/state/plans/domain-'+record.domain_id+'.json'))
      assert.equal(JSON.parse(read(TARGET+'/state/plans/creation-'+record.domain_id+'.json')).phase,'prepared')
      const slot=slots.lookup(record);assert.equal(path.dirname(path.dirname(item.plan.roles.work.cgroup_path)),slot.parent.cgroup_path)
      assert.equal(sample(slot.parent).max,String(slot.parent.memory_bytes+prepared.resources.memory_bytes))
      return item
    }finally{prepared.releasePreparation();originalExpire.delete(name)}
  }
  let returnInterrupted=false
  async function finish(item){
    const intent=domains.requestStop(item.record),evidence=await backend.stop(intent)
    if(!evidence.resources_reclaimed)return evidence
    let currentEvidence=evidence
    if(item.record.execution_id==='A-pinned'&&!returnInterrupted){
      returnInterrupted=true
      const rename=fs.renameSync
      fs.renameSync=function(source,target){
        if(target===TARGET+'/state/resource-commitments.json'&&!JSON.parse(read(source)).commitments.some(value=>value.commitment_id===item.record.commitment_id))throw new Error('injected_before_original_credit_persistence')
        return rename(source,target)
      }
      try{assert.throws(()=>domains.confirmStopped(evidence),/resource return failed/)}finally{fs.renameSync=rename}
      const diskBefore=JSON.parse(read(TARGET+'/state/resource-commitments.json'))
      assert.ok(diskBefore.commitments.some(value=>value.commitment_id===item.record.commitment_id))
      reopen()
      const restored=domains.snapshot().domains.find(value=>value.domain_id===item.record.domain_id)
      assert.equal(restored.state,'stopped');assert.equal(slots.lookup(restored).lease.state,'unknown')
      const events=[]
      fs.renameSync=function(source,target){
        const value=JSON.parse(read(source))
        if(target===TARGET+'/state/resource-slots.json')events.push({file:'slots',phase:value.slots.find(value=>value.instance_id==='a').lease.state})
        if(target===TARGET+'/state/resource-commitments.json')events.push({file:'ledger'})
        return rename(source,target)
      }
      try{
        currentEvidence=await backend.prepareResourceReturn(restored)
        assert.ok(currentEvidence.resource_floor);assert.equal(slots.lookup(restored).lease.state,'sealed')
        assert.ok(JSON.parse(read(TARGET+'/state/resource-commitments.json')).commitments.some(value=>value.commitment_id===item.record.commitment_id))
        assert.deepEqual(events,[{file:'slots',phase:'reclaiming'},{file:'slots',phase:'sealed'}])
      }finally{fs.renameSync=rename}
      bUnchanged()
      report.interrupted_return={disk_C_retained:true,restored_domain:'stopped',restored_lease:'unknown',fresh_seal_before_C_return:true,fresh_resource_floor:currentEvidence.resource_floor,events,full_process_restart_qualified:false}
      report.checks.push('durable_stopped_with_held_C_reloads_unknown_then_freshly_seals_before_return_without_DELETE_or_replaying_preparation')
    }
    const terminal=domains.confirmStopped(currentEvidence)
    for(const delay of [0,1000,5000,30000]){
      if(delay)await sleep(delay)
      try{await backend.retire(terminal);item.finished=true;return currentEvidence}catch(error){if(delay===30000)throw error}
    }
  }
  const a=await prepare('a','A-pinned'),b=await prepare('b','B-existing')
  const originalBService=await startService(PREFIX+'-sibling.service',b.plan.roles.work,16*MIB,4,10,
    ['/usr/bin/setpriv','--reuid=62002','--regid=62002','--clear-groups','/usr/bin/sleep','110'])
  const originalB=processIdentity(originalBService),bUnchanged=()=>assert.deepEqual(processIdentity(originalBService),originalB)
  assert.deepEqual(originalB.uid,['62002','62002','62002','62002'])
  const workspace=workspaces.get('a').workspaces.get('default').path
  const writer=await startService(PREFIX+'-writer.service',a.plan.roles.work,24*MIB,8,25,
    ['/usr/bin/setpriv','--reuid=62001','--regid=62001','--clear-groups','/usr/bin/python3','-c',
      "import os,time; from pathlib import Path; assert os.getuid()==62001; f=Path('result.bin').open('xb'); f.writelines(b'x'*65536 for _ in range(128)); f.flush(); os.fsync(f.fileno()); f.close(); time.sleep(1)"],{oneshot:true,cwd:workspace})
  await exited(writer);await stopService(writer)
  const locker=await startService(PREFIX+'-locker.service',helpers,16*MIB,8,10,
    ['/usr/bin/setpriv','--reuid=62001','--regid=62001','--clear-groups','/usr/bin/python3','-c',
      "import os,ctypes,mmap,signal; from pathlib import Path; assert os.getuid()==62001; f=Path('result.bin').open('r+b'); m=mmap.mmap(f.fileno(),8388608); assert ctypes.CDLL(None).mlock(ctypes.c_void_p(ctypes.addressof(ctypes.c_char.from_buffer(m))),ctypes.c_size_t(8388608))==0; Path('locked').write_text('ready'); signal.pause()"],{cwd:workspace,lock:true})
  const lockDeadline=Date.now()+5000;while(!fs.existsSync(workspace+'/locked')){assert.ok(Date.now()<lockDeadline);await sleep(50)}
  const lockIdentity=processIdentity(locker),blocked=await finish(a)
  assert.equal(blocked.resources_reclaimed,false);assert.equal(blocked.resource_floor,null)
  const aSlot=slots.lookup(a.record);assert.equal(sample(aSlot.parent).max,String(36*MIB))
  assert.ok(ledger.snapshot().commitments.some(value=>value.commitment_id===a.record.commitment_id))
  assert.deepEqual(processIdentity(locker),lockIdentity);bUnchanged()
  const denied=ledger.reserve({instance_id:'b',runtime_id:'qualification'},'B-denied',{memory_bytes:72*MIB,pids:12})
  assert.notEqual(denied.status,'reserved')
  report.pinned={blocked,slot:sample(aSlot.parent),used:ledger.used(),locker_identity:lockIdentity}
  report.checks.push('actual_factory_retires_original_anchors_but_keeps_C_and_cap_for_pinned_pages_without_touching_B')
  await stopService(locker)
  const sealed=await finish(a);assert.ok(sealed.resource_floor);assert.equal(slots.lookup(a.record),null);bUnchanged()
  report.checks.push('actual_backend_factory_helper_and_registry_return_only_the_original_C_after_native_shrink_and_seal')
  const borrower=await prepare('b','B-borrowed','heavy')
  const child=await startService(PREFIX+'-borrower.service',borrower.plan.roles.work,64*MIB,8,25,
    ['/usr/bin/setpriv','--reuid=62002','--regid=62002','--clear-groups','/usr/bin/python3','-c',
      "import os,time; assert os.getuid()==62002; value=bytearray(48*1048576); value[::4096]=b'1'*len(value[::4096]); print('ready',flush=True); time.sleep(3)"],{oneshot:true})
  const output=TARGET+'/'+child.unit+'.out',readyDeadline=Date.now()+5000
  while(!fs.existsSync(output)||fs.statSync(output).size===0){assert.ok(Date.now()<readyDeadline);await sleep(50)}
  const actual=sample(borrower.plan.roles.work);assert.ok(actual.memory>=48*MIB);bUnchanged()
  report.borrower={sample:actual,identity:processIdentity(child)}
  await exited(child);await stopService(child);await finish(borrower);bUnchanged()
  report.checks.push('returned_C_funds_real_B_48MiB_work_while_existing_B_generation_continues')
  const human=command('/usr/bin/setpriv',['--reuid=62001','--regid=62001','--clear-groups','/usr/bin/python3','-c',
    "from pathlib import Path; import os,hashlib; p=Path("+JSON.stringify(workspace+'/result.bin')+"); assert p.stat().st_uid==os.getuid()==62001; print(hashlib.sha256(p.read_bytes()).hexdigest())"])
  assert.equal(human,crypto.createHash('sha256').update(Buffer.alloc(8*MIB,120)).digest('hex'))
  report.checks.push('human_uid_reads_preserved_workspace_result_after_sandbox_resources_retire')
  await stopService(originalBService);await finish(b)
  assert.deepEqual(ledger.used(),{memory_bytes:12*MIB,pids:3});assert.ok(slots.snapshot().slots.every(value=>value.lease===null))
  assert.equal(fs.readdirSync(runtime).length,0);fs.rmdirSync(runtime)
  report.fixed_slot_journal_bytes=fs.statSync(TARGET+'/state/resource-slots.json').size
  report.final_ledger=ledger.snapshot();report.checks.push('all_three_task_credits_return_once_and_only_three_fixed_baselines_remain')
  report.actual_factory_qualified=true
}
main().catch(error=>{report.failure={name:error.name,code:error.code??null,message:String(error.message).slice(0,500),stack:String(error.stack).slice(0,1600)};process.exitCode=1}).finally(async()=>{
  for(const service of [...services].reverse())try{await stopService(service)}catch(error){(report.cleanup_errors??=[]).push({unit:service.unit,name:error.name})}
  if(!report.failure)for(const {role}of [...slices].reverse())try{await stopSlice(role)}catch(error){(report.cleanup_errors??=[]).push({unit:role.parent,name:error.name})}
  else report.remaining_slices=slices.map(({role,invocation})=>({role,invocation,sample:sample(role)}))
  if(ledger)report.retained_ledger=JSON.parse(read(TARGET+'/state/resource-commitments.json'))
  if(domains)report.domains=domains.snapshot().domains
  if(slots)report.operations=slots.snapshot().slots.map(slot=>{const file=TARGET+'/state/slot-dispatch-'+slot.baseline_id+'.json';return fs.existsSync(file)?JSON.parse(read(file)):null})
  backend?.close();fs.writeFileSync(TARGET+'/report.json',JSON.stringify(report,null,2)+'\n',{flag:'wx',mode:0o600})
  console.log(JSON.stringify({checks:report.checks,failure:report.failure,full_backend_qualified:false}))
})
