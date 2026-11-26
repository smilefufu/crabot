// Disposable VM: real service assembly/OS ownership/managed Core stand-ins; no backend readiness claim.
const fs=require('node:fs'),path=require('node:path'),cp=require('node:child_process'),assert=require('node:assert/strict'),crypto=require('node:crypto')
const TARGET=path.dirname(__filename),ROOT='/var/lib/crabot-qualification',native=require(TARGET+'/native.node'),at=n=>require(TARGET+'/core/'+n+'.js')
const {listenExecutionServices}=at('execution-service-listener'),{createLinuxExecutionServices}=at('execution-linux-service')
const {connectExecutionStartup}=at('execution-startup-client'),{DurableExecutionResourceLedger}=at('durable-execution-resource-ledger')
const {DurableExecutionDomainRegistry}=at('durable-execution-domain-registry'),{LinuxExecutionSlots}=at('execution-linux-slots'),{PrivateExecutionJournal}=at('private-execution-journal')
const read=p=>fs.readFileSync(p,'utf8').trim(),json=p=>JSON.parse(read(p)),hash=b=>crypto.createHash('sha256').update(b).digest('hex')
const limits={inFlight:1,frameBytes:8192,pendingBytes:16392,requestMs:30000},wire={connections:8,connectionsPerUid:4,inFlight:4,inFlightPerUid:3,inFlightPerConnection:2,
 frameBytes:65536,pendingBytes:131080,requestMs:30000,idleMs:60000,requestsPerSecond:120,requestsPerUidSecond:60}
