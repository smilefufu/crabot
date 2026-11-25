import fs from 'node:fs'
import { execFile } from 'node:child_process'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { LinuxExecutionResources } from './execution-linux-resources.js'
import { linuxExecutionDomainLimit } from './execution-linux-observer.js'
import type { ExecutionDomainRecord } from './execution-domain-types.js'
import type { OpenSandboxExecutionPlan } from './execution-opensandbox-types.js'
import type { ExecutionOpenSandboxClient } from './execution-opensandbox-client.js'

vi.mock('node:child_process',()=>({execFile:vi.fn()}))
afterEach(()=>{vi.restoreAllMocks();vi.useRealTimers()})

function fixture() {
  vi.spyOn(process,'platform','get').mockReturnValue('linux');vi.spyOn(process,'getuid').mockReturnValue(0)
  const record:ExecutionDomainRecord={domain_id:'70000000-0000-4000-8000-000000000001',owner:{instance_id:'a',runtime_id:'one'},
    execution_id:'work',commitment_id:'commit',sandbox_id:null,state:'stopped',stop_requested:true}
  const unit='crabot-a-'+record.domain_id.replace(/-/g,''),group='/crabot.slice/crabot-a.slice/'+unit+'.slice'
  const role=(name:string)=>({parent:unit+'-'+name+'.slice',cgroup_path:group+'/'+unit+'-'+name+'.slice',memory_bytes:1048576,nano_cpus:250000000,pids:16})
  const plan:OpenSandboxExecutionPlan={version:1,domain_id:record.domain_id,owner:{...record.owner},execution_id:record.execution_id,
    commitment_id:record.commitment_id,request_json:'{}',workload_uid:62001,workload_gid:62001,roles:{work:role('work'),auxiliary:role('auxiliary')}}
  const roles=[plan.roles.work,plan.roles.auxiliary,linuxExecutionDomainLimit(plan)]
  const nodes=new Map<string,fs.Stats>(),files=new Map<string,string>(),descriptors=new Map<number,{data:Buffer;offset:number}>()
  const directory={uid:0,mode:0o40755,isDirectory:()=>true} as fs.Stats
  const fragment={uid:0,mode:0o100644,nlink:1,size:512,isFile:()=>true} as fs.Stats
  for(const name of ['/','/run','/run/cqresources','/run/systemd','/run/systemd/transient'])nodes.set(name,directory)
  const facts=new Map(roles.map(role=>[role.parent,{Id:role.parent,Job:'',Transient:'yes',FragmentPath:'/run/systemd/transient/'+role.parent,ControlGroup:role.cgroup_path}]))
  for(const role of roles) {
    nodes.set('/sys/fs/cgroup'+role.cgroup_path,directory);nodes.set(facts.get(role.parent)!.FragmentPath,{...fragment} as fs.Stats)
    files.set('/sys/fs/cgroup'+role.cgroup_path+'/cgroup.events','populated 0\nfrozen 0')
  }
  vi.spyOn(fs,'realpathSync').mockImplementation(file=>String(file))
  vi.spyOn(fs,'lstatSync').mockImplementation(file=>{const value=nodes.get(String(file));if(value)return value;throw Object.assign(new Error('missing fixture fact'),{code:'ENOENT'})})
  let next=10
  vi.spyOn(fs,'openSync').mockImplementation(file=>{const value=files.get(String(file));if(value===undefined)throw new Error('missing kernel fact');const fd=next++;descriptors.set(fd,{data:Buffer.from(value),offset:0});return fd})
  vi.spyOn(fs,'fstatSync').mockImplementation(()=>({isFile:()=>true}) as fs.Stats)
  vi.spyOn(fs,'readSync').mockImplementation(((fd:number,buffer:Buffer,offset:number,length:number)=>{const value=descriptors.get(fd)!;const size=Math.min(length,value.data.length-value.offset);value.data.copy(buffer,offset,value.offset,value.offset+size);value.offset+=size;return size}) as typeof fs.readSync)
  vi.spyOn(fs,'closeSync').mockImplementation(fd=>{descriptors.delete(fd)})
  const stopped:string[]=[],commands:Array<{file:string;args:string[]}>=[]
  let keepFragment=false,stopFailure=false,showOutput:((output:string)=>string)|undefined
  const collect=(unit:string)=>{
    const fact=facts.get(unit)!
    nodes.delete('/sys/fs/cgroup'+fact.ControlGroup)
    if(!keepFragment)nodes.delete(fact.FragmentPath)
  }
  vi.mocked(execFile).mockImplementation(((file:string,args:string[],_options:unknown,callback:(error:Error|null,stdout:string)=>void)=>{
    commands.push({file,args})
    if(file!=='/usr/bin/systemctl')throw new Error('unexpected executable')
    if(args[0]==='show') {
      const output=args.filter(arg=>!arg.startsWith('--')&&arg!=='show').map(unit=>Object.entries(facts.get(unit)!).map(([key,value])=>key+'='+value).join('\n')).join('\n\n')
      callback(null,showOutput?showOutput(output):output)
    }else if(args[0]==='stop') {
      if(stopFailure)callback(new Error('stop failed'),'')
      else{stopped.push(args[1]);collect(args[1]);callback(null,'')}
    }else throw new Error('unexpected systemctl operation')
    return {} as ReturnType<typeof execFile>
  }) as typeof execFile)
  const resources=new LinuxExecutionResources({runtime_directory:'/run/cqresources',image:'sha256:'+'1'.repeat(64),arch:'arm64'},
    {account:()=>undefined,profile:()=>undefined},{} as ExecutionOpenSandboxClient,{inspectPeer:()=>null,inspectProcess:()=>null})
  return {record,plan,roles,nodes,files,facts,commands,stopped,resources,collect,fragment,directory,
    keep:()=>{keepFragment=true},failStop:()=>{stopFailure=true},alterOutput:(change:(output:string)=>string)=>{showOutput=change}}
}

