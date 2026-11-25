import type { ExecutionControlActor } from './execution-control-authority.js'
import type { ExecutionControlDomain, ExecutionControlOutput, ExecutionControlReasonCode, ExecutionControlRequest, ExecutionControlResult, ExecutionControlStatus } from './execution-control-types.js'
import type { ExecutionDomainRecord } from './execution-domain-types.js'
import { controlBase64, controlId, controlInteger, ExecutionControlError } from './execution-control-protocol.js'

export interface ExecutionControlContext extends ExecutionControlActor {
  readonly connection_id: string
  isCurrent(): boolean
}

/** Private trusted implementation, not a user-provided callback or raw platform proxy. */
export interface ExecutionControlOperations {
  status(context: ExecutionControlContext): Promise<Omit<ExecutionControlStatus,'owner'>>
  assertWorkAllowed(context: ExecutionControlContext): Promise<void>
  create(context: ExecutionControlContext, request: Extract<ExecutionControlRequest,{method:'create_domain'}>): Promise<ExecutionDomainRecord>
  findDomain(domain_id: string): Promise<ExecutionDomainRecord | null>
  findExecution(context: ExecutionControlContext, execution_id: string): Promise<ExecutionDomainRecord | null>
  stop(context: ExecutionControlContext, record: ExecutionDomainRecord): Promise<ExecutionDomainRecord>
  write(context: ExecutionControlContext, record: ExecutionDomainRecord, data: Buffer): Promise<void>
  read(context: ExecutionControlContext, record: ExecutionDomainRecord, offset: number, max_bytes: number): Promise<ExecutionControlOutput>
  unknown(context: ExecutionControlContext, request: ExecutionControlRequest): void
  disconnected(context: ExecutionControlContext, domain_ids: ReadonlyArray<string>): void
}

const reasons: ReadonlyArray<ExecutionControlReasonCode> = ['CONTROL_UNVERIFIED','BACKEND_UNAVAILABLE','PROFILE_UNQUALIFIED','RESOURCE_UNVERIFIED',
  'CAPACITY_EXHAUSTED','PRIOR_RUNTIME_UNSETTLED','STORAGE_UNAVAILABLE','OWNER_UNVERIFIED']
const states = ['preparing','ready','stopping','unknown','stopped']
const unavailable = (): never => { throw new ExecutionControlError('SERVICE_UNAVAILABLE') }
const unauthorized = (): never => { throw new ExecutionControlError('UNAUTHORIZED') }

export class ExecutionControlDispatch {
  private readonly writers = new Map<string,{connection: string; sequence: number; busy: boolean}>()
  constructor(private readonly operations: ExecutionControlOperations) {}

