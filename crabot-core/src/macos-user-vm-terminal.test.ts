import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { readMacUserSandboxVmTerminal } from './macos-user-vm-terminal.js'
import type { MacUserSandboxVmTerminalBinding, MacUserSandboxVmTerminalRecord } from './macos-user-vm-types.js'

const cleanups: (()=>void)[]=[]
afterEach(()=>{vi.restoreAllMocks();for(const cleanup of cleanups.splice(0))cleanup()})
function fixture() {
  const directory=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'crabot-vm-terminal-read-')))
  const file=path.join(directory,'terminal.json'),fd=fs.openSync(file,fs.constants.O_RDWR|fs.constants.O_CREAT|fs.constants.O_EXCL,0o600)
  cleanups.push(()=>{fs.closeSync(fd);fs.rmSync(directory,{recursive:true,force:true})})
  const s=fs.fstatSync(fd,{bigint:true})
  const binding:MacUserSandboxVmTerminalBinding={vm_id:'11111111-1111-4111-8111-111111111111',
    subject:{pid:12345,parent_pid:process.pid,parent_started:'100:2',owner_uid:process.getuid!()},started:'200:3',
    host_boot_id:'22222222-2222-4222-8222-222222222222',terminal:{device:String(s.dev),inode:String(s.ino)}}
  const record:MacUserSandboxVmTerminalRecord={version:1,event:'stopped',vm_id:binding.vm_id,
    subject:binding.subject,started:binding.started,host_boot_id:binding.host_boot_id}
  const host={assertOwner:vi.fn(),originalExited:vi.fn(()=>true),confirmDurable:vi.fn(()=>{
    const d=fs.openSync(directory,fs.constants.O_RDONLY|fs.constants.O_DIRECTORY);try{fs.fsyncSync(d)}finally{fs.closeSync(d)}
  })}
  const write=(value:unknown)=>{fs.ftruncateSync(fd,0);fs.writeSync(fd,JSON.stringify(value),0,'utf8')}
  write(record)
  return {fd,file,directory,binding,record,host,write,read:()=>readMacUserSandboxVmTerminal(fd,binding,host)}
}

describe.skipIf(process.platform!=='darwin')('strict original macOS terminal reader',()=>{
  it.each(['stopped','not_started'] as const)('reads only a complete original %s after OS exit and durability',event=>{
    const f=fixture();f.write({...f.record,event,vm_id:event==='not_started'?null:f.binding.vm_id})
    expect(f.read()).toEqual({...f.record,event,vm_id:event==='not_started'?null:f.binding.vm_id})
    expect(f.host.originalExited).toHaveBeenCalledTimes(2);expect(f.host.confirmDurable).toHaveBeenCalledOnce()
  })
  it.each(['vm_id','started','host_boot_id','subject','extra','event','version'] as const)('rejects a changed %s',field=>{
    const f=fixture();f.write({...f.record,[field]:field==='subject'?{...f.record.subject,parent_started:'1:0'}:'wrong'})
    expect(f.read).toThrow();expect(f.host.confirmDurable).not.toHaveBeenCalled()
  })
  it.each(['empty','partial','utf8','oversize','mode','hardlink','inode'] as const)('rejects %s original material',fault=>{
    const f=fixture()
    if(fault==='empty')fs.ftruncateSync(f.fd,0)
    if(fault==='partial'){fs.ftruncateSync(f.fd,0);fs.writeSync(f.fd,'{',0,'utf8')}
    if(fault==='utf8'){fs.ftruncateSync(f.fd,0);fs.writeSync(f.fd,Buffer.from([0xff]),0,1,0)}
    if(fault==='oversize')fs.ftruncateSync(f.fd,8193)
    if(fault==='mode')fs.fchmodSync(f.fd,0o644)
    if(fault==='hardlink')fs.linkSync(f.file,f.file+'.link')
    if(fault==='inode')f.binding.terminal.inode='1'
    expect(f.read).toThrow();expect(f.host.confirmDurable).not.toHaveBeenCalled()
  })
  it('cannot consume a live or unknown original producer',()=>{
    const f=fixture();f.host.originalExited.mockReturnValue(false)
    expect(f.read).toThrow();expect(f.host.confirmDurable).not.toHaveBeenCalled()
  })
  it('rejects mutation or ownership loss while confirming durability',()=>{
    for(const fault of ['bytes','writer','producer','binding']){
      const f=fixture();f.host.confirmDurable.mockImplementation(()=>{
        if(fault==='bytes')f.write({...f.record,event:'not_started'})
        if(fault==='writer')f.host.assertOwner.mockImplementation(()=>{throw Error('writer lost')})
        if(fault==='producer')f.host.originalExited.mockReturnValue(false)
        if(fault==='binding')f.binding.started='300:4'
      })
      expect(f.read).toThrow()
    }
  })
  it('rejects a Promise from synchronous OS proof or durability callbacks',()=>{
    const f=fixture();f.host.originalExited.mockReturnValue(Promise.resolve(true) as never)
    expect(f.read).toThrow()
    f.host.originalExited.mockReturnValue(true);f.host.confirmDurable.mockReturnValue(Promise.resolve() as never)
    expect(f.read).toThrow()
  })
})
