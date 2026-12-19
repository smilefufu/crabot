import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { LinuxExecutionObserver } from './execution-linux-observer.js'
import type { ExecutionOpenSandboxClient } from './execution-opensandbox-client.js'
import type { ExecutionDomainRecord } from './execution-domain-types.js'
import type { OpenSandboxExecutionPlan } from './execution-opensandbox-types.js'

const securityDirectory=path.resolve(__dirname,'../vendor/opensandbox/security')
const securityFiles=new Map(['seccomp-base.json','seccomp-work-arm64.json','seccomp-work-amd64.json','apparmor.profile'].map(name=>[
  path.join(securityDirectory,name),fs.readFileSync(path.join(securityDirectory,name),'utf8')]))

afterEach(()=>{vi.restoreAllMocks()})
function fixture(arch: 'arm64' | 'x64' = 'arm64') {
  vi.spyOn(process,'platform','get').mockReturnValue('linux');vi.spyOn(process,'getuid').mockReturnValue(0)
  vi.spyOn(process,'arch','get').mockReturnValue(arch)
  const workProfile=arch==='x64'?'seccomp-work-amd64.json':'seccomp-work-arm64.json'
  const egressImage = require('../../scripts/lib/execution-images.mjs').fixedExecutionImageAssets(arch === 'x64' ? 'amd64' : 'arm64').egress.id
  const networkPolicy = { defaultAction: 'deny', egress: [] }
  const record:ExecutionDomainRecord={domain_id:'70000000-0000-4000-8000-000000000001',owner:{instance_id:'a',runtime_id:'one'},execution_id:'work',commitment_id:'commit',sandbox_id:'80000000-0000-4000-8000-000000000001',state:'preparing',stop_requested:false}
  const domainUnit='crabot-a-'+record.domain_id.replace(/-/g,'')+'.slice'
  const domainPath='/crabot.slice/crabot-a.slice/'+domainUnit
  const role=(name:string)=>({parent:domainUnit.slice(0,-6)+'-'+name+'.slice',cgroup_path:domainPath+'/'+domainUnit.slice(0,-6)+'-'+name+'.slice',memory_bytes:1048576,nano_cpus:250000000,pids:32})
  const plan:OpenSandboxExecutionPlan={version:1,domain_id:record.domain_id,owner:record.owner,execution_id:record.execution_id,commitment_id:record.commitment_id,
    workload_uid:62001,workload_gid:62001,request_json:JSON.stringify({image:{uri:'sha256:'+'c'.repeat(64)},resourceLimits:{disk:'1048576'},networkPolicy}),roles:{work:role('work'),auxiliary:role('auxiliary')}}
  const files=new Map<string,string>(securityFiles),descriptors=new Map<number,{data:Buffer;offset:number}>();let next=10
  const directories=new Set([domainPath,...Object.values(plan.roles).map(role=>role.cgroup_path)])
  vi.spyOn(fs,'lstatSync').mockImplementation(file=>{
    if(securityDirectory.startsWith(String(file)))return {isDirectory:()=>true,uid:0,mode:0o755} as fs.Stats
    if(directories.has(String(file).replace(/^\/sys\/fs\/cgroup/,'')))return {isDirectory:()=>true} as fs.Stats
    throw Object.assign(new Error('missing prepared directory'),{code:'ENOENT'})
  })
  vi.spyOn(fs,'openSync').mockImplementation(file=>{const data=files.get(String(file));if(data===undefined)throw new Error('missing kernel fact');const fd=next++;descriptors.set(fd,{data:Buffer.from(data),offset:0});return fd})
  vi.spyOn(fs,'fstatSync').mockImplementation(()=>({isFile:()=>true,uid:0,mode:0o644,nlink:1,size:18000}) as fs.Stats)
  vi.spyOn(fs,'readSync').mockImplementation(((fd:number,buffer:Buffer,offset:number,length:number)=>{const f=descriptors.get(fd)!;const size=Math.min(length,f.data.length-f.offset);f.data.copy(buffer,offset,f.offset,f.offset+size);f.offset+=size;return size}) as typeof fs.readSync)
  vi.spyOn(fs,'closeSync').mockImplementation(fd=>{descriptors.delete(fd)})
  vi.spyOn(fs,'realpathSync').mockImplementation(file=>String(file))
  vi.spyOn(fs,'readlinkSync').mockImplementation(file=>{
    const match=/^\/proc\/(self|123|456)\/ns\/(mnt|pid|ipc|net)$/.exec(String(file));if(!match)throw new Error('bad namespace')
    return match[2]+':['+(match[1]==='self'?'host':match[2]==='net'?'domain':match[1])+']'
  })
  for(const [name,value] of Object.entries({'memory.max':'2097152','memory.swap.max':'0','pids.max':'64','cpu.max':'50000 100000','cgroup.events':'populated 1\nfrozen 0'}))files.set('/sys/fs/cgroup'+domainPath+'/'+name,value)
  const mounts=[{source:'/bounded/a/work',destination:'/workspace',writable:true}]
  const labels={'crabot.domain_id':record.domain_id,'crabot.plan_sha256':createHash('sha256').update(JSON.stringify(plan)+'\n').digest('hex'),
    'crabot.instance_id':'a','crabot.runtime_id':'one','crabot.commitment_id':'commit'}
  const containers=['work','auxiliary'].map((name,index)=>{
    const selected=name as 'work'|'auxiliary',limit=plan.roles[selected],pid=index?456:123,id=String(index+1).repeat(64)
    for(const group of [limit.cgroup_path,limit.cgroup_path+'/docker-'+id+'.scope']) {
      const base='/sys/fs/cgroup'+group
      files.set(base+'/memory.max','1048576');files.set(base+'/memory.swap.max','0');files.set(base+'/pids.max','32');files.set(base+'/cpu.max','25000 100000');files.set(base+'/cgroup.events','populated 1\nfrozen 0')
    }
    files.set('/proc/'+pid+'/cgroup','0::'+limit.cgroup_path+'/docker-'+id+'.scope')
    const uid=index?0:62001
    files.set('/proc/'+pid+'/status','Uid:\t'+[uid,uid,uid,uid].join('\t')+'\nGid:\t'+[uid,uid,uid,uid].join('\t')+'\nNoNewPrivs:\t1\nSeccomp:\t2\nCapEff:\t'+(index?'00001000':'00000000'))
    files.set('/proc/'+pid+'/attr/current','crabot-sandbox-v1 (enforce)')
    return {Id:id,AppArmorProfile:'crabot-sandbox-v1',Image:index?egressImage:'sha256:'+'c'.repeat(64),Config:{User:index?'': '62001:62001',
        Env:index?['OPENSANDBOX_EGRESS_MODE=dns+nft','OPENSANDBOX_EGRESS_RULES='+JSON.stringify(networkPolicy),
          'OPENSANDBOX_EGRESS_SANDBOX_ID='+record.sandbox_id,'OPENSANDBOX_EGRESS_TOKEN=fixture']:[],Labels:{...labels,[index?'opensandbox.io/egress-sidecar-for':'opensandbox.io/id']:record.sandbox_id}},
      State:{Running:true,Pid:pid,Restarting:false,Paused:false},Mounts:index?[]:[{Source:'/bounded/a/work',Destination:'/workspace',RW:true,Type:'bind'}],
      HostConfig:{CgroupParent:limit.parent,Memory:limit.memory_bytes,MemorySwap:limit.memory_bytes,NanoCpus:limit.nano_cpus,PidsLimit:limit.pids,Privileged:false,PidMode:'',IpcMode:'private',AutoRemove:false,
        RestartPolicy:{Name:'no'},SecurityOpt:['no-new-privileges=true','apparmor=crabot-sandbox-v1',
          'seccomp='+securityFiles.get(path.join(securityDirectory,index?'seccomp-base.json':workProfile))],CapDrop:['SYS_ADMIN'],CapAdd:index?['NET_ADMIN']:[],LogConfig:{Type:'local',Config:{'max-size':'1m','max-file':'2'}},
        StorageOpt:{size:'1048576'},NetworkMode:index?'bridge':'container:'+'2'.repeat(64)}}
  })
  const identity=(pid:number)=>({pid,parent:1,owner:pid===456?'0':'62001',started:'boot:'+pid,executable:'/fixed/runtime'})
  const native={inspectPeer:vi.fn(()=>identity(123)),inspectProcess:vi.fn((pid:number)=>identity(pid))}
  const platform={container:vi.fn(async(id:string)=>containers.find(item=>item.Id===id)??null)},storage=vi.fn()
  const observer=new LinuxExecutionObserver(platform as unknown as ExecutionOpenSandboxClient,native,(_record,_plan,role)=>role==='work'?mounts:[],storage,arch==='x64'?'amd64':'arm64')
  const inspect=()=>observer.inspect(record,plan,containers.map(item=>({Id:item.Id})))
  return {record,plan,containers,files,native,platform,storage,observer,inspect,domainPath,directories}
}

