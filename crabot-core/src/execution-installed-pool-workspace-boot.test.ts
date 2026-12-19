import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { execFileSync } from 'node:child_process'
import { ExecutionPoolWorkspaceBoot } from './execution-pool-workspace-boot.js'
import { runExecutionPoolWorkspaceProducer } from './execution-installed-pool-workspace-boot.js'
import { PrivateExecutionJournal } from './private-execution-journal.js'
import { executionAccountBinding } from './execution-account-binding.js'
import { prepareLinuxExecutionWorkspaceAnchor, verifyLinuxExecutionWorkspaceSource, observeLinuxExecutionWorkspaceAnchor } from './execution-linux-workspace-anchor.js'
import type { ExecutionPoolWorkspaceBootRequest } from './execution-pool-workspace-boot-types.js'

// Actual request/output/receipt files; Root ownership, NSS, kernel, Native and FD mount are seams.
vi.mock('node:child_process',()=>({execFileSync:vi.fn(),spawn:vi.fn()}))
vi.mock('./execution-linux-workspace-anchor.js',()=>({verifyLinuxExecutionWorkspaceSource:vi.fn(),observeLinuxExecutionWorkspaceAnchor:vi.fn(()=>true),
  observeLinuxExecutionWorkspaceAnchorMount:vi.fn(()=>false),prepareLinuxExecutionWorkspaceAnchor:vi.fn(async()=>{})}))
const directories:string[]=[],uuid=(n:number)=>'80000000-0000-4000-8000-'+String(n).padStart(12,'0')
afterEach(()=>{vi.restoreAllMocks();vi.clearAllMocks();for(const d of directories.splice(0))fs.rmSync(d,{recursive:true,force:true})})
function fixture(){
  const state=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'crabot-workspace-producer-')));directories.push(state);fs.chmodSync(state,0o700)
  const directory=path.join(state,'pool-workspace-boot'),receipts=path.join(state,'pool-account-results')
  fs.mkdirSync(directory,{mode:0o700});fs.mkdirSync(receipts,{mode:0o700})
  const a={uid:62001,gid:62001,user:'qa1',home:'/home/qa1',data_dir:'/home/qa1/.crabot/data-100',port_offset:100}
  const r:ExecutionPoolWorkspaceBootRequest={context:{operation_id:uuid(2),binding:{core_id:'a'.repeat(64),profile_sha256:'b'.repeat(64),boot_id:uuid(2)},source_boot_id:uuid(1)},
    operation_id:uuid(12),instance_id:createHash('sha256').update(a.uid+'\0'+a.data_dir).digest('hex'),account:a,
    source:{version:1,operation_id:uuid(1),binding_sha256:executionAccountBinding(a),profile_sha256:'c'.repeat(64),boot_id:uuid(1),workspace:{device:'1',inode:'77'}}}
  PrivateExecutionJournal.initialize(receipts,'u62001.json',r.source)
  const lstat=fs.lstatSync,fstat=fs.fstatSync,read=fs.readFileSync,mkdir=fs.mkdirSync
  const target='/run/crabot-execution-workspaces/'+r.instance_id
  vi.spyOn(process,'platform','get').mockReturnValue('linux');vi.spyOn(process,'getuid').mockReturnValue(0);vi.spyOn(process,'geteuid').mockReturnValue(0)
  vi.spyOn(fs,'lstatSync').mockImplementation(((...args:Parameters<typeof fs.lstatSync>)=>{
    if(args[0]===target)throw Object.assign(new Error('absent'),{code:'ENOENT'})
    const s=lstat(...args)!;return Object.assign(s,{uid:typeof s.uid==='bigint'?0n:0})
  }) as typeof fs.lstatSync)
  vi.spyOn(fs,'fstatSync').mockImplementation(((...args:Parameters<typeof fs.fstatSync>)=>{
    const s=fstat(...args);return Object.assign(s,{uid:typeof s.uid==='bigint'?0n:0})
  }) as typeof fs.fstatSync)
  vi.spyOn(fs,'readFileSync').mockImplementation(((file:any,...args:any[])=>file==='/proc/sys/kernel/random/boot_id'?uuid(2):read(file,...args)) as typeof fs.readFileSync)
  vi.spyOn(fs,'mkdirSync').mockImplementation(((file:any,...args:any[])=>file===target?undefined:mkdir(file,...args)) as typeof fs.mkdirSync)
  vi.mocked(execFileSync).mockReturnValue('qa1:x:62001:62001:QA:/home/qa1:/bin/bash\n')
  const node=fs.realpathSync(process.execPath),parent={pid:process.ppid,parent:1,owner:'0',started:'Root',executable:node},self={pid:process.pid,parent:process.ppid,owner:'0',started:'child',executable:node}
  let alive=true
  const native={inspectProcess:vi.fn((pid:number)=>pid===self.pid?structuredClone(self):pid===parent.pid?structuredClone(parent):null)}
  const driver={current:()=>{},parent:()=>parent,source:()=>{},fresh:()=>{},mounted:()=>true,inspectProcess:()=>alive?self:null,
    launch:vi.fn(async()=>{await runExecutionPoolWorkspaceProducer(directory,a.uid,r.operation_id,native);alive=false})}
  const open=()=>new ExecutionPoolWorkspaceBoot(directory,a.uid,()=>{},true)
  return {state,directory,receipts,r,native,driver,open,target,self,parent,rawRead:read,
    result:()=>JSON.parse(read(path.join(directory,'u62001-result.json'),'utf8'))}
}

