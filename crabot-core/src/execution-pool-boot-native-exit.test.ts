import fs from 'node:fs'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { readExecutionPoolBootNativeExit } from './execution-pool-boot-native-exit.js'
import type { ExecutionPoolBootSlotSource } from './execution-pool-boot-types.js'
import { readExecutionPoolPriorBootNativeExit } from './execution-pool-prior-boot-native-exit.js'
import { readExecutionBootHostAbsence } from './execution-boot-host-absence.js'
import type { ExecutionPoolInstancePriorBootSource } from './execution-pool-prior-boot-types.js'

vi.mock('node:child_process',()=>({execFile:vi.fn()}))
afterEach(()=>vi.restoreAllMocks())
const uuid=(n:number)=>'57000000-0000-4000-8000-'+String(n).padStart(12,'0'),mib=1048576
function profile() {
  const budget=(memory:number,pids:number)=>({memory_bytes:memory*mib,pids,nano_cpus:1000000000})
  const wire={connections:16,connectionsPerUid:4,inFlight:8,inFlightPerUid:3,inFlightPerConnection:3,frameBytes:65536,pendingBytes:131072,
    requestMs:90000,idleMs:120000,requestsPerSecond:100,requestsPerUidSecond:20}
  return {version:1,arch:'arm64',image:'sha256:'+'a'.repeat(64),capacity:{memory_bytes:5120*mib,pids:1024},
    platform:budget(8192,1600),infrastructure:budget(1024,128),helpers:budget(128,32),work_parent:budget(1536,256),
    core_budget:budget(1024,256),work_baseline:{memory_bytes:32*mib,pids:2},work_slots_per_instance:2,
    sandbox_infrastructure:budget(128,16),services:{control:budget(128,24),anchor:budget(32,4),engine:budget(256,32),server:budget(128,24),uplink:budget(32,4)},
    helper_budget:{...budget(64,8),nano_cpus:500000000,timeout_ms:30000},helper_concurrency:2,slots_max_bytes:32768,core_wait_ms:90000,
    state_limits:{database_bytes:1048576,journal_bytes:2097152,record_bytes:32768,records:2048,transaction_bytes:262144,transaction_records:40,cache_bytes:65536,busy_ms:100},
    admission:{total:4,per_instance:2,wait_ms:1000},wire:{control:wire,startup:wire},
    workload:{work:{...budget(1280,192),nano_cpus:500000000},auxiliary:{...budget(128,32),nano_cpus:500000000},runtime_bytes:64*mib}}
}
function fixture(running=false){
  vi.clearAllMocks()
  vi.spyOn(process,'platform','get').mockReturnValue('linux');vi.spyOn(process,'getuid').mockReturnValue(0);vi.spyOn(process,'geteuid').mockReturnValue(0)
  const parent='crabot-execution-cslot1.slice',group='/crabot.slice/crabot-execution.slice/'+parent
  const slot={baseline:{baseline_id:uuid(10),pool_id:uuid(11),slot_id:1,kind:'control' as const,resources:{memory_bytes:128*mib,pids:4},commitment_resources:{memory_bytes:896*mib,pids:252}},
    parent:{parent,cgroup_path:group,memory_bytes:128*mib,pids:4,nano_cpus:1000000000},identity:{boot_id:uuid(1),cgroup_inode:'100',invocation_id:'a'.repeat(32)}}
  const lease={kind:'control' as const,baseline_id:uuid(10),pool_id:uuid(11),slot_id:1,boot_id:uuid(1),lease_id:uuid(12),uid:62001,gid:62001,
    instance_id:'a'.repeat(64),binding_sha256:'b'.repeat(64),startup_id:uuid(13),state:'unknown' as const}
  const helper={parent:{parent:'crabot-execution-helpers.slice',cgroup_path:'/crabot.slice/crabot-execution.slice/crabot-execution-helpers.slice',memory_bytes:128*mib,pids:32,nano_cpus:1000000000},
    budget:{memory_bytes:64*mib,pids:8,nano_cpus:500000000,timeout_ms:5000},slots_max_bytes:32768}
  const unit='crabot-core-'+lease.startup_id.replace(/-/g,'')+'.service',operation=uuid(14),helperUnit='crabot-resource-'+operation.replace(/-/g,'')+'.service'
  const peak={...slot.parent,memory_bytes:1024*mib,pids:256},limits={memory_bytes:peak.memory_bytes,pids:peak.pids,nano_cpus:peak.nano_cpus}
  const birth={startup_id:lease.startup_id,unit,uid:lease.uid,instance_id:lease.instance_id,limits,cgroup_path:group+'/'+unit,
    identity:{...slot.identity,cgroup_inode:'101'},controller:{pid:1200,parent:1,owner:'62001',started:'original-controller',executable:'/opt/crabot/node'}}
  const source:ExecutionPoolBootSlotSource={version:1,slot,lease,core:{version:1,baseline_id:lease.baseline_id,instance_id:lease.instance_id,uid:lease.uid,
    phase:running?'running':'idle',launch:running?{startup_id:lease.startup_id,unit,parent:peak,parent_identity:slot.identity,limits}:null,birth:running?birth:null},
    work_slot:null,domain:null,commitment:null,control_dispatch:{version:1,
      request:{version:1,operation_id:operation,kind:'activate_control',slot,lease:{...lease,state:'committed'},helper:{...helper.budget,unit:helperUnit,cgroup_path:helper.parent.cgroup_path+'/'+helperUnit}},
      phase:running?'retired':'dispatching',helper_invocation_id:running?'d'.repeat(32):null,helper_exit:running?{code:1,status:0,result:'success'}:null,
      observed_result:running?{version:1,operation_id:operation,baseline_id:lease.baseline_id,lease_id:lease.lease_id,helper_invocation_id:'d'.repeat(32),state:'active',memory_current_bytes:0}:null},work_dispatch:null}
  const input={source,node:'/opt/crabot/node',helper,binding:{boot_id:uuid(2),core_id:'c'.repeat(64),profile_sha256:'d'.repeat(64)},
    native:{inspectProcess:vi.fn(()=>null as typeof birth.controller|null)},assertCurrent:vi.fn()}
  const roots=[group,helper.parent.cgroup_path+'/'+helperUnit,...(running?[birth.cgroup_path]:[])]
  const absent=new Set([...roots.map(value=>'/sys/fs/cgroup'+value),...roots.map(value=>'/run/systemd/transient/'+value.split('/').at(-1))])
  vi.spyOn(fs,'lstatSync').mockImplementation(file=>{
    if(absent.has(String(file)))throw Object.assign(new Error('absent fixture'),{code:'ENOENT'})
    return {uid:0,mode:0o755,isDirectory:()=>true} as fs.Stats
  })
  vi.spyOn(fs,'readlinkSync').mockReturnValue('mnt:[1]')
  const files=new Map([['/proc/sys/kernel/random/boot_id',uuid(2)],['/proc/1/mountinfo','1 0 0:1 / / rw - rootfs rootfs rw\n']])
  const fds=new Map<number,{bytes:Buffer;offset:number}>();let fd=10
  vi.spyOn(fs,'openSync').mockImplementation(file=>{const bytes=files.get(String(file));if(bytes===undefined)throw new Error('missing fixture input');fds.set(++fd,{bytes:Buffer.from(bytes),offset:0});return fd})
  vi.spyOn(fs,'fstatSync').mockReturnValue({uid:0,mode:0o644,isFile:()=>true} as fs.Stats)
  vi.spyOn(fs,'readSync').mockImplementation(((descriptor:number,buffer:Buffer,offset:number,length:number)=>{
    const file=fds.get(descriptor)!,count=Math.min(length,file.bytes.length-file.offset);file.bytes.copy(buffer,offset,file.offset,file.offset+count);file.offset+=count;return count
  }) as typeof fs.readSync)
  vi.spyOn(fs,'closeSync').mockImplementation(descriptor=>{fds.delete(descriptor)})
  let beforeReply=()=>{}
  vi.mocked(execFile).mockImplementation(((file:string,args:string[],_options:unknown,done:(error:null,stdout:string,stderr:string)=>void)=>{
    expect(file).toBe('/usr/bin/systemctl');beforeReply()
    const names=args.filter(name=>name.endsWith('.slice')||name.endsWith('.service'))
    done(null,names.map(Id=>Object.entries({Id,LoadState:'not-found',ActiveState:'inactive',FragmentPath:'',ControlGroup:'',InvocationID:'',Job:''}).map(([k,v])=>k+'='+v).join('\n')).join('\n\n'),'')
  }) as typeof execFile)
  return {input,source,roots,absent,files,birth,beforeReply:(effect:()=>void)=>{beforeReply=effect}}
}

