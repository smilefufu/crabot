import fs from 'node:fs'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { PrivateExecutionJournal } from './private-execution-journal.js'
import { installedExecutionPoolAccountPlan, isOriginalExecutionPoolAccount } from './execution-installed-pool-accounts.js'
import { controlUuid, ExecutionControlError } from './execution-control-protocol.js'
import { observeLinuxExecutionWorkspaceAnchor, prepareLinuxExecutionWorkspaceAnchor, verifyLinuxExecutionWorkspaceSource } from './execution-linux-workspace-anchor.js'
import { copyExecutionPoolAccountReceipt } from './execution-pool-workspace-boot.js'
import { installedExecutionPoolWorkspaceBoot, type InstalledExecutionPoolWorkspaceBootContext } from './execution-installed-pool-workspace-boot.js'
import type { LinuxExecutionPoolAccountPlan, LinuxExecutionPoolAccountReceipt } from './execution-pool-account-types.js'
import type { ExecutionInstanceProvision } from './execution-platform-state-types.js'
import type { LinuxExecutionInstalledProfile } from './execution-installed-profile.js'
import type { createLinuxExecutionServices } from './execution-linux-service.js'

type Registry=Parameters<typeof createLinuxExecutionServices>[1]['registry']
type Stage='probe_workspace'|'prepare_workspace'|'persist_prepare_receipt'|'read_original_receipt'|'verify_original_workspace'
const workspaceRoot='/run/crabot-execution-workspaces',receiptDirectory='/var/lib/crabot-execution/pool-account-results',maximum=8192
const unknown=():never=>{throw new ExecutionControlError('OUTCOME_UNKNOWN')}
function root():void {if(process.platform!=='linux'||process.getuid?.()!==0||process.geteuid?.()!==0)unknown()}
function protectedDirectory(directory:string):void {
  if(fs.realpathSync(directory)!==directory)unknown()
  for(let current=directory;;current=path.dirname(current)){
    const s=fs.lstatSync(current)
    if(!s.isDirectory()||s.uid!==0||s.mode&0o022)unknown()
    if(current==='/')break
  }
}
function absent(file:string):boolean {
  try{fs.lstatSync(file);return false}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return true;throw error}
}
function boot():string {
  const value=fs.readFileSync('/proc/sys/kernel/random/boot_id','utf8').trim()
  if(!controlUuid(value))return unknown();return value
}
function diagnose(uid:number,stage:Stage,error:unknown):void {
  const code=error instanceof ExecutionControlError?error.code:'OPERATION_FAILED'
  try{console.error('[crabot-execution] pool_account uid='+uid+' stage='+stage+' code='+code
    +'；检查原开通作业、pool-account-results/u'+uid+'.json、原本人工作区和实际挂载；保留未知记录，修复后沿原管理员开通作业重试。')}
  catch{/* Diagnostics never replace the original failure. */}
}

