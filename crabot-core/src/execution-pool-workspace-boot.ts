import path from 'node:path'
import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { WorkerProcessIdentity } from 'crabot-shared'
import { ExecutionControlError, controlUuid } from './execution-control-protocol.js'
import { executionAccountBinding } from './execution-account-binding.js'
import { assertExecutionInstallBinding } from './execution-platform-install.js'
import { ExecutionPlatformRecordFile } from './execution-platform-record-file.js'
import type { LinuxExecutionPoolAccountReceipt } from './execution-pool-account-types.js'
import type { ExecutionPoolWorkspaceBootRequest as Request, ExecutionPoolWorkspaceBootOutput as Output,
  ExecutionPoolWorkspaceBootRecord as Record, ExecutionPoolWorkspaceBootAttempt as Attempt } from './execution-pool-workspace-boot-types.js'

const unknown = (): never => { throw new ExecutionControlError('OUTCOME_UNKNOWN') }
const closed = (v: unknown, keys: string) => !!v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).sort().join(',') === keys
const sha = (v: unknown): v is string => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v)
const canonical = (v: string) => typeof v === 'string' && v !== '/' && v === path.resolve(v) && v.length <= 4096 && !/[\0\r\n]/.test(v)
const decimal = (v: unknown) => typeof v === 'string' && /^[1-9][0-9]{0,19}$/.test(v) && BigInt(v) <= 18446744073709551615n
export const executionPoolWorkspaceRequestHash = (v: Request) => createHash('sha256').update(JSON.stringify(v)).digest('hex')
export const executionPoolWorkspaceBootDirectory = '/var/lib/crabot-execution/pool-workspace-boot'
export const executionPoolWorkspaceBootFile = (uid: number) => {
  if (!Number.isSafeInteger(uid) || uid < 1 || uid > 0xfffffffe) return unknown()
  return 'u'+uid+'.json'
}
const outputFile = (uid: number) => executionPoolWorkspaceBootFile(uid).replace('.json','-result.json')

function processIdentity(v: WorkerProcessIdentity, root=true): void {
  if (!closed(v,'executable,owner,parent,pid,started') || !Number.isSafeInteger(v.pid) || v.pid < 1 || v.pid > 2147483647
    || !Number.isSafeInteger(v.parent) || v.parent < 0 || v.parent > 2147483647 || typeof v.owner !== 'string' || !/^(0|[1-9][0-9]*)$/.test(v.owner) || BigInt(v.owner) > 0xfffffffen || root && v.owner !== '0'
    || typeof v.started !== 'string' || !v.started || v.started.length > 4096 || !canonical(v.executable)) return unknown()
}
export function copyExecutionPoolAccountReceipt(v: LinuxExecutionPoolAccountReceipt): LinuxExecutionPoolAccountReceipt {
  if (!closed(v,'binding_sha256,boot_id,operation_id,profile_sha256,version,workspace') || v.version !== 1 || !controlUuid(v.operation_id)
    || !sha(v.binding_sha256) || !sha(v.profile_sha256) || !controlUuid(v.boot_id)
    || !closed(v.workspace,'device,inode') || !decimal(v.workspace.device) || !decimal(v.workspace.inode)) return unknown()
  return structuredClone(v)
}
function request(v: Request, uid: number): void {
  if (!closed(v,'account,context,instance_id,operation_id,source') || !controlUuid(v.operation_id) || !sha(v.instance_id)
    || !closed(v.context,'binding,operation_id,source_boot_id') || !controlUuid(v.context.operation_id) || v.operation_id === v.context.operation_id
    || !controlUuid(v.context.source_boot_id)) return unknown()
  assertExecutionInstallBinding(v.context.binding)
  if (v.context.source_boot_id === v.context.binding.boot_id) return unknown()
  const a = v.account
  if (!closed(a,'data_dir,gid,home,port_offset,uid,user') || a.uid !== uid || !Number.isSafeInteger(a.gid) || a.gid < 0 || a.gid > 0xfffffffe
    || typeof a.user !== 'string' || !a.user || a.user.length > 256 || /[\0\r\n:]/.test(a.user)
    || !canonical(a.home) || !canonical(a.data_dir) || !a.data_dir.startsWith(a.home+'/')
    || !Number.isSafeInteger(a.port_offset) || a.port_offset < 100 || a.port_offset > 20000 || a.port_offset % 100 !== 0
    || createHash('sha256').update(a.uid+'\0'+a.data_dir).digest('hex') !== v.instance_id) return unknown()
  copyExecutionPoolAccountReceipt(v.source)
  if (v.source.boot_id === v.context.binding.boot_id || v.source.binding_sha256 !== executionAccountBinding(a)) return unknown()
}
function output(v: Output): Output {
  if (!closed(v,'producer,request_sha256,version,workspace') || v.version !== 1 || !sha(v.request_sha256)) return unknown()
  if (v.producer !== null) processIdentity(v.producer)
  if (v.workspace !== null && (!v.producer || !closed(v.workspace,'device,inode') || !decimal(v.workspace.device) || !decimal(v.workspace.inode))) return unknown()
  return structuredClone(v)
}
function owns(v: Output, r: Request): void {
  output(v)
  if (v.request_sha256 !== executionPoolWorkspaceRequestHash(r) || v.workspace && !isDeepStrictEqual(v.workspace,r.source.workspace)) return unknown()
}
function attempt(v: Attempt, uid: number): void {
  if (!closed(v,'output,parent,phase,prior_output,request') || !['prepared','dispatching','completed'].includes(v.phase)) return unknown()
  request(v.request,uid)
  if (v.phase === 'prepared' ? v.parent !== null : !v.parent) return unknown()
  if (v.parent !== null) processIdentity(v.parent)
  if (v.prior_output !== null) output(v.prior_output)
  if (v.phase === 'completed') {
    if (!v.output?.workspace || !v.output.producer) return unknown()
    owns(v.output,v.request)
    if (v.output.producer.parent !== v.parent!.pid || v.output.producer.executable !== v.parent!.executable) return unknown()
  } else if (v.output !== null) return unknown()
}
interface Driver {
  current(): void
  parent(): WorkerProcessIdentity
  source(request: Request): void
  fresh(request: Request): void
  mounted(request: Request): boolean
  inspectProcess(pid: number): WorkerProcessIdentity | null
  launch(request: Request): Promise<void>
}

