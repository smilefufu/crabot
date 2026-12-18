import { afterEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DurableExecutionDomainRegistry } from './durable-execution-domain-registry.js'
import { DurableExecutionResourceLedger } from './durable-execution-resource-ledger.js'
import type { ExecutionDomainEvidence, ExecutionDomainRecord } from './execution-domain-types.js'

const roots:string[]=[],owner={instance_id:'a',runtime_id:'one'},amount={memory_bytes:100,pids:1}
function fixture() {
  const directory=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'crabot-domain-journal-')))
  roots.push(directory);fs.chmodSync(directory,0o700)
  DurableExecutionResourceLedger.initialize(directory);DurableExecutionDomainRegistry.initialize(directory)
  const open=()=>{
    const ledger=new DurableExecutionResourceLedger(directory,{memory_bytes:1000,pids:10},new Map([['a',{memory_bytes:1000,pids:10}]]),8192)
    return {ledger,domains:new DurableExecutionDomainRegistry(directory,ledger,8192)}
  }
  const state=open(),file=path.join(directory,'execution-domains.json')
  const register=()=>{
    const reservation=state.ledger.reserve(owner,'work',amount)
    if(reservation.status!=='reserved')throw new Error('Expected reservation')
    return {commitment:reservation.commitment,record:state.domains.register(reservation.commitment)}
  }
  return {directory,file,...state,open,register,disk:()=>JSON.parse(fs.readFileSync(file,'utf8'))}
}
const evidence=(record:ExecutionDomainRecord):ExecutionDomainEvidence=>({...record,state:'stopped',creation_settled:true,ownership_verified:true,isolation_verified:false,resource_limits_verified:false,resources_reclaimed:true,resource_floor:null})
afterEach(()=>{vi.restoreAllMocks();for(const directory of roots.splice(0))fs.rmSync(directory,{recursive:true,force:true})})

describe.skipIf(process.platform==='win32')('durable owned execution domains',()=>{
  it('persists ownership and stop intent before returning, then restores unknown with held resources',()=>{
    const f=fixture(),{record,commitment}=f.register()
    expect(f.disk().domains[0]).toMatchObject({domain_id:record.domain_id,state:'preparing',sandbox_id:null})
    expect(fs.statSync(f.file).mode&0o777).toBe(0o600)
    f.ledger.commit(commitment)
    f.domains.requestStop(record)
    f.domains.attachSandbox(record,'late')
    const restored=f.open()
    expect(restored.domains.snapshot().domains[0]).toMatchObject({state:'unknown',stop_requested:true,sandbox_id:'late'})
    expect(restored.ledger.used()).toEqual(amount)
  })
  it('retains resources when the domain write fails before stopped is durable',()=>{
    const f=fixture(),{record,commitment}=f.register();f.ledger.commit(commitment)
    const rename=fs.renameSync
    vi.spyOn(fs,'renameSync').mockImplementation((source,target)=>{
      if(target===f.file)throw new Error('synthetic domain rename ENOSPC')
      return rename(source,target)
    })
    expect(()=>f.domains.confirmStopped(evidence(record))).toThrow('admission is blocked')
    expect(f.domains.persistenceBlocked).toBe(true)
    expect(f.ledger.used()).toEqual(amount)
    vi.restoreAllMocks();expect(f.open().ledger.used()).toEqual(amount)
    expect(f.open().domains.snapshot().domains[0].state).toBe('unknown')
  })
  it('keeps a durable stopped domain and held charge when the second-file resource release fails',()=>{
    const f=fixture(),{record,commitment}=f.register();f.ledger.commit(commitment)
    const rename=fs.renameSync
    vi.spyOn(fs,'renameSync').mockImplementation((source,target)=>{
      if(String(target).endsWith('/resource-commitments.json'))throw new Error('synthetic ledger rename ENOSPC')
      return rename(source,target)
    })
    expect(()=>f.domains.confirmStopped(evidence(record))).toThrow('resource return failed')
    expect(f.disk().domains[0].state).toBe('stopped')
    vi.restoreAllMocks()
    const recovered=f.open()
    expect(recovered.ledger.used()).toEqual(amount)
    expect(recovered.domains.snapshot().domains[0].state).toBe('stopped')
    recovered.domains.confirmStopped(evidence(record))
    expect(f.open().ledger.used()).toEqual({memory_bytes:0,pids:0})
  })
  it('does not drop a reservation whose domain registration was interrupted',()=>{
    const f=fixture();f.ledger.reserve(owner,'orphan-reservation',amount)
    const recovered=f.open()
    expect(recovered.domains.snapshot().domains).toEqual([])
    expect(recovered.ledger.used()).toEqual(amount)
  })
  it('refuses absent, corrupt, symlinked or hardlinked domain stores without initializing an empty snapshot',()=>{
    const f=fixture()
    fs.writeFileSync(f.file,'{corrupt')
    expect(()=>f.open()).toThrow()
    expect(()=>DurableExecutionDomainRegistry.initialize(f.directory)).toThrow()
    fs.unlinkSync(f.file);expect(()=>f.open()).toThrow();expect(fs.existsSync(f.file)).toBe(false)
    const other=path.join(f.directory,'other.json');fs.writeFileSync(other,'{"version":1,"domains":[]}',{mode:0o600})
    fs.symlinkSync(other,f.file);expect(()=>f.open()).toThrow()
    fs.unlinkSync(f.file);fs.linkSync(other,f.file);expect(()=>f.open()).toThrow()
  })
  it('rejects an old writer rather than overwriting externally changed domains',()=>{
    const f=fixture(),{record,commitment}=f.register();f.ledger.commit(commitment)
    const changed=JSON.stringify({version:1,domains:[]})
    fs.writeFileSync(f.file,changed)
    expect(()=>f.domains.requestStop(record)).toThrow('admission is blocked')
    expect(fs.readFileSync(f.file,'utf8')).toBe(changed)
    expect(f.ledger.used()).toEqual(amount)
  })
})
