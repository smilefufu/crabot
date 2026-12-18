import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ExecutionDomainRetirementFiles } from './execution-domain-retirement-files.js'
import type { ExecutionDomainRecord } from './execution-domain-types.js'
import { ExecutionPlatformState } from './execution-platform-state.js'
import { SqliteExecutionResourceLedger } from './sqlite-execution-resource-ledger.js'
import { SqliteExecutionDomainRegistry } from './sqlite-execution-domain-registry.js'

// Real private files and interrupted I/O. Native retirement qualification and SQL are explicit caller seams.
const directories:string[]=[]
afterEach(()=>{vi.restoreAllMocks();for(const d of directories.splice(0))fs.rmSync(d,{recursive:true,force:true})})
function fixture() {
  const directory=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'crabot-domain-gc-')))
  directories.push(directory);fs.chmodSync(directory,0o700)
  const plans=path.join(directory,'plans'),gc=path.join(directory,'domain-gc')
  for(const d of [plans,gc])fs.mkdirSync(d,{mode:0o700})
  const records=new Map<string,ExecutionDomainRecord>(),qualified=new Set<string>()
  const original=(i=0):ExecutionDomainRecord=>({domain_id:'10000000-0000-4000-8000-'+String(i+1).padStart(12,'0'),
    owner:{instance_id:String(i).repeat(64),runtime_id:'a'.repeat(64)},execution_id:'work-'+i,
    commitment_id:'20000000-0000-4000-8000-'+String(i+1).padStart(12,'0'),sandbox_id:'sandbox-'+i,state:'stopped',stop_requested:true})
  const a=original(),b=original(1)
  const files=(r:ExecutionDomainRecord)=>['domain-','creation-','create-receipt-'].map(prefix=>path.join(plans,prefix+r.domain_id+'.json'))
  for(const r of [a,b]) {
    records.set(r.domain_id,structuredClone(r));qualified.add(r.domain_id)
    for(const f of files(r))fs.writeFileSync(f,JSON.stringify({domain_id:r.domain_id}),{mode:0o600})
  }
  const deps={assertCurrent:vi.fn((r:ExecutionDomainRecord,digest:string)=>{
    if(!qualified.has(r.domain_id)||digest!=='f'.repeat(64))throw Error('Original Native retirement is unverified')
    return true as const
  }),findDomain:(id:string)=>records.get(id)??null,
  consumeStoppedDomain:vi.fn((r:ExecutionDomainRecord)=>{records.delete(r.domain_id);return true as const})}
  const open=()=>new ExecutionDomainRetirementFiles(gc,plans,new Set([a.owner.instance_id,b.owner.instance_id]),deps)
  const intent=(r=a)=>path.join(gc,r.owner.instance_id+'.json')
  const qualify={sha256:'f'.repeat(64),absent:['deletion-source'] as Array<'domain'|'creation'|'create-receipt'|'deletion-source'>}
  return {directory,plans,gc,a,b,files,records,qualified,deps,open,intent,qualify}
}

