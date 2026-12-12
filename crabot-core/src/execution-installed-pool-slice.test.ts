import fs from 'node:fs'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { installedExecutionPoolSlice } from './execution-installed-pool-slice.js'
import type { LinuxExecutionPlannedPoolSlot } from './execution-slot-pool-preparation-types.js'

const id='54000000-0000-4000-8000-000000000001',boot='54000000-0000-4000-8000-000000000002'
const plan=():LinuxExecutionPlannedPoolSlot=>({baseline:{baseline_id:id,pool_id:id,slot_id:1,kind:'control',resources:{memory_bytes:134217728,pids:4},
  commitment_resources:{memory_bytes:939524096,pids:252}},parent:{parent:'crabot-execution-cslot1.slice',cgroup_path:'/crabot.slice/crabot-execution.slice/crabot-execution-cslot1.slice',
  memory_bytes:134217728,pids:4,nano_cpus:1000000000}})
afterEach(()=>vi.restoreAllMocks())
describe('neutral fixed native pool slice authority boundaries',()=>{
  it.each(['parent','path','boot','maximum','description'] as const)('rejects non-fixed %s before any OS operation',field=>{
    const p=plan(),read=vi.spyOn(fs,'realpathSync');let b=boot,max=8,description='original-operation'
    if(field==='parent')p.parent.parent='system.slice'
    if(field==='path')p.parent.cgroup_path='/system.slice/crabot-execution-cslot1.slice'
    if(field==='boot')b='not-a-boot'
    if(field==='maximum')max=1048577
    if(field==='description')description='operation\nExtra=effect'
    expect(()=>installedExecutionPoolSlice(p,b,max,description,()=>{})).toThrow()
    expect(read).not.toHaveBeenCalled()
  })

  it.each(['assertFresh','create','observe'] as const)('cannot %s without the original caller write authority',async action=>{
    vi.spyOn(process,'platform','get').mockReturnValue('linux');vi.spyOn(process,'getuid').mockReturnValue(0);vi.spyOn(process,'geteuid').mockReturnValue(0)
    const read=vi.spyOn(fs,'realpathSync'),write=vi.spyOn(fs,'mkdirSync'),owner=vi.fn(()=>{throw new Error('original write owner lost')})
    const native=installedExecutionPoolSlice(plan(),boot,8,'original-operation',owner)
    await expect(native[action]()).rejects.toThrow('write owner lost')
    expect(owner).toHaveBeenCalledOnce();expect(read).not.toHaveBeenCalled();expect(write).not.toHaveBeenCalled()
  })

  it.each(['assertFresh','create','observe'] as const)('rejects a stale boot before %s touches a resource',async action=>{
    vi.spyOn(process,'platform','get').mockReturnValue('linux');vi.spyOn(process,'getuid').mockReturnValue(0);vi.spyOn(process,'geteuid').mockReturnValue(0)
    const open=vi.spyOn(fs,'openSync').mockReturnValue(10),write=vi.spyOn(fs,'mkdirSync'),actual=Buffer.from(id);let offset=0
    vi.spyOn(fs,'fstatSync').mockReturnValue({uid:0,mode:0o444,isFile:()=>true} as fs.Stats)
    vi.spyOn(fs,'readSync').mockImplementation(((fd:number,buffer:Buffer,start:number,length:number)=>{
      const count=Math.min(length,actual.length-offset);actual.copy(buffer,start,offset,offset+count);offset+=count;return count
    }) as typeof fs.readSync)
    vi.spyOn(fs,'closeSync').mockImplementation(()=>{})
    await expect(installedExecutionPoolSlice(plan(),boot,8,'original-operation',()=>{})[action]()).rejects.toThrow('OUTCOME_UNKNOWN')
    expect(open).toHaveBeenCalledOnce();expect(open.mock.calls[0][0]).toBe('/proc/sys/kernel/random/boot_id');expect(write).not.toHaveBeenCalled()
  })
})