describe('Linux native domain observations',()=>{
  it('verifies running work against the fixed native x64 policy',async()=>{
    const f=fixture('x64')
    expect(await f.inspect()).toMatchObject({state:'running',isolation_verified:true,resource_limits_verified:true})
  })
  it('refuses an ARM64 work policy on x64 even when its other limits match',async()=>{
    const f=fixture('x64')
    f.containers[0].HostConfig.SecurityOpt[2]='seccomp='+securityFiles.get(path.join(securityDirectory,'seccomp-work-arm64.json'))
    expect(await f.inspect()).toMatchObject({state:'unknown',isolation_verified:false})
  })

  it.each(['image', 'mode', 'rule', 'wrong-sandbox', 'duplicate', 'unexpected', 'missing'])(
    'rejects running protection with an egress %s mismatch and keeps exact object verification',
    async change => {
      const f = fixture(), aux = f.containers[1]
      switch (change) {
        case 'image': aux.Image = 'sha256:' + 'd'.repeat(64); break
        case 'mode': aux.Config.Env[0] = 'OPENSANDBOX_EGRESS_MODE=dns'; break
        case 'rule': aux.Config.Env[1] = 'OPENSANDBOX_EGRESS_RULES={"defaultAction":"allow","egress":[]}'; break
        case 'wrong-sandbox': aux.Config.Env[2] = 'OPENSANDBOX_EGRESS_SANDBOX_ID=outside'; break
        case 'duplicate': aux.Config.Env.push('OPENSANDBOX_EGRESS_MODE=dns+nft'); break
        case 'unexpected': aux.Config.Env.push('OPENSANDBOX_EGRESS_MITMPROXY_TRANSPARENT=true'); break
        case 'missing': aux.Config.Env.pop(); break
      }
      expect(await f.inspect()).toMatchObject({ state: 'unknown', isolation_verified: false })
      const deletion=f.observer.verifySandboxObjects(f.record,f.plan,f.containers.map(item=>({Id:item.Id})))
      if(change==='image')await expect(deletion).rejects.toThrow('auxiliary image changed')
      else await expect(deletion).resolves.toEqual(f.containers)
    },
  )

  it('checks never-dispatched preparation with a preserved empty domain and not-yet-created roles',()=>{
    const f=fixture();f.record.sandbox_id=null
    f.files.set('/sys/fs/cgroup'+f.domainPath+'/cgroup.events','populated 0\nfrozen 0')
    f.files.set('/sys/fs/cgroup'+f.domainPath+'/memory.current','0')
    for(const role of Object.values(f.plan.roles))f.directories.delete(role.cgroup_path)
    expect(f.observer.inspectPreparation(f.record,f.plan)).toMatchObject({state:'stopped',creation_settled:false,ownership_verified:true,resources_reclaimed:true})
    expect(f.platform.container).not.toHaveBeenCalled();expect(f.native.inspectProcess).not.toHaveBeenCalled()
  })
  it.each(['missing_domain','running','missing_fact','residual','known_sandbox'])('does not return prepared resources on %s',change=>{
    const f=fixture();f.record.sandbox_id=null
    for(const group of [f.domainPath,...Object.values(f.plan.roles).map(role=>role.cgroup_path)]) {
      f.files.set('/sys/fs/cgroup'+group+'/cgroup.events','populated 0\nfrozen 0')
      f.files.set('/sys/fs/cgroup'+group+'/memory.current','0')
    }
    if(change==='missing_domain')f.files.delete('/sys/fs/cgroup'+f.domainPath+'/cgroup.events')
    if(change==='running')f.files.set('/sys/fs/cgroup'+f.domainPath+'/cgroup.events','populated 1\nfrozen 0')
    if(change==='missing_fact')f.files.delete('/sys/fs/cgroup'+f.plan.roles.work.cgroup_path+'/cgroup.events')
    if(change==='residual')f.files.set('/sys/fs/cgroup'+f.domainPath+'/memory.current','16384')
    if(change==='known_sandbox')f.record.sandbox_id='80000000-0000-4000-8000-000000000001'
    expect(f.observer.inspectPreparation(f.record,f.plan)).toMatchObject({resources_reclaimed:false})
  })
  it('checks the original empty groups after rollback without losing the bound sandbox identity',()=>{
    const f=fixture(), sandbox=f.record.sandbox_id!
    for(const group of [f.domainPath,...Object.values(f.plan.roles).map(role=>role.cgroup_path)]) {
      f.files.set('/sys/fs/cgroup'+group+'/cgroup.events','populated 0\nfrozen 0')
      f.files.set('/sys/fs/cgroup'+group+'/memory.current','0')
    }
    expect(f.observer.inspectPreparation(f.record,f.plan,sandbox)).toMatchObject({state:'unknown'})
    f.record.stop_requested=true
    expect(f.observer.inspectPreparation(f.record,f.plan)).toMatchObject({state:'unknown'})
    expect(f.observer.inspectPreparation(f.record,f.plan,'80000000-0000-4000-8000-000000000002')).toMatchObject({state:'unknown'})
    expect(f.observer.inspectPreparation(f.record,f.plan,sandbox)).toMatchObject({
      state:'stopped',sandbox_id:sandbox,ownership_verified:true,resources_reclaimed:true,
    })
    f.files.set('/sys/fs/cgroup'+f.plan.roles.auxiliary.cgroup_path+'/cgroup.events','populated 1\nfrozen 0')
    expect(f.observer.inspectPreparation(f.record,f.plan,sandbox)).toMatchObject({state:'unknown'})
  })
  it.each([['memory.max','max'],['memory.max','1048576'],['memory.swap.max','1'],['pids.max','max'],['cpu.max','25000 100000']])('requires the aggregate domain %s in addition to both valid role limits',async(name,value)=>{
    const f=fixture()
    f.files.set('/sys/fs/cgroup'+f.domainPath+'/'+name,value)
    expect(await f.inspect()).toMatchObject({state:'unknown',resource_limits_verified:false})
  })
  it('does not release ancestor-only cache when both original role memories are zero',async()=>{
    const f=fixture()
    for(const group of [f.domainPath,...Object.values(f.plan.roles).map(role=>role.cgroup_path)]) {
      f.files.set('/sys/fs/cgroup'+group+'/cgroup.events','populated 0\nfrozen 0')
      f.files.set('/sys/fs/cgroup'+group+'/memory.current','0')
    }
    f.files.set('/sys/fs/cgroup'+f.domainPath+'/memory.current','33554432')
    expect(await f.observer.inspect(f.record,f.plan,[])).toMatchObject({state:'stopped',resources_reclaimed:false})
  })
  it('does not infer an empty domain from empty roles while its parent still has a process',async()=>{
    const f=fixture()
    for(const role of Object.values(f.plan.roles)) {
      f.files.set('/sys/fs/cgroup'+role.cgroup_path+'/cgroup.events','populated 0\nfrozen 0')
      f.files.set('/sys/fs/cgroup'+role.cgroup_path+'/memory.current','0')
    }
    expect(await f.observer.inspect(f.record,f.plan,[])).toMatchObject({state:'unknown',ownership_verified:false})
  })
  it('distinguishes empty process trees from the measured residual file-cache memory',async()=>{
    const f=fixture()
    for(const role of Object.values(f.plan.roles))f.files.set('/sys/fs/cgroup'+role.cgroup_path+'/cgroup.events','populated 0\nfrozen 0')
    f.files.set('/sys/fs/cgroup'+f.domainPath+'/cgroup.events','populated 0\nfrozen 0')
    f.files.set('/sys/fs/cgroup'+f.domainPath+'/memory.current','94801920')
    f.files.set('/sys/fs/cgroup'+f.plan.roles.work.cgroup_path+'/memory.current','94801920')
    f.files.set('/sys/fs/cgroup'+f.plan.roles.auxiliary.cgroup_path+'/memory.current','0')
    expect(await f.observer.inspect(f.record,f.plan,[])).toMatchObject({state:'stopped',ownership_verified:true,resources_reclaimed:false})
  })
  it('requires matching engine, native identity, all namespaces, parent and leaf limits, mounts and bounded storage',async()=>{
    const f=fixture();expect(await f.inspect()).toMatchObject({state:'running',creation_settled:false,ownership_verified:true,isolation_verified:true,resource_limits_verified:true});expect(f.storage).toHaveBeenCalledOnce()
  })
  it.each(['role','apparmor','complain','duplicate','unknown','asset','missing_asset','arch'] as const)('rejects incorrect fixed security %s before input',async changed=>{
    const f=fixture(),work=f.containers[0]
    if(changed==='role')work.HostConfig.SecurityOpt[2]=f.containers[1].HostConfig.SecurityOpt[2]
    if(changed==='apparmor')work.AppArmorProfile='docker-default'
    if(changed==='complain')f.files.set('/proc/123/attr/current','crabot-sandbox-v1 (complain)')
    if(changed==='duplicate')work.HostConfig.SecurityOpt.push(work.HostConfig.SecurityOpt[1])
    if(changed==='unknown')work.HostConfig.SecurityOpt[1]='label=disable'
    if(changed==='asset')f.files.set(path.join(securityDirectory,'seccomp-work-arm64.json'),'{}')
    if(changed==='missing_asset')f.files.delete(path.join(securityDirectory,'apparmor.profile'))
    if(changed==='arch')vi.spyOn(process,'arch','get').mockReturnValue('x64')
    expect(await f.inspect()).toMatchObject({state:'unknown',ownership_verified:false,isolation_verified:false})
    expect(f.storage).not.toHaveBeenCalled()
  })
  it.each(['uid','writable','links','oversized','special','ancestor','symlink'] as const)('rejects unsafe installed policy %s',async changed=>{
    const f=fixture()
    if(changed==='ancestor')vi.spyOn(fs,'lstatSync').mockReturnValue({isDirectory:()=>true,uid:0,mode:0o777} as fs.Stats)
    else if(changed==='symlink')vi.spyOn(fs,'realpathSync').mockImplementation(file=>String(file).includes('/security/')?'/somewhere/else':String(file))
    else vi.spyOn(fs,'fstatSync').mockReturnValue({isFile:()=>changed!=='special',uid:changed==='uid'?62001:0,
      mode:changed==='writable'?0o666:0o644,nlink:changed==='links'?2:1,size:changed==='oversized'?65537:18000} as fs.Stats)
    expect(await f.inspect()).toMatchObject({state:'unknown',isolation_verified:false})
  })
  it('does not infer stopped from an empty engine list while the original cgroup still has descendants',async()=>{
    const f=fixture();expect(await f.observer.inspect(f.record,f.plan,[])).toMatchObject({state:'unknown',ownership_verified:false})
  })
  it('can prove only an empty original domain stopped, leaving creation settlement to the lifecycle owner',async()=>{
    const f=fixture();for(const role of Object.values(f.plan.roles)) {
      f.files.set('/sys/fs/cgroup'+role.cgroup_path+'/cgroup.events','populated 0\nfrozen 0')
      f.files.set('/sys/fs/cgroup'+role.cgroup_path+'/memory.current','0')
    }
    f.files.set('/sys/fs/cgroup'+f.domainPath+'/cgroup.events','populated 0\nfrozen 0')
    f.files.set('/sys/fs/cgroup'+f.domainPath+'/memory.current','0')
    expect(await f.observer.inspect(f.record,f.plan,[])).toMatchObject({state:'stopped',creation_settled:false,ownership_verified:true,resources_reclaimed:true})
  })
  it.each(['uid','limit','membership','mount','security','label','storage','missing'] as const)('retains unknown on changed %s',async changed=>{
    const f=fixture()
    if(changed==='uid')f.files.set('/proc/123/status','Uid:\t0\t0\t0\t0')
    if(changed==='limit')f.files.set('/sys/fs/cgroup'+f.plan.roles.work.cgroup_path+'/memory.max','max')
    if(changed==='membership')f.files.set('/proc/123/cgroup','0::/other/docker-'+f.containers[0].Id+'.scope')
    if(changed==='mount')f.containers[0].Mounts[0].Source='/var/run/docker.sock'
    if(changed==='security')f.containers[0].HostConfig.SecurityOpt.push('seccomp=unconfined')
    if(changed==='label')f.containers[0].Config.Labels['crabot.instance_id']='b'
    if(changed==='storage')f.storage.mockImplementation(()=>{throw new Error('no quota')})
    if(changed==='missing')f.files.delete('/sys/fs/cgroup'+f.plan.roles.work.cgroup_path+'/cgroup.events')
    expect(await f.inspect()).toMatchObject({state:'unknown',ownership_verified:false,resource_limits_verified:false})
  })
  it('rejects a bridge peer outside the original work cgroup before sending credentials',()=>{
    const f=fixture();expect(()=>f.observer.verifyBridgePeer(f.record,f.plan,12)).not.toThrow()
    f.files.set('/proc/123/cgroup','0::'+f.plan.roles.auxiliary.cgroup_path+'/docker-'+f.containers[1].Id+'.scope')
    expect(()=>f.observer.verifyBridgePeer(f.record,f.plan,12)).toThrow('bridge escaped')
  })
  it('rejects PID replacement during native inspection',async()=>{
    const f=fixture(),original=f.native.inspectProcess.getMockImplementation()!;let count=0
    f.native.inspectProcess.mockImplementation(pid=>({...original(pid),started:'generation-'+(++count)}))
    expect(await f.inspect()).toMatchObject({state:'unknown'})
  })
})