/** Per-account mount lifecycle only. Caller owns actual Root/SQL/shared-job eligibility. */
export class ExecutionPoolWorkspaceBoot {
  private readonly journal: ExecutionPlatformRecordFile<Record>
  constructor(private readonly directory: string, private readonly uid: number, private readonly assertOwner: ()=>void, recoverTemporary=false) {
    this.journal = new ExecutionPlatformRecordFile(path.join(directory,executionPoolWorkspaceBootFile(uid)),32768,assertOwner,v=>this.decode(v),unknown,recoverTemporary)
  }
  private decode(v: Record): Record {
    if (!closed(v,'current,previous,version') || v.version !== 1) return unknown()
    attempt(v.current,this.uid)
    if (v.previous !== null) {
      attempt(v.previous,this.uid)
      if (v.current.request.operation_id === v.previous.request.operation_id
        || v.current.request.context.binding.boot_id === v.previous.request.context.binding.boot_id
        || !isDeepStrictEqual(v.current.request.account,v.previous.request.account) || !isDeepStrictEqual(v.current.request.source,v.previous.request.source)) return unknown()
      if (v.current.prior_output) owns(v.current.prior_output,v.previous.request)
    } else if (v.current.prior_output !== null) return unknown()
    return structuredClone(v)
  }
  private save(v: Record): void {
    this.journal.write(v,(before,after)=>{
      if (!before || !isDeepStrictEqual(before.current.request,after.current.request)) {
        if (after.current.phase !== 'prepared' || !isDeepStrictEqual(after.previous,before?.current ?? null)) return unknown()
        return
      }
      const a = before.current,b = after.current,phases = ['prepared','dispatching','completed']
      if (!isDeepStrictEqual(before.previous,after.previous) || !isDeepStrictEqual(a.prior_output,b.prior_output)
        || a.phase !== 'prepared' && !isDeepStrictEqual(a.parent,b.parent)
        || phases.indexOf(b.phase)-phases.indexOf(a.phase) < 0 || phases.indexOf(b.phase)-phases.indexOf(a.phase) > 1
        || a.phase === 'completed' && !isDeepStrictEqual(a,b)) return unknown()
    })
  }
  private result(recoverTemporary=false) {
    return new ExecutionPlatformRecordFile<Output>(path.join(this.directory,outputFile(this.uid)),8192,this.assertOwner,output,unknown,recoverTemporary)
  }
  read(): Record | null { return this.journal.confirmDurable() }
  private current(record: Record, driver: Driver): void {
    this.assertOwner();driver.current()
    if (!isDeepStrictEqual(this.journal.read(),record)) return unknown()
  }
  private completed(record: Record, driver: Driver): Output {
    this.current(record,driver)
    const v = this.result().confirmDurable()
    if (!v?.producer || !v.workspace) return unknown()
    owns(v,record.current.request)
    if (v.producer.parent !== record.current.parent?.pid || v.producer.executable !== record.current.parent.executable) return unknown()
    const live = driver.inspectProcess(v.producer.pid)
    if (live !== null) { processIdentity(live,false);if (live.pid !== v.producer.pid || isDeepStrictEqual(live,v.producer)) return unknown() }
    driver.source(record.current.request)
    if (!driver.mounted(record.current.request)) return unknown()
    this.current(record,driver)
    if (!isDeepStrictEqual(this.result().read(),v)) return unknown()
    return v
  }
  observe(expected: Request, driver: Driver): boolean {
    const record = this.read()
    if (!record || record.current.phase !== 'completed' || !isDeepStrictEqual(record.current.request,expected)) return false
    return isDeepStrictEqual(this.completed(record,driver),record.current.output)
  }
  async recover(r: Request, driver: Driver): Promise<void> {
    request(r,this.uid);driver.current();driver.source(r)
    let record = this.read()
    if (record && record.current.request.context.binding.boot_id === r.context.binding.boot_id) {
      if (!isDeepStrictEqual(record.current.request,r)) return unknown()
    } else {
      const prior = this.result().confirmDurable()
      if (prior) { if (!record) return unknown();owns(prior,record.current.request) }
      driver.fresh(r)
      record = {version:1,previous:record?.current ?? null,current:{request:structuredClone(r),phase:'prepared',parent:null,prior_output:prior,output:null}}
      this.save(record)
    }
    this.current(record,driver)
    const now = record.current
    if (now.phase === 'prepared') {
      const result = this.result(true),v = result.confirmDurable(),pending: Output = {version:1,request_sha256:executionPoolWorkspaceRequestHash(now.request),producer:null,workspace:null}
      if (!isDeepStrictEqual(v,pending)) {
        if (!isDeepStrictEqual(v,now.prior_output)) return unknown()
        result.write(pending)
      }
      this.current(record,driver);driver.source(now.request);driver.fresh(now.request)
      now.parent = driver.parent();processIdentity(now.parent);now.phase = 'dispatching';this.save(record)
      await driver.launch(structuredClone(now.request));this.current(record,driver)
    }
    const result = this.completed(record,driver)
    if (now.phase !== 'completed') { now.output = result;now.phase = 'completed';this.save(record) }
    else if (!isDeepStrictEqual(now.output,result)) return unknown()
  }
}

