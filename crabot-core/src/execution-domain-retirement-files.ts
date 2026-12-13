import fs from 'node:fs'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { copyExecutionDomainRecord } from './execution-domain-registry.js'
import type { ExecutionDomainRecord } from './execution-domain-types.js'
import { controlUuid } from './execution-control-protocol.js'
import { PrivateExecutionJournal, verifyPrivateExecutionJournalDirectory, syncPrivateExecutionJournalDirectory } from './private-execution-journal.js'

type Role = 'domain' | 'creation' | 'create-receipt' | 'deletion-source'
interface OriginalFile { device: string; inode: string; size: number; sha256: string }
interface FileStep { name: string; identity: OriginalFile | null; phase: 'pending' | 'dispatching' | 'complete' }
interface Intent {
  version: 1
  operation_id: string
  original: ExecutionDomainRecord
  qualification_sha256: string
  files: FileStep[]
  sql: 'pending' | 'dispatching' | 'complete'
}
export interface DomainRetirementQualification { sha256: string; absent: Role[] }
interface Dependencies {
  /** Trusted Root checks original Native retirement, producer closure, C/leases and its exclusive writer. */
  assertCurrent(original: ExecutionDomainRecord, qualification_sha256: string): true
  findDomain(domain_id: string): ExecutionDomainRecord | null
  /** Original synchronous SQL CAS and post-commit memory publication; never returns capacity itself. */
  consumeStoppedDomain(original: ExecutionDomainRecord): true
}
const roles:Role[]=['domain','creation','create-receipt','deletion-source']
const hash=(value:unknown):value is string=>typeof value==='string'&&/^[a-f0-9]{64}$/.test(value)
const keys=(value:unknown,expected:string)=>!!value&&typeof value==='object'&&!Array.isArray(value)&&Object.keys(value).sort().join(',')===expected
function fail():never {throw new Error('Original domain file or retirement intent is unverified')}

/** File/SQL ordering only. This is not a Native exit observer and cannot manufacture retirement permission. */
export class ExecutionDomainRetirementFiles {
  private readonly instances:Set<string>
  private readonly removing=new Map<string,{original:ExecutionDomainRecord;qualification:string}>()
  private readonly running=new Set<string>()

  constructor(private readonly directory:string,private readonly plans:string,instances:ReadonlySet<string>,private readonly dependencies:Dependencies) {
    this.instances=new Set(instances)
    if(this.instances.size>200||[...this.instances].some(id=>!hash(id)))fail()
    verifyPrivateExecutionJournalDirectory(directory);verifyPrivateExecutionJournalDirectory(plans)
    const entries=fs.readdirSync(directory)
    if(entries.length>this.instances.size*2)fail()
    for(const file of entries) {
      const match=/^(?:([a-f0-9]{64})\.json|\.([a-f0-9]{64})\.json\.([a-f0-9-]{36})\.tmp)$/.exec(file)
      if(!match||!this.instances.has(match[1]??match[2])||match[3]&&!controlUuid(match[3]))fail()
    }
  }

  pending(instance:string):ExecutionDomainRecord[] {
    this.instance(instance)
    const journal=this.load(instance)
    if(!journal)this.noTemporary(instance)
    const original=journal?.initial.original??this.removing.get(instance)?.original
    return original?[copyExecutionDomainRecord(original)]:[]
  }

  /** Only the trusted Root registration owner supplies an already committed instance. */
  includeInstance(instance:string):void {
    if(!hash(instance)||!this.instances.has(instance)&&this.instances.size>=200)fail()
    verifyPrivateExecutionJournalDirectory(this.directory);verifyPrivateExecutionJournalDirectory(this.plans)
    this.instances.add(instance)
  }