describe('Linux execution transient unit retirement',()=>{
  it('stops only the original empty work, auxiliary and aggregate units',async()=>{
    const f=fixture();f.nodes.set('/run/systemd/transient/crabot-b.slice',f.fragment)
    await f.resources.retire(f.record,f.plan)
    expect(f.stopped).toEqual(f.roles.map(role=>role.parent));expect(f.nodes.has('/run/systemd/transient/crabot-b.slice')).toBe(true)
    expect(f.commands.every(call=>call.file==='/usr/bin/systemctl'&&['show','stop'].includes(call.args[0]))).toBe(true)
    expect(f.commands[0].args.slice(1,6)).toEqual(['--property=Id','--property=Job','--property=Transient','--property=FragmentPath','--property=ControlGroup'])
  })
  it('does not reload or recreate already collected units when retirement is repeated',async()=>{
    const f=fixture();await f.resources.retire(f.record,f.plan);f.commands.length=0
    await f.resources.retire(f.record,f.plan);expect(f.commands).toEqual([])
  })
  it.each(['state','domain','instance','runtime','execution','commitment'] as const)('rejects changed %s identity before touching systemd',async change=>{
    const f=fixture()
    if(change==='state')f.record.state='unknown'
    if(change==='domain')f.record.domain_id='70000000-0000-4000-8000-000000000002'
    if(change==='instance')f.record.owner.instance_id='b'
    if(change==='runtime')f.record.owner.runtime_id='two'
    if(change==='execution')f.record.execution_id='other'
    if(change==='commitment')f.record.commitment_id='other'
    await expect(f.resources.retire(f.record,f.plan)).rejects.toMatchObject({code:'NOT_READY'});expect(f.commands).toEqual([])
  })
  it.each(['not_transient','fragment_path','group','job','populated','symlink','writable','hardlink','control_dropin'] as const)('rejects unsafe %s facts for the last role before stopping any role',async change=>{
    const f=fixture(),role=f.roles[2],fact=f.facts.get(role.parent)!,file=f.nodes.get(fact.FragmentPath)!
    if(change==='not_transient')fact.Transient='no'
    if(change==='fragment_path')fact.FragmentPath='/etc/systemd/system/'+role.parent
    if(change==='group')fact.ControlGroup='/crabot-b.slice'
    if(change==='job')fact.Job='999'
    if(change==='populated')f.files.set('/sys/fs/cgroup'+role.cgroup_path+'/cgroup.events','populated 1\nfrozen 0')
    if(change==='symlink')f.nodes.set(fact.FragmentPath,{...file,isFile:()=>false} as fs.Stats)
    if(change==='writable')f.nodes.set(fact.FragmentPath,{...file,mode:0o100666} as fs.Stats)
    if(change==='hardlink')f.nodes.set(fact.FragmentPath,{...file,nlink:2} as fs.Stats)
    if(change==='control_dropin')f.nodes.set('/run/systemd/system.control/'+role.parent+'.d',f.directory)
    await expect(f.resources.retire(f.record,f.plan)).rejects.toMatchObject({code:'OUTCOME_UNKNOWN'});expect(f.stopped).toEqual([])
  })
  it.each(['missing','duplicate','malformed'])('rejects %s systemd output before stopping',async change=>{
    const f=fixture();f.alterOutput(output=>change==='missing'?output.replace('Job=\n',''):change==='duplicate'?output+'\n\n'+output:output.replace('Job=','broken'))
    await expect(f.resources.retire(f.record,f.plan)).rejects.toMatchObject({code:'OUTCOME_UNKNOWN'});expect(f.stopped).toEqual([])
  })
  it('preserves definitions on a stop error without trying another command or manual deletion',async()=>{
    const f=fixture();f.failStop()
    await expect(f.resources.retire(f.record,f.plan)).rejects.toMatchObject({code:'NOT_READY'})
    expect(f.stopped).toEqual([]);expect(f.roles.every(role=>f.nodes.has('/run/systemd/transient/'+role.parent))).toBe(true)
    expect(f.commands.filter(call=>call.args[0]==='stop')).toHaveLength(1)
  })
  it('bounds delayed metadata collection, retaining failure until an exact retry observes collection',async()=>{
    vi.useFakeTimers();const f=fixture();f.keep()
    const result=expect(f.resources.retire(f.record,f.plan)).rejects.toMatchObject({code:'OUTCOME_UNKNOWN'})
    await vi.advanceTimersByTimeAsync(5000);await result
    expect(f.stopped).toHaveLength(3);expect(f.roles.every(role=>f.nodes.has('/run/systemd/transient/'+role.parent))).toBe(true)
    for(const role of f.roles)f.nodes.delete('/run/systemd/transient/'+role.parent)
    f.commands.length=0;await f.resources.retire(f.record,f.plan);expect(f.commands).toEqual([])
  })
})
