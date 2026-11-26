// Disposable VM: actual source Core/MM/Admin and Root recovery, backend deliberately not ready.
const fs=require('node:fs'),cp=require('node:child_process'),assert=require('node:assert/strict'),crypto=require('node:crypto')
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
 const report={scope:'actual_source_Core_MM_Admin_and_Root_recovery_research_controller_backend_not_ready_not_sealed_product',boot:setup.identity.boot_id,checks:[],policies:[]}
 let service,client,graph,initialized=false
 const connect=()=>connectExecutionStartup('/run/crabot-execution-startup',native.inspectPeerCredentials,{inFlight:1,frameBytes:8192,pendingBytes:16392,requestMs:30000})
 const probe=account=>new Promise((resolve,reject)=>{
  const child=cp.spawn('/usr/bin/setpriv',['--reuid='+account.uid,'--regid='+account.gid,'--init-groups','--',setup.node,target+'/actor.cjs'],{env:{PATH:'/usr/bin:/bin'},stdio:['ignore','pipe','ignore']})
  let text='',bytes=0;const timer=setTimeout(()=>child.kill('SIGTERM'),10000)
  child.stdout.on('data',b=>{bytes+=b.length;if(bytes>16384)child.kill('SIGTERM');else text+=b})
  child.on('error',error=>{clearTimeout(timer);reject(error)});child.on('exit',code=>{clearTimeout(timer);try{assert.equal(code,0);resolve(JSON.parse(text))}catch(error){reject(error)}})
 })
 const ready=async account=>{const end=Date.now()+45000;let last;while(Date.now()<end){try{return await probe(account)}catch(error){last=error;await new Promise(r=>setTimeout(r,500))}}throw last}
 const open=()=>listenExecutionServices(native,async(generation,assertOwner)=>{
  assertOwner()
  if(!initialized){
   DurableExecutionResourceLedger.initialize(state,baselines);DurableExecutionDomainRegistry.initialize(state);LinuxExecutionSlots.initialize(state,[])
   for(let i=0;i<2;i++)PrivateExecutionJournal.initialize(state,'core-'+ids[i]+'.json',{version:1,baseline_id:ids[i],instance_id:instances[i],uid:accounts[i].uid,phase:'idle',launch:null,birth:null})
   initialized=true
  }
  graph=await createLinuxExecutionServices(configuration,{native,registry,qualifyControl:async()=>{
   const group='/sys/fs/cgroup'+read('/proc/self/cgroup').slice(3)
   for(const [name,value]of Object.entries({'memory.max':'268435456','memory.swap.max':'0','pids.max':'64','cpu.max':'50000 100000'}))assert.equal(read(group+'/'+name),value)
   return true
  },qualifyInstallation:async()=>{for(const[n,d]of Object.entries(json(target+'/programs.json')))assert.equal(hash(fs.readFileSync(target+'/'+n)),d);return true},
  checkPolicy:async context=>{assert.equal(context.owner.instance_id,instances[1]);report.policies.push({...context.owner});assert(report.policies.length<64);return {state:'not_ready',reason_codes:['BACKEND_UNAVAILABLE','PROFILE_UNQUALIFIED']}},
  assertAvailable:(peer,uid,method)=>assertExecutionStartupAvailable(peer,uid,method,{registry,root:source})},generation,assertOwner)
  return graph
 })
 try{
  // Parent-enforced timeout proves both journal paths before the service sees a FIFO.
  const fifo=target+'/fifo-preflight';fs.mkdirSync(fifo,{mode:0o700})
  for(const operation of ['load','write']){
   const script=`const fs=require('node:fs'),cp=require('node:child_process'),{PrivateExecutionJournal:J}=require(process.argv[1]);let j;if(process.argv[3]==='write'){J.initialize(process.argv[2],'test.json',{});j=new J(process.argv[2],'test.json',8192);fs.unlinkSync(process.argv[2]+'/test.json')}cp.execFileSync('/usr/bin/mkfifo',['-m','600',process.argv[2]+'/test.json']);try{if(j)j.write({});else new J(process.argv[2],'test.json',8192);process.exitCode=2}catch(e){if(e.message!=='Execution journal record is not private or exceeds its byte limit')throw e;process.stdout.write('rejected')}`
   const result=cp.spawnSync(setup.node,['-e',script,source+'/crabot-core/dist/private-execution-journal.js',fifo,operation],{timeout:2000,maxBuffer:8192,encoding:'utf8'})
   assert.ifError(result.error);assert.equal(result.status,0,result.stderr);assert.equal(result.stdout,'rejected');assert(fs.lstatSync(fifo+'/test.json').isFIFO());fs.unlinkSync(fifo+'/test.json')
  }
  report.checks.push('actual_Linux_Root_FIFO_load_and_write_rejected_with_parent_enforced_deadlines')
  service=await open();client=await connect()
  report.original_B=await client.call({method:'start_core',uid:accounts[1].uid})
  const before=await ready(accounts[1]);report.before=before
  assert(before.Admin_running&&before.business_blocked&&before.cutover_complete);assert.equal(before.Agent_processes,0);assert.equal(before.memory_processes,0)
  client.close();client=undefined;await service.close();service=undefined
  const a=state+'/core-'+ids[0]+'.json',original=fs.readFileSync(a),shared=Object.fromEntries(['resource-commitments.json','resource-slots.json','execution-domains.json'].map(n=>[n,hash(fs.readFileSync(state+'/'+n))]))
  fs.renameSync(a,a+'.original');cp.execFileSync('/usr/bin/mkfifo',['-m','600',a])
  service=await open();client=await connect()
  assert.deepEqual(graph.unavailable_instances,[{uid:accounts[0].uid,reason_code:'CONTROL_UNVERIFIED'}])
  await assert.rejects(client.call({method:'get_core',uid:accounts[0].uid}),{code:'NOT_READY'})
  await assert.rejects(client.call({method:'start_core',uid:accounts[0].uid}),{code:'NOT_READY'});assert(fs.lstatSync(a).isFIFO())
  assert.deepEqual(await client.call({method:'get_core',uid:accounts[1].uid}),report.original_B)
  const policyBefore=report.policies.length,after=await probe(accounts[1]);report.after=after
  assert.deepEqual(after.MM,before.MM);assert.equal(after.Admin_pid,before.Admin_pid);assert(report.policies.length>policyBefore)
  assert.deepEqual(report.policies.at(-1),report.policies[0]);assert.equal(after.Agent_processes,0);assert.equal(after.memory_processes,0)
  report.checks.push('A_FIFO_blocks_only_A_while_original_B_MM_Admin_and_fresh_native_authorization_survive_Root_recovery')
  fs.unlinkSync(a);fs.renameSync(a+'.original',a)
  assert.equal((await client.call({method:'get_core',uid:accounts[0].uid})).phase,'idle');assert.deepEqual(graph.unavailable_instances,[])
  assert(fs.readFileSync(a).equals(original));for(const[n,d]of Object.entries(shared))assert.equal(hash(fs.readFileSync(state+'/'+n)),d)
  const repaired=await probe(accounts[1]);assert.deepEqual(repaired.MM,before.MM);assert.equal(repaired.Admin_pid,before.Admin_pid)
  report.checks.push('original_A_repair_revalidates_without_Root_or_B_restart_journal_reset_or_business_replay')
  await client.call({method:'stop_core',uid:accounts[1].uid,startup_id:report.original_B.startup_id})
  for(const a of accounts)assert.equal((await client.call({method:'get_core',uid:a.uid})).phase,'idle')
  assert.equal(json(state+'/resource-commitments.json').baselines.length,2);assert.deepEqual(json(state+'/resource-commitments.json').commitments,[])
  report.checks.push('original_B_stops_normally_and_exactly_two_fixed_B_remain_charged');report.passed=true
 }catch(error){report.passed=false;report.failure={code:error.code||error.message,stack:String(error.stack||'').split('\n').slice(0,6).join('\n')}}
 finally{client?.close();if(service)try{await service.close()}catch{report.close_unknown=true}
  fs.writeFileSync(target+'/report.json',JSON.stringify(report,null,2)+'\n',{flag:'wx',mode:0o600})}
 assert(report.passed);console.log(JSON.stringify({passed:true,checks:report.checks.length}))
}
void main().catch(error=>{console.error('CORE_RECORD_ISOLATION_FAILED:'+String(error.code||error.message).slice(0,96));process.exitCode=1})
