// Disposable VM publication checks only. Synthetic services never accept business frames.
const fs=require('node:fs'),cp=require('node:child_process'),assert=require('node:assert/strict')
const root='/var/lib/crabot-qualification',target=__dirname,node=process.execPath
const native=require(root+'/source-core-mm-20261126c/source/scripts/lib/process-identity.cjs')
const {listenExecutionServices}=require(target+'/execution-service-listener.js')
const {verifyExecutionControlDirectory}=require(target+'/execution-control-listener.js')
const directories=['/run/crabot-execution-control','/run/crabot-execution-startup']
const read=file=>fs.readFileSync(file,'utf8').trim()
async function main(){
 assert.equal(process.getuid(),0)
 assert.equal(fs.readFileSync(root+'/.guest-authorization','utf8'),'crabot-sandbox-qualification-phase1\n7b3bb9e4d16b48a98c6980471dfea91f\n')
 const boot=read('/proc/sys/kernel/random/boot_id'),group='/sys/fs/cgroup'+read('/proc/self/cgroup').slice(3)
 for(const[name,value]of Object.entries({'memory.max':'268435456','memory.swap.max':'0','pids.max':'32','cpu.max':'25000 100000'}))assert.equal(read(group+'/'+name),value)
 const report={scope:'actual_Root_OS_lock_and_publication_only_synthetic_services_no_Core_backend_or_business',boot,checks:[]}
 let service,inspections=0,locks=0,factories=0,accepts=0
 const inspect={...native,inspectProcess(pid){inspections++;return native.inspectProcess(pid)},tryFileLock(...args){locks++;return native.tryFileLock(...args)}}
 const factory=()=>{factories++;const surface=()=>({accept(socket){accepts++;socket.destroy()},async close(){}});return {control:surface(),startup:surface(),async close(){}}}
 try{
  for(const directory of directories){assert(!fs.existsSync(directory));fs.mkdirSync(directory,{mode:0o711});fs.chmodSync(directory,0o711)}
  for(const directory of directories){
   fs.chmodSync(directory,0o700)
   await assert.rejects(listenExecutionServices(inspect,factory),error=>error.message==='Execution control directory is not accessible to instance users: '+directory)
   assert.equal(inspections,0);assert.equal(locks,0);assert.equal(factories,0);assert.deepEqual(fs.readdirSync(directory),[])
   assert.equal(fs.statSync(directory).mode&0o777,0o700);fs.chmodSync(directory,0o711)
  }
  report.checks.push('each_actual_0700_surface_rejected_before_native_lock_private_factory_or_permission_change')
  const parent=target+'/ancestor',child=parent+'/public';fs.mkdirSync(parent,{mode:0o700});fs.mkdirSync(child,{mode:0o711});fs.chmodSync(child,0o711)
  assert.throws(()=>verifyExecutionControlDirectory(child),error=>error.message==='Execution control directory is not accessible to instance users: '+parent)
  assert.equal(fs.statSync(parent).mode&0o777,0o700);fs.chmodSync(parent,0o711);verifyExecutionControlDirectory(child)
  report.checks.push('actual_private_ancestor_rejected_without_chmod_while_original_0711_is_accepted')
  service=await listenExecutionServices(inspect,factory);assert.equal(factories,1);assert.equal(locks,1)
  const actor=`const fs=require('node:fs'),net=require('node:net');const directories=JSON.parse(process.argv[1]);void(async()=>{for(const d of directories){const p=JSON.parse(fs.readFileSync(d+'/service.json','utf8'));await new Promise((resolve,reject)=>{const s=net.createConnection(d+'/'+p.socket_name);s.on('error',reject);s.on('connect',()=>{s.end();resolve()})})}console.log('both-publications-readable-and-connectable')})().catch(()=>process.exit(1));`
  for(const uid of [62001,62002]){
   const result=await new Promise((resolve,reject)=>cp.execFile('/usr/bin/setpriv',['--reuid='+uid,'--regid='+uid,'--clear-groups','--',node,'-e',actor,JSON.stringify(directories)],
    {env:{PATH:'/usr/bin:/bin'},timeout:5000,maxBuffer:8192,encoding:'utf8'},(error,stdout)=>error?reject(error):resolve(stdout.trim())))
   assert.equal(result,'both-publications-readable-and-connectable')
  }
  assert.equal(accepts,4)
  for(const directory of directories){assert.equal(fs.statSync(directory).mode&0o777,0o711);assert.equal(fs.statSync(directory+'/service.json').mode&0o777,0o644)}
  report.checks.push('both_real_locked_employee_UIDs_read_descriptors_and_connect_through_unchanged_0711_directories')
  await service.close();service=undefined
  assert.deepEqual(fs.readdirSync(directories[0]),['service.lock']);assert.deepEqual(fs.readdirSync(directories[1]),[])
  const again=native.tryFileLock(directories[0]+'/service.lock',JSON.stringify({pid:process.pid}));assert(again);native.releaseFileLock(again)
  report.checks.push('both_actual_sockets_and_descriptors_retired_and_original_native_OS_lock_reacquired_then_released')
  report.passed=true
 }catch(error){report.passed=false;report.failure={code:error.code||error.message,stack:String(error.stack||'').split('\n').slice(0,6).join('\n')}}
 finally{if(service)try{await service.close()}catch{report.close_unknown=true}
  fs.writeFileSync(target+'/report.json',JSON.stringify(report,null,2)+'\n',{flag:'wx',mode:0o600})}
 assert(report.passed);console.log(JSON.stringify({passed:true,checks:report.checks.length}))
}
void main().catch(error=>{console.error('PUBLICATION_ACCESS_FAILED:'+String(error.code||error.message).slice(0,96));process.exitCode=1})
