/** Disposable VM only: actual product helper, fixed slot journal and durable task credit. */
const fs=require('node:fs'),path=require('node:path'),cp=require('node:child_process'),crypto=require('node:crypto'),assert=require('node:assert/strict')
const ROOT='/var/lib/crabot-qualification',TARGET=path.dirname(__filename),PREFIX='cqhelper20261126d',MIB=1048576
const {DurableExecutionResourceLedger}=require('./core/durable-execution-resource-ledger.js')
const {DurableExecutionDomainRegistry}=require('./core/durable-execution-domain-registry.js')
const {LinuxExecutionSlots}=require('./core/execution-linux-slots.js')
const {PrivateExecutionJournal}=require('./core/private-execution-journal.js')
const environment={PATH:'/usr/bin:/bin:/usr/sbin:/sbin',LANG:'C'}
const read=file=>fs.readFileSync(file,'utf8').trim()
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms))
const command=(file,args,timeout=5000)=>cp.execFileSync(file,args,{env:environment,timeout,maxBuffer:16384,encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim()
const report={scope:'product_helper_and_durable_accounting_component_only',checks:[],helpers:[],full_backend_qualified:false,cycles:[]}
const slices=[],services=[]
let ledger,domains,slots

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
function reserve(name,instance,memory,pids) {
  const result=ledger.reserve({instance_id:instance,runtime_id:'qualification'},name,{memory_bytes:memory,pids})
  assert.equal(result.status,'reserved')
  const record=domains.register(result.commitment);ledger.commit(result.commitment);return record
}
function replaceRecord(file,value) {
  const name=path.basename(file)
  if(fs.existsSync(file))new PrivateExecutionJournal(path.dirname(file),name,8192).write(value)
  else PrivateExecutionJournal.initialize(path.dirname(file),name,value)
}
async function helper(record,kind,parent) {
  const slot=slots.lookup(record),operation_id=crypto.randomUUID(),unit='crabot-resource-'+operation_id.replace(/-/g,'')+'.service'
  const request={version:1,operation_id,kind,slot,helper:{unit,cgroup_path:parent.cgroup_path+'/'+unit,memory_bytes:96*MIB,nano_cpus:250000000,pids:16,timeout_ms:15000},slots_max_bytes:32768}
  const requestFile=TARGET+'/state/slot-operation-'+slot.baseline_id+'.json',resultFile=TARGET+'/state/slot-result-'+slot.baseline_id+'.json'
  replaceRecord(requestFile,request)
  replaceRecord(resultFile,{version:1,operation_id,baseline_id:slot.baseline_id,lease_id:slot.lease.lease_id,helper_invocation_id:null,state:'pending',memory_current_bytes:null,resource_floor:null})
  const service=await startService(unit,parent,96*MIB,16,25,[process.execPath,TARGET+'/core/execution-linux-resource-helper-main.js',requestFile],{oneshot:true,timeout:15,helper:true})
  let actual
  try {actual=await exited(service)} finally {
    const result=JSON.parse(read(resultFile));report.helpers.push({request:{operation_id,kind,baseline_id:slot.baseline_id,lease_id:slot.lease.lease_id},result,unit:facts(unit)})
  }
  const result=JSON.parse(read(resultFile))
  assert.equal(result.operation_id,operation_id);assert.equal(result.helper_invocation_id,service.invocation)
  assert.equal(actual.SubState,'exited');assert.notEqual(result.state,'unknown');assert.notEqual(result.state,'pending')
  await stopService(service)
  return result
}
function stopped(record,proof) {
  return domains.confirmStopped({...record,state:'stopped',creation_settled:true,ownership_verified:true,isolation_verified:false,resource_limits_verified:false,
    resources_reclaimed:true,resource_floor:proof})
}
async function finish(record,parent) {
  const slot=slots.lookup(record);slots.reclaim(record,slot.lease.lease_id)
  let result
  for(let i=0;i<3;i++) {result=await helper(record,'reclaim',parent);if(result.state==='sealed')break}
  assert.equal(result.state,'sealed');assert.deepEqual(sample(slot.parent).max,String(slot.parent.memory_bytes))
  slots.seal(record,result.resource_floor)
  const terminal=stopped(record,result.resource_floor)
  let retired=await reusable(slot.parent)
  for(const delay of [1000,5000,30000]) {
    if(retired)break
    await sleep(delay)
    slots.reclaim(terminal,slot.lease.lease_id)
    const afterCredit=await helper(terminal,'reclaim',parent)
    assert.equal(afterCredit.state,'sealed');slots.seal(terminal,afterCredit.resource_floor)
    assert.ok(!ledger.snapshot().commitments.some(item=>item.commitment_id===record.commitment_id))
    assert.equal(sample(slot.parent).max,String(slot.parent.memory_bytes))
    ;(report.post_credit_reclaims??=[]).push({baseline_id:slot.baseline_id,lease_id:slot.lease.lease_id,delay_ms:delay,result:afterCredit})
    retired=await reusable(slot.parent)
  }
  assert.ok(retired,'old controllers still retained after bounded reclamation')
  assert.equal(slots.complete(terminal,slot.lease.lease_id),true)
  return result
}
async function main() {
  assert.equal(process.getuid(),0);assert.equal(process.platform,'linux')
  assert.equal(TARGET,ROOT+'/resource-helper-20261126d')
  assert.equal(read(ROOT+'/.guest-authorization'),'crabot-sandbox-qualification-phase1\n7b3bb9e4d16b48a98c6980471dfea91f')
  report.boot=read('/proc/sys/kernel/random/boot_id')
  assert.equal(read('/proc/self/cgroup'), '0::/'+PREFIX+'.slice/'+PREFIX+'-driver.service')
  assert.equal(read('/sys/fs/cgroup/'+PREFIX+'.slice/memory.max'),String(512*MIB))
  assert.equal(read('/sys/fs/cgroup/'+PREFIX+'.slice/'+PREFIX+'-driver.service/memory.max'),String(128*MIB))
  const helpers=createSlice(PREFIX+'-helpers.slice',128*MIB,64,500000000)
  const a=createSlice(PREFIX+'-a.slice',100*MIB,32,500000000),b=createSlice(PREFIX+'-b.slice',128*MIB,32,500000000)
  const config=[['a',a,'a0000000-0000-4000-8000-000000000001','slot0'],['b',b,'b0000000-0000-4000-8000-000000000001','slot0'],['b',b,'b0000000-0000-4000-8000-000000000002','slot1']]
    .map(([instance_id,parent,baseline_id,suffix])=>{const role=createSlice(parent.parent.slice(0,-6)+'-'+suffix+'.slice',4*MIB,1,500000000);return {baseline_id,instance_id,parent:role,identity:identity(role)}})
  const baselines=config.map(slot=>({baseline_id:slot.baseline_id,instance_id:slot.instance_id,resources:{memory_bytes:4*MIB,pids:1}}))
  DurableExecutionResourceLedger.initialize(TARGET+'/state',baselines);DurableExecutionDomainRegistry.initialize(TARGET+'/state');LinuxExecutionSlots.initialize(TARGET+'/state',config)
  ledger=new DurableExecutionResourceLedger(TARGET+'/state',{memory_bytes:140*MIB,pids:35},new Map([['a',{memory_bytes:100*MIB,pids:17}],['b',{memory_bytes:128*MIB,pids:24}]]),32768,baselines)
  domains=new DurableExecutionDomainRegistry(TARGET+'/state',ledger,32768);slots=new LinuxExecutionSlots(TARGET+'/state',ledger,config,32768)
  report.baselines=baselines
  const bRecord=reserve('B-existing','b',32*MIB,8),bSlot=slots.claim(bRecord)
  assert.equal((await helper(bRecord,'activate',helpers)).state,'active')
  const bDomain=createSlice(bSlot.parent.parent.slice(0,-6)+'-'+bRecord.domain_id.replace(/-/g,'')+'.slice',32*MIB,8,250000000)
  assert.equal(sample(bSlot.parent).max,String(36*MIB))
  const sibling=await startService(PREFIX+'-sibling.service',bDomain,16*MIB,4,10,['/usr/bin/setpriv','--reuid=62002','--regid=62002','--clear-groups','/usr/bin/sleep','110'])
  const originalB=processIdentity(sibling);assert.deepEqual(originalB.uid,['62002','62002','62002','62002'])
  const bUnchanged=()=>assert.deepEqual(processIdentity(sibling),originalB)
  const aRecord=reserve('A-file-work','a',96*MIB,16),aSlot=slots.claim(aRecord)
  assert.equal((await helper(aRecord,'activate',helpers)).state,'active')
  const aDomain=createSlice(aSlot.parent.parent.slice(0,-6)+'-'+aRecord.domain_id.replace(/-/g,'')+'.slice',96*MIB,16,500000000)
  assert.equal(sample(aSlot.parent).max,String(100*MIB))
  const work=ROOT+'/execution-backend-20261125/workspaces/62001/work/helper-20261126d'
  fs.mkdirSync(work,{mode:0o700});fs.chownSync(work,62001,62001)
  const code="import os,json,time; from pathlib import Path; assert os.getuid()==os.getgid()==62001; f=Path('data.bin').open('xb'); f.write(b'x'*8388608); f.flush(); os.fsync(f.fileno()); f.close(); print(json.dumps({'uid':os.getuid(),'bytes':8388608,'group':Path('/proc/self/cgroup').read_text().strip()}),flush=True); time.sleep(1)"
  const writer=await startService(PREFIX+'-writer.service',aDomain,32*MIB,8,25,['/usr/bin/setpriv','--reuid=62001','--regid=62001','--clear-groups','/usr/bin/python3','-c',code],{oneshot:true,cwd:work})
  await exited(writer);await stopService(writer)
  const lockCode="import os,ctypes,mmap,signal; from pathlib import Path; assert os.getuid()==os.getgid()==62001; f=Path('data.bin').open('r+b'); m=mmap.mmap(f.fileno(),8388608); assert ctypes.CDLL(None).mlock(ctypes.c_void_p(ctypes.addressof(ctypes.c_char.from_buffer(m))),ctypes.c_size_t(8388608))==0; Path('locked').write_text('ready'); signal.pause()"
  const locker=await startService(PREFIX+'-locker.service',helpers,16*MIB,8,10,['/usr/bin/setpriv','--reuid=62001','--regid=62001','--clear-groups','/usr/bin/python3','-c',lockCode],{cwd:work,lock:true})
  const lockDeadline=Date.now()+5000;while(!fs.existsSync(work+'/locked')){assert.ok(Date.now()<lockDeadline);await sleep(50)}
  const lockIdentity=processIdentity(locker)
  await stopSlice(aDomain)
  slots.reclaim(aRecord,aSlot.lease.lease_id)
  const blocked=await helper(aRecord,'reclaim',helpers)
  assert.equal(blocked.state,'reclaiming');assert.ok(blocked.memory_current_bytes>4*MIB)
  assert.equal(sample(aSlot.parent).max,String(100*MIB));assert.ok(ledger.snapshot().commitments.some(item=>item.commitment_id===aRecord.commitment_id))
  assert.deepEqual(processIdentity(locker),lockIdentity);bUnchanged()
  report.checks.push('pinned_original_charge_keeps_original_cap_and_real_ledger_commitment')
  await stopService(locker)
  const sealed=await finish(aRecord,helpers);bUnchanged()
  assert.deepEqual(ledger.used('a'),{memory_bytes:4*MIB,pids:1})
  report.cycles.push({original:aRecord.domain_id,sealed:sealed.resource_floor,before_new_B:ledger.used()})
  report.checks.push('actual_helper_exit_and_cap_readback_precede_durable_A_task_credit')
  const newB=reserve('B-new-work','b',64*MIB,8),newSlot=slots.claim(newB)
  assert.notEqual(newSlot.baseline_id,bSlot.baseline_id)
  assert.equal((await helper(newB,'activate',helpers)).state,'active')
  const newDomain=createSlice(newSlot.parent.parent.slice(0,-6)+'-'+newB.domain_id.replace(/-/g,'')+'.slice',64*MIB,8,250000000)
  const borrowerCode="import os,json,time; from pathlib import Path; assert os.getuid()==os.getgid()==62002; value=bytearray(48*1048576); value[::4096]=b'1'*len(value[::4096]); print(json.dumps({'uid':os.getuid(),'bytes':len(value),'group':Path('/proc/self/cgroup').read_text().strip()}),flush=True); time.sleep(2)"
  const borrower=await startService(PREFIX+'-borrower.service',newDomain,64*MIB,8,25,['/usr/bin/setpriv','--reuid=62002','--regid=62002','--clear-groups','/usr/bin/python3','-c',borrowerCode],{oneshot:true})
  const output=TARGET+'/'+borrower.unit+'.out',readyDeadline=Date.now()+5000
  while(!fs.existsSync(output)||fs.statSync(output).size===0){assert.ok(Date.now()<readyDeadline);await sleep(50)}
  const actual=JSON.parse(read(output));assert.equal(actual.bytes,48*MIB);assert.equal(actual.uid,62002);assert.equal(actual.group,'0::'+newDomain.cgroup_path+'/'+borrower.unit)
  report.borrower={...actual,kernel_memory_current:sample(newDomain).memory};assert.ok(report.borrower.kernel_memory_current>=48*MIB)
  bUnchanged();await exited(borrower);await stopService(borrower);await stopSlice(newDomain);await finish(newB,helpers)
  report.checks.push('credited_A_budget_funds_real_B_48MiB_in_a_distinct_slot_while_original_B_continues')
  assert.equal(crypto.createHash('sha256').update(fs.readFileSync(work+'/data.bin')).digest('hex'),crypto.createHash('sha256').update(Buffer.alloc(8*MIB,120)).digest('hex'))
  await stopService(sibling);await stopSlice(bDomain);await finish(bRecord,helpers)
  assert.deepEqual(ledger.used(),{memory_bytes:12*MIB,pids:3});assert.ok(slots.snapshot().slots.every(slot=>slot.lease===null))
  report.checks.push('all_task_credits_exactly_returned_with_three_fixed_bases_still_charged_and_result_preserved')
  report.final_ledger=ledger.snapshot();report.fixed_slot_journal_bytes=fs.statSync(TARGET+'/state/resource-slots.json').size
  report.product_helper_and_ledger_qualified=true
}

main().catch(error=>{report.failure={name:error.name,message:String(error.message).slice(0,500)};process.exitCode=1}).finally(async()=>{
  for(const service of [...services].reverse())try{await stopService(service)}catch(error){(report.cleanup_errors??=[]).push({unit:service.unit,name:error.name})}
  if(report.failure)report.remaining_slices=slices.map(({role,invocation})=>({role,invocation,sample:sample(role)}))
  else for(const {role} of [...slices].reverse())try{await stopSlice(role)}catch(error){(report.cleanup_errors??=[]).push({unit:role.parent,name:error.name})}
  if(ledger)report.retained_ledger=ledger.snapshot()
  fs.writeFileSync(TARGET+'/report.json',JSON.stringify(report,null,2)+'\n',{flag:'wx',mode:0o600})
  console.log(JSON.stringify({checks:report.checks,failure:report.failure,cleanup_errors:report.cleanup_errors,full_backend_qualified:false}))
})
