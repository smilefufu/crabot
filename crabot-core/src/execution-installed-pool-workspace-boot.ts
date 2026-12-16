import fs from 'node:fs'
import path from 'node:path'
import { spawn, execFileSync } from 'node:child_process'
import { isDeepStrictEqual } from 'node:util'
import type { WorkerProcessIdentity } from 'crabot-shared'
import { ExecutionControlError, controlUuid } from './execution-control-protocol.js'
import { ExecutionPoolWorkspaceBoot, copyExecutionPoolAccountReceipt, executionPoolWorkspaceBootDirectory,
  openExecutionPoolWorkspaceProducer } from './execution-pool-workspace-boot.js'
import { PrivateExecutionJournal } from './private-execution-journal.js'
import { verifyLinuxExecutionWorkspaceSource, observeLinuxExecutionWorkspaceAnchor,
  observeLinuxExecutionWorkspaceAnchorMount, prepareLinuxExecutionWorkspaceAnchor } from './execution-linux-workspace-anchor.js'
import type { ExecutionBootContext } from './execution-platform-boot.js'
import type { LinuxExecutionPoolAccountPlan, LinuxExecutionPoolAccountReceipt } from './execution-pool-account-types.js'
import type { ExecutionPoolWorkspaceBootRequest as Request } from './execution-pool-workspace-boot-types.js'
import type { ExecutionPoolBootPlatformRecord } from './execution-pool-boot-types.js'

export interface InstalledExecutionPoolWorkspaceBootContext {
  context: ExecutionBootContext
  node: string
  native: {inspectProcess(pid: number): WorkerProcessIdentity | null}
  timeout_ms: number
}
const unknown = (): never => { throw new ExecutionControlError('OUTCOME_UNKNOWN') }
const state = '/var/lib/crabot-execution',root = '/run/crabot-execution-workspaces'
function host(context: ExecutionBootContext): void {
  if (process.platform !== 'linux' || process.getuid?.() !== 0 || process.geteuid?.() !== 0
    || fs.readFileSync('/proc/sys/kernel/random/boot_id','utf8').trim() !== context.binding.boot_id) return unknown()
}
function absent(file: string): boolean {
  try { fs.lstatSync(file);return false } catch(error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true;throw error }
}
function privateDirectory(directory: string): void {
  if (fs.realpathSync(directory) !== directory) return unknown()
  for (let current=directory;;current=path.dirname(current)) {
    const s=fs.lstatSync(current)
    if (!s.isDirectory() || s.uid !== 0 || s.mode & 0o022) return unknown()
    if (current==='/') break
  }
  if ((fs.lstatSync(directory).mode & 0o777) !== 0o700) return unknown()
}
const account = (a: Request['account']) => ({uid:a.uid,gid:a.gid,user:a.user,home:a.home,data_dir:a.data_dir,port_offset:a.port_offset})
const anchor = (r: Request) => ({source:path.join(r.account.data_dir,'workspaces/default'),target:path.join(root,r.instance_id),
  uid:r.account.uid,gid:r.account.gid,identity:r.source.workspace})
function target(plan: LinuxExecutionPoolAccountPlan,context: ExecutionBootContext): string {
  const record = new PrivateExecutionJournal<ExecutionPoolBootPlatformRecord>(state,'pool-boot.json',1048576).initial
  if (record?.version !== 1 || !isDeepStrictEqual(record.current?.context,context) || !Array.isArray(record.current.accounts)
    || record.current.accounts.length > 200) return unknown()
  const entries=record.current.accounts.filter(e=>e.uid === plan.account.uid),entry=entries[0]
  if (entries.length !== 1 || entry.instance_id !== plan.instance_id || !controlUuid(entry.operation_id)) return unknown()
  return entry.operation_id
}
function launch(node: string,uid: number,operation: string,timeout: number): Promise<void> {
  return new Promise((resolve,reject)=>{
    const child=spawn(node,[path.join(__dirname,'execution-pool-workspace-producer-main.js'),String(uid),operation],{
      cwd:'/',env:{PATH:'/usr/bin:/bin',LANG:'C',UV_THREADPOOL_SIZE:'1'},stdio:['ignore','pipe','pipe'],
    })
    let settled=false,bytes=0
    const finish=(ok:boolean)=>{if(settled)return;settled=true;clearTimeout(timer);if(ok)resolve();else reject(new ExecutionControlError('OUTCOME_UNKNOWN'))}
    const cancel=()=>{if(settled)return;try{child.kill('SIGTERM')}catch{/* Original receipt/Native exit still required. */}finish(false)}
    const timer=setTimeout(cancel,timeout)
    for(const stream of [child.stdout,child.stderr])stream?.on('data',chunk=>{bytes+=chunk.length;if(bytes>16384)cancel()})
    child.once('error',()=>finish(false));child.once('exit',(code,signal)=>finish(code===0&&signal===null))
  })
}

