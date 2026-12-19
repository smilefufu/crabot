/** Actual factory/retirement components only; no engine, ledger credit, Core or model. */
const fs=require('node:fs'),assert=require('node:assert/strict'),crypto=require('node:crypto'),cp=require('node:child_process')
const root='/var/lib/crabot-qualification',target=root+'/execution-transient-20261126',runtime='/run/cqretire20261126'
assert.equal(process.platform,'linux');assert.equal(process.getuid(),0);assert.equal(__dirname,target)
assert.equal(fs.readFileSync(root+'/.guest-authorization','utf8'),'crabot-sandbox-qualification-phase1\n'+fs.readFileSync('/etc/machine-id','utf8').trim()+'\n')
const {LinuxExecutionResources}=require('./modules/execution-linux-resources.js')
const {linuxExecutionDomainLimit}=require('./modules/execution-linux-observer.js')
const prefix='cqretire20261126',MIB=1048576,payload=prefix+'-payload.service'
const command=(file,args)=>cp.execFileSync(file,args,{encoding:'utf8',timeout:5000,maxBuffer:16384,env:{PATH:'/usr/bin:/bin:/usr/sbin:/sbin',LANG:'C'}}).trim()
const system=args=>command('/usr/bin/systemctl',args)
const read=(role,name)=>fs.readFileSync('/sys/fs/cgroup'+role.cgroup_path+'/'+name,'utf8').trim()
const hash=file=>crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')
const report={scope:'real_factory_transient_retirement_components_only',boot:fs.readFileSync('/proc/sys/kernel/random/boot_id','utf8').trim(),checks:[],cycles:[],
  engine_started:false,ledger_credit_issued:false,resource_return_qualified:false,full_core_qualified:false}