/** Child owns only its output; parent owns the request. Native birth is persisted before any mount. */
export function openExecutionPoolWorkspaceProducer(directory: string, uid: number, operation: string, producer: WorkerProcessIdentity) {
  const journal = new ExecutionPoolWorkspaceBoot(directory,uid,()=>{})
  const record = journal.read()
  if (!record || record.version !== 1 || record.current.phase !== 'dispatching' || record.current.request.operation_id !== operation) return unknown()
  request(record.current.request,uid);processIdentity(producer)
  const r = record.current.request,hash = executionPoolWorkspaceRequestHash(r)
  if (!record.current.parent || producer.parent !== record.current.parent.pid || producer.executable !== record.current.parent.executable) return unknown()
  const current = () => { if (!isDeepStrictEqual(journal.read(),record)) return unknown() }
  const result = new ExecutionPlatformRecordFile<Output>(path.join(directory,outputFile(uid)),8192,current,output,unknown)
  if (!isDeepStrictEqual(result.confirmDurable(),{version:1,request_sha256:hash,producer:null,workspace:null})) return unknown()
  result.write({version:1,request_sha256:hash,producer,workspace:null})
  return {request:structuredClone(r),parent:structuredClone(record.current.parent!),current,complete:()=>{
    current();const v = result.read()
    if (!v || v.request_sha256 !== hash || !isDeepStrictEqual(v.producer,producer) || v.workspace !== null) return unknown()
    result.write({...v,workspace:structuredClone(r.source.workspace)})
  }}
}
