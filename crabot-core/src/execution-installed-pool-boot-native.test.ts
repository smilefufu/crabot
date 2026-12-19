import { createHash } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { installedExecutionPoolBootNative } from './execution-installed-pool-boot-native.js'

const hooks = vi.hoisted(()=>({slice:vi.fn(),exit:vi.fn()}))
vi.mock('./execution-installed-pool-slice.js',()=>({installedExecutionPoolSlice:(...args:unknown[])=>hooks.slice(...args)}))
vi.mock('./execution-pool-boot-native-exit.js',()=>({readExecutionPoolBootNativeExit:(input:unknown)=>hooks.exit(input)}))
afterEach(()=>{vi.restoreAllMocks();vi.resetAllMocks()})
const uuid=(n:number)=>'59000000-0000-4000-8000-'+String(n).padStart(12,'0'),mib=1048576

function fixture(phase='captured') {
  vi.spyOn(process,'platform','get').mockReturnValue('linux');vi.spyOn(process,'getuid').mockReturnValue(0);vi.spyOn(process,'geteuid').mockReturnValue(0)
  const planned={baseline:{baseline_id:uuid(1),pool_id:uuid(2),slot_id:1,kind:'control',resources:{memory_bytes:128*mib,pids:4},
    commitment_resources:{memory_bytes:896*mib,pids:252}},parent:{parent:'crabot-execution-cslot1.slice',cgroup_path:'/crabot.slice/crabot-execution.slice/crabot-execution-cslot1.slice',
    memory_bytes:128*mib,pids:4,nano_cpus:1000000000}}
  const binding={boot_id:uuid(3),core_id:'a'.repeat(64),profile_sha256:'b'.repeat(64)},identity={boot_id:binding.boot_id,cgroup_inode:'100',invocation_id:'c'.repeat(32)}
  const first={version:1,operation_id:uuid(4),binding,phase:'prepared',slots:[{slot:planned,phase:'observed',identity}]}
  const source={version:1,slot:{...planned,identity},lease:null,core:null,work_slot:null,domain:null,commitment:null,control_dispatch:null,work_dispatch:null}
  const context={operation_id:uuid(5),binding:{...binding,boot_id:uuid(6)},source_boot_id:binding.boot_id},operation_id=uuid(7)
  const record={version:1,initial_preparation_sha256:createHash('sha256').update(JSON.stringify(first)).digest('hex'),previous:null,retained:null,
    current:{operation_id,context,source,predecessor:source.slot,phase,host_exit:null,identity:null}}
  const preparation={read:vi.fn(()=>structuredClone(first))},journal={planned:structuredClone(planned),context:structuredClone(context),initial:record.initial_preparation_sha256,
    read:vi.fn(()=>structuredClone(record)),confirmDurable:vi.fn(()=>structuredClone(record))}
  const native={inspectProcess:vi.fn(()=>null)},owner=vi.fn(),objects={max_control_slots:1,max_work_slots:0,control_max_descendants:8,work_max_descendants:20}
  const effects={assertFresh:vi.fn(async()=>{}),create:vi.fn(async()=>identity),observe:vi.fn(async()=>identity)}
  hooks.slice.mockImplementation((_slot,_boot,_max,_description,current)=>{current();return effects})
  hooks.exit.mockImplementation(async(input)=>{input.assertCurrent();return {qualified:'exit-seam'}})
  const helper={parent:{},budget:{},slots_max_bytes:32768}
  const run=()=>installedExecutionPoolBootNative(preparation as any,journal as any,objects as any,'/opt/crabot/node',helper as any,native,owner)
  return {first,source,context,operation_id,record,preparation,journal,native,owner,objects,effects,helper,run}
}

describe('pool boot installed Native authority with explicit record and Native seams',()=>{
  it('binds Host observation to the durable original captured source and exact boot',async()=>{
    const f=fixture();await f.run().exit(f.source as any)
    expect(hooks.exit).toHaveBeenCalledOnce();expect(hooks.exit.mock.calls[0][0]).toMatchObject({source:f.source,node:'/opt/crabot/node',helper:f.helper,
      native:f.native,binding:f.context.binding});expect(hooks.slice).not.toHaveBeenCalled()
  })

  it.each(['create','observe'] as const)('binds %s to the original dispatch id and fixed descendant budget',async action=>{
    const f=fixture('dispatching');await f.run()[action](f.operation_id)
    expect(f.effects[action]).toHaveBeenCalledOnce();expect(hooks.slice.mock.calls[0].slice(0,4)).toEqual([f.journal.planned,f.context.binding.boot_id,8,
      'Crabot pool boot '+f.operation_id+' '+f.journal.planned.baseline.baseline_id])
  })

  it('permits freshness only after the old Host proof is durably recorded',async()=>{
    const f=fixture('proven');await f.run().assertFresh();expect(f.effects.assertFresh).toHaveBeenCalledOnce()
    f.record.current.phase='captured';await expect(f.run().assertFresh()).rejects.toThrow('OUTCOME_UNKNOWN')
  })

  it.each(['phase','operation','seal','predecessor','plan','capacity','binding','context','uid','owner'] as const)('rejects changed %s before any Native effect',async fault=>{
    const f=fixture('dispatching');let operation=f.operation_id
    if(fault==='phase')f.record.current.phase='proven'
    if(fault==='operation')operation=uuid(99)
    if(fault==='seal')f.journal.initial='f'.repeat(64)
    if(fault==='predecessor')f.record.current.predecessor.identity.cgroup_inode='999'
    if(fault==='plan')f.journal.planned.parent.memory_bytes++
    if(fault==='capacity')f.objects.max_control_slots++
    if(fault==='binding')f.journal.context.binding.core_id='d'.repeat(64)
    if(fault==='context')f.journal.context.operation_id=uuid(90)
    if(fault==='uid')vi.mocked(process.geteuid!).mockReturnValue(62001)
    if(fault==='owner')f.owner.mockImplementation(()=>{throw new Error('original owner lost')})
    await expect(f.run().create(operation)).rejects.toThrow();expect(hooks.slice).not.toHaveBeenCalled();expect(hooks.exit).not.toHaveBeenCalled()
  })

  it('refuses a substituted Host source before observation',async()=>{
    const f=fixture(),source=structuredClone(f.source);source.slot.identity.cgroup_inode='999'
    await expect(f.run().exit(source as any)).rejects.toThrow('OUTCOME_UNKNOWN');expect(hooks.exit).not.toHaveBeenCalled()
  })

  it.each(['operation','preparation','owner'] as const)('rechecks original %s through the actual Native callback',async fault=>{
    const f=fixture('dispatching')
    hooks.slice.mockImplementation((_slot,_boot,_max,_description,current)=>{
      if(fault==='operation')f.record.current.operation_id=uuid(90)
      if(fault==='preparation')f.first.operation_id=uuid(91)
      if(fault==='owner')f.owner.mockImplementation(()=>{throw new Error('original owner lost')})
      current();return f.effects
    })
    await expect(f.run().create(f.operation_id)).rejects.toThrow();expect(f.effects.create).not.toHaveBeenCalled()
  })
})
