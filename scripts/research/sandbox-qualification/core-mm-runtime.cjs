// Disposable VM qualification: actual Core/MM/Admin; research controller, backend deliberately not ready.
const fs=require('node:fs'),path=require('node:path'),cp=require('node:child_process'),assert=require('node:assert/strict'),crypto=require('node:crypto')
const target=__dirname,setup=JSON.parse(fs.readFileSync(target+'/setup.json','utf8')),source=target+'/source'
const native=require(source+'/scripts/lib/process-identity.cjs'),at=n=>require(source+'/crabot-core/dist/'+n+'.js')
const {listenExecutionServices}=at('execution-service-listener'),{createLinuxExecutionServices}=at('execution-linux-service')
const {connectExecutionStartup}=at('execution-startup-client'),{DurableExecutionResourceLedger}=at('durable-execution-resource-ledger')
const {DurableExecutionDomainRegistry}=at('durable-execution-domain-registry'),{LinuxExecutionSlots}=at('execution-linux-slots'),{PrivateExecutionJournal}=at('private-execution-journal')
const read=p=>fs.readFileSync(p,'utf8').trim(),json=p=>JSON.parse(read(p)),hash=b=>crypto.createHash('sha256').update(b).digest('hex')
const wire={connections:16,connectionsPerUid:6,inFlight:8,inFlightPerUid:4,inFlightPerConnection:2,frameBytes:65536,pendingBytes:131080,requestMs:30000,idleMs:60000,requestsPerSecond:120,requestsPerUidSecond:60}
async function main(){
 assert.equal(process.getuid(),0);assert.equal(read('/proc/sys/kernel/random/boot_id'),setup.identity.boot_id)
 assert.equal(read('/var/lib/crabot-qualification/.guest-authorization'),'crabot-sandbox-qualification-phase1\n7b3bb9e4d16b48a98c6980471dfea91f')
 const {SystemRegistry}=await import(source+'/scripts/lib/system-registry.mjs'),registry=new SystemRegistry()
 const {assertExecutionStartupAvailable}=await import(source+'/scripts/lib/system-execution-control.mjs')
 const mib=1048576,state=target+'/state',ids=['a0000000-0000-4000-8000-000000000001','b0000000-0000-4000-8000-000000000001']
 const accounts=registry.read();assert.deepEqual(accounts,setup.accounts)
 const instances=accounts.map(a=>hash(a.uid+'\0'+a.data_dir)),baselines=accounts.map((a,i)=>({baseline_id:ids[i],instance_id:instances[i],resources:{memory_bytes:768*mib,pids:128}}))
 const configuration={state,plans:state+'/plans',boot_id:setup.identity.boot_id,programs:{node:setup.node,controller:target+'/controller.mjs',core:source+'/crabot-core/dist/main.js'},
  capacity:{memory_bytes:1536*mib,pids:256},instance_limits:new Map(instances.map(id=>[id,{memory_bytes:768*mib,pids:128}])),baselines,work_slots:[],
  controls:accounts.map((account,i)=>({account,baseline_id:ids[i],instance_id:instances[i],wait_ms:15000,launch:{parent:setup.slots[i].parent,parent_identity:setup.slots[i].identity,limits:{memory_bytes:768*mib,pids:128,nano_cpus:1000000000}}})),
  helper:{parent:setup.helper_parent,budget:{memory_bytes:64*mib,pids:8,nano_cpus:250000000,timeout_ms:8000},max_in_flight:1,slots_max_bytes:16384,node_path:setup.node,node_sha256:setup.node_sha256,
   program_path:source+'/crabot-core/dist/execution-linux-resource-helper-main.js',program_sha256:hash(fs.readFileSync(source+'/crabot-core/dist/execution-linux-resource-helper-main.js'))},
  platform:{port:18011,apiKey:'s'.repeat(48),engineSocket:target+'/engine.sock',timeoutMs:5000,maxResponseBytes:1048576,maxRequests:4},
  resources:{installation:{runtime_directory:setup.runtime_directory,image:'sha256:'+'a'.repeat(64),arch:'arm64'},inventory:{account:()=>undefined,profile:()=>undefined}},
  records:{ledger_bytes:16384,domain_bytes:16384,slot_bytes:16384},admission:{total:8,per_instance:4,wait_ms:5000},wire:{control:wire,startup:wire}}
 const report={scope:'actual_source_Core_MM_Admin_and_SystemRegistry_research_controller_backend_not_ready_not_sealed_product',checks:[],originals:[]};let service,client
 const actor=account=>new Promise((resolve,reject)=>{
  const child=cp.spawn('/usr/bin/setpriv',['--reuid='+account.uid,'--regid='+account.gid,'--init-groups','--',setup.node,target+'/actor.cjs'],{env:{PATH:'/usr/bin:/bin'},stdio:['ignore','pipe','ignore']})
  let text='',bytes=0;child.stdout.on('data',b=>{bytes+=b.length;if(bytes>16384)child.kill('SIGTERM');else text+=b})
  child.on('error',reject);child.on('exit',code=>{try{assert.equal(code,0);resolve(JSON.parse(text))}catch(error){reject(error)}})
 })
 const probe=async account=>{const end=Date.now()+45000;let last;while(Date.now()<end){try{return await actor(account)}catch(e){last=e;await new Promise(r=>setTimeout(r,500))}}throw last}
 try{
  service=await listenExecutionServices(native,async(generation,assertOwner)=>{
   assertOwner();DurableExecutionResourceLedger.initialize(state,baselines);DurableExecutionDomainRegistry.initialize(state);LinuxExecutionSlots.initialize(state,[])
   for(let i=0;i<2;i++)PrivateExecutionJournal.initialize(state,'core-'+ids[i]+'.json',{version:1,baseline_id:ids[i],instance_id:instances[i],uid:accounts[i].uid,phase:'idle',launch:null,birth:null})
   return createLinuxExecutionServices(configuration,{native,registry,qualifyControl:async()=>{
    const group='/sys/fs/cgroup'+read('/proc/self/cgroup').slice(3)
    assert.equal(read(group+'/memory.max'),'268435456');assert.equal(read(group+'/memory.swap.max'),'0');assert.equal(read(group+'/pids.max'),'64');assert.equal(read(group+'/cpu.max'),'50000 100000');return true
   },qualifyInstallation:async()=>{const inventory=json(target+'/programs.json');for(const [n,d] of Object.entries(inventory))assert.equal(hash(fs.readFileSync(target+'/'+n)),d);return true},
   checkPolicy:async()=>({state:'not_ready',reason_codes:['BACKEND_UNAVAILABLE','PROFILE_UNQUALIFIED']}),
   assertAvailable:(peer,uid,method)=>assertExecutionStartupAvailable(peer,uid,method,{registry,root:source})},generation,assertOwner)
  })
  client=await connectExecutionStartup('/run/crabot-execution-startup',native.inspectPeerCredentials,{inFlight:1,frameBytes:8192,pendingBytes:16392,requestMs:30000})
  for(const a of accounts)report.originals.push(await client.call({method:'start_core',uid:a.uid}))
  const before=await Promise.all(accounts.map(probe));report.observations=before
  for(const p of before){assert(p.Admin_running&&p.business_blocked&&p.cutover_complete);assert.equal(p.Agent_processes,0);assert.equal(p.memory_processes,0)}
  report.checks.push('two_real_source_Core_MM_Admin_finish_existing_cutover_while_Root_backend_remains_not_ready')
  report.checks.push('real_employee_runtime_RPC_start_and_restart_reject_execution_protection_without_starting_Agent_or_memory')
  await client.call({method:'stop_core',uid:accounts[0].uid,startup_id:report.originals[0].startup_id})
  const after=await probe(accounts[1]);assert.deepEqual(after.MM,before[1].MM);assert.equal(after.Admin_pid,before[1].Admin_pid);report.after_A_stop=after
  report.checks.push('original_B_MM_and_Admin_stay_healthy_after_precise_A_shutdown')
  await client.call({method:'stop_core',uid:accounts[1].uid,startup_id:report.originals[1].startup_id})
  for(const a of accounts)assert.equal((await client.call({method:'get_core',uid:a.uid})).phase,'idle')
  assert.equal(json(state+'/resource-commitments.json').baselines.length,2);assert.deepEqual(json(state+'/resource-commitments.json').commitments,[])
  report.checks.push('normal_actual_Core_module_shutdown_finishes_both_original_control_trees_and_retains_exactly_two_B')
  report.passed=true
 }catch(error){report.passed=false;report.failure={code:error.code||error.message,stack:String(error.stack||'').split('\n').slice(0,5).join('\n')}}
 finally{client?.close();if(service)try{await service.close()}catch{report.close_unknown=true}
  fs.writeFileSync(target+'/report.json',JSON.stringify(report,null,2)+'\n',{flag:'wx',mode:0o600})}
 assert(report.passed);console.log(JSON.stringify({passed:true,checks:report.checks.length}))
}
void main().catch(error=>{console.error('SOURCE_CORE_MM_FAILED:'+String(error.code||error.message).slice(0,96));process.exitCode=1})
