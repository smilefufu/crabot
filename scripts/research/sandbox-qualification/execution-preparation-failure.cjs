/** Bounded disposable-VM fault injection. No engine, real Core, model or business POST. */
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict'),crypto=require('node:crypto'),cp=require('node:child_process')
const root='/var/lib/crabot-qualification',target=root+'/execution-preparation-20261126'
assert.equal(process.platform,'linux');assert.equal(process.getuid(),0);assert.equal(__dirname,target)
assert.equal(fs.readFileSync(root+'/.guest-authorization','utf8'),'crabot-sandbox-qualification-phase1\n'+fs.readFileSync('/etc/machine-id','utf8').trim()+'\n')
const {LinuxExecutionResources}=require('./modules/execution-linux-resources.js')
const {ExecutionOpenSandboxBackend}=require('./modules/execution-opensandbox-backend.js')
const {linuxExecutionDomainLimit}=require('./modules/execution-linux-observer.js')
const runtime='/run/cqprep20261126',plans=target+'/plans',parentUnit='cqprep20261126.slice',MIB=1048576
const command=(file,args)=>cp.execFileSync(file,args,{encoding:'utf8',timeout:5000,maxBuffer:16384,env:{PATH:'/usr/bin:/bin:/usr/sbin:/sbin',LANG:'C'}}).trim()
const system=args=>command('/usr/bin/systemctl',args)
const read=(group,name)=>fs.readFileSync('/sys/fs/cgroup'+group+'/'+name,'utf8').trim()
const mounted=directory=>fs.readFileSync('/proc/self/mountinfo','utf8').split('\n').some(line=>line.split(' ')[4]===directory)
const hash=file=>crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')
const report={scope:'real_preparation_failure_components_only',boot:fs.readFileSync('/proc/sys/kernel/random/boot_id','utf8').trim(),checks:[],cases:[],engine_started:false,full_core_qualified:false,service_recovery_qualified:false,resource_return_qualified:false,runtime_unit_properties_retired:false}
const check=name=>report.checks.push(name)
const originalExecFile=cp.execFile,originalFile=root+'/execution-backend-20261125/workspaces/62001/work/result.txt'
let parentPath,parentStarted=false
const cleanupPlans=[]
async function main(){
  assert(!fs.existsSync(runtime));fs.mkdirSync(runtime,{mode:0o700});fs.mkdirSync(plans,{mode:0o700})
  const originalHash=hash(originalFile)
  const calls={create:0,remove:0,inventory:0}
  const platform={createSandbox:async()=>{calls.create++;throw new Error('POST_must_not_run')},deleteSandbox:async()=>{calls.remove++;throw new Error('DELETE_must_not_run')},
    containers:async()=>{calls.inventory++;throw new Error('inventory_not_needed_for_unattempted_preparation')},close:()=>{}}
  try{
    const properties=[['MemoryAccounting','b','true'],['CPUAccounting','b','true'],['TasksAccounting','b','true'],['MemoryMax','t',String(192*MIB)],
      ['MemorySwapMax','t','0'],['TasksMax','t','64'],['CPUQuotaPerSecUSec','t','500000'],['CPUQuotaPeriodUSec','t','100000'],
      ['StopWhenUnneeded','b','false'],['CollectMode','s','inactive-or-failed']]
    command('/usr/bin/busctl',['--system','call','org.freedesktop.systemd1','/org/freedesktop/systemd1','org.freedesktop.systemd1.Manager','StartTransientUnit',
      'ssa(sv)a(sa(sv))',parentUnit,'fail',String(properties.length),...properties.flat(),'0'])
    system(['start',parentUnit]);parentStarted=true
    parentPath=system(['show',parentUnit,'--property=ControlGroup','--value'])
    const volume=root+'/execution-backend-20261125/workspaces/62001'
    const account={uid:62001,gid:62001,parent:{parent:parentUnit,cgroup_path:parentPath,memory_bytes:192*MIB,nano_cpus:500000000,pids:64},
      workspaces:new Map([['default',{path:volume+'/work',volume,max_bytes:256*MIB,max_inodes:16384}]])}
    const profile={work:{memory_bytes:64*MIB,nano_cpus:250000000,pids:16},auxiliary:{memory_bytes:32*MIB,nano_cpus:100000000,pids:8},disk_bytes:64*MIB,runtime_bytes:8*MIB}
    for(const [index,fault] of ['auxiliary_start','second_mount','revoked_after_prepare','pending_job'].entries()){
      let current=true
      const record={domain_id:'70000000-0000-4000-8000-0000000000f'+String(index+1),owner:{instance_id:'a',runtime_id:'preparation-fixture'},
        execution_id:fault,commitment_id:'commit-'+fault,sandbox_id:null,state:'preparing',stop_requested:false}
      const resources=new LinuxExecutionResources({runtime_directory:runtime,image:'sha256:'+'1'.repeat(64),arch:'arm64'},
        {account:()=>account,profile:()=>profile},platform,{inspectPeer:()=>null,inspectProcess:()=>null})
      const backend=new ExecutionOpenSandboxBackend(plans,platform,resources,()=>{})
      const context={uid:62001,owner:record.owner,isCurrent:()=>current}
      const prepare=resources.prepare.bind(resources)
      resources.prepare=async(...args)=>{
        const prepared=await prepare(...args),materialize=prepared.materialize
        prepared.materialize=async(...actual)=>{
          const stage=JSON.parse(fs.readFileSync(plans+'/creation-'+record.domain_id+'.json','utf8'))
          assert.equal(stage.phase,'preparing');assert(fs.existsSync(plans+'/domain-'+record.domain_id+'.json'))
          await materialize(...actual)
          if(fault==='revoked_after_prepare'||fault==='pending_job')current=false
        }
        return prepared
      }
      const prepared=await backend.prepare(context,{execution_id:fault,profile_id:'normal',workspace_id:'default'})
      const domainDirectory=runtime+'/'+record.domain_id
      cp.execFile=function(file,args,options,callback){
        const auxiliary=parentUnit.slice(0,-6)+'-'+record.domain_id.replace(/-/g,'')+'-auxiliary.slice'
        if(fault==='auxiliary_start'&&file==='/usr/bin/busctl'&&args[5]==='StartTransientUnit'&&args[7]===auxiliary
          ||fault==='second_mount'&&file==='/usr/bin/mount'&&args.at(-1)===domainDirectory+'/runtime'){
          queueMicrotask(()=>callback(Object.assign(new Error('fixed_fixture_failure'),{code:'EACCES'}),'',''));return
        }
        return originalExecFile.call(this,file,args,options,callback)
      }
      const preparedOnly=fault==='revoked_after_prepare'||fault==='pending_job'
      try{await assert.rejects(prepared.create(record,()=>{throw new Error('unexpected_sandbox_id')},()=>assert(current)),error=>error.code===(preparedOnly?'STALE_INSTANCE':'NOT_READY'))}
      finally{prepared.releasePreparation();cp.execFile=originalExecFile}
      const plan=JSON.parse(fs.readFileSync(plans+'/domain-'+record.domain_id+'.json','utf8'))
      cleanupPlans.push({record,plan,resources})
      const stage=JSON.parse(fs.readFileSync(plans+'/creation-'+record.domain_id+'.json','utf8'))
      const expected=preparedOnly?'prepared':'preparing';assert.equal(stage.phase,expected)
      const replacement=new ExecutionOpenSandboxBackend(plans,platform,resources,()=>{})
      if(!preparedOnly){
        const unknown=await replacement.stop(record)
        assert.equal(unknown.state,'unknown');assert.equal(unknown.creation_settled,false)
        if(fault==='second_mount')assert(mounted(domainDirectory+'/io'))
        check(fault+'_restored_creator_unknown_does_not_cleanup')
      }
      if(fault==='auxiliary_start'){
        assert(!fs.existsSync('/sys/fs/cgroup'+plan.roles.auxiliary.cgroup_path))
        await assert.rejects(resources.inspect(record,plan,[]),error=>error.code==='OUTCOME_UNKNOWN')
        check('missing_role_is_not_accepted_by_running_domain_observer')
      }
      if(fault==='pending_job'){
        cp.execFile=function(file,args,options,callback){
          if(file==='/usr/bin/systemctl'&&args[0]==='show'&&args.includes('--property=Job')){
            const output=system(args).replace(/^Job=$/m,'Job=999')
            queueMicrotask(()=>callback(null,output,''));return
          }
          return originalExecFile.call(this,file,args,options,callback)
        }
        try{
          await assert.rejects(replacement.stop(record),error=>error.code==='OUTCOME_UNKNOWN')
          assert(mounted(domainDirectory+'/io'));assert(mounted(domainDirectory+'/runtime'))
          check('injected_pending_job_prevents_cleanup_of_real_prepared_mounts')
        }finally{cp.execFile=originalExecFile}
      }
      const result=await (preparedOnly?replacement:backend).stop(record)
      assert.equal(result.state,'stopped');assert.equal(result.creation_settled,true);assert.equal(result.ownership_verified,true)
      assert(!mounted(domainDirectory+'/io'));assert(!mounted(domainDirectory+'/runtime'));assert(!fs.existsSync(domainDirectory))
      const domain=linuxExecutionDomainLimit(plan)
      assert(read(domain.cgroup_path,'cgroup.events').split('\n').includes('populated 0'))
      report.cases.push({fault,phase:stage.phase,temporary_mounts_removed:true,domain_anchor_preserved:true,
        actual_memory_current:Number(read(domain.cgroup_path,'memory.current')),resources_reclaimed:result.resources_reclaimed})
      check(fault+'_exact_preparation_cleanup_without_platform_dispatch')
    }
    assert.deepEqual(calls,{create:0,remove:0,inventory:0});assert.equal(hash(originalFile),originalHash)
    check('no_platform_mutations_or_inventory_and_original_workspace_result_unchanged')
  }catch(error){report.failure={code:error.code??error.name,message:error.message};throw error}
  finally{
    cp.execFile=originalExecFile
    try{
      // Explicit disposable-test maintenance; no ledger or product resource credit is issued here.
      for(const {record,plan,resources} of cleanupPlans)await resources.retire({...record,state:'stopped'},plan)
      if(parentStarted){assert(read(parentPath,'cgroup.events').split('\n').includes('populated 0'));system(['stop',parentUnit])}
      assert.deepEqual(fs.readdirSync(runtime),[]);fs.rmdirSync(runtime)
      report.test_scopes_retired=true
      for(const {plan} of cleanupPlans)for(const role of [plan.roles.work,plan.roles.auxiliary,linuxExecutionDomainLimit(plan)]){
        for(const name of ['/sys/fs/cgroup'+role.cgroup_path,'/run/systemd/transient/'+role.parent,'/run/systemd/transient/'+role.parent+'.d','/run/systemd/system.control/'+role.parent+'.d'])assert(!fs.existsSync(name))
      }
      report.runtime_unit_properties_retired=true
    }catch(error){report.cleanup_failure={code:error.code??error.name,message:error.message};process.exitCode=1}
    fs.writeFileSync(target+'/report.json',JSON.stringify(report,null,2)+'\n',{mode:0o600,flag:'wx'})
  }
  console.log(JSON.stringify(report))
}
main().catch(error=>{console.error(error.code??error.name);process.exitCode=1})
