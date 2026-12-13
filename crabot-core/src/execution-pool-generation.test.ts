import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe,expect,it,vi } from 'vitest'
import { executionPoolGeneration,readInstalledExecutionPoolGeneration } from './execution-pool-generation.js'
import { executionInstallSteps,executionInstallFile,ExecutionPlatformInstallJournal,type ExecutionInstallBinding,type ExecutionPlatformInstallRecord } from './execution-platform-install.js'
import type { LinuxExecutionPoolPreparationRecord } from './execution-slot-pool-preparation-types.js'
import type { ExecutionPoolBootPlatformRecord } from './execution-pool-boot-types.js'
import type { ExecutionPoolBootSlotSource } from './execution-pool-boot-types.js'

// Generation provenance only. Prepared pool geometry, private readers, actual OS ownership and Native stock are caller seams.
const uuid=(n:number)=>'92000000-0000-4000-8000-'+String(n).padStart(12,'0'),sha=(x:unknown)=>createHash('sha256').update(JSON.stringify(x)).digest('hex')
const release=(letter:string,boot=1):ExecutionInstallBinding=>({core_id:letter.repeat(64),profile_sha256:letter.repeat(64),boot_id:uuid(boot)})
function install(binding:ExecutionInstallBinding,n=1):ExecutionPlatformInstallRecord {
  return {version:1,operation_id:uuid(n+10),binding,phase:'prepared',steps:executionInstallSteps.map(step=>({step,status:'completed',facts:{verified:1}}))}
}
function fixture(){
  let first=install(release('a')),active=structuredClone(first)
  const preparation={version:1,operation_id:uuid(20),binding:release('a'),phase:'prepared',slots:[]} as LinuxExecutionPoolPreparationRecord
  const stock:ExecutionPoolBootPlatformRecord={version:1,initial_preparation_sha256:sha(preparation),previous:null,
    current:{context:{operation_id:uuid(21),binding:release('a',2),source_boot_id:uuid(1)},accounts:[],autostart_invocation_id:null}}
  const owner=vi.fn(),initial={read:()=>structuredClone(first)},effective={read:()=>structuredClone(active)}
  const source=executionPoolGeneration(initial,effective,release('a',2),owner),facts=source.facts(preparation,stock)
  const advance=(letter:string)=>{
    active=install(release(letter,2),letter.charCodeAt(0));active.steps.find(row=>row.step==='state')!.facts={verified:1,...facts}
  }
  return {preparation,stock,facts,owner,initial,effective,advance,replaceInitial:()=>{first=install(release('d'))},
    mutateActive:()=>{active.operation_id=uuid(99)},open:(letter='b',boot=2)=>executionPoolGeneration(initial,effective,release(letter,boot),owner)}
}