describe.skipIf(process.platform==='win32')('bounded original domain files and durable GC intent',()=>{
  it('consumes the original deletion source in the same durable file intent before consuming the SQL domain',()=>{
    const f=fixture(),source=path.join(f.plans,'deletion-source-'+f.a.domain_id+'.json')
    fs.writeFileSync(source,'{"original":true}',{mode:0o600})
    const consume=f.deps.consumeStoppedDomain.getMockImplementation()!
    f.deps.consumeStoppedDomain.mockImplementation(original=>{expect(fs.existsSync(source)).toBe(false);return consume(original)})
    f.open().run(f.a,f.qualify)
    expect(fs.existsSync(source)).toBe(false);expect(f.records.get(f.b.domain_id)).toEqual(f.b)
  })

  it.each([false,true])('resumes an old three-file intent only without a new deletion source (source=%s)',hasSource=>{
    const f=fixture(),unlink=fs.unlinkSync
    vi.spyOn(fs,'unlinkSync').mockImplementation(file=>{if(String(file)===f.files(f.a)[0])throw Error('cut before unlink');unlink(file)})
    expect(()=>f.open().run(f.a,f.qualify)).toThrow('cut before unlink');vi.restoreAllMocks()
    const original=JSON.parse(fs.readFileSync(f.intent(),'utf8'));original.files=original.files.slice(0,3)
    fs.writeFileSync(f.intent(),JSON.stringify(original)+'\n',{mode:0o600})
    const source=path.join(f.plans,'deletion-source-'+f.a.domain_id+'.json')
    if(hasSource)fs.writeFileSync(source,'{"original":true}',{mode:0o600})
    if(hasSource){expect(()=>f.open().run(f.a)).toThrow();expect(f.records.has(f.a.domain_id)).toBe(true);expect(fs.existsSync(source)).toBe(true)}
    else{f.open().run(f.a);expect(f.records.has(f.a.domain_id)).toBe(false)}
  })

  it('keeps the domain and SQL row when the fixed deletion source scratch is unresolved',()=>{
    const f=fixture(),source=path.join(f.plans,'deletion-source-'+f.a.domain_id+'.json.tmp')
    fs.writeFileSync(source,'unfinished',{mode:0o600})
    expect(()=>f.open().run(f.a,f.qualify)).toThrow()
    expect(f.files(f.a).every(file=>fs.existsSync(file))).toBe(true)
    expect(f.deps.consumeStoppedDomain).not.toHaveBeenCalled();expect(fs.readFileSync(source,'utf8')).toBe('unfinished')
  })

  it('persists each file dispatch before unlink and deletes the original SQL row only after files are durably gone',()=>{
    const f=fixture(),unlink=fs.unlinkSync,events:string[]=[]
    fs.writeFileSync(path.join(f.plans,'shared-slot.json'),'untouched',{mode:0o600})
    vi.spyOn(fs,'unlinkSync').mockImplementation(file=>{
      if(f.files(f.a).includes(String(file))) {
        const intent=JSON.parse(fs.readFileSync(f.intent(),'utf8'))
        expect(f.records.get(f.a.domain_id)).toEqual(f.a)
        expect(intent.files.find((item:{name:string})=>item.name===path.basename(String(file))).phase).toBe('dispatching')
        events.push(path.basename(String(file)))
      }
      unlink(file)
    })
    f.deps.consumeStoppedDomain.mockImplementation(r=>{
      expect(f.files(r).every(file=>!fs.existsSync(file))).toBe(true)
      expect(JSON.parse(fs.readFileSync(f.intent(),'utf8')).sql).toBe('dispatching')
      f.records.delete(r.domain_id);return true
    })
    f.open().run(f.a,f.qualify)
    expect(events).toHaveLength(3);expect(f.records.get(f.b.domain_id)).toEqual(f.b)
    expect(f.files(f.b).every(file=>fs.existsSync(file))).toBe(true)
    expect(fs.readFileSync(path.join(f.plans,'shared-slot.json'),'utf8')).toBe('untouched')
    expect(fs.readdirSync(f.gc)).toEqual([])
  })

  it.each(['before','after'])('resumes the same dispatched unlink interrupted %s its effect',mode=>{
    const f=fixture(),unlink=fs.unlinkSync;let failed=false
    vi.spyOn(fs,'unlinkSync').mockImplementation(file=>{
      if(!failed&&String(file)===f.files(f.a)[0]) {
        failed=true;if(mode==='after')unlink(file)
        throw Error('interrupted original unlink')
      }
      unlink(file)
    })
    expect(()=>f.open().run(f.a,f.qualify)).toThrow('interrupted')
    expect(f.open().pending(f.a.owner.instance_id)).toEqual([f.a])
    expect(f.deps.consumeStoppedDomain).not.toHaveBeenCalled()
    vi.restoreAllMocks();f.open().run(f.a)
    expect(f.records.has(f.a.domain_id)).toBe(false);expect(fs.readdirSync(f.gc)).toEqual([])
  })

  it.each(['before','after'])('keeps the original intent when SQL confirmation is lost %s commit',mode=>{
    const f=fixture()
    f.deps.consumeStoppedDomain.mockImplementationOnce(r=>{if(mode==='after')f.records.delete(r.domain_id);throw Error('SQL confirmation unknown')})
    expect(()=>f.open().run(f.a,f.qualify)).toThrow('SQL confirmation unknown')
    expect(f.open().pending(f.a.owner.instance_id)).toEqual([f.a])
    expect(f.files(f.a).every(file=>!fs.existsSync(file))).toBe(true)
    f.open().run(f.a)
    expect(f.records.has(f.a.domain_id)).toBe(false);expect(fs.readdirSync(f.gc)).toEqual([])
  })

  it('refuses an unexpected missing file before creating any intent, but accepts only explicitly qualified absence',()=>{
    const f=fixture();fs.unlinkSync(f.files(f.a)[2])
    expect(()=>f.open().run(f.a,f.qualify)).toThrow()
    expect(fs.readdirSync(f.gc)).toEqual([]);expect(f.deps.consumeStoppedDomain).not.toHaveBeenCalled()
    f.open().run(f.a,{...f.qualify,absent:['create-receipt','deletion-source']})
    expect(f.records.has(f.a.domain_id)).toBe(false)
  })

  it('refuses a same-byte replacement inode and leaves a healthy sibling independent',()=>{
    const f=fixture(),unlink=fs.unlinkSync
    vi.spyOn(fs,'unlinkSync').mockImplementationOnce(()=>{throw Error('dispatch persisted')})
    expect(()=>f.open().run(f.a,f.qualify)).toThrow('dispatch persisted');vi.restoreAllMocks()
    const file=f.files(f.a)[0],old=file+'.original';fs.renameSync(file,old);fs.copyFileSync(old,file);fs.chmodSync(file,0o600)
    expect(()=>f.open().run(f.a)).toThrow(/Original domain file/)
    expect(fs.existsSync(file)).toBe(true);expect(f.records.get(f.a.domain_id)).toEqual(f.a)
    f.open().run(f.b,f.qualify)
    expect(f.records.has(f.b.domain_id)).toBe(false);expect(f.open().pending(f.a.owner.instance_id)).toEqual([f.a])
  })

  it.each(['symlink','hardlink','public','oversize','fifo'])('refuses %s original files without deleting any other file',kind=>{
    const f=fixture(),file=f.files(f.a)[0]
    if(kind==='symlink'){fs.renameSync(file,file+'.old');fs.symlinkSync(file+'.old',file)}
    if(kind==='hardlink')fs.linkSync(file,file+'.link')
    if(kind==='public')fs.chmodSync(file,0o644)
    if(kind==='oversize')fs.writeFileSync(file,'x'.repeat(65537))
    if(kind==='fifo'){fs.unlinkSync(file);execFileSync('/usr/bin/mkfifo',['-m','600',file])}
    expect(()=>f.open().run(f.a,f.qualify)).toThrow()
    expect(fs.readdirSync(f.gc)).toEqual([]);expect(f.deps.consumeStoppedDomain).not.toHaveBeenCalled()
    expect(f.files(f.b).every(file=>fs.existsSync(file))).toBe(true)
  })

  it('never consumes or deletes a replacement SQL row after an interrupted intent',()=>{
    const f=fixture();f.deps.consumeStoppedDomain.mockImplementationOnce(()=>{throw Error('SQL unavailable')})
    expect(()=>f.open().run(f.a,f.qualify)).toThrow('SQL unavailable')
    f.records.set(f.a.domain_id,{...f.a,owner:{...f.a.owner,runtime_id:'b'.repeat(64)}})
    expect(()=>f.open().run(f.a)).toThrow(/Original stopped domain/)
    expect(f.deps.consumeStoppedDomain).toHaveBeenCalledTimes(1)
  })

  it('requires fresh trusted qualification and preserves the intent when ownership is revoked before an effect',()=>{
    const f=fixture()
    f.deps.assertCurrent.mockImplementationOnce(()=>true).mockImplementationOnce(()=>{throw Error('writer revoked')})
    expect(()=>f.open().run(f.a,f.qualify)).toThrow('writer revoked')
    expect(f.files(f.a).every(file=>fs.existsSync(file))).toBe(true)
    expect(f.deps.consumeStoppedDomain).not.toHaveBeenCalled()
  })

  it('confirms an interrupted first intent before touching files and refuses unexplained disappearance',()=>{
    const f=fixture()
    vi.spyOn(fs,'fsyncSync').mockImplementationOnce(()=>{throw Error('initial intent sync lost')})
    expect(()=>f.open().run(f.a,f.qualify)).toThrow('initial intent sync lost')
    expect(f.files(f.a).every(file=>fs.existsSync(file))).toBe(true)
    expect(f.deps.consumeStoppedDomain).not.toHaveBeenCalled()
    fs.unlinkSync(f.files(f.a)[0])
    expect(()=>f.open().run(f.a)).toThrow(/Original domain file/)
    expect(f.deps.consumeStoppedDomain).not.toHaveBeenCalled()
  })

  it('rechecks original retirement after each dispatched effect and resumes only the original missing file',()=>{
    const f=fixture(),unlink=fs.unlinkSync
    vi.spyOn(fs,'unlinkSync').mockImplementation(file=>{
      unlink(file)
      if(String(file)===f.files(f.a)[0])f.qualified.delete(f.a.domain_id)
    })
    expect(()=>f.open().run(f.a,f.qualify)).toThrow('Original Native retirement is unverified')
    expect(fs.existsSync(f.files(f.a)[0])).toBe(false)
    expect(f.files(f.a).slice(1).every(file=>fs.existsSync(file))).toBe(true)
    expect(f.deps.consumeStoppedDomain).not.toHaveBeenCalled()
    f.qualified.add(f.a.domain_id);f.open().run(f.a)
    expect(f.records.has(f.a.domain_id)).toBe(false)
  })

  it('does not accept a Promise as a synchronous writer or SQL publication receipt',()=>{
    const f=fixture()
    f.deps.assertCurrent.mockReturnValueOnce(Promise.resolve(true) as never)
    expect(()=>f.open().run(f.a,f.qualify)).toThrow()
    expect(fs.readdirSync(f.gc)).toEqual([])
    f.deps.consumeStoppedDomain.mockReturnValueOnce(Promise.resolve(true) as never)
    expect(()=>f.open().run(f.a,f.qualify)).toThrow()
    expect(f.open().pending(f.a.owner.instance_id)).toEqual([f.a])
    expect(f.records.has(f.a.domain_id)).toBe(true)
  })

  it('retains a finite pending entry when intent removal directory fsync fails and confirms only that original removal',()=>{
    const f=fixture(),sync=fs.fsyncSync;let fail=true
    vi.spyOn(fs,'fsyncSync').mockImplementation(fd=>{
      if(fail&&fs.fstatSync(fd).isDirectory()&&!fs.existsSync(f.intent())&&!f.records.has(f.a.domain_id)) {
        fail=false;throw Error('intent removal sync unknown')
      }
      sync(fd)
    })
    const owner=f.open();expect(()=>owner.run(f.a,f.qualify)).toThrow('intent removal sync unknown')
    expect(owner.pending(f.a.owner.instance_id)).toEqual([f.a])
    owner.run(f.a)
    expect(owner.pending(f.a.owner.instance_id)).toEqual([]);expect(f.deps.consumeStoppedDomain).toHaveBeenCalledOnce()
  })

  it('blocks only the owner of a left-over atomic temporary and refuses malformed or retargeted intents',()=>{
    const f=fixture(),temp=path.join(f.gc,'.'+f.a.owner.instance_id+'.json.10000000-0000-4000-8000-000000000001.tmp')
    fs.writeFileSync(temp,'incomplete',{mode:0o600})
    expect(()=>f.open().run(f.a,f.qualify)).toThrow(/temporary/)
    f.open().run(f.b,f.qualify);expect(fs.existsSync(temp)).toBe(true)
    fs.unlinkSync(temp);fs.writeFileSync(f.intent(),JSON.stringify({version:1,original:f.b}),{mode:0o600})
    expect(()=>f.open().pending(f.a.owner.instance_id)).toThrow()
  })

  it.each(['same','next'])('resumes the committed original after a verified %s atomic temporary was left by an interrupted writer',mode=>{
    const f=fixture()
    vi.spyOn(fs,'unlinkSync').mockImplementationOnce(()=>{throw Error('dispatch persisted')})
    expect(()=>f.open().run(f.a,f.qualify)).toThrow('dispatch persisted');vi.restoreAllMocks()
    const intent=JSON.parse(fs.readFileSync(f.intent(),'utf8')),temporary=structuredClone(intent)
    if(mode==='next') {
      fs.unlinkSync(f.files(f.a)[0]);temporary.files[0].phase='complete'
    }
    const temp=path.join(f.gc,'.'+f.a.owner.instance_id+'.json.10000000-0000-4000-8000-000000000001.tmp')
    fs.writeFileSync(temp,JSON.stringify(temporary)+'\n',{mode:0o600})
    expect(f.open().pending(f.a.owner.instance_id)).toEqual([f.a])
    const original=fs.readFileSync(f.intent())
    f.qualified.delete(f.a.domain_id)
    expect(()=>f.open().run(f.a)).toThrow('Original Native retirement is unverified')
    expect(fs.readFileSync(f.intent())).toEqual(original);expect(fs.existsSync(temp)).toBe(true)
    f.qualified.add(f.a.domain_id);f.open().run(f.a)
    expect(fs.readdirSync(f.gc)).toEqual([]);expect(f.records.has(f.a.domain_id)).toBe(false)
    expect(f.records.get(f.b.domain_id)).toEqual(f.b);expect(f.deps.consumeStoppedDomain).toHaveBeenCalledOnce()
  })

  it.each(['partial','operation','qualification','original','phase-jump','symlink','hardlink','public','oversize','fifo','multiple'])('preserves a %s atomic temporary and the original intent without freezing its sibling',kind=>{
    const f=fixture()
    vi.spyOn(fs,'unlinkSync').mockImplementationOnce(()=>{throw Error('dispatch persisted')})
    expect(()=>f.open().run(f.a,f.qualify)).toThrow('dispatch persisted');vi.restoreAllMocks()
    const original=fs.readFileSync(f.intent()),intent=JSON.parse(original.toString()),temporary=structuredClone(intent)
    const temp=path.join(f.gc,'.'+f.a.owner.instance_id+'.json.10000000-0000-4000-8000-000000000001.tmp')
    if(kind==='operation')temporary.operation_id='10000000-0000-4000-8000-000000000002'
    if(kind==='qualification')temporary.qualification_sha256='c'.repeat(64)
    if(kind==='original')temporary.original=f.b
    if(kind==='phase-jump')temporary.files.forEach((file:{phase:string})=>{file.phase='complete'})
    fs.writeFileSync(temp,kind==='partial'?'incomplete':JSON.stringify(temporary)+'\n',{mode:0o600})
    if(kind==='symlink'){fs.renameSync(temp,path.join(f.directory,'original-temp'));fs.symlinkSync(path.join(f.directory,'original-temp'),temp)}
    if(kind==='hardlink')fs.linkSync(temp,path.join(f.directory,'temp-link'))
    if(kind==='public')fs.chmodSync(temp,0o644)
    if(kind==='oversize')fs.writeFileSync(temp,'x'.repeat(8193))
    if(kind==='fifo'){fs.unlinkSync(temp);execFileSync('/usr/bin/mkfifo',['-m','600',temp])}
    if(kind==='multiple')fs.copyFileSync(temp,temp.replace('000000000001.tmp','000000000002.tmp'))
    expect(()=>f.open().run(f.a)).toThrow()
    expect(fs.readFileSync(f.intent())).toEqual(original);expect(fs.lstatSync(temp)).toBeDefined()
    expect(f.records.get(f.a.domain_id)).toEqual(f.a);expect(f.deps.consumeStoppedDomain).not.toHaveBeenCalled()
    f.open().run(f.b,f.qualify);expect(f.records.has(f.b.domain_id)).toBe(false)
    expect(fs.readFileSync(f.intent())).toEqual(original)
  })

  it.each(['writer','row','replacement','sync'])('does not consume metadata when %s changes during temporary retirement',kind=>{
    const f=fixture()
    vi.spyOn(fs,'unlinkSync').mockImplementationOnce(()=>{throw Error('dispatch persisted')})
    expect(()=>f.open().run(f.a,f.qualify)).toThrow('dispatch persisted');vi.restoreAllMocks()
    const original=fs.readFileSync(f.intent()),temp=path.join(f.gc,'.'+f.a.owner.instance_id+'.json.10000000-0000-4000-8000-000000000001.tmp')
    fs.writeFileSync(temp,original,{mode:0o600})
    if(kind==='row')f.records.set(f.a.domain_id,{...f.a,execution_id:'replacement'})
    if(kind==='writer'||kind==='replacement')f.deps.assertCurrent.mockImplementationOnce(()=>true).mockImplementationOnce(()=>{
      if(kind==='writer')throw Error('Original writer revoked')
      fs.renameSync(temp,path.join(f.directory,'old-temporary'));fs.writeFileSync(temp,original,{mode:0o600});return true
    })
    if(kind==='sync') {
      const sync=fs.fsyncSync
      vi.spyOn(fs,'fsyncSync').mockImplementation(fd=>{
        if(fs.fstatSync(fd).isDirectory()&&!fs.existsSync(temp))throw Error('temporary removal sync unknown')
        sync(fd)
      })
    }
    expect(()=>f.open().run(f.a)).toThrow()
    expect(fs.readFileSync(f.intent())).toEqual(original);expect(f.deps.consumeStoppedDomain).not.toHaveBeenCalled()
    expect(f.files(f.a).every(file=>fs.existsSync(file))).toBe(true)
    if(kind==='sync') {
      vi.restoreAllMocks();f.open().run(f.a)
      expect(f.records.has(f.a.domain_id)).toBe(false);expect(fs.readdirSync(f.gc)).toEqual([])
    } else expect(fs.existsSync(temp)).toBe(true)
  })

  it.each(['confirmed','confirmation-lost'])('composes real SQLite, ledger, files and reopened original intent with SQL %s',mode=>{
    const f=fixture(),limits=new Map([f.a,f.b].map(r=>[r.owner.instance_id,{memory_bytes:1000,pids:10}]))
    const state=path.join(f.directory,'state');fs.mkdirSync(state,{mode:0o700})
    const profile={database_bytes:131072,journal_bytes:262144,record_bytes:8192,records:100,
      transaction_bytes:65536,transaction_records:20,cache_bytes:8192,busy_ms:20}
    ExecutionPlatformState.initialize(state,profile,[...limits].map(([instance_id,limit])=>({
      kind:'instance',key:instance_id,before:null,after:{instance_id,limit},
    })),()=>{})
    let store:ExecutionPlatformState,ledger:SqliteExecutionResourceLedger,domains:SqliteExecutionDomainRegistry
    const open=()=>{
      store=new ExecutionPlatformState(state,profile,()=>{})
      ledger=new SqliteExecutionResourceLedger(store,{memory_bytes:2000,pids:30},limits,[])
      domains=new SqliteExecutionDomainRegistry(store,ledger)
    }
    open()
    try {
      const ready=(owner:ExecutionDomainRecord['owner'],execution:string)=>{
        const result=ledger.reserve(owner,execution,{memory_bytes:300,pids:3})
        if(result.status!=='reserved')throw Error('Expected original reservation')
        let record=domains.register(result.commitment);ledger.commit(result.commitment)
        record=domains.attachSandbox(record,'actual-sandbox-'+record.domain_id)
        return domains.acceptReady({...record,state:'running',creation_settled:true,ownership_verified:true,
          isolation_verified:true,resource_limits_verified:true,resources_reclaimed:false,resource_floor:null})
      }
      const target=ready(f.a.owner,'actual-a'),sibling=ready(f.b.owner,'actual-b')
      const original=domains.confirmStopped({...target,state:'stopped',creation_settled:true,ownership_verified:true,
        isolation_verified:true,resource_limits_verified:true,resources_reclaimed:true,resource_floor:null})
      let unchanged=ledger.snapshot()
      const siblingCommitment=store.read('commitment',sibling.commitment_id)
      for(const file of f.files(original))fs.writeFileSync(file,JSON.stringify({domain_id:original.domain_id}),{mode:0o600})
      const owner=()=>new ExecutionDomainRetirementFiles(f.gc,f.plans,new Set(limits.keys()),{
        assertCurrent:r=>{store.assertAvailable();expect(r).toEqual(original);return true},
        findDomain:id=>domains.snapshot().domains.find(r=>r.domain_id===id)??null,
        consumeStoppedDomain:r=>{domains.consumeStoppedDomain(r);return true},
      })
      if(mode==='confirmation-lost') {
        const commit=store.commit.bind(store)
        vi.spyOn(store,'commit').mockImplementation(changes=>{commit(changes);throw Error('actual SQL confirmation lost')})
        expect(()=>owner().run(original,f.qualify)).toThrow('Execution domain consumption is unconfirmed')
        expect(domains.snapshot().domains).toContainEqual(original)
        store.close();open();unchanged=ledger.snapshot();owner().run(original)
      } else owner().run(original,f.qualify)
      expect(store.read('domain',original.domain_id)).toBeNull()
      expect(store.read('domain',sibling.domain_id)).toEqual(sibling)
      expect(store.read('commitment',sibling.commitment_id)).toEqual(siblingCommitment)
      expect(domains.snapshot().domains).toEqual([{...sibling,state:mode==='confirmation-lost'?'unknown':'ready'}])
      expect(ledger.snapshot()).toEqual(unchanged)
      expect(f.files(original).every(file=>!fs.existsSync(file))).toBe(true);expect(fs.readdirSync(f.gc)).toEqual([])
    } finally {store!.close()}
  })
})
