/** Disposable VM: new OS-lock owner reuses original idle Core journals; no Core/business replay. */
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto'),assert=require('node:assert/strict'),cp=require('node:child_process')
const TARGET=path.dirname(__filename),ORIGINAL='/var/lib/crabot-qualification/managed-core-launch-20261126h',state=ORIGINAL+'/state'
const NODE='/var/lib/crabot-qualification/core-offline/tools/node-v22.22.3-linux-arm64/bin/node',native=require(TARGET+'/native.node')
const {DurableExecutionResourceLedger}=require(TARGET+'/core/durable-execution-resource-ledger.js')
const {LinuxExecutionSlots}=require(TARGET+'/core/execution-linux-slots.js'),{LinuxExecutionResourceSupervisor}=require(TARGET+'/core/execution-linux-resource-supervisor.js')
const read=p=>fs.readFileSync(p,'utf8').trim(),hash=b=>crypto.createHash('sha256').update(b).digest('hex'),json=p=>JSON.parse(read(p))
const execute=cp.execFile;let launches=0
cp.execFile=(file,args,options,callback)=>{if(file==='/usr/bin/systemd-run')launches++;return execute(file,args,options,callback)}
async function main(){
 assert.equal(process.getuid(),0);assert.equal(read('/var/lib/crabot-qualification/.guest-authorization'),'crabot-sandbox-qualification-phase1\n7b3bb9e4d16b48a98c6980471dfea91f')
 const setup=json(ORIGINAL+'/setup.json'),manifest=json(TARGET+'/manifest.json');assert.equal(read('/proc/sys/kernel/random/boot_id'),setup.identity.boot_id)
 for(const [name,digest]of Object.entries(manifest.files))assert.equal(hash(fs.readFileSync(TARGET+'/'+name)),digest)
 const lock=native.tryFileLock(state+'/owner.lock',JSON.stringify({pid:process.pid}));assert(lock)
 const report={scope:'new_root_owner_original_control_reclaim_only_no_Core_or_business_replay',checks:[]}
 try{
  const snapshot=json(state+'/resource-commitments.json'),baselines=snapshot.baselines,ledger=new DurableExecutionResourceLedger(state,{memory_bytes:268435456,pids:64},
   new Map(baselines.map(b=>[b.instance_id,{memory_bytes:134217728,pids:32}])),16384,baselines)
  const slots=new LinuxExecutionSlots(state,ledger,[],16384),controls=setup.slots.map((value,i)=>({...value,baseline_id:baselines[i].baseline_id,instance_id:baselines[i].instance_id,uid:setup.accounts[i].uid}))
  const names=['resource-commitments.json','resource-slots.json',...controls.map(slot=>'core-'+slot.baseline_id+'.json')]
  const before=Object.fromEntries(names.map(n=>[n,hash(fs.readFileSync(state+'/'+n))])),files=setup.accounts.map(a=>a.data_dir+'/startup.json'),fileHashes=files.map(f=>hash(fs.readFileSync(f)))
  for(const slot of controls)assert.equal(json(state+'/core-'+slot.baseline_id+'.json').phase,'idle')
  const policy={parent:setup.helper_parent,budget:{memory_bytes:67108864,nano_cpus:250000000,pids:8,timeout_ms:8000},max_in_flight:1,slots_max_bytes:16384,
   node_path:NODE,node_sha256:'41c1ec75816937af3893453a82b1535c566c65b682c67fbc59a0546b27c027bd',program_path:TARGET+'/core/execution-linux-resource-helper-main.js',program_sha256:manifest.files['core/execution-linux-resource-helper-main.js']}
  const supervisor=new LinuxExecutionResourceSupervisor(state,slots,policy,controls)
  report.checks.push('new_process_holds_original_kernel_lock_and_loads_original_idle_Core_and_B_journals')
  for(const slot of controls)await supervisor.prepareControl(slot.baseline_id)
  report.targets=controls.map(slot=>{const group='/sys/fs/cgroup'+slot.parent.cgroup_path;assert.equal(fs.statSync(group,{bigint:true}).ino.toString(),slot.identity.cgroup_inode)
   const value={baseline_id:slot.baseline_id,memory_current:read(group+'/memory.current'),stat:read(group+'/cgroup.stat'),events:read(group+'/cgroup.events')}
   assert(value.stat.includes('nr_dying_descendants 0'));assert(value.events.includes('populated 0'));return value})
  assert.deepEqual(Object.fromEntries(names.map(n=>[n,hash(fs.readFileSync(state+'/'+n))])),before)
  assert.deepEqual(files.map(f=>hash(fs.readFileSync(f))),fileHashes);assert(launches<=2)
  for(const slot of controls){const p=state+'/core-dispatch-'+slot.baseline_id+'.json';if(fs.existsSync(p))assert.equal(json(p).phase,'retired')}
  assert.deepEqual(ledger.used(),{memory_bytes:268435456,pids:64});report.helper_launches=launches
  report.checks.push('both_original_parents_reusable_only_after_actual_kernel_retirement')
  report.checks.push('original_Core_and_work_slot_journals_and_two_B_budgets_unchanged')
  report.checks.push('files_preserved_and_all_new_helper_attempts_actually_retired')
  report.passed=true
 }catch(error){report.passed=false;report.failure={code:error.code||error.message,stack:String(error.stack||'').split('\n').slice(0,4).join('\n')}}
 finally{fs.writeFileSync(TARGET+'/report.json',JSON.stringify(report,null,2)+'\n',{mode:0o600,flag:'wx'});native.releaseFileLock(lock)}
 assert(report.passed);console.log(JSON.stringify({passed:true,checks:report.checks.length,helper_launches:launches}))
}
void main().catch(error=>{process.stderr.write('CONTROL_PARENT_RECOVERY_FAILED:'+String(error.code||error.message).slice(0,128)+'\n');process.exitCode=1})
