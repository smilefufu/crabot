import { EXECUTION_CONTROL_REASON_CODES } from 'crabot-shared'
import { isSystemExecutionTurnResult, type SystemExecutionTurnParams, type SystemExecutionTurnResult } from 'crabot-shared/dist/system-execution-turn.js'
import { isVerifiedUserSandboxSetting, type UserSandboxChange, type UserSandboxOwnerConfirmation, type VerifiedUserSandboxSetting } from 'crabot-shared/dist/user-sandbox-setting.js'
import type { ExecutionControlActor } from './execution-control-authority.js'
import type { ExecutionControlDomain, ExecutionControlOutput, ExecutionControlRequest, ExecutionControlResult, ExecutionControlStatus } from './execution-control-types.js'
import type { ExecutionDomainRecord } from './execution-domain-types.js'
import { controlBase64, controlId, ExecutionControlError, matchesSavedSetting, validateExecutionOutput } from './execution-control-protocol.js'

export interface ExecutionControlContext extends ExecutionControlActor {
  readonly connection_id: string
  isCurrent(): boolean
}

export interface ExecutionSettingCheck {
  readonly signal: AbortSignal
  verify(): Promise<void>
  confirm?(confirmation: UserSandboxOwnerConfirmation): Promise<void>
}

/** Private trusted implementation, not a user-provided callback or raw platform proxy. */
export interface ExecutionControlOperations {
  status(context: ExecutionControlContext): Promise<Omit<ExecutionControlStatus,'owner'>>
  assertWorkAllowed(context: ExecutionControlContext): Promise<void>
  create(context: ExecutionControlContext, request: Extract<ExecutionControlRequest,{method:'create_domain'}>): Promise<ExecutionDomainRecord>
  findDomain(domain_id: string): Promise<ExecutionDomainRecord | null>
  findExecution(context: ExecutionControlContext, execution_id: string): Promise<ExecutionDomainRecord | null>
  stop(context: ExecutionControlContext, record: ExecutionDomainRecord): Promise<ExecutionDomainRecord>
  retire?(context: ExecutionControlContext, domain_id: string): Promise<void>
  write(context: ExecutionControlContext, record: ExecutionDomainRecord, data: Buffer): Promise<void>
  read(context: ExecutionControlContext, record: ExecutionDomainRecord, offset: number, max_bytes: number): Promise<ExecutionControlOutput>
  unknown(context: ExecutionControlContext, request: ExecutionControlRequest): void
  disconnected(context: ExecutionControlContext, domain_ids: ReadonlyArray<string>): void
}

const states = ['preparing','ready','stopping','unknown','stopped']
const unavailable = (): never => { throw new ExecutionControlError('SERVICE_UNAVAILABLE') }
const unauthorized = (): never => { throw new ExecutionControlError('UNAUTHORIZED') }

export class ExecutionControlDispatch {
  private readonly writers = new Map<string,{connection: string; sequence: number; busy: boolean}>()
  constructor(private readonly operations: ExecutionControlOperations,
    private readonly readUserSetting?: (context: ExecutionControlContext) => VerifiedUserSandboxSetting,
    private readonly saveUserSetting?: (context: ExecutionControlContext, change: Readonly<UserSandboxChange>,
      check: ExecutionSettingCheck) => Promise<VerifiedUserSandboxSetting>,
    private readonly userOwnerAvailable?: (context: ExecutionControlContext) => boolean,
    private readonly systemTurn?: (owner: ExecutionControlActor['owner'], params: SystemExecutionTurnParams) => SystemExecutionTurnResult) {}

  async call(context: ExecutionControlContext, request: ExecutionControlRequest, check?: ExecutionSettingCheck): Promise<ExecutionControlResult> {
    this.current(context)
    if (request.method === 'system_execution_turn') {
      if (!this.systemTurn) return unauthorized()
      if (request.turn.action === 'request') {
        await this.operations.assertWorkAllowed(context)
        this.current(context)
      }
      const turn = this.systemTurn(context.owner, request.turn)
      this.current(context)
      if (!isSystemExecutionTurnResult(turn, request.turn)) return unavailable()
      return { owner: { ...context.owner }, turn }
    }
    if (request.method === 'save_user_sandbox_setting' || request.method === 'confirm_disable_user_sandbox') {
      const { change } = request, remaining = change.expires_at - Date.now()
      if (!check || check.signal.aborted || !this.saveUserSetting || change.owner !== String(context.uid)
        || remaining <= 0 || remaining > 60_000) return unauthorized()
      if (request.method === 'confirm_disable_user_sandbox') {
        if (change.desired_policy !== 'disabled' || !check.confirm || !this.userOwnerAvailable?.(context)) return unauthorized()
      } else if (change.desired_policy !== 'enabled') return unauthorized()
      const setting = await this.saveUserSetting(context, change, check)
      if (!context.isCurrent() || !matchesSavedSetting(setting, change)) {
        throw new ExecutionControlError('OUTCOME_UNKNOWN')
      }
      return { runtime: { ...context.owner }, setting: { ...setting } }
    }
    if (request.method === 'read_user_sandbox_setting') {
      if (!this.readUserSetting) return unauthorized()
      const setting = this.readUserSetting(context)
      const available = this.userOwnerAvailable?.(context) === true
      this.current(context)
      if (!isVerifiedUserSandboxSetting(setting) || setting.owner !== String(context.uid)) return unavailable()
      return { runtime: { ...context.owner }, setting: { ...setting }, ...(available ? { owner_verification: 'available' as const } : {}) }
    }
    if (request.method === 'get_status') {
      const status = await this.operations.status(context)
      this.current(context)
      if (!['not_ready','ready','unknown'].includes(status.state) || !Array.isArray(status.reason_codes)
        || status.reason_codes.length > EXECUTION_CONTROL_REASON_CODES.length
        || status.reason_codes.some(reason => !EXECUTION_CONTROL_REASON_CODES.includes(reason))
        || status.state === 'ready' && status.reason_codes.length) return unavailable()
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
    if (request.method === 'retire_domain') {
      if (!this.operations.retire) throw new ExecutionControlError('NOT_READY')
      const original = await this.operations.findDomain(request.domain_id)
      this.current(context)
      if (original) {
        if (original.owner?.instance_id !== context.owner.instance_id || original.owner.runtime_id !== context.owner.runtime_id) return unauthorized()
        if (original.state !== 'stopped') throw new ExecutionControlError('NOT_READY')
      }
      // An absent row can only be resumed by the trusted owner of its original durable GC intent.
      await this.operations.retire(context,request.domain_id)
      this.current(context)
      return null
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
      return validateExecutionOutput(output,request.offset,request.max_bytes)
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
}