const check=name=>report.checks.push(name),parents=[],domains=[]
let resources,payloadAttempted=false
function createParent(unit,memory,pids,cpu){
  const properties=[['MemoryAccounting','b','true'],['CPUAccounting','b','true'],['TasksAccounting','b','true'],['MemoryMax','t',String(memory)],
    ['MemorySwapMax','t','0'],['TasksMax','t',String(pids)],['CPUQuotaPerSecUSec','t',String(cpu/1000)],['CPUQuotaPeriodUSec','t','100000'],
    ['StopWhenUnneeded','b','false'],['CollectMode','s','inactive-or-failed']]
  command('/usr/bin/busctl',['--system','call','org.freedesktop.systemd1','/org/freedesktop/systemd1','org.freedesktop.systemd1.Manager','StartTransientUnit',
    'ssa(sv)a(sa(sv))',unit,'fail',String(properties.length),...properties.flat(),'0'])
  system(['start',unit]);const parent={parent:unit,cgroup_path:system(['show',unit,'--property=ControlGroup','--value']),memory_bytes:memory,nano_cpus:cpu,pids}
  parents.push(parent);return parent
}
function collected(role){
  return ['/sys/fs/cgroup'+role.cgroup_path,'/run/systemd/transient/'+role.parent,'/run/systemd/transient/'+role.parent+'.d','/run/systemd/system.control/'+role.parent+'.d'].every(name=>!fs.existsSync(name))
}
function verify(plan){
  for(const role of [linuxExecutionDomainLimit(plan),plan.roles.work,plan.roles.auxiliary]){
    const facts=Object.fromEntries(system(['show',role.parent,'--property=Id','--property=Job','--property=Transient','--property=FragmentPath','--property=ControlGroup']).split('\n').map(line=>line.split('=')))
    assert.equal(facts.Id,role.parent);assert.equal(facts.Job,'');assert.equal(facts.Transient,'yes');assert.equal(facts.FragmentPath,'/run/systemd/transient/'+role.parent);assert.equal(facts.ControlGroup,role.cgroup_path)
    assert.equal(read(role,'memory.max'),String(role.memory_bytes));assert.equal(read(role,'memory.swap.max'),'0');assert.equal(read(role,'pids.max'),String(role.pids))
    assert.equal(read(role,'cpu.max'),String(role.nano_cpus/10000)+' 100000')
    assert(!fs.existsSync('/run/systemd/system.control/'+role.parent+'.d'))
  }
}
async function main(){
  assert(!fs.existsSync(runtime));fs.mkdirSync(runtime,{mode:0o700})
  const original=root+'/execution-backend-20261125/workspaces/62001/work/result.txt',originalHash=hash(original)
  try{
    createParent(prefix+'.slice',256*MIB,96,1000000000)
    const accounts=new Map(['a','b'].map((id,index)=>{
      const uid=62001+index,volume=root+'/execution-backend-20261125/workspaces/'+uid
      return [id,{uid,gid:uid,parent:createParent(prefix+'-'+id+'.slice',128*MIB,32,500000000),
        workspaces:new Map([['default',{path:volume+'/work',volume,max_bytes:256*MIB,max_inodes:16384}]])}]
    }))
    const profile={work:{memory_bytes:64*MIB,nano_cpus:250000000,pids:16},auxiliary:{memory_bytes:32*MIB,nano_cpus:100000000,pids:8},disk_bytes:64*MIB,runtime_bytes:8*MIB}
    resources=new LinuxExecutionResources({runtime_directory:runtime,image:'sha256:'+'1'.repeat(64),arch:'arm64'},
      {account:id=>accounts.get(id),profile:()=>profile},{},{inspectPeer:()=>null,inspectProcess:()=>null})
    const prepare=async(id,index)=>{
      const record={domain_id:'70000000-0000-4000-8000-0000000001'+String(index).padStart(2,'0'),owner:{instance_id:id,runtime_id:'retirement-fixture'},
        execution_id:'cycle-'+index,commitment_id:'commit-'+index,sandbox_id:null,state:'preparing',stop_requested:false}
      const prepared=await resources.prepare({uid:accounts.get(id).uid,owner:record.owner,isCurrent:()=>true},{execution_id:record.execution_id,profile_id:'normal',workspace_id:'default'})
      const plan=prepared.plan(record),entry={record,plan,retired:false};domains.push(entry)
      await prepared.materialize(record,plan);verify(plan);return entry
    }
    const b=await prepare('b',0)
    payloadAttempted=true
    command('/usr/bin/systemd-run',['--quiet','--collect','--unit='+payload,'--slice='+b.plan.roles.work.parent,'--property=MemoryMax=16M','--property=MemorySwapMax=0',
      '--property=TasksMax=8','--property=CPUQuota=10%','--property=RuntimeMaxSec=45','/usr/bin/setpriv','--reuid=62002','--regid=62002','--clear-groups','/usr/bin/sleep','40'])
    const pid=Number(system(['show',payload,'--property=MainPID','--value']));assert(pid>1)
    assert.match(fs.readFileSync('/proc/'+pid+'/status','utf8'),/Uid:\s+62002\s+62002\s+62002\s+62002/)
    assert.equal(fs.readFileSync('/proc/'+pid+'/cgroup','utf8').trim(),'0::'+b.plan.roles.work.cgroup_path+'/'+payload)
    check('real_B_payload_born_with_original_UID_inside_verified_limits')
    for(let cycle=1;cycle<=3;cycle++){
      const a=await prepare('a',cycle),domain=linuxExecutionDomainLimit(a.plan)
      await resources.dispose(a.record,a.plan)
      const memory=Number(read(domain,'memory.current'))
      // Component-only maintenance: a synthetic stopped record exercises metadata retirement, not production ledger release.
      await resources.retire({...a.record,state:'stopped'},a.plan);a.retired=true
      assert([a.plan.roles.work,a.plan.roles.auxiliary,domain].every(collected))
      verify(b.plan);assert.equal(system(['is-active',payload]),'active')
      assert.equal(Number(system(['show',payload,'--property=MainPID','--value'])),pid)
      assert.equal(hash(original),originalHash)
      report.cycles.push({cycle,actual_domain_memory_before_component_retirement:memory,all_original_unit_metadata_collected:true,B_same_payload_continued:true,original_result_unchanged:true})
    }
    check('three_actual_factory_cycles_retired_without_per_domain_property_files')
    check('B_same_nonroot_payload_and_limits_preserved_after_each_A_retirement')
  }catch(error){report.failure={code:error.code??error.name,message:error.message};throw error}
  finally{
    try{
      if(payloadAttempted)system(['stop',payload])
      for(const entry of [...domains].reverse())if(!entry.retired){await resources.dispose(entry.record,entry.plan);await resources.retire({...entry.record,state:'stopped'},entry.plan)}
      assert(domains.every(entry=>[entry.plan.roles.work,entry.plan.roles.auxiliary,linuxExecutionDomainLimit(entry.plan)].every(collected)))
      for(const role of [...parents].reverse()){assert(read(role,'cgroup.events').split('\n').includes('populated 0'));system(['stop',role.parent])}
      assert(parents.every(collected));assert.deepEqual(fs.readdirSync(runtime),[]);fs.rmdirSync(runtime)
      report.test_units_mounts_and_runtime_retired=true;check('all_test_owned_transient_definitions_and_cgroups_collected')
    }catch(error){report.cleanup_failure={code:error.code??error.name,message:error.message};process.exitCode=1}
    fs.writeFileSync(target+'/report.json',JSON.stringify(report,null,2)+'\n',{mode:0o600,flag:'wx'})
  }
  console.log(JSON.stringify(report))
}
main().catch(error=>{console.error(error.code??error.name);process.exitCode=1})
