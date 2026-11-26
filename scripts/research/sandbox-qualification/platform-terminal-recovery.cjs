/** Disposable fixture: a new native-lock owner retires original stopped domains only. */
const fs=require('node:fs'),path=require('node:path'),cp=require('node:child_process'),crypto=require('node:crypto'),assert=require('node:assert/strict')
const ROOT='/var/lib/crabot-qualification',TARGET=ROOT+'/platform-runtime-20261126h',STATE=TARGET+'/state',CONTROL='/run/cqplat-control-20261126h',MIB=1048576
const native=require(TARGET+'/native.node'),moduleAt=name=>require(TARGET+'/core/'+name+'.js')
const lockFile=CONTROL+'/service.lock',output=ROOT+'/platform-terminal-recovery-20261126a/report.json'
const hash=file=>crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')
async function main(){
  assert.equal(process.platform,'linux');assert.equal(process.getuid(),0)
  assert.equal(path.dirname(__filename),ROOT+'/platform-terminal-recovery-20261126a')
  assert.equal(fs.readFileSync(ROOT+'/.guest-authorization','utf8'),'crabot-sandbox-qualification-phase1\n7b3bb9e4d16b48a98c6980471dfea91f\n')
  moduleAt('execution-control-listener').verifyExecutionControlDirectory(CONTROL)
  const role=process.argv[2]
  if(role){
    assert(['contender','successor'].includes(role))
    const handle=native.tryFileLock(lockFile,JSON.stringify({pid:process.pid}))
    if(role==='contender')assert(!handle)
    else{assert(handle);native.releaseFileLock(handle)}
    process.stdout.write(role+'-verified\n');return
  }
  assert.equal(fs.readFileSync('/proc/self/cgroup','utf8').trim(),'0::/cqplatform20261126h.slice/cqplatform20261126h-infrastructure.slice/cqplatform20261126h-recovery.service')
  assert(!fs.existsSync(CONTROL+'/service.json'))
  const handle=native.tryFileLock(lockFile,JSON.stringify({pid:process.pid}));assert(handle)
  const report={scope:'new_process_and_native_lock_terminal_metadata_recovery_not_full_core_service',checks:[],samples:[],platform_dispatches:0}
  const before={ledger:hash(STATE+'/resource-commitments.json'),domains:hash(STATE+'/execution-domains.json'),slots:hash(STATE+'/resource-slots.json')}
  const child=role=>cp.execFileSync(process.execPath,[__filename,role],{env:{PATH:'/usr/bin:/bin',LANG:'C'},timeout:5000,maxBuffer:2048,encoding:'utf8'}).trim()
  let backend,failed
  try{
    assert.equal(child('contender'),'contender-verified');report.checks.push('a_second_process_cannot_take_the_live_kernel_lock')
    const config=JSON.parse(fs.readFileSync(STATE+'/fixture.json','utf8')),instance=uid=>crypto.createHash('sha256').update(String(uid)+'\0'+STATE+'/user-'+uid).digest('hex')
    const baselines=config.slots.map(slot=>({baseline_id:slot.baseline_id,instance_id:slot.instance_id,resources:{memory_bytes:slot.parent.memory_bytes,pids:slot.parent.pids}}))
    const capacity={memory_bytes:1296*MIB,pids:386},limits=new Map([62001,62002].map(uid=>[instance(uid),capacity]))
    const {DurableExecutionResourceLedger}=moduleAt('durable-execution-resource-ledger'),{DurableExecutionDomainRegistry}=moduleAt('durable-execution-domain-registry')
    const {LinuxExecutionSlots}=moduleAt('execution-linux-slots'),{LinuxExecutionResourceSupervisor}=moduleAt('execution-linux-resource-supervisor')
    const {LinuxExecutionResources}=moduleAt('execution-linux-resources'),{ExecutionOpenSandboxBackend}=moduleAt('execution-opensandbox-backend')
    const ledger=new DurableExecutionResourceLedger(STATE,capacity,limits,1048576,baselines),domains=new DurableExecutionDomainRegistry(STATE,ledger,1048576)
    const slots=new LinuxExecutionSlots(STATE,ledger,config.slots,65536),supervisor=new LinuxExecutionResourceSupervisor(STATE,slots,config.helper_policy)
    assert.equal(ledger.snapshot().commitments.length,0);assert(slots.snapshot().slots.every(s=>s.lease?.state==='unknown'))
    report.checks.push('original_stopped_records_and_unknown_leases_are_reloaded_under_the_new_owner')
    const platform=new Proxy({close(){}},{get(target,key){if(key==='close')return target.close;return()=>{report.platform_dispatches++;throw new Error('Unexpected platform access during terminal-only recovery')}}})
    const accounts=new Map([62001,62002].map(uid=>[instance(uid),{uid,gid:uid,parent:config.parents[String(uid)],workspaces:new Map([['default',config.workspaces[String(uid)]]])}]))
    const resources=new LinuxExecutionResources({runtime_directory:'/run/cqplat-domains-20261126h',image:config.image,arch:'arm64'},{account:id=>accounts.get(id),profile:()=>undefined},platform,native,slots,supervisor)
    backend=new ExecutionOpenSandboxBackend(STATE+'/plans',platform,resources,()=>{throw new Error('Unexpected business uncertainty callback')})
    const records=domains.snapshot().domains;assert.equal(records.length,2);assert(records.every(r=>r.state==='stopped'&&r.stop_requested))
    const deadline=Date.now()+90000
    for(const record of records){
      for(;;){
        const slot=slots.lookup(record)
        if(!slot)break
        const facts=Object.fromEntries(fs.readFileSync('/sys/fs/cgroup'+slot.parent.cgroup_path+'/cgroup.stat','utf8').trim().split('\n').map(line=>line.split(' ')))
        report.samples.push({domain_id:record.domain_id,dying:Number(facts.nr_dying_descendants),memory_bytes:Number(fs.readFileSync('/sys/fs/cgroup'+slot.parent.cgroup_path+'/memory.current','utf8'))})
        if(facts.nr_descendants==='0'&&facts.nr_dying_descendants==='0'){await backend.retire(record);break}
        assert(Date.now()<deadline,'original kernel controllers have not retired');await new Promise(resolve=>setTimeout(resolve,1000))
      }
    }
    assert(slots.snapshot().slots.every(s=>s.lease===null));assert.equal(report.platform_dispatches,0)
    assert.equal(hash(STATE+'/resource-commitments.json'),before.ledger);assert.equal(hash(STATE+'/execution-domains.json'),before.domains)
    for(const uid of [62001,62002])assert(fs.statSync(config.workspaces[String(uid)].path+'/result.txt').uid===uid)
    assert.equal(fs.readFileSync(config.workspaces['62001'].path+'/result.txt','utf8'),'human-visible-result\nhuman-edit\n')
    report.checks.push('fresh_original_identity_proofs_clear_both_leases_without_platform_requests_or_duplicate_resource_return','original_files_and_durable_ledger_and_domains_are_preserved')
    report.held=ledger.used();assert.deepEqual(report.held,{memory_bytes:16*MIB,pids:2});report.checks.push('only_two_charged_baselines_remain')
  }catch(error){failed=error;report.failure={code:error.code||error.message,location:String(error.stack||'').split('\n').slice(0,4).join('\n')}}
  finally{backend?.close();native.releaseFileLock(handle)}
  if(!failed){assert.equal(child('successor'),'successor-verified');report.checks.push('a_successor_process_takes_the_lock_after_explicit_release')}
  report.passed=!failed;report.before=before
  fs.writeFileSync(output,JSON.stringify(report,null,2)+'\n',{flag:'wx',mode:0o600})
  process.stdout.write(JSON.stringify({passed:report.passed,checks:report.checks.length,platform_dispatches:report.platform_dispatches})+'\n')
  if(failed)throw failed
}
void main().catch(error=>{process.stderr.write('TERMINAL_RECOVERY_FAILED:'+String(error.code||error.message).slice(0,128)+'\n');process.exitCode=1})