const startup=()=>connectExecutionStartup('/run/crabot-execution-startup',native.inspectPeerCredentials,limits)
async function main(){
 assert.equal(process.getuid(),0);assert.equal(read(ROOT+'/.guest-authorization'),'crabot-sandbox-qualification-phase1\n7b3bb9e4d16b48a98c6980471dfea91f')
 const setup=json(TARGET+'/setup.json'),manifest=json(TARGET+'/manifest.json'),state=TARGET+'/state',mib=1048576
 assert.equal(read('/proc/sys/kernel/random/boot_id'),setup.identity.boot_id)
 for(const [name,digest]of Object.entries(manifest.files))assert.equal(hash(fs.readFileSync(TARGET+'/'+name)),digest)
 const baselineIds=['a0000000-0000-4000-8000-000000000001','b0000000-0000-4000-8000-000000000001']
 const instances=setup.accounts.map(a=>hash(a.uid+'\0'+a.data_dir)),baselines=setup.accounts.map((a,i)=>({baseline_id:baselineIds[i],instance_id:instances[i],resources:{memory_bytes:128*mib,pids:32}}))
 const controls=setup.accounts.map((account,i)=>({account,baseline_id:baselineIds[i],instance_id:instances[i],wait_ms:15000,
  launch:{parent:setup.slots[i].parent,parent_identity:setup.slots[i].identity,limits:{memory_bytes:128*mib,nano_cpus:500000000,pids:32}}}))
 const configuration={state,plans:state+'/plans',boot_id:setup.identity.boot_id,programs:{node:setup.node,controller:TARGET+'/controller.cjs',core:TARGET+'/core-entry.cjs'},
  capacity:{memory_bytes:256*mib,pids:64},instance_limits:new Map(instances.map(id=>[id,{memory_bytes:128*mib,pids:32}])),baselines,work_slots:[],controls,
  helper:{parent:setup.helper_parent,budget:{memory_bytes:64*mib,nano_cpus:250000000,pids:8,timeout_ms:8000},max_in_flight:1,slots_max_bytes:16384,
   node_path:setup.node,node_sha256:setup.node_sha256,program_path:TARGET+'/core/execution-linux-resource-helper-main.js',program_sha256:manifest.files['core/execution-linux-resource-helper-main.js']},
  platform:{port:18011,apiKey:'s'.repeat(48),engineSocket:TARGET+'/engine.sock',timeoutMs:5000,maxResponseBytes:1048576,maxRequests:4},
  resources:{installation:{runtime_directory:setup.runtime_directory,image:'sha256:'+'a'.repeat(64),arch:'arm64'},inventory:{account:()=>undefined,profile:()=>undefined}},
  records:{ledger_bytes:16384,domain_bytes:16384,slot_bytes:16384},admission:{total:8,per_instance:4,wait_ms:5000},wire:{control:wire,startup:wire}}
 let initialized=false,hold=false,policyEntered,releasePolicy,service,client,graphCount=0
 const firstPolicy=new Promise(resolve=>{policyEntered=resolve})
 const report={scope:'real_product_service_assembly_OS_lock_and_two_UID_Core_standins_backend_not_ready_not_installed_Core',checks:[],originals:[]}
 const nss=account=>{
  const row=cp.execFileSync('/usr/bin/getent',['passwd',account.user],{timeout:5000,maxBuffer:8192,encoding:'utf8',env:{PATH:'/usr/bin:/bin',LANG:'C'}}).trim().split(':')
  assert.equal(row[0],account.user);assert.equal(Number(row[2]),account.uid);assert.equal(Number(row[3]),account.gid);assert.equal(row[5],account.home)
  return {user:row[0],uid:Number(row[2]),gid:Number(row[3]),home:row[5]}
 }
 const factory=async(generation,assertOwner)=>{
  assertOwner();graphCount++
  if(!initialized){DurableExecutionResourceLedger.initialize(state,baselines);DurableExecutionDomainRegistry.initialize(state);LinuxExecutionSlots.initialize(state,[])
   for(let i=0;i<2;i++)PrivateExecutionJournal.initialize(state,'core-'+baselineIds[i]+'.json',{version:1,baseline_id:baselineIds[i],instance_id:instances[i],uid:setup.accounts[i].uid,phase:'idle',launch:null,birth:null})
   initialized=true}
  return createLinuxExecutionServices(configuration,{native,registry:{read:()=>setup.accounts,verifyAccount:nss},qualifyControl:async()=>{
   const group='/sys/fs/cgroup'+read('/proc/self/cgroup').slice(3)
   assert.equal(read(group+'/memory.max'),'100663296');assert.equal(read(group+'/memory.swap.max'),'0');assert.equal(read(group+'/pids.max'),'32');assert.equal(read(group+'/cpu.max'),'25000 100000');return true
  },qualifyInstallation:async()=>{for(const name of ['controller.cjs','core-entry.cjs'])assert.equal(hash(fs.readFileSync(TARGET+'/'+name)),manifest.files[name]);return true},
  checkPolicy:async context=>{if(hold&&context.uid===62002){hold=false;policyEntered();await new Promise(resolve=>{releasePolicy=resolve})}return {state:'not_ready',reason_codes:['BACKEND_UNAVAILABLE']}},
  assertAvailable:()=>{}},generation,assertOwner)
 }
 const actor=async(role,...args)=>new Promise((resolve,reject)=>{
  const command=role==='employee'?'/usr/bin/setpriv':setup.node
  const argv=role==='employee'?['--reuid=62001','--regid=62001','--clear-groups','--',setup.node,TARGET+'/actor.cjs',...args]:[TARGET+'/actor.cjs',role,...args]
  const child=cp.spawn(command,argv,{env:{PATH:'/usr/bin:/bin'},stdio:['ignore','pipe','ignore']});let result='',bytes=0
  child.stdout.on('data',b=>{bytes+=b.length;if(bytes>8192)child.kill('SIGTERM');else result+=b.toString()})
  child.on('error',reject);child.on('exit',code=>{try{assert.equal(code,0);resolve(JSON.parse(result))}catch(error){reject(error)}})
 })
 const wait=async predicate=>{const until=Date.now()+15000;while(!predicate()){assert(Date.now()<until,'bounded native observation expired');await new Promise(r=>setTimeout(r,50))}}
 try{
  service=await listenExecutionServices(native,factory);client=await startup()
  assert.equal(service.descriptors.control.generation,service.descriptors.startup.generation)
  assert.deepEqual(await actor('contend'),{second_writer_rejected:true,factory_not_called:true})
  report.checks.push('actual_second_root_process_cannot_construct_components_while_original_OS_lock_held')
  assert.deepEqual(await actor('employee','foreign','62002'),{foreign_UID_rejected:true})
  assert.deepEqual(await actor('employee','private',state+'/resource-commitments.json'),{private_ledger_rejected:true})
  report.checks.push('real_employee_peer_cannot_choose_brother_UID_or_read_private_platform_ledger')
  for(let i=0;i<2;i++){
   const result=await client.call({method:'start_core',uid:setup.accounts[i].uid});assert.equal(result.phase,'running');report.originals.push(result)
   await wait(()=>fs.existsSync(setup.accounts[i].data_dir+'/core-ready.json'))
   const proof=json(setup.accounts[i].data_dir+'/core-ready.json');assert.equal(proof.instance_id,instances[i]);assert.equal(proof.state,'not_ready')
  }
  report.checks.push('both_real_UID_controllers_complete_native_starting_proof_before_Core_independently_passes_business_birth')
  const beforeB=native.inspectProcess(report.originals[1].controller.pid)
  await client.call({method:'stop_core',uid:62001,startup_id:report.originals[0].startup_id})
  const currentB=await client.call({method:'get_core',uid:62002});assert.deepEqual(currentB.controller,beforeB)
  report.checks.push('precise_root_A_stop_and_empty_work_settlement_keep_B_original_controller')
  hold=true;await firstPolicy
  client.close();client=null;const generation=service.generation,closing=service.close()
  await new Promise(resolve=>setTimeout(resolve,100))
  assert.deepEqual(await actor('contend'),{second_writer_rejected:true,factory_not_called:true})
  assert(releasePolicy);releasePolicy();await closing;service=null
  assert(!fs.existsSync('/run/crabot-execution-control/service.json')&&!fs.existsSync('/run/crabot-execution-startup/service.json'))
  report.checks.push('actual_pending_business_read_keeps_OS_lock_until_both_surfaces_and_shared_components_drained')
  const originalLedger=hash(fs.readFileSync(state+'/resource-commitments.json')),originalCoreB=hash(fs.readFileSync(state+'/core-'+baselineIds[1]+'.json'))
  service=await listenExecutionServices(native,factory);client=await startup();assert.notEqual(service.generation,generation)
  assert.equal(hash(fs.readFileSync(state+'/resource-commitments.json')),originalLedger);assert.equal(hash(fs.readFileSync(state+'/core-'+baselineIds[1]+'.json')),originalCoreB)
  assert.deepEqual((await client.call({method:'get_core',uid:62002})).controller,beforeB);assert.equal(graphCount,2)
  const group=read('/proc/'+beforeB.pid+'/cgroup').slice(3),pids=read('/sys/fs/cgroup'+group+'/cgroup.procs').split('\n').map(Number)
  const core=pids.map(pid=>native.inspectProcess(pid)).find(peer=>peer.parent===beforeB.pid&&native.inspectProcessArguments(peer.pid)[1]===TARGET+'/core-entry.cjs');assert(core)
  const heartbeat=()=>json(setup.accounts[1].data_dir+'/heartbeat.json').count,before=heartbeat()
  process.kill(core.pid,'SIGUSR2');await wait(()=>heartbeat()>before)
  report.checks.push('new_generation_loads_original_B_birth_and_B_reconnects_read_only_without_Core_or_business_replay')
  await client.call({method:'stop_core',uid:62002,startup_id:report.originals[1].startup_id});client.close();client=null
  await service.close();service=null
  assert.deepEqual(json(state+'/resource-commitments.json').commitments,[]);assert.equal(json(state+'/resource-commitments.json').baselines.length,2)
  for(const id of baselineIds)assert.equal(json(state+'/core-'+id+'.json').phase,'idle')
  report.checks.push('final_original_trees_stop_and_two_fixed_idle_records_keep_exactly_two_baselines')
  report.passed=true
 }catch(error){report.passed=false;report.failure={code:error.code||error.message,stack:String(error.stack||'').split('\n').slice(0,4).join('\n')}}
 finally{client?.close();if(releasePolicy)releasePolicy();if(service)try{await service.close()}catch{report.close_unknown=true}
  fs.writeFileSync(TARGET+'/report.json',JSON.stringify(report,null,2)+'\n',{mode:0o600,flag:'wx'})}
 assert(report.passed);process.stdout.write(JSON.stringify({passed:true,checks:report.checks.length})+'\n')
}
void main().catch(error=>{process.stderr.write('SERVICE_RUNTIME_FAILED:'+String(error.code||error.message).slice(0,128)+'\n');process.exitCode=1})