describe('bounded pool provenance under the existing verified install/handoff chain',()=>{
  const node=(letter:string)=>'/opt/crabot/releases/'+letter.repeat(64)+'/.product-runtime/node/bin/node'
  const birth=(executable:string,boot=1)=>({slot:{identity:{boot_id:uuid(boot)}},core:{birth:{controller:{executable}}}}) as ExecutionPoolBootSlotSource
  it('retains original old-kernel paths only for private historical decoding, including the original source handoff',()=>{
    const f=fixture();f.advance('b');const generation=f.open()
    const source=executionPoolGeneration(f.initial,f.initial,release('a',2),f.owner)
    expect(generation.historicalNode(node('b'),birth(node('a')))).toBe(node('a'))
    expect(source.historicalNode(node('b'),birth(node('a')))).toBe(node('a'))
    expect(()=>source.historicalNode(node('b'),birth(node('c')))).toThrow('OUTCOME_UNKNOWN')
    expect(()=>generation.assertContext(f.preparation,release('a',2))).toThrow('OUTCOME_UNKNOWN')
  })
  it.each(['same-boot','other-root','malformed-release','relative-segment','unsealed-current','revoked'] as const)(
    'refuses historical decoder path substitution: %s',fault=>{
      const f=fixture();f.advance('b');const generation=f.open();let current=node('b'),source=birth(node('a'))
      if(fault==='same-boot')source=birth(node('a'),2)
      if(fault==='other-root')source=birth(node('a').replace('/opt/crabot/','/opt/other/'))
      if(fault==='malformed-release')source=birth(node('a').replace('a'.repeat(64),'xyz'))
      if(fault==='relative-segment')source=birth(node('a').replace('/releases/','/releases/../releases/'))
      if(fault==='unsealed-current')current='/opt/crabot/node'
      if(fault==='revoked')f.owner.mockImplementation(()=>{throw Error('original writer revoked')})
      expect(()=>generation.historicalNode(current,source)).toThrow()
    })
  it.skipIf(!process.getuid)('reads the original install beside the Root state directory, never from a fabricated file inside it',()=>{
    const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'crabot-pool-generation-')))
    try{
      fs.chmodSync(root,0o700);const state=path.join(root,'crabot-execution');fs.mkdirSync(state,{mode:0o700})
      const binding=release('a'),owner=vi.fn(),record=install(binding)
      new ExecutionPlatformInstallJournal(path.join(root,path.basename(executionInstallFile)),owner).write(record)
      const preparation={version:1,operation_id:uuid(20),binding,phase:'prepared',slots:[]} as LinuxExecutionPoolPreparationRecord
      expect(readInstalledExecutionPoolGeneration(state,binding,owner).assertContext(preparation,binding)).toBe(true)
      expect(fs.existsSync(path.join(state,path.basename(executionInstallFile)))).toBe(false)
    }finally{fs.rmSync(root,{recursive:true,force:true})}
  })
  it('keeps initial preparation immutable and separates physical stock from the current release authority',()=>{
    const f=fixture(),before=structuredClone(f.preparation);f.advance('b');const generation=f.open()
    expect(generation.assertRecord(f.preparation,f.stock)).toBe(true)
    expect(generation.assertContext(f.preparation,release('b',2))).toBe(true)
    expect(()=>generation.assertContext(f.preparation,f.stock.current.context.binding)).toThrow('OUTCOME_UNKNOWN')
    expect(f.preparation).toEqual(before)
  })
  it('verifies the old physical attempt after repeated upgrades without requiring an intervening kernel boot',()=>{
    const f=fixture();f.advance('b');const b=f.open(),next=b.facts(f.preparation,f.stock)
    expect(next).toEqual(f.facts);f.advance('c')
    expect(f.open('c').assertRecord(f.preparation,f.stock)).toBe(true)
  })
  it('allows the first new-generation boot to retain exactly the old authorized attempt, then ordinary same-generation boots',()=>{
    const f=fixture();f.advance('b');const generation=f.open('b',3)
    const next=structuredClone(f.stock);next.previous=structuredClone(next.current)
    next.current={context:{operation_id:uuid(22),binding:release('b',3),source_boot_id:uuid(2)},accounts:[],autostart_invocation_id:null}
    expect(generation.assertRecord(f.preparation,next)).toBe(true)
    const later=structuredClone(next);later.previous=structuredClone(later.current)
    later.current.context={operation_id:uuid(23),binding:release('b',4),source_boot_id:uuid(3)}
    expect(f.open('b',4).assertRecord(f.preparation,later)).toBe(true)
  })
  it.each(['preparation','stock','previous','initial','effective','owner','target'])('refuses changed %s instead of adopting a different original',fault=>{
    const f=fixture();f.advance('b');const generation=f.open()
    if(fault==='preparation')f.preparation.operation_id=uuid(91)
    if(fault==='stock')f.stock.current.autostart_invocation_id='c'.repeat(32)
    if(fault==='previous'){
      f.stock.previous=structuredClone(f.stock.current);f.stock.current.context.binding=release('b',2)
      f.stock.previous.context.operation_id=uuid(92)
    }
    if(fault==='initial')f.replaceInitial()
    if(fault==='effective')f.mutateActive()
    if(fault==='owner')f.owner.mockImplementation(()=>{throw Error('original writer revoked')})
    expect(()=>fault==='target'?generation.assertContext(f.preparation,release('c',2)):generation.assertRecord(f.preparation,f.stock)).toThrow()
  })
  it('requires the effective handoff to carry the bounded source facts',()=>{
    const f=fixture();f.advance('b');const effective=f.effective.read()!;effective.steps.find(row=>row.step==='state')!.facts={verified:1}
    expect(()=>executionPoolGeneration(f.initial,{read:()=>effective},release('b',2),f.owner)).toThrow('OUTCOME_UNKNOWN')
  })
})
