/** Disposable VM only: product launcher/ledger/journal with controller/Core stand-ins. */
const fs=require('node:fs'),path=require('node:path'),cp=require('node:child_process'),assert=require('node:assert/strict'),crypto=require('node:crypto')
const ROOT='/var/lib/crabot-qualification',TARGET=path.dirname(__filename),NODE=ROOT+'/core-offline/tools/node-v22.22.3-linux-arm64/bin/node'
// Only synthetic initialization commands in this disposable fixture; the
// product keeps errors sanitized. Capture a bounded local diagnostic on failure.
const execute=cp.execFile
cp.execFile=(file,args,options,callback)=>execute(file,args,options,(error,stdout,stderr)=>{
 if(error)fs.writeFileSync(TARGET+'/command-failure.json',JSON.stringify({program:file,operation:args.includes('StartTransientUnit')?'StartTransientUnit':args[0],exit_code:error.code,stderr:String(stderr).slice(0,2048)})+'\n',{mode:0o600})
 callback(error,stdout,stderr)
})
const read=file=>fs.readFileSync(file,'utf8').trim(),hash=bytes=>crypto.createHash('sha256').update(bytes).digest('hex')
function hashFile(file){const fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW),digest=crypto.createHash('sha256');try{const info=fs.fstatSync(fd);assert(info.isFile()&&info.size>0&&info.size<=256*1024*1024);const bytes=Buffer.alloc(65536);let count=0,total=0;while((count=fs.readSync(fd,bytes,0,bytes.length,null))>0){total+=count;assert(total<=256*1024*1024);digest.update(bytes.subarray(0,count))}assert.equal(total,info.size);return digest.digest('hex')}finally{fs.closeSync(fd)}}
const {LinuxExecutionManagedCoreLauncher}=require(TARGET+'/core/execution-managed-core-launcher.js')
const {LinuxExecutionManagedCoreAuthority}=require(TARGET+'/core/execution-managed-core-authority.js')
const {ExecutionControlAuthority}=require(TARGET+'/core/execution-control-authority.js')
const {PrivateExecutionJournal}=require(TARGET+'/core/private-execution-journal.js')
const {LinuxExecutionResourceSupervisor}=require(TARGET+'/core/execution-linux-resource-supervisor.js')
const {LinuxExecutionSlots}=require(TARGET+'/core/execution-linux-slots.js')
const {DurableExecutionResourceLedger}=require(TARGET+'/core/durable-execution-resource-ledger.js'),native=require(TARGET+'/native.node')
const command=(file,args)=>cp.execFileSync(file,args,{env:{PATH:'/usr/bin:/bin',LANG:'C'},cwd:'/',timeout:5000,maxBuffer:8192,encoding:'utf8'}).trim()
async function main(){
 assert.equal(process.getuid(),0);assert.equal(process.platform,'linux');assert(TARGET.startsWith(ROOT+'/managed-core-launch-20261126'))
 assert.equal(read(ROOT+'/.guest-authorization'),'crabot-sandbox-qualification-phase1\n7b3bb9e4d16b48a98c6980471dfea91f')
 const setup=JSON.parse(read(TARGET+'/setup.json')),state=TARGET+'/state',manifest=JSON.parse(read(TARGET+'/manifest.json'))
 for(const [name,digest]of Object.entries(manifest.files))assert.equal(hash(fs.readFileSync(TARGET+'/'+name)),digest)
 assert.equal(hashFile(NODE),'41c1ec75816937af3893453a82b1535c566c65b682c67fbc59a0546b27c027bd')
 const owner=native.inspectProcess(process.pid),lock=native.tryFileLock(state+'/owner.lock',JSON.stringify({pid:process.pid}));assert(lock)
 const same=(a,b)=>b&&['pid','parent','owner','executable','started'].every(k=>a[k]===b[k])
 let active=true;const assertOwner=()=>assert(active&&same(owner,native.inspectProcess(process.pid)))
 const accounts=setup.accounts,baselineIds=['a0000000-0000-4000-8000-000000000001','b0000000-0000-4000-8000-000000000001']
 const instances=accounts.map(a=>hash(a.uid+'\0'+a.data_dir)),budgets=accounts.map((a,i)=>({baseline_id:baselineIds[i],instance_id:instances[i],resources:{memory_bytes:134217728,pids:32}}))
 DurableExecutionResourceLedger.initialize(state,budgets)
 const ledger=new DurableExecutionResourceLedger(state,{memory_bytes:268435456,pids:64},new Map(instances.map(id=>[id,{memory_bytes:134217728,pids:32}])),16384,budgets)
 const originalLedger=hash(fs.readFileSync(state+'/resource-commitments.json'))
 const report={scope:'product_launcher_control_reclaim_and_real_systemd_two_UID_standins_not_installed_Core_or_final_profile',checks:[],originals:[]},launchers=[]
 let supervisor
 function make(i){
  const a=accounts[i],id=instances[i],file='core-'+baselineIds[i]+'.json'
  const config={baseline_id:baselineIds[i],instance_id:id,account:a,node:NODE,controller_entry:TARGET+'/controller.cjs',core_entry:TARGET+'/core-entry.cjs',
   wait_ms:15000,launch:{parent:setup.slots[i].parent,parent_identity:setup.slots[i].identity,limits:{memory_bytes:134217728,nano_cpus:500000000,pids:32}}}
  return new LinuxExecutionManagedCoreLauncher(config,new PrivateExecutionJournal(state,file,16384),{native,ledger,assertOwner,
   prepareParent:async(record,launch)=>{assertOwner();assert.equal(record.baseline_id,baselineIds[i]);assert.deepEqual(launch.parent,setup.slots[i].parent);assert.deepEqual(launch.parent_identity,setup.slots[i].identity);await supervisor.prepareControl(record.baseline_id);assertOwner();return true},
   qualifyInstallation:async()=>{for(const n of ['controller.cjs','core-entry.cjs'])assert.equal(hash(fs.readFileSync(TARGET+'/'+n)),manifest.files[n]);return true},
   verifyAccount:value=>{
    const row=command('/usr/bin/getent',['passwd',a.user]).split(':')
    return JSON.stringify(value)===JSON.stringify(a)&&row.length===7&&row[0]===a.user&&Number(row[2])===a.uid&&Number(row[3])===a.gid&&row[5]===a.home
   }})
 }
 function core(birth){const pids=read('/sys/fs/cgroup'+birth.cgroup_path+'/cgroup.procs').split('\n').map(Number);return pids.map(pid=>native.inspectProcess(pid)).find(p=>p.parent===birth.controller.pid&&native.inspectProcessArguments(p.pid)[1]===TARGET+'/core-entry.cjs')}
 let outsider
 try{
  LinuxExecutionSlots.initialize(state,[])
  const slots=new LinuxExecutionSlots(state,ledger,[],16384),controls=setup.slots.map((value,i)=>({...value,baseline_id:baselineIds[i],instance_id:instances[i],uid:accounts[i].uid}))
  const helperPolicy={parent:setup.helper_parent,budget:{memory_bytes:67108864,nano_cpus:250000000,pids:8,timeout_ms:8000},max_in_flight:1,slots_max_bytes:16384,
   node_path:NODE,node_sha256:'41c1ec75816937af3893453a82b1535c566c65b682c67fbc59a0546b27c027bd',program_path:TARGET+'/core/execution-linux-resource-helper-main.js',program_sha256:manifest.files['core/execution-linux-resource-helper-main.js']}
  supervisor=new LinuxExecutionResourceSupervisor(state,slots,helperPolicy,controls)
  for(let i=0;i<accounts.length;i++){
   const a=accounts[i];PrivateExecutionJournal.initialize(state,'core-'+baselineIds[i]+'.json',{version:1,baseline_id:baselineIds[i],instance_id:instances[i],uid:a.uid,phase:'idle',launch:null,birth:null})
   launchers.push(make(i));const birth=await launchers[i].start();report.originals.push(birth)
   const observed=JSON.parse(read(a.data_dir+'/startup.json'));assert.equal(observed.uid,a.uid);assert.equal(observed.home,a.home);assert.equal(observed.data_dir,a.data_dir)
   assert.deepEqual(observed.limits,{memory:'134217728',swap:'0',pids:'32',cpu:'50000 100000'});assert.equal(observed.no_new_privileges,'1')
   assert.equal(observed.argv[1],TARGET+'/controller.cjs');assert(!observed.env_keys.includes('CQ_ROOT_SECRET'));assert(!observed.env_keys.includes('NODE_OPTIONS'))
   report.checks.push('UID_'+a.uid+'_first_controller_JS_already_has_fixed_budget_clean_environment_and_literal_data_path')
  }
  const birthA=report.originals[0],birthB=report.originals[1],peerA=core(birthA),peerB=core(birthB)
  const lookup=id=>launchers.map(l=>l.lookup(id)).find(Boolean),birthAuthority=new LinuxExecutionManagedCoreAuthority(native,lookup,NODE,TARGET+'/controller.cjs',TARGET+'/core-entry.cjs')
  const authority=new ExecutionControlAuthority(native,()=>accounts,NODE,TARGET+'/core-entry.cjs',setup.identity.boot_id,birthAuthority.verify)
  assert.equal(authority.authorize(peerA).owner.instance_id,instances[0]);assert.equal(authority.authorize(peerB).owner.instance_id,instances[1])
  report.checks.push('both_original_UID_Core_children_pass_product_native_control_authority')
  outsider=cp.spawn('/usr/bin/setpriv',['--reuid=62001','--regid=62001','--clear-groups','--',NODE,TARGET+'/core-entry.cjs'],{env:{PATH:'/usr/bin:/bin'},stdio:'ignore'})
  await new Promise((resolve,reject)=>{outsider.once('spawn',resolve);outsider.once('error',reject)})
  await new Promise(resolve=>setTimeout(resolve,100));assert.throws(()=>authority.authorize(native.inspectProcess(outsider.pid)),/UNAUTHORIZED/)
  report.checks.push('same_UID_exact_Node_and_Core_argv_outside_original_controller_rejected')
  const stopStarted=Date.now();await launchers[0].stop(birthA.startup_id);report.graceful_stop_ms=Date.now()-stopStarted
  assert(report.graceful_stop_ms>5000);report.checks.push('normal_graceful_stop_longer_than_command_timeout_finishes_without_forcing_or_resending')
  assert.equal(launchers[0].snapshot().phase,'idle');assert.throws(()=>authority.authorize(peerA),/UNAUTHORIZED/)
  assert(same(peerB,native.inspectProcess(peerB.pid)));assert.equal(authority.authorize(peerB).owner.instance_id,instances[1])
  report.checks.push('precise_A_stop_revokes_old_Core_and_keeps_B_original_process_authorized')
  launchers[0]=make(0);const replacement=await launchers[0].start();assert.notEqual(replacement.startup_id,birthA.startup_id)
  assert.notEqual(replacement.controller.started,birthA.controller.started);assert(same(peerB,native.inspectProcess(peerB.pid)))
  report.checks.push('A_reuses_same_fixed_record_with_new_native_startup_while_B_continues')
  await launchers[0].stop(replacement.startup_id);await launchers[1].stop(birthB.startup_id)
  const fileHashes=accounts.map(a=>hash(fs.readFileSync(a.data_dir+'/startup.json')))
  for(const baseline of baselineIds)await supervisor.prepareControl(baseline)
  assert.deepEqual(accounts.map(a=>hash(fs.readFileSync(a.data_dir+'/startup.json'))),fileHashes)
  const attempts=fs.readdirSync(state).filter(n=>/^core-dispatch-/.test(n)).map(n=>JSON.parse(read(state+'/'+n)))
  assert(attempts.length>=1&&attempts.length<=2);assert(attempts.every(value=>value.phase==='retired'))
  report.control_cleanup_attempts=attempts.map(value=>({baseline_id:value.request.slot.baseline_id,phase:value.phase,helper_exit:value.helper_exit,observed_result:value.observed_result}))
  report.checks.push('product_control_preparation_reclaims_original_idle_parents_and_retires_helpers_without_touching_files')
  assert.equal(hash(fs.readFileSync(state+'/resource-commitments.json')),originalLedger);assert.deepEqual(ledger.used(),{memory_bytes:268435456,pids:64})
  assert.equal(fs.readdirSync(state).filter(n=>/^core-[a-f0-9-]{36}\.json$/.test(n)).length,2)
  report.checks.push('three_startups_leave_two_idle_fixed_records_and_exactly_two_charged_baselines')
  report.passed=true
 }catch(error){report.passed=false;report.failure={code:error.code||error.message,stack:String(error.stack||'').split('\n').slice(0,4).join('\n')}}
 finally{
  if(outsider&&outsider.exitCode===null&&outsider.signalCode===null){const p=native.inspectProcess(outsider.pid);if(p&&p.parent===process.pid&&p.owner==='62001')outsider.kill('SIGTERM');await new Promise(resolve=>outsider.once('exit',resolve))}
  report.final_records=launchers.map(l=>l.snapshot());fs.writeFileSync(TARGET+'/report.json',JSON.stringify(report,null,2)+'\n',{mode:0o600,flag:'wx'})
  active=false;native.releaseFileLock(lock)
 }
 assert(report.passed);console.log(JSON.stringify({passed:true,checks:report.checks.length,scope:report.scope}))
}
void main().catch(error=>{process.stderr.write('MANAGED_CORE_LAUNCH_FAILED:'+String(error.code||error.message).slice(0,128)+'\n');process.exitCode=1})
