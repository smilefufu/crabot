import fs from 'node:fs'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { readExecutionPoolBootNativeExit } from './execution-pool-boot-native-exit.js'
import type { ExecutionPoolBootSlotSource } from './execution-pool-boot-types.js'

vi.mock('node:child_process',()=>({execFile:vi.fn()}))
afterEach(()=>vi.restoreAllMocks())
const uuid=(n:number)=>'57000000-0000-4000-8000-'+String(n).padStart(12,'0'),mib=1048576
function fixture(running=false){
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