/** Original account workspace only; neutral FD mount helpers, no permanent instance/cgroup provisioning. */
export function installedExecutionPoolAccountWorkspace(profile:LinuxExecutionInstalledProfile,registry:Registry,assertOwner:()=>void,
  recovery?:InstalledExecutionPoolWorkspaceBootContext){
  const resolve=(uid:number):LinuxExecutionPoolAccountPlan=>{
    root();assertOwner()
    const accounts=registry.read().filter(a=>a.uid===uid),a=accounts[0]
    if(accounts.length!==1||!a.enabled||a.registration_binding!==undefined
      ||!isDeepStrictEqual(registry.verifyAccount(a),{uid:a.uid,gid:a.gid,user:a.user,home:a.home}))return unknown()
    return installedExecutionPoolAccountPlan(a,profile)
  }
  const anchor=(plan:LinuxExecutionPoolAccountPlan)=>({source:path.join(plan.account.data_dir,'workspaces/default'),
    target:path.join(workspaceRoot,plan.instance_id),uid:plan.account.uid,gid:plan.account.gid})
  const current=(plan:LinuxExecutionPoolAccountPlan,original:ExecutionInstanceProvision,outer:()=>void)=>{
    root();assertOwner();outer()
    if(!isDeepStrictEqual(resolve(plan.account.uid),plan)||!isOriginalExecutionPoolAccount(plan,original)||original.phase==='reserved')unknown()
    for(const directory of [workspaceRoot,receiptDirectory]){
      protectedDirectory(directory)
      if((fs.lstatSync(directory).mode&0o777)!==0o700)unknown()
    }
  }
  const source=(plan:LinuxExecutionPoolAccountPlan,original:ExecutionInstanceProvision,outer:()=>void)=>{
    current(plan,original,outer);const name='u'+plan.account.uid+'.json'
    if(absent(path.join(receiptDirectory,name)))return null
    const journal=new PrivateExecutionJournal<LinuxExecutionPoolAccountReceipt>(receiptDirectory,name,maximum)
    const receipt=copyExecutionPoolAccountReceipt(journal.initial)
    if(receipt.operation_id!==original.operation_id||receipt.binding_sha256!==original.binding_sha256
      ||receipt.profile_sha256!==(original.prepared_profile_sha256??original.profile_sha256))unknown()
    journal.confirmDurable();current(plan,original,outer);return {journal,receipt}
  }
  const observe=async(plan:LinuxExecutionPoolAccountPlan,original:ExecutionInstanceProvision,outer:()=>void):Promise<boolean>=>{
    let stage:Stage='read_original_receipt'
    try{
      const first=source(plan,original,outer)
      if(!first)return false
      const {receipt}=first;stage='verify_original_workspace'
      if(receipt.boot_id!==boot()){
        if(!recovery)return unknown()
        return installedExecutionPoolWorkspaceBoot(plan,receipt,recovery,()=>{current(plan,original,outer);first.journal.confirmDurable()}).observe()
      }
      const matched=observeLinuxExecutionWorkspaceAnchor({...anchor(plan),identity:receipt.workspace},()=>current(plan,original,outer))
      current(plan,original,outer);return matched
    }catch(error){diagnose(plan.account.uid,stage,error);throw error}
  }
  return {resolve,observe,recover:async(plan:LinuxExecutionPoolAccountPlan,original:ExecutionInstanceProvision,operation:string,outer:()=>void)=>{
    current(plan,original,outer)
    if(!recovery||!controlUuid(operation)||original.phase!=='prepared')return unknown()
    const first=source(plan,original,outer)
    if(!first)return unknown()
    if(first.receipt.boot_id===boot()){
      if(await observe(plan,original,outer)!==true)return unknown()
      return
    }
    await installedExecutionPoolWorkspaceBoot(plan,first.receipt,recovery,()=>{
      current(plan,original,outer);first.journal.confirmDurable()
    }).restore(operation)
  },prepare:async(plan:LinuxExecutionPoolAccountPlan,original:ExecutionInstanceProvision,outer:()=>void)=>{
    let stage:Stage='probe_workspace'
    try{
      current(plan,original,outer)
      if(original.phase!=='preparing')return unknown()
      const binding=anchor(plan),name='u'+plan.account.uid+'.json'
      verifyLinuxExecutionWorkspaceSource(binding,()=>current(plan,original,outer))
      if(!absent(binding.target)||!absent(path.join(receiptDirectory,name)))return unknown()
      fs.mkdirSync(binding.target,{mode:0o700});stage='prepare_workspace'
      await prepareLinuxExecutionWorkspaceAnchor(binding,()=>current(plan,original,outer),'system');current(plan,original,outer)
      const identity=fs.lstatSync(binding.target,{bigint:true}),receipt:LinuxExecutionPoolAccountReceipt={version:1,operation_id:original.operation_id,
        binding_sha256:original.binding_sha256,profile_sha256:original.profile_sha256,boot_id:boot(),
        workspace:{device:identity.dev.toString(),inode:identity.ino.toString()}}
      if(Buffer.byteLength(JSON.stringify(receipt))+1>maximum)return unknown()
      stage='persist_prepare_receipt';current(plan,original,outer);PrivateExecutionJournal.initialize(receiptDirectory,name,receipt)
      current(plan,original,outer)
      if(await observe(plan,original,outer)!==true)return unknown()
    }catch(error){diagnose(plan.account.uid,stage,error);throw error}
  }}
}