/** Only a qualified shared pool job may prepare; ordinary account observation is read-only. */
export function installedExecutionPoolWorkspaceBoot(plan: LinuxExecutionPoolAccountPlan,source: LinuxExecutionPoolAccountReceipt,
  options: InstalledExecutionPoolWorkspaceBootContext,current: ()=>void) {
  current();host(options.context)
  const expected: Request = {context:structuredClone(options.context),operation_id:target(plan,options.context),instance_id:plan.instance_id,
    account:account(plan.account),source:copyExecutionPoolAccountReceipt(source)}
  const check=()=>{
    current();host(options.context)
    if (target(plan,options.context)!==expected.operation_id || fs.realpathSync(process.execPath)!==options.node
      || !Number.isSafeInteger(options.timeout_ms) || options.timeout_ms<1 || options.timeout_ms>90000) return unknown()
  }
  const driver={current:check,parent:()=>{
    check();const own=options.native.inspectProcess(process.pid)
    if (!own || own.pid!==process.pid || own.owner!=='0' || own.executable!==options.node) return unknown()
    return own
  },source:(r:Request)=>verifyLinuxExecutionWorkspaceSource(anchor(r),check),fresh:(r:Request)=>{
    check();const a=anchor(r)
    if (!absent(a.target) && observeLinuxExecutionWorkspaceAnchorMount(a.target,r.source.workspace)) return unknown()
  },mounted:(r:Request)=>observeLinuxExecutionWorkspaceAnchor(anchor(r),check),inspectProcess:(pid:number)=>options.native.inspectProcess(pid),
  launch:()=>launch(options.node,plan.account.uid,expected.operation_id,options.timeout_ms)}
  return {observe:()=>{
    check();if(absent(executionPoolWorkspaceBootDirectory))return false
    privateDirectory(executionPoolWorkspaceBootDirectory)
    return new ExecutionPoolWorkspaceBoot(executionPoolWorkspaceBootDirectory,plan.account.uid,check).observe(expected,driver)
  },restore:async(operation:string)=>{
    check();privateDirectory(state)
    if(operation!==expected.operation_id)return unknown()
    if(absent(executionPoolWorkspaceBootDirectory))fs.mkdirSync(executionPoolWorkspaceBootDirectory,{mode:0o700})
    privateDirectory(executionPoolWorkspaceBootDirectory)
    await new ExecutionPoolWorkspaceBoot(executionPoolWorkspaceBootDirectory,plan.account.uid,check,true).recover(expected,driver)
  }}
}

/** Fixed installed child entry supplies the state directory and Native implementation, never caller paths. */
export async function runExecutionPoolWorkspaceProducer(directory: string,uid: number,operation: string,
  native: InstalledExecutionPoolWorkspaceBootContext['native']): Promise<void> {
  if(process.platform!=='linux'||process.getuid?.()!==0||process.geteuid?.()!==0)return unknown()
  const producer=native.inspectProcess(process.pid)
  if(!producer||producer.pid!==process.pid||producer.owner!=='0'||producer.executable!==fs.realpathSync(process.execPath))return unknown()
  const original=openExecutionPoolWorkspaceProducer(directory,uid,operation,producer),r=original.request
  const receiptDirectory=path.join(path.dirname(directory),'pool-account-results')
  const receipt=new PrivateExecutionJournal<LinuxExecutionPoolAccountReceipt>(receiptDirectory,'u'+uid+'.json',8192)
  const check=()=>{
    original.current();host(r.context)
    receipt.confirmDurable()
    if(!isDeepStrictEqual(copyExecutionPoolAccountReceipt(receipt.initial),r.source)
      ||!isDeepStrictEqual(native.inspectProcess(process.pid),producer))return unknown()
    const passwd=execFileSync('/usr/bin/getent',['passwd',String(uid)],{cwd:'/',env:{PATH:'/usr/bin:/bin',LANG:'C'},encoding:'utf8',timeout:3000,maxBuffer:8192}).trim().split(':')
    if(passwd.length!==7||Number(passwd[2])!==r.account.uid||Number(passwd[3])!==r.account.gid||passwd[0]!==r.account.user||passwd[5]!==r.account.home)return unknown()
  }
  check()
  if(!isDeepStrictEqual(native.inspectProcess(process.ppid),original.parent)||producer.parent!==process.ppid)return unknown()
  const a=anchor(r);verifyLinuxExecutionWorkspaceSource(a,check)
  if(absent(a.target))fs.mkdirSync(a.target,{mode:0o700})
  else if(observeLinuxExecutionWorkspaceAnchorMount(a.target,r.source.workspace))return unknown()
  check();await prepareLinuxExecutionWorkspaceAnchor(a,check,'system');check()
  if(!observeLinuxExecutionWorkspaceAnchor(a,check))return unknown()
  original.complete()
}
