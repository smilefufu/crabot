/** Disposable VM: real systemd controller/Core stand-ins, native birth readback only. */
const fs=require('node:fs'),path=require('node:path'),cp=require('node:child_process'),assert=require('node:assert/strict')
const ROOT='/var/lib/crabot-qualification',TARGET=path.dirname(__filename),UNIT='cqmanagedbirth20261126c-controller.service'
const NODE=ROOT+'/core-offline/tools/node-v22.22.3-linux-arm64/bin/node',STARTUP='d0000000-0000-4000-8000-000000000001',INSTANCE='a'.repeat(64)
const native=require(TARGET+'/native.node'),{LinuxExecutionManagedCoreAuthority}=require(TARGET+'/core/execution-managed-core-authority.js')
const execute=cp.execFileSync;let managerReads=0
cp.execFileSync=(file,args,options)=>{if(file==='/usr/bin/systemctl'&&args.includes('--property=MemoryMax'))managerReads++;return execute(file,args,options)}
const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms)),read=file=>fs.readFileSync(file,'utf8').trim()
const command=(file,args)=>cp.execFileSync(file,args,{env:{PATH:'/usr/bin:/bin',LANG:'C'},cwd:'/',timeout:5000,maxBuffer:8192,encoding:'utf8'}).trim()
const facts=()=>Object.fromEntries(command('/usr/bin/systemctl',['show',UNIT,...['Id','LoadState','InvocationID','ControlGroup','MainPID','Job','ActiveState','SubState'].map(p=>'--property='+p)]).split('\n').map(line=>{const i=line.indexOf('=');return[line.slice(0,i),line.slice(i+1)]}))
async function main(){
 assert.equal(process.getuid(),0);assert.equal(process.platform,'linux');assert.equal(TARGET,ROOT+'/managed-core-birth-20261126c')
 assert.equal(read(ROOT+'/.guest-authorization'),'crabot-sandbox-qualification-phase1\n7b3bb9e4d16b48a98c6980471dfea91f')
 const report={scope:'real_systemd_birth_and_limits_readback_not_installed_crabot_startup',checks:[]};let child
 const info=facts();assert.equal(info.LoadState,'loaded');assert.equal(info.Job,'');assert.equal(info.SubState,'running')
 const controller=native.inspectProcess(Number(info.MainPID));assert.equal(controller.owner,'62001');assert.equal(controller.parent,1)
 const group='/sys/fs/cgroup'+info.ControlGroup;let peer;const deadline=Date.now()+5000
 while(!peer){
  const pids=read(group+'/cgroup.procs').split('\n').filter(Boolean).map(Number)
  peer=pids.map(pid=>native.inspectProcess(pid)).find(value=>value.parent===controller.pid&&native.inspectProcessArguments(value.pid)[1]===TARGET+'/core-entry.cjs')
  if(!peer){assert(Date.now()<deadline);await pause(30)}
 }
 const birth={instance_id:INSTANCE,uid:62001,startup_id:STARTUP,unit:UNIT,cgroup_path:info.ControlGroup,
  identity:{boot_id:read('/proc/sys/kernel/random/boot_id'),cgroup_inode:fs.statSync(group,{bigint:true}).ino.toString(),invocation_id:info.InvocationID},
  limits:{memory_bytes:134217728,nano_cpus:500000000,pids:32},controller}
 const authority=new LinuxExecutionManagedCoreAuthority(native,()=>birth,NODE,TARGET+'/controller.cjs',TARGET+'/core-entry.cjs')
 try{
  assert(authority.verify(peer,INSTANCE));report.checks.push('original_systemd_controller_and_direct_Core_child_pass_native_budget_and_identity_readback')
  report.original={controller,core:peer,identity:birth.identity,group:info.ControlGroup}
  const measured=Date.now();for(let n=0;n<10;n++)assert(authority.verify(peer,INSTANCE));report.readback_sample={calls:10,elapsed_ms:Date.now()-measured,manager_reads_including_first_attestation:managerReads}
  report.limits={memory:read(group+'/memory.max'),swap:read(group+'/memory.swap.max'),pids:read(group+'/pids.max'),cpu:read(group+'/cpu.max')}
  child=cp.spawn('/usr/bin/setpriv',['--reuid=62001','--regid=62001','--clear-groups','--',NODE,TARGET+'/core-entry.cjs'],{env:{PATH:'/usr/bin:/bin',LANG:'C',CQ_BIRTH_EXPECTED_GROUP:'/system.slice/cqmanagedbirth20261126c-driver.service'},stdio:'ignore'})
  child.on('error',()=>{});let outsider;const until=Date.now()+5000
  while(!outsider){
   try{const value=native.inspectProcess(child.pid);if(value.owner==='62001'&&value.executable===NODE&&native.inspectProcessArguments(value.pid)[1]===TARGET+'/core-entry.cjs')outsider=value}catch{}
   if(!outsider){assert(Date.now()<until);await pause(30)}
  }
  assert(!authority.verify(outsider,INSTANCE));report.checks.push('same_uid_and_exact_Core_argv_outside_the_original_controller_is_rejected')
  const old=clone=>Object.assign({},birth,clone)
  assert(!new LinuxExecutionManagedCoreAuthority(native,()=>old({startup_id:'e0000000-0000-4000-8000-000000000001'}),NODE,TARGET+'/controller.cjs',TARGET+'/core-entry.cjs').verify(peer,INSTANCE))
  report.checks.push('root_record_with_a_wrong_startup_nonce_does_not_replace_actual_manager_identity')
  // Change only the original transient unit, to a lower hard bound. No global or persistent property file.
  assert.equal(facts().InvocationID,info.InvocationID)
  const encoded=Array.from(Buffer.from(UNIT),byte=>/[A-Za-z0-9]/.test(String.fromCharCode(byte))?String.fromCharCode(byte):'_'+byte.toString(16).padStart(2,'0')).join('')
  command('/usr/bin/busctl',['--system','call','org.freedesktop.systemd1','/org/freedesktop/systemd1/unit/'+encoded,'org.freedesktop.systemd1.Unit','SetProperties','ba(sv)','true','1','MemoryMax','t','117440512'])
  assert.equal(read(group+'/memory.max'),'117440512');assert(!authority.verify(peer,INSTANCE))
  report.checks.push('an_actual_kernel_and_manager_budget_change_invalidates_the_original_birth')
  report.passed=true
 }catch(error){report.passed=false;report.failure={code:error.code||error.message,location:String(error.stack||'').split('\n').slice(0,4).join('\n')}}
 finally{
  if(child){const value=native.inspectProcess(child.pid);if(value&&value.parent===process.pid&&value.owner==='62001')child.kill('SIGTERM');await new Promise(resolve=>{if(child.exitCode!==null||child.signalCode!==null)resolve();else child.once('exit',resolve)})}
  fs.writeFileSync(TARGET+'/report.json',JSON.stringify(report,null,2)+'\n',{mode:0o600,flag:'wx'})
 }
 assert(report.passed);console.log(JSON.stringify({passed:true,checks:report.checks.length,scope:report.scope}))
}
void main().catch(error=>{process.stderr.write('MANAGED_BIRTH_FAILED:'+String(error.code||error.message).slice(0,128)+'\n');process.exitCode=1})
