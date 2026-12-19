/** Actual factory/kernel limits only. No engine, model, IPC service or business payload. */
const fs=require('node:fs')
const path=require('node:path')
const assert=require('node:assert/strict')
const {execFileSync}=require('node:child_process')
const root='/var/lib/crabot-qualification',target=root+'/execution-aggregate-20261125'
assert.equal(process.platform,'linux');assert.equal(process.getuid(),0);assert.equal(__dirname,target)
assert.equal(fs.readFileSync(root+'/.guest-authorization','utf8'),'crabot-sandbox-qualification-phase1\n'+fs.readFileSync('/etc/machine-id','utf8').trim()+'\n')
const {LinuxExecutionResources}=require('./modules/execution-linux-resources.js')
const {linuxExecutionDomainLimit}=require('./modules/execution-linux-observer.js')
const runtime='/run/cqaggregate20261125',parentUnit='cqaggregate20261125.slice',payloadUnit='cqaggregate20261125-payload.service'
const MIB=1048576
const command=(file,args)=>execFileSync(file,args,{encoding:'utf8',timeout:5000,maxBuffer:16384,env:{PATH:'/usr/bin:/bin:/usr/sbin:/sbin',LANG:'C'}}).trim()
const system=(args)=>command('/usr/bin/systemctl',args)
const read=(group,name)=>fs.readFileSync('/sys/fs/cgroup'+group+'/'+name,'utf8').trim()
const record={domain_id:'70000000-0000-4000-8000-0000000000a1',owner:{instance_id:'a',runtime_id:'aggregate-fixture'},execution_id:'limits',commitment_id:'aggregate-fixture',sandbox_id:null,state:'preparing',stop_requested:false}
const report={scope:'factory_aggregate_limits_not_full_backend',boot:fs.readFileSync('/proc/sys/kernel/random/boot_id','utf8').trim(),checks:[],engine_started:false,native_observer_qualification:false,resource_return_qualified:false}
const check=(name)=>report.checks.push(name)
const profile={work:{memory_bytes:64*MIB,nano_cpus:250000000,pids:16},auxiliary:{memory_bytes:32*MIB,nano_cpus:100000000,pids:8},disk_bytes:64*MIB,runtime_bytes:8*MIB}
let resources,plan,parentPath,parentStarted=false,payloadAttempted=false
async function main(){
  assert(!fs.existsSync(runtime));fs.mkdirSync(runtime,{mode:0o700})
  try{
    system(['start',parentUnit]);parentStarted=true
    system(['set-property','--runtime',parentUnit,'MemoryMax='+192*MIB,'MemorySwapMax=0','TasksMax=64','CPUQuota=50%','CPUQuotaPeriodSec=100ms'])
    parentPath=system(['show',parentUnit,'--property=ControlGroup','--value'])
    const volume=root+'/execution-backend-20261125/workspaces/62001'
    const account={uid:62001,gid:62001,parent:{parent:parentUnit,cgroup_path:parentPath,memory_bytes:192*MIB,nano_cpus:500000000,pids:64},
      workspaces:new Map([['default',{path:volume+'/work',volume,max_bytes:256*MIB,max_inodes:16384}]])}
    const profiles=new Map([['normal',profile],['bad_memory',{...profile,auxiliary:{...profile.auxiliary,memory_bytes:144*MIB}}],
      ['bad_pids',{...profile,work:{...profile.work,pids:40},auxiliary:{...profile.auxiliary,pids:40}}]])
    // The native and platform stubs are not used: this test claims no running-container verification.
    resources=new LinuxExecutionResources({runtime_directory:runtime,image:'sha256:'+'1'.repeat(64),arch:'arm64'},
      {account:()=>account,profile:id=>profiles.get(id)},{},{inspectPeer:()=>null,inspectProcess:()=>null})
    const context={uid:62001,owner:record.owner,isCurrent:()=>true}
    for(const id of ['bad_memory','bad_pids']){
      await assert.rejects(resources.prepare(context,{execution_id:'invalid',profile_id:id,workspace_id:'default'}),error=>error.code==='NOT_READY')
    }
    assert.deepEqual(fs.readdirSync(runtime),[]);check('aggregate_over_instance_profile_rejected_before_preparation')
    const prepared=await resources.prepare(context,{execution_id:record.execution_id,profile_id:'normal',workspace_id:'default'})
    assert.deepEqual(prepared.resources,{memory_bytes:96*MIB,pids:24})
    plan=prepared.plan(record)
    await prepared.materialize(record,plan)
    const domain=linuxExecutionDomainLimit(plan)
    const expected=[['domain',domain,'35000 100000'],['work',plan.roles.work,'25000 100000'],['auxiliary',plan.roles.auxiliary,'10000 100000']]
    report.limits={}
    for(const [name,role,cpu] of expected){
      const actual={memory_max:read(role.cgroup_path,'memory.max'),swap_max:read(role.cgroup_path,'memory.swap.max'),pids_max:read(role.cgroup_path,'pids.max'),cpu_max:read(role.cgroup_path,'cpu.max')}
      assert.equal(actual.memory_max,String(role.memory_bytes));assert.equal(actual.swap_max,'0');assert.equal(actual.pids_max,String(role.pids));assert.equal(actual.cpu_max,cpu)
      report.limits[name]=actual
    }
    check('aggregate_and_both_role_hard_limits_read_back_before_payload')
    payloadAttempted=true
    command('/usr/bin/systemd-run',['--quiet','--collect','--unit='+payloadUnit,'--slice='+plan.roles.work.parent,'--property=MemoryMax=64M','--property=MemorySwapMax=0',
      '--property=TasksMax=16','--property=CPUQuota=25%','--property=RuntimeMaxSec=30','/usr/bin/setpriv','--reuid=62001','--regid=62001','--clear-groups','/usr/bin/sleep','20'])
    const pid=Number(system(['show',payloadUnit,'--property=MainPID','--value']))
    assert(Number.isSafeInteger(pid)&&pid>1)
    const status=fs.readFileSync('/proc/'+pid+'/status','utf8')
    assert.match(status,/Uid:\s+62001\s+62001\s+62001\s+62001/)
    const membership=fs.readFileSync('/proc/'+pid+'/cgroup','utf8').trim()
    assert.equal(membership,'0::'+plan.roles.work.cgroup_path+'/'+payloadUnit)
    assert(read(domain.cgroup_path,'cgroup.events').split('\n').includes('populated 1'))
    check('actual_nonroot_payload_born_below_verified_aggregate_and_work_limits')
    system(['stop',payloadUnit]);payloadAttempted=false
    assert(read(domain.cgroup_path,'cgroup.events').split('\n').includes('populated 0'))
    check('exact_payload_stopped_and_domain_tree_empty')
  }catch(error){report.failure={code:error.code??error.name,message:error.message};throw error}
  finally{
    try{
      if(payloadAttempted)system(['stop',payloadUnit])
      if(plan){await resources.dispose(record,plan);await resources.retire({...record,state:'stopped'},plan)}
      if(parentStarted){assert(read(parentPath,'cgroup.events').split('\n').includes('populated 0'));system(['stop',parentUnit])}
      if(fs.existsSync(runtime)){assert.deepEqual(fs.readdirSync(runtime),[]);fs.rmdirSync(runtime)}
      check('exact_scopes_and_temporary_mounts_retired_without_resource_credit_claim')
      report.cleanup_completed=true
    }catch(error){report.cleanup_failure={code:error.code??error.name,message:error.message};process.exitCode=1}
    fs.writeFileSync(path.join(target,'report.json'),JSON.stringify(report,null,2)+'\n',{mode:0o600,flag:'wx'})
  }
  console.log(JSON.stringify(report))
}
main().catch(error=>{console.error(error.code??error.name);process.exitCode=1})
