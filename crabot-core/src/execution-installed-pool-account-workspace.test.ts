import fs from 'node:fs'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { installedExecutionPoolAccountWorkspace } from './execution-installed-pool-account-workspace.js'
import { installedExecutionPoolAccountPlan } from './execution-installed-pool-accounts.js'
import { executionAccountBinding } from './execution-account-binding.js'
import type { LinuxExecutionInstalledProfile } from './execution-installed-profile.js'
import type { ExecutionInstanceProvision } from './execution-platform-state-types.js'

// Receipt identity only. Root ownership, journal I/O and the actual FD mount are explicit seams.
const hooks=vi.hoisted(()=>({receipt:{} as Record<string,unknown>,durable:vi.fn(),observe:vi.fn((..._args:unknown[])=>true),prepare:vi.fn(),read:vi.fn()}))
vi.mock('./private-execution-journal.js',()=>({PrivateExecutionJournal:class {
  readonly initial=structuredClone(hooks.receipt)
  constructor(...args:unknown[]){hooks.read(...args)}
  confirmDurable(){hooks.durable()}
}}))
vi.mock('./execution-linux-workspace-anchor.js',()=>({observeLinuxExecutionWorkspaceAnchor:(...args:unknown[])=>hooks.observe(...args),
  prepareLinuxExecutionWorkspaceAnchor:(...args:unknown[])=>hooks.prepare(...args),verifyLinuxExecutionWorkspaceSource:vi.fn()}))
afterEach(()=>{vi.restoreAllMocks();vi.clearAllMocks()})
const uuid=(n:number)=>'91000000-0000-4000-8000-'+String(n).padStart(12,'0')
function fixture(upgraded=true){
  vi.spyOn(process,'platform','get').mockReturnValue('linux');vi.spyOn(process,'getuid').mockReturnValue(0);vi.spyOn(process,'geteuid').mockReturnValue(0)
  vi.spyOn(fs,'realpathSync').mockImplementation(((p:unknown)=>p) as typeof fs.realpathSync)
  vi.spyOn(fs,'lstatSync').mockImplementation((()=>({uid:0,mode:0o40700,isDirectory:()=>true})) as unknown as typeof fs.lstatSync)
  vi.spyOn(fs,'readFileSync').mockImplementation(((p:unknown)=>{if(p!=='/proc/sys/kernel/random/boot_id')throw Error('Unexpected read');return uuid(1)}) as typeof fs.readFileSync)
  const write=vi.spyOn(fs,'writeFileSync').mockImplementation(()=>{}),mkdir=vi.spyOn(fs,'mkdirSync').mockImplementation(()=>undefined)
  const account={uid:62001,gid:62001,user:'qa1',home:'/home/qa1',data_dir:'/home/qa1/.crabot/data-100',port_offset:100,enabled:true,autostart:false}
  const profile={image:'sha256:'+'a'.repeat(64),core_budget:{memory_bytes:1073741824,pids:256},work_parent:{memory_bytes:1610612736,pids:256}} as LinuxExecutionInstalledProfile
  const previous=installedExecutionPoolAccountPlan(account,profile)
  if(upgraded)profile.image='sha256:'+'b'.repeat(64)
  const plan=installedExecutionPoolAccountPlan(account,profile)
  const original:ExecutionInstanceProvision={version:1,operation_id:uuid(2),uid:account.uid,instance_id:plan.instance_id,
    binding_sha256:executionAccountBinding(account),profile_sha256:plan.profile_sha256,phase:'prepared',
    ...(upgraded?{prepared_profile_sha256:previous.profile_sha256}:{})}
  hooks.receipt={version:1,operation_id:original.operation_id,binding_sha256:original.binding_sha256,profile_sha256:previous.profile_sha256,
    boot_id:uuid(1),workspace:{device:'1',inode:'77'}}
  const owner=vi.fn(),outer=vi.fn(),registry={read:()=>[account],verifyAccount:()=>({uid:account.uid,gid:account.gid,user:account.user,home:account.home})}
  const facilities=installedExecutionPoolAccountWorkspace(profile,registry as never,owner)
  return {plan,original,owner,outer,write,mkdir,observe:()=>facilities.observe(plan,original,outer)}
}

describe.skipIf(!process.getuid)('pool original account receipt across the existing upgrade profile rebind',()=>{
  it.each([false,true])('observes the untouched original receipt with upgraded=%s without preparing or migrating',async upgraded=>{
    const f=fixture(upgraded),before=structuredClone(hooks.receipt)
    expect(await f.observe()).toBe(true)
    expect(hooks.observe).toHaveBeenCalledOnce();expect(hooks.observe.mock.calls[0][0]).toMatchObject({uid:62001,identity:{device:'1',inode:'77'}})
    expect(hooks.durable).toHaveBeenCalled();expect(hooks.receipt).toEqual(before)
    expect(hooks.read).toHaveBeenCalledWith('/var/lib/crabot-execution/pool-account-results','u62001.json',8192)
    expect(hooks.prepare).not.toHaveBeenCalled();expect(f.write).not.toHaveBeenCalled();expect(f.mkdir).not.toHaveBeenCalled()
  })
  it.each(['original-profile','operation','binding','receipt-profile','current-profile','owner'])('rejects a changed %s before mount observation',async fault=>{
    const f=fixture()
    if(fault==='original-profile')f.original.prepared_profile_sha256='c'.repeat(64)
    if(fault==='operation')hooks.receipt.operation_id=uuid(3)
    if(fault==='binding')hooks.receipt.binding_sha256='d'.repeat(64)
    if(fault==='receipt-profile')hooks.receipt.profile_sha256=f.original.profile_sha256
    if(fault==='current-profile')f.original.profile_sha256='e'.repeat(64)
    if(fault==='owner')f.owner.mockImplementation(()=>{throw Error('Original writer revoked')})
    await expect(f.observe()).rejects.toThrow()
    expect(hooks.observe).not.toHaveBeenCalled();expect(hooks.prepare).not.toHaveBeenCalled();expect(f.write).not.toHaveBeenCalled()
  })
})