describe.skipIf(!process.getuid)('fixed pool workspace child with actual private records and explicit OS seams',()=>{
  it('records its birth then completes the exact FD mount before the parent may publish completion',async()=>{
    const f=fixture()
    vi.mocked(prepareLinuxExecutionWorkspaceAnchor).mockImplementationOnce(async binding=>{
      expect(f.result()).toMatchObject({producer:f.self,workspace:null});expect(f.open().read()!.current.phase).toBe('dispatching')
      expect(binding).toEqual({source:'/home/qa1/.crabot/data-100/workspaces/default',target:f.target,uid:62001,gid:62001,identity:{device:'1',inode:'77'}})
    })
    await f.open().recover(f.r,f.driver)
    expect(f.open().read()!.current.phase).toBe('completed');expect(f.result().workspace).toEqual(f.r.source.workspace)
    expect(verifyLinuxExecutionWorkspaceSource).toHaveBeenCalledOnce();expect(observeLinuxExecutionWorkspaceAnchor).toHaveBeenCalledOnce()
    expect(new PrivateExecutionJournal(f.receipts,'u62001.json',8192).initial).toEqual(f.r.source)
  })
  it.each(['kernel','parent','nss','source','mount'] as const)('does not publish completion when original %s fails',async change=>{
    const f=fixture()
    if(change==='kernel'){const read=f.rawRead;vi.mocked(fs.readFileSync).mockImplementation(((file:any,...args:any[])=>file==='/proc/sys/kernel/random/boot_id'?uuid(999):read(file,...args)) as typeof fs.readFileSync)}
    if(change==='parent')f.native.inspectProcess.mockImplementation(pid=>pid===f.self.pid?f.self:{...f.parent,started:'replacement'})
    if(change==='nss')vi.mocked(execFileSync).mockReturnValue('qa1:x:62001:999:QA:/home/qa1:/bin/bash\n')
    if(change==='source')vi.mocked(verifyLinuxExecutionWorkspaceSource).mockImplementationOnce(()=>{throw new Error('source replaced')})
    if(change==='mount')vi.mocked(prepareLinuxExecutionWorkspaceAnchor).mockRejectedValueOnce(new Error('mount outcome unknown'))
    await expect(f.open().recover(f.r,f.driver)).rejects.toThrow()
    expect(f.open().read()!.current.phase).toBe('dispatching');expect(f.result().workspace).toBe(null)
    if(change!=='mount')expect(prepareLinuxExecutionWorkspaceAnchor).not.toHaveBeenCalled()
  })
})