  run(original:ExecutionDomainRecord,qualification?:DomainRetirementQualification):void {
    const record=copyExecutionDomainRecord(original),instance=record.owner.instance_id
    if(!isDeepStrictEqual(record,original)||record.state!=='stopped'||!controlUuid(record.domain_id)||!hash(record.owner.runtime_id))fail()
    this.instance(instance)
    if(this.running.has(instance))fail()
    this.running.add(instance)
    try {
      let journal=this.load(instance)
      if(journal) {
        const intent=journal.initial
        if(!isDeepStrictEqual(intent.original,record)||qualification&&qualification.sha256!==intent.qualification_sha256)fail()
        this.current(record,intent.qualification_sha256);this.row(record,intent.sql!=='pending')
        this.clearTemporary(instance,journal)
      } else this.noTemporary(instance)
      const removing=this.removing.get(instance)
      if(!journal&&removing) {
        if(!isDeepStrictEqual(removing.original,record)||this.dependencies.findDomain(record.domain_id)!==null)fail()
        this.current(record,removing.qualification)
        if(roles.some(role=>this.readFile(this.filename(role,record.domain_id),this.maximum(role))!==null))fail()
        syncPrivateExecutionJournalDirectory(this.plans);syncPrivateExecutionJournalDirectory(this.directory)
        this.removing.delete(instance);return
      }
      if(!journal) {
        if(!qualification||!keys(qualification,'absent,sha256')||!hash(qualification.sha256)||!Array.isArray(qualification.absent)
          ||new Set(qualification.absent).size!==qualification.absent.length||qualification.absent.some(role=>!roles.includes(role)))fail()
        this.current(record,qualification.sha256);this.row(record,false)
        const files=roles.map(role=>{
          const name=this.filename(role,record.domain_id),identity=this.readFile(name,this.maximum(role))
          if(!identity&&!qualification.absent.includes(role))fail()
          return {name,identity,phase:identity?'pending' as const:'complete' as const}
        })
        const intent:Intent={version:1,operation_id:randomUUID(),original:record,qualification_sha256:qualification.sha256,files,sql:'pending'}
        if(Buffer.byteLength(JSON.stringify(intent)+'\n')>8192)fail()
        this.current(record,intent.qualification_sha256);this.row(record,false)
        PrivateExecutionJournal.initialize(this.directory,instance+'.json',intent)
        journal=this.load(instance)!
      }
      let intent=journal.initial
      if(!isDeepStrictEqual(intent.original,record)||qualification&&qualification.sha256!==intent.qualification_sha256)fail()
      journal.confirmDurable()
      const save=(next:Intent)=>{this.current(record,intent.qualification_sha256);journal!.write(next);intent=next}
      for(let i=0;i<intent.files.length;i++) {
        this.current(record,intent.qualification_sha256);this.row(record,intent.sql!=='pending')
        const step=intent.files[i],actual=this.readFile(step.name,this.maximum(roles[i]))
        if(step.phase==='complete') {if(actual!==null)fail();continue}
        if(actual===null&&step.phase!=='dispatching'||actual!==null&&!isDeepStrictEqual(actual,step.identity))fail()
        if(step.phase==='pending')save({...intent,files:intent.files.map((f,n)=>n===i?{...f,phase:'dispatching'}:f)})
        this.current(record,intent.qualification_sha256)
        const beforeUnlink=this.readFile(step.name,this.maximum(roles[i]))
        if(beforeUnlink!==null) {
          if(!isDeepStrictEqual(beforeUnlink,step.identity))fail()
          fs.unlinkSync(path.join(this.plans,step.name))
        }
        if(this.readFile(step.name,this.maximum(roles[i]))!==null)fail()
        syncPrivateExecutionJournalDirectory(this.plans)
        save({...intent,files:intent.files.map((f,n)=>n===i?{...f,phase:'complete'}:f)})
      }
      this.current(record,intent.qualification_sha256);this.row(record,intent.sql!=='pending')
      if(intent.sql!=='complete') {
        if(intent.sql==='pending')save({...intent,sql:'dispatching'})
        this.current(record,intent.qualification_sha256)
        if(this.dependencies.consumeStoppedDomain(record)!==true)fail()
        if(this.dependencies.findDomain(record.domain_id)!==null)fail()
        save({...intent,sql:'complete'})
      }
      if(this.dependencies.findDomain(record.domain_id)!==null)fail()
      this.current(record,intent.qualification_sha256)
      this.removing.set(instance,{original:record,qualification:intent.qualification_sha256})
      journal.remove()
      this.removing.delete(instance)
    } finally {this.running.delete(instance)}
  }