  async call(context: ExecutionControlContext, request: ExecutionControlRequest): Promise<ExecutionControlResult> {
    this.current(context)
    if (request.method === 'get_status') {
      const status = await this.operations.status(context)
      this.current(context)
      if (!['not_ready','ready','unknown'].includes(status.state) || !Array.isArray(status.reason_codes) || status.reason_codes.length > reasons.length
        || status.reason_codes.some(reason => !reasons.includes(reason)) || status.state === 'ready' && status.reason_codes.length) return unavailable()
      return { owner: { ...context.owner }, state: status.state, reason_codes: [...status.reason_codes] }
    }
    if (request.method === 'create_domain') {
      await this.operations.assertWorkAllowed(context); this.current(context)
      const record = await this.operations.create(context,request)
      this.current(context)
      if (record.execution_id !== request.execution_id || record.owner?.runtime_id !== context.owner.runtime_id) return unauthorized()
      const result = this.summary(context,record)
      if (this.writers.has(record.domain_id)) throw new ExecutionControlError('OUTCOME_UNKNOWN')
      this.writers.set(record.domain_id,{connection:context.connection_id,sequence:0,busy:false})
      return result
    }
    const record = request.method === 'inspect_execution'
      ? await this.operations.findExecution(context,request.execution_id)
      : await this.operations.findDomain(request.domain_id)
    this.current(context)
    if (!record) {
      if (request.method === 'get_domain' || request.method === 'inspect_execution') return null
      return unauthorized()
    }
    const result = this.summary(context,record)
    if (request.method === 'get_domain' || request.method === 'inspect_execution') {
      if (request.method === 'inspect_execution' && (record.execution_id !== request.execution_id || record.owner.runtime_id !== context.owner.runtime_id)) return unavailable()
      return result
    }
    if (request.method === 'stop_domain') {
      const stopped = await this.operations.stop(context,record)
      this.current(context)
      if (stopped.domain_id !== record.domain_id || stopped.execution_id !== record.execution_id || stopped.owner.runtime_id !== record.owner.runtime_id) return unavailable()
      if (stopped.state === 'stopped') this.writers.delete(record.domain_id)
      return this.summary(context,stopped)
    }
    if (request.method === 'read_output') {
      const output = await this.operations.read(context,record,request.offset,request.max_bytes)
      this.current(context)
      return this.output(output,request.offset,request.max_bytes)
    }
    if (request.method !== 'write_input') return unavailable()
    await this.operations.assertWorkAllowed(context); this.current(context)
    if (result.prior_runtime || record.state !== 'ready' || record.stop_requested) throw new ExecutionControlError('NOT_READY')
    const writer = this.writers.get(record.domain_id)
    if (!writer || writer.busy || writer.connection !== context.connection_id || request.input_sequence !== writer.sequence+1) {
      throw new ExecutionControlError('OUTCOME_UNKNOWN')
    }
    // Occupy the sequence before any side effect. Failure never makes it reusable.
    writer.sequence = request.input_sequence; writer.busy = true
    try { await this.operations.write(context,record,controlBase64(request.data_base64)) }
    finally { writer.busy = false }
    this.current(context)
    return { accepted:true, input_sequence:request.input_sequence }
  }

  unknown(context: ExecutionControlContext, request: ExecutionControlRequest): void { this.operations.unknown(context,request) }

  disconnected(context: ExecutionControlContext): void {
    const owned = Array.from(this.writers).filter(([,value])=>value.connection===context.connection_id).map(([id])=>id)
    for (const id of owned) this.writers.delete(id)
    this.operations.disconnected(context,owned)
  }

  private current(context: ExecutionControlContext): void {
    if (!context.isCurrent()) throw new ExecutionControlError('STALE_INSTANCE')
  }

  private summary(context: ExecutionControlContext, record: ExecutionDomainRecord): ExecutionControlDomain {
    if (record.owner?.instance_id !== context.owner.instance_id) return unauthorized()
    if (!controlId(record.domain_id) || !controlId(record.execution_id) || !states.includes(record.state) || typeof record.stop_requested !== 'boolean'
      || typeof record.owner.runtime_id !== 'string' || !record.owner.runtime_id) return unavailable()
    if (record.state === 'stopped') this.writers.delete(record.domain_id)
    return { domain_id:record.domain_id, execution_id:record.execution_id, state:record.state, stop_requested:record.stop_requested,
      prior_runtime:record.owner.runtime_id !== context.owner.runtime_id }
  }

  private output(value: ExecutionControlOutput, offset: number, maximum: number): ExecutionControlOutput {
    if (!value || !Array.isArray(value.chunks) || value.chunks.length>128 || typeof value.eof!=='boolean') return unavailable()
    let next = offset, length = 0
    const chunks = value.chunks.map(chunk=>{
      if (!chunk || chunk.offset!==next || !['stdout','stderr'].includes(chunk.stream)) return unavailable()
      let bytes: Buffer
      try { bytes=controlBase64(chunk.data_base64,maximum-length) } catch { return unavailable() }
      if (!bytes.length) return unavailable()
      length+=bytes.length; next+=bytes.length
      return {offset:chunk.offset,stream:chunk.stream,data_base64:chunk.data_base64}
    })
    if (!controlInteger(next) || value.next_offset!==next || length>maximum) return unavailable()
    return {chunks,next_offset:next,eof:value.eof}
  }
}