describe('pool-scoped Host exit with actual observer code and explicit OS/manager seams',()=>{
  function settlement(running=false) {
    const f=fixture(running),stock={...f.source.slot,identity:{boot_id:uuid(2),cgroup_inode:'200',invocation_id:'e'.repeat(32)}}
    const parsed=profile(),profile_bytes=Buffer.from(JSON.stringify(parsed)+'\n')
    const source:ExecutionPoolInstancePriorBootSource={version:1,uid:62001,gid:62001,
      instance:{instance_id:'a'.repeat(64),limit:{memory_bytes:4096*mib,pids:1024}},
      provision:{version:1,uid:62001,instance_id:'a'.repeat(64),operation_id:uuid(50),binding_sha256:'b'.repeat(64),
        profile_sha256:createHash('sha256').update(JSON.stringify(parsed)).digest('hex'),phase:'prepared'},
      slots:[{stock,source:f.source}]}
    f.absent.delete('/sys/fs/cgroup'+stock.parent.cgroup_path)
    f.absent.delete('/run/systemd/transient/'+stock.parent.parent)
    const input={...f.input,source,profile_bytes,binding:{...f.input.binding,profile_sha256:createHash('sha256').update(profile_bytes).digest('hex')},
      domains:[] as Parameters<typeof readExecutionPoolPriorBootNativeExit>[0]['domains'],
      observeStock:vi.fn(async(value:typeof stock,_current:()=>void)=>structuredClone(value.identity))}
    return {...f,input,source}
  }
  function work(f:ReturnType<typeof settlement>,reserved=false) {
    const parent='crabot-execution-wslot1.slice',group='/crabot.slice/crabot-execution.slice/'+parent
    const slot={baseline:{baseline_id:uuid(21),pool_id:uuid(20),slot_id:1,kind:'work' as const,
      resources:{memory_bytes:32*mib,pids:2},commitment_resources:{memory_bytes:1408*mib,pids:224}},
      parent:{parent,cgroup_path:group,memory_bytes:32*mib,pids:2,nano_cpus:1000000000},
      identity:{boot_id:uuid(3),cgroup_inode:'300',invocation_id:'f'.repeat(32)}}
    const owner={instance_id:'a'.repeat(64),runtime_id:'original-worker'},lease={kind:'work' as const,baseline_id:uuid(21),pool_id:uuid(20),
      slot_id:1,boot_id:uuid(3),lease_id:uuid(24),uid:62001,gid:62001,binding_sha256:'b'.repeat(64),owner,
      domain_id:uuid(22),commitment_id:uuid(23),execution_id:'git'}
    const source:ExecutionPoolBootSlotSource={version:1,slot,lease,core:null,
      domain:{domain_id:lease.domain_id,owner,execution_id:lease.execution_id,commitment_id:lease.commitment_id,
        sandbox_id:reserved?null:uuid(25),state:reserved?'preparing':'ready',stop_requested:false},
      commitment:{commitment_id:lease.commitment_id,owner,execution_id:lease.execution_id,resources:slot.baseline.commitment_resources,state:reserved?'reserved':'committed'},
      work_slot:reserved?null:{baseline_id:lease.baseline_id,instance_id:owner.instance_id,parent:slot.parent,identity:slot.identity,
        lease:{lease_id:lease.lease_id,domain_id:lease.domain_id,owner,execution_id:lease.execution_id,commitment_id:lease.commitment_id,
          resources:slot.baseline.commitment_resources,state:'assigned',resource_floor:null}},
      control_dispatch:null,work_dispatch:null}
    const row={source,stock:{...slot,identity:{boot_id:uuid(2),cgroup_inode:'400',invocation_id:'e'.repeat(32)}}}
    f.source.slots.push(row);f.absent.add('/run/crabot-execution-domains/'+lease.domain_id)
    const unit='crabot-domain-'+lease.domain_id.replace(/-/g,'')+'.slice'
    const limits={domain:{parent:unit,cgroup_path:group+'/'+unit,memory_bytes:1408*mib,pids:224,nano_cpus:1000000000},
      work:{parent:unit.replace('.slice','-work.slice'),cgroup_path:group+'/'+unit+'/'+unit.replace('.slice','-work.slice'),memory_bytes:704*mib,pids:112,nano_cpus:500000000},
      auxiliary:{parent:unit.replace('.slice','-auxiliary.slice'),cgroup_path:group+'/'+unit+'/'+unit.replace('.slice','-auxiliary.slice'),memory_bytes:704*mib,pids:112,nano_cpus:500000000}}
    if(!reserved){
      f.input.domains=[{baseline_id:slot.baseline.baseline_id,domain_id:lease.domain_id,limits}]
      for(const role of Object.values(limits)){
        f.absent.add('/sys/fs/cgroup'+role.cgroup_path);f.absent.add('/run/systemd/transient/'+role.parent)
      }
    }
    return {row,lease,limits}
  }
  it.each([false,true])('brackets original remainder exit with the same current B identity, old Core running=%s',async running=>{
    const f=settlement(running),source=structuredClone(f.source),proof=await readExecutionPoolPriorBootNativeExit(f.input)
    expect(proof.source_sha256).toBe(createHash('sha256').update(JSON.stringify(source)).digest('hex'))
    expect(proof.binding).toEqual(f.input.binding);expect(proof.slots).toHaveLength(1)
    expect(proof.slots[0].identity).toEqual(f.source.slots[0].stock.identity)
    expect(proof.slots[0].host.absent_cgroups).not.toContain('/sys/fs/cgroup'+f.source.slots[0].stock.parent.cgroup_path)
    expect(f.input.observeStock).toHaveBeenCalledTimes(2);expect(f.source).toEqual(source)
  })
  it('never queries all manager units for an idle original control with no remainder subjects',async()=>{
    const f=settlement();f.source.slots[0].source.control_dispatch=null
    const proof=await readExecutionPoolPriorBootNativeExit(f.input)
    expect(proof.slots[0].host.units).toEqual([]);expect(proof.slots[0].host.absent_cgroups).toEqual([])
    expect(execFile).not.toHaveBeenCalled();expect(f.input.observeStock).toHaveBeenCalledTimes(2)
    await expect(readExecutionBootHostAbsence({...f.input,source_boot_id:uuid(1),groups:[],runtime:[],controller:null})).rejects.toThrow('OUTCOME_UNKNOWN')
  })
  it('checks the sealed file bytes and independently the parsed account plan without equating their hashes',async()=>{
    const f=settlement()
    expect(f.input.profile_bytes.at(-1)).toBe(10)
    expect(f.input.binding.profile_sha256).not.toBe(f.source.provision.profile_sha256)
    expect((await readExecutionPoolPriorBootNativeExit(f.input)).binding).toEqual(f.input.binding)
  })
  it.each(['raw_bytes','parsed_plan','oversized','wrong_schema'] as const)('refuses unverified original profile material: %s',async fault=>{
    const f=settlement()
    if(fault==='raw_bytes')f.input.profile_bytes=Buffer.concat([f.input.profile_bytes,Buffer.from(' ')])
    if(fault==='parsed_plan')f.source.provision.profile_sha256='0'.repeat(64)
    if(fault==='oversized')f.input.profile_bytes=Buffer.alloc(32769)
    if(fault==='wrong_schema'){
      f.input.profile_bytes=Buffer.from('{}\n');f.input.binding.profile_sha256=createHash('sha256').update(f.input.profile_bytes).digest('hex')
    }
    await expect(readExecutionPoolPriorBootNativeExit(f.input)).rejects.toThrow('OUTCOME_UNKNOWN')
    expect(f.input.observeStock).not.toHaveBeenCalled()
  })
  it.each([false,true])('binds separate original control/work boots and original role/runtime exit, work reserved=%s',async reserved=>{
    const f=settlement(true),w=work(f,reserved),original=structuredClone(f.source),proof=await readExecutionPoolPriorBootNativeExit(f.input)
    expect(proof.slots.map(p=>p.host.source_boot_id)).toEqual([uuid(1),uuid(3)])
    expect(proof.slots[1].host.absent_runtime).toEqual(['/run/crabot-execution-domains/'+w.lease.domain_id])
    expect(proof.slots[1].host.absent_cgroups).toHaveLength(reserved?0:3)
    expect(f.input.observeStock).toHaveBeenCalledTimes(4);expect(f.source).toEqual(original)
  })
  it('keeps a previous renter idle metadata row distinct from an unclaimed reserved work lease',async()=>{
    const f=settlement(),w=work(f,true)
    w.row.source.work_slot={baseline_id:w.lease.baseline_id,instance_id:'b'.repeat(64),parent:w.row.source.slot.parent,
      identity:w.row.source.slot.identity,lease:null}
    const before=structuredClone(f.source),proof=await readExecutionPoolPriorBootNativeExit(f.input)
    expect(proof.slots[1].host.absent_cgroups).toEqual([]);expect(f.source).toEqual(before)
  })
  it.each(['missing_roles','wrong_aggregate','foreign_parent','live_role','runtime_left','duplicate_scope','wrong_uid'] as const)(
    'refuses an unqualified work remainder %s without changing original C or lease',async fault=>{
      const f=settlement(),w=work(f),original=structuredClone(w.row.source)
      if(fault==='missing_roles')f.input.domains=[]
      if(fault==='wrong_aggregate')w.limits.domain.memory_bytes++
      if(fault==='foreign_parent')w.limits.work.cgroup_path='/crabot.slice/foreign.slice/'+w.limits.work.parent
      if(fault==='live_role'){
        f.absent.delete('/sys/fs/cgroup'+w.limits.domain.cgroup_path)
        f.absent.delete('/sys/fs/cgroup'+w.limits.work.cgroup_path)
      }
      if(fault==='runtime_left')f.absent.delete('/run/crabot-execution-domains/'+w.lease.domain_id)
      if(fault==='duplicate_scope')f.input.domains=[...f.input.domains,...f.input.domains]
      if(fault==='wrong_uid')w.row.source.lease!.uid=62002
      const before=structuredClone(f.source)
      await expect(readExecutionPoolPriorBootNativeExit(f.input)).rejects.toThrow('OUTCOME_UNKNOWN')
      expect(f.source).toEqual(before);expect(w.row.source.commitment).toEqual(original.commitment)
    })
  it.each(['wrong_first_stock','changed_second_stock','stock_refusal','old_controller','old_helper','changed_kernel','revoked','wrong_profile'] as const)(
    'keeps original debt and produces no proof for %s',async fault=>{
      const f=settlement(true),before=structuredClone(f.source)
      if(fault==='wrong_first_stock')f.input.observeStock.mockResolvedValueOnce({...f.source.slots[0].stock.identity,cgroup_inode:'999'})
      if(fault==='changed_second_stock')f.input.observeStock.mockResolvedValueOnce(f.source.slots[0].stock.identity).mockResolvedValueOnce({...f.source.slots[0].stock.identity,invocation_id:'f'.repeat(32)})
      if(fault==='stock_refusal')f.input.observeStock.mockRejectedValueOnce(new Error('B not empty or limits not original'))
      if(fault==='old_controller')f.input.native.inspectProcess.mockReturnValue(f.birth.controller)
      if(fault==='old_helper')f.absent.delete('/sys/fs/cgroup'+f.roots[1])
      if(fault==='changed_kernel')f.beforeReply(()=>f.files.set('/proc/sys/kernel/random/boot_id',uuid(3)))
      if(fault==='revoked')f.beforeReply(()=>f.input.assertCurrent.mockImplementation(()=>{throw new Error('owner lost')}))
      if(fault==='wrong_profile')f.input.binding.profile_sha256='f'.repeat(64)
      await expect(readExecutionPoolPriorBootNativeExit(f.input)).rejects.toThrow();expect(f.source).toEqual(before)
    })
  it.each([false,true])('binds exact original control/helper scopes and retains charged source running=%s',async running=>{
    const f=fixture(running),original=structuredClone(f.source),result=await readExecutionPoolBootNativeExit(f.input)
    expect(result.source_sha256).toBe(createHash('sha256').update(JSON.stringify(original)).digest('hex'))
    expect(result.absent_cgroups).toEqual(f.roots.map(value=>'/sys/fs/cgroup'+value).sort())
    expect(result.units.map(row=>row.Id)).toEqual(f.roots.map(value=>value.split('/').at(-1)!).sort())
    expect(result.absent_runtime).toEqual([]);expect(f.source).toEqual(original);expect(f.source.lease).not.toBeNull()
  })

  it.each(['same_boot','retained_parent','retained_helper','retained_controller','changed_kernel','revoked_owner'] as const)('refuses %s without converting the old C or metadata',async fault=>{
    const f=fixture(true),original=structuredClone(f.source)
    if(fault==='same_boot')f.input.binding.boot_id=uuid(1)
    if(fault==='retained_parent')f.absent.delete('/sys/fs/cgroup'+f.roots[0])
    if(fault==='retained_helper')f.absent.delete('/sys/fs/cgroup'+f.roots[1])
    if(fault==='retained_controller')f.input.native.inspectProcess.mockReturnValue(f.birth.controller)
    if(fault==='changed_kernel')f.beforeReply(()=>f.files.set('/proc/sys/kernel/random/boot_id',uuid(3)))
    if(fault==='revoked_owner')f.beforeReply(()=>f.input.assertCurrent.mockImplementation(()=>{throw new Error('owner lost')}))
    await expect(readExecutionPoolBootNativeExit(f.input)).rejects.toThrow();expect(f.source).toEqual(original)
  })
})