  private filename(role:Role,domain:string):string {return role+'-'+domain+'.json'}
  private maximum(role:Role):number {return role==='domain'?65536:role==='deletion-source'?16384:4096}
  private noSourceTemporary(domain:string):void {
    try{fs.lstatSync(path.join(this.plans,this.filename('deletion-source',domain)+'.tmp'));fail()}
    catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error}
  }
  private instance(id:string):void {
    if(!this.instances.has(id))fail()
    verifyPrivateExecutionJournalDirectory(this.directory);verifyPrivateExecutionJournalDirectory(this.plans)
  }
  private current(record:ExecutionDomainRecord,digest:string):void {
    this.instance(record.owner.instance_id)
    this.noSourceTemporary(record.domain_id)
    if(this.dependencies.assertCurrent(structuredClone(record),digest)!==true)fail()
  }
  private row(original:ExecutionDomainRecord,allowAbsent:boolean):void {
    const actual=this.dependencies.findDomain(original.domain_id)
    if(!(allowAbsent&&actual===null)&&!isDeepStrictEqual(actual,original))throw new Error('Original stopped domain row changed')
  }
  private noTemporary(instance:string):void {
    if(fs.readdirSync(this.directory).some(file=>file.startsWith('.'+instance+'.json.')))throw new Error('Original retirement temporary is unconfirmed')
  }
  private clearTemporary(instance:string,journal:PrivateExecutionJournal<Intent>):void {
    const names=fs.readdirSync(this.directory).filter(file=>file.startsWith('.'+instance+'.json.'))
    if(!names.length)return
    const intent=journal.initial
    const name=names[0],match=new RegExp('^\\.'+instance+'\\.json\\.([a-f0-9-]{36})\\.tmp$').exec(name)
    if(names.length!==1||!match||!controlUuid(match[1]))fail()
    journal.confirmDurable()
    const original=this.readFile(name,8192,this.directory)
    if(!original)fail()
    const fd=fs.openSync(path.join(this.directory,name),fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK)
    const bytes=Buffer.alloc(8193);let length=0,read:number
    try{while(length<bytes.length&&(read=fs.readSync(fd,bytes,length,bytes.length-length,null))>0)length+=read}
    finally{fs.closeSync(fd)}
    if(length!==original.size||createHash('sha256').update(bytes.subarray(0,length)).digest('hex')!==original.sha256)fail()
    const temporary=JSON.parse(bytes.subarray(0,length).toString('utf8')),next=structuredClone(intent)
    const index=next.files.findIndex(file=>file.phase!=='complete')
    if(index>=0)next.files[index].phase=next.files[index].phase==='pending'?'dispatching':'complete'
    else if(next.sql!=='complete')next.sql=next.sql==='pending'?'dispatching':'complete'
    if(!isDeepStrictEqual(temporary,intent)&&!isDeepStrictEqual(temporary,next))fail()
    // Never adopt the uncommitted state. Resume only the original intent under its fresh retirement authority.
    this.current(intent.original,intent.qualification_sha256);this.row(intent.original,intent.sql!=='pending')
    if(!isDeepStrictEqual(this.readFile(name,8192,this.directory),original))fail()
    fs.unlinkSync(path.join(this.directory,name))
    syncPrivateExecutionJournalDirectory(this.directory)
    if(this.readFile(name,8192,this.directory)!==null)fail()
  }
  private load(instance:string):PrivateExecutionJournal<Intent>|null {
    let journal:PrivateExecutionJournal<Intent>
    try {journal=new PrivateExecutionJournal(this.directory,instance+'.json',8192)}
    catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return null;throw error}
    if((fs.lstatSync(path.join(this.directory,instance+'.json')).mode&0o777)!==0o600)fail()
    const value=journal.initial
    if(!keys(value,'files,operation_id,original,qualification_sha256,sql,version')||value.version!==1||!controlUuid(value.operation_id)
      ||!hash(value.qualification_sha256)||!['pending','dispatching','complete'].includes(value.sql)
      ||!Array.isArray(value.files)||![3,4].includes(value.files.length))fail()
    const record=copyExecutionDomainRecord(value.original)
    if(!isDeepStrictEqual(record,value.original)||record.owner.instance_id!==instance||!hash(record.owner.runtime_id)
      ||!controlUuid(record.domain_id)||record.state!=='stopped')fail()
    this.noSourceTemporary(record.domain_id)
    // Old three-file intents cannot silently skip a new positive deletion source.
    if(value.files.length===3&&this.readFile(this.filename('deletion-source',record.domain_id),16384)!==null)fail()
    for(let i=0;i<value.files.length;i++) {
      const f=value.files[i],identity=f?.identity
      if(!keys(f,'identity,name,phase')||f.name!==this.filename(roles[i],record.domain_id)||!['pending','dispatching','complete'].includes(f.phase))fail()
      if(identity===null) {if(f.phase!=='complete')fail()}
      else if(!keys(identity,'device,inode,sha256,size')||!hash(identity.sha256)||!/^(?:0|[1-9][0-9]{0,19})$/.test(identity.device)
        ||!/^[1-9][0-9]{0,19}$/.test(identity.inode)||!Number.isSafeInteger(identity.size)||identity.size<0||identity.size>this.maximum(roles[i]))fail()
    }
    if(value.sql!=='pending'&&value.files.some(f=>f.phase!=='complete'))fail()
    return journal
  }
  private readFile(name:string,maximum:number,directory=this.plans):OriginalFile|null {
    verifyPrivateExecutionJournalDirectory(directory)
    const file=path.join(directory,name)
    let fd:number
    try {fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK)}
    catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return null;throw error}
    try {
      const before=fs.fstatSync(fd,{bigint:true})
      const privateFile=(info:fs.BigIntStats)=>info.isFile()&&info.uid===BigInt(process.getuid!())&&(info.mode&0o777n)===0o600n&&info.nlink===1n&&info.size<=BigInt(maximum)
      if(!privateFile(before))fail()
      const bytes=Buffer.alloc(maximum+1);let length=0,read:number
      while(length<bytes.length&&(read=fs.readSync(fd,bytes,length,bytes.length-length,null))>0)length+=read
      const after=fs.fstatSync(fd,{bigint:true}),named=fs.lstatSync(file,{bigint:true})
      if(length>maximum||BigInt(length)!==before.size||!privateFile(after)||!privateFile(named)||after.size!==before.size
        ||after.dev!==before.dev||after.ino!==before.ino||named.dev!==before.dev||named.ino!==before.ino)fail()
      return {device:before.dev.toString(),inode:before.ino.toString(),size:length,sha256:createHash('sha256').update(bytes.subarray(0,length)).digest('hex')}
    } finally {fs.closeSync(fd)}
  }
}
