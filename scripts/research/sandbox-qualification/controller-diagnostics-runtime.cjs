// Disposable VM qualification: actual startup controller diagnostics; backend deliberately not ready.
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
 const configuration={state,plans:state+'/plans',boot_id:setup.identity.boot_id,programs:{node:setup.node,controller:source+'/scripts/system-service.mjs',core:source+'/crabot-core/dist/main.js'},
  capacity:{memory_bytes:1536*mib,pids:256},instance_limits:new Map(instances.map(id=>[id,{memory_bytes:768*mib,pids:128}])),baselines,work_slots:[],
  controls:accounts.map((account,i)=>({account,baseline_id:ids[i],instance_id:instances[i],wait_ms:15000,launch:{parent:setup.slots[i].parent,parent_identity:setup.slots[i].identity,limits:{memory_bytes:768*mib,pids:128,nano_cpus:1000000000}}})),
  helper:{parent:setup.helper_parent,budget:{memory_bytes:64*mib,pids:8,nano_cpus:250000000,timeout_ms:8000},max_in_flight:1,slots_max_bytes:16384,node_path:setup.node,node_sha256:setup.node_sha256,
   program_path:source+'/crabot-core/dist/execution-linux-resource-helper-main.js',program_sha256:hash(fs.readFileSync(source+'/crabot-core/dist/execution-linux-resource-helper-main.js'))},
  platform:{port:18011,apiKey:'s'.repeat(48),engineSocket:target+'/engine.sock',timeoutMs:5000,maxResponseBytes:1048576,maxRequests:4},
  resources:{installation:{runtime_directory:setup.runtime_directory,image:'sha256:'+'a'.repeat(64),arch:'arm64'},inventory:{account:()=>undefined,profile:()=>undefined}},
  records:{ledger_bytes:16384,domain_bytes:16384,slot_bytes:16384},admission:{total:8,per_instance:4,wait_ms:5000},wire:{control:wire,startup:wire}}
 const report={scope:'fixed_product_controller_code_private_startup_diagnostics_source_not_full_installed_Core',checks:[]};let service,client
 const runAs=(account,args)=>new Promise((resolve,reject)=>{
  const child=cp.spawn('/usr/bin/setpriv',['--reuid='+account.uid,'--regid='+account.gid,'--init-groups','--',setup.node,...args],{
   env:{HOME:account.home,USER:account.user,LOGNAME:account.user,DATA_DIR:account.data_dir,CRABOT_PORT_OFFSET:String(account.port_offset),PATH:'/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin'},stdio:['ignore','pipe','pipe']})
  let stdout='',stderr='',bytes=0;for(const [stream,save]of [[child.stdout,b=>stdout+=b],[child.stderr,b=>stderr+=b]])stream.on('data',b=>{bytes+=b.length;if(bytes>16384)child.kill('SIGTERM');else save(b.toString())})
  child.on('error',reject);child.on('close',(code,signal)=>resolve({code,signal,stdout,stderr}))
 })
 const tree=directory=>{const files={};function visit(parent){for(const name of fs.readdirSync(parent)){const p=path.join(parent,name),s=fs.lstatSync(p);assert(!s.isSymbolicLink());if(s.isDirectory())visit(p);else files[path.relative(directory,p)]=[s.uid,s.gid,s.mode&0o777,hash(fs.readFileSync(p))]}}visit(directory);return files}
 const wait=async check=>{const end=Date.now()+20000;while(!check()){assert(Date.now()<end,'bounded diagnostic observation expired');await new Promise(r=>setTimeout(r,50))}}
 try{
  service=await listenExecutionServices(native,async(generation,assertOwner)=>{
   assertOwner();DurableExecutionResourceLedger.initialize(state,baselines);DurableExecutionDomainRegistry.initialize(state);LinuxExecutionSlots.initialize(state,[])
   for(let i=0;i<2;i++)PrivateExecutionJournal.initialize(state,'core-'+ids[i]+'.json',{version:1,baseline_id:ids[i],instance_id:instances[i],uid:accounts[i].uid,phase:'idle',launch:null,birth:null})
   return createLinuxExecutionServices(configuration,{native,registry,qualifyControl:async()=>{
    const group='/sys/fs/cgroup'+read('/proc/self/cgroup').slice(3);assert.equal(read(group+'/memory.max'),'268435456');assert.equal(read(group+'/memory.swap.max'),'0');assert.equal(read(group+'/pids.max'),'64');assert.equal(read(group+'/cpu.max'),'50000 100000');return true
   },qualifyInstallation:async()=>{for(const [n,d]of Object.entries(json(target+'/programs.json')))assert.equal(hash(fs.readFileSync(target+'/'+n)),d);return true},
   checkPolicy:async()=>({state:'not_ready',reason_codes:['BACKEND_UNAVAILABLE','PROFILE_UNQUALIFIED']}),
   assertAvailable:(peer,uid,method)=>assertExecutionStartupAvailable(peer,uid,method,{registry,root:source})},generation,assertOwner)
  })
  const a=accounts[0],before=tree(a.data_dir),entry=source+'/scripts/system-service.mjs',unmanaged=await runAs(a,[entry])
  assert.equal(unmanaged.code,64);assert.deepEqual(tree(a.data_dir),before);assert(!fs.existsSync(a.data_dir+'/system-control/system-startup.log'))
  report.checks.push('same_UID_same_product_entry_without_native_managed_birth_exits_64_before_touching_employee_data')
  client=await connectExecutionStartup('/run/crabot-execution-startup',native.inspectPeerCredentials,{inFlight:1,frameBytes:8192,pendingBytes:16392,requestMs:30000})
  const beforeB=await client.call({method:'get_core',uid:accounts[1].uid});assert.equal(beforeB.phase,'idle')
  try{const result=await client.call({method:'start_core',uid:a.uid});report.start_result={phase:result.phase,startup_id:result.startup_id}}
  catch(error){assert.equal(error.code,'OUTCOME_UNKNOWN');report.start_result={error:error.code}}
  const file=a.data_dir+'/system-control/system-startup.log';await wait(()=>fs.existsSync(file)&&fs.readFileSync(file,'utf8').includes('[failure]'))
  const text=fs.readFileSync(file,'utf8'),info=fs.statSync(file)
  assert(text.includes('[installation]'));assert(/core-(?:release|files)\.json|[Ii]nventory|release/.test(text));assert(info.size<=65536&&info.uid===a.uid&&(info.mode&0o777)===0o600)
  assert(!text.includes('synthetic-root-only-marker')&&!text.includes('s'.repeat(48)));assert(!fs.existsSync(a.data_dir+'/mm.pid')&&!fs.existsSync(a.data_dir+'/instance-runtime.json'))
  report.diagnostic={bytes:info.size,mode:(info.mode&0o777).toString(8),uid:info.uid,sha256:hash(fs.readFileSync(file)),installation_failure_recorded:true}
  report.checks.push('actual_product_controller_after_managed_proof_preserves_real_installation_error_in_bounded_same_UID_private_file')
  const foreign=await runAs(accounts[1],[target+'/actor.cjs','foreign-log',file]);assert.equal(foreign.code,0);assert.equal(foreign.stdout.trim(),'PRIVATE_LOG_REJECTED')
  assert.equal(read(a.data_dir+'/system-control/system-maintenance.log'),'retained-maintenance-evidence')
  report.checks.push('other_UID_cannot_read_startup_diagnostic_and_original_maintenance_evidence_remains_exact')
  assert.deepEqual(await client.call({method:'get_core',uid:accounts[1].uid}),beforeB)
  const record=json(state+'/core-'+ids[0]+'.json');assert(['starting','running'].includes(record.phase));assert(record.launch)
  report.original_record=record;assert.equal(json(state+'/resource-commitments.json').baselines.length,2);assert.deepEqual(json(state+'/resource-commitments.json').commitments,[])
  report.checks.push('failure_never_fakes_idle_or_replays_start_and_brother_state_and_both_charged_B_remain_unchanged')
  await wait(()=>native.listProcessIds().every(pid=>{const p=native.inspectProcess(pid);return !p||!['62001','62002'].includes(p.owner)}))
  report.passed=true
 }catch(error){report.passed=false;report.failure={code:error.code||error.message,stack:String(error.stack||'').split('\n').slice(0,5).join('\n')}}
 finally{client?.close();if(service)await service.close();fs.writeFileSync(target+'/report.json',JSON.stringify(report,null,2)+'\n',{flag:'wx',mode:0o600})}
 assert(report.passed);console.log(JSON.stringify({passed:true,checks:report.checks.length}))
}
void main().catch(error=>{console.error('CONTROLLER_DIAGNOSTIC_FAILED:'+String(error.code||error.message).slice(0,96));process.exitCode=1})
