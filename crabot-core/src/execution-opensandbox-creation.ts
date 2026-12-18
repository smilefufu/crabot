import { createHash } from 'node:crypto'
import { ExecutionControlError, controlUuid } from './execution-control-protocol.js'
import type { ExecutionDomainRecord } from './execution-domain-types.js'
import type { OpenSandboxCreateReceipt, OpenSandboxCreationBinding, OpenSandboxCreationRecord, OpenSandboxExecutionPlan } from './execution-opensandbox-types.js'
import { PrivateExecutionJournal } from './private-execution-journal.js'

type BoundCreation = Extract<OpenSandboxCreationRecord, { version: 2 }>
const unknown = (): never => { throw new ExecutionControlError('OUTCOME_UNKNOWN') }
const keys = (value: unknown, expected: string): boolean => !!value && typeof value === 'object'
  && !Array.isArray(value) && Object.keys(value).sort().join(',') === expected

export function validOpenSandboxCreationBinding(binding: OpenSandboxCreationBinding): boolean {
  return keys(binding, 'boot_id,core_id,server_pid,server_start_ticks') && controlUuid(binding.boot_id)
    && typeof binding.core_id === 'string' && /^[a-f0-9]{64}$/.test(binding.core_id)
    && Number.isSafeInteger(binding.server_pid) && binding.server_pid >= 2 && binding.server_pid <= 2147483647
    && typeof binding.server_start_ticks === 'string' && /^[1-9][0-9]{0,19}$/.test(binding.server_start_ticks)
}

export function sameOpenSandboxCreationBinding(left: OpenSandboxCreationBinding, right: OpenSandboxCreationBinding): boolean {
  return validOpenSandboxCreationBinding(left) && validOpenSandboxCreationBinding(right)
    && left.boot_id === right.boot_id && left.core_id === right.core_id && left.server_pid === right.server_pid
    && left.server_start_ticks === right.server_start_ticks
}

/** Root's original phase record and its one protected handoff with the fixed Server. */
export class OpenSandboxCreationJournal {
  private readonly stageFile: string
  private readonly receiptFile: string
  private readonly identity: Omit<OpenSandboxCreationRecord, 'version' | 'phase'>

  constructor(private readonly directory: string, plan: OpenSandboxExecutionPlan) {
    if (!controlUuid(plan.domain_id)) throw new ExecutionControlError('UNAUTHORIZED')
    this.stageFile = 'creation-' + plan.domain_id + '.json'
    this.receiptFile = 'create-receipt-' + plan.domain_id + '.json'
    this.identity = { domain_id: plan.domain_id, owner: { ...plan.owner }, execution_id: plan.execution_id,
      commitment_id: plan.commitment_id, plan_sha256: createHash('sha256').update(JSON.stringify(plan) + '\n').digest('hex') }
  }

  initialize(backend?: OpenSandboxCreationBinding): PrivateExecutionJournal<OpenSandboxCreationRecord> {
    const start: OpenSandboxCreationRecord = backend ? { version: 2, ...this.identity, phase: 'preparing', backend }
      : { version: 1, ...this.identity, phase: 'preparing' }
    PrivateExecutionJournal.initialize(this.directory, this.stageFile, start)
    return new PrivateExecutionJournal(this.directory, this.stageFile, 4096)
  }

  load(record: ExecutionDomainRecord): PrivateExecutionJournal<OpenSandboxCreationRecord> {
    const journal = new PrivateExecutionJournal<OpenSandboxCreationRecord>(this.directory, this.stageFile, 4096)
    const value = journal.initial
    if (!this.matchesIdentity(value)) return unknown()
    switch (value.version) {
      case 1:
        if (!keys(value, 'commitment_id,domain_id,execution_id,owner,phase,plan_sha256,version')) return unknown()
        break
      case 2:
        if (!keys(value, 'backend,commitment_id,domain_id,execution_id,owner,phase,plan_sha256,version')
          || !validOpenSandboxCreationBinding(value.backend)) return unknown()
        if (value.phase === 'retired') return record.state === 'stopped' ? journal : unknown()
        if ((value.phase === 'preparing' || value.phase === 'prepared') && this.receipt(value)) return unknown()
        break
      default: return unknown()
    }
    if (!['preparing','prepared','dispatching'].includes(value.phase) || value.phase !== 'dispatching' && record.sandbox_id !== null) return unknown()
    return journal
  }

  receipt(stage: BoundCreation): PrivateExecutionJournal<OpenSandboxCreateReceipt> | undefined {
    let journal: PrivateExecutionJournal<OpenSandboxCreateReceipt>
    try { journal = new PrivateExecutionJournal(this.directory, this.receiptFile, 4096) }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
      return unknown()
    }
    const value = journal.initial
    if (!keys(value, 'backend,commitment_id,domain_id,execution_id,owner,plan_sha256,reason_code,sandbox_id,state,version')
      || value.version !== 1 || !this.matchesIdentity(value) || !sameOpenSandboxCreationBinding(value.backend, stage.backend)) return unknown()
    switch (value.state) {
      case 'accepted':
        if (value.sandbox_id === null ? value.reason_code !== null
          : !controlUuid(value.sandbox_id) || value.reason_code !== 'backend_outcome_unknown') return unknown()
        break
      case 'created':
        if (!controlUuid(value.sandbox_id) || value.reason_code !== null) return unknown()
        break
      case 'closed_before_acceptance':
        if (value.sandbox_id !== null || value.reason_code !== null) return unknown()
        break
      case 'rejected_before_effect':
        if (value.sandbox_id !== null || value.reason_code !== 'preflight_failed') return unknown()
        break
      case 'rolled_back':
        if (!controlUuid(value.sandbox_id) || value.reason_code !== 'backend_create_rolled_back') return unknown()
        break
      default: return unknown()
    }
    return journal
  }

  verifyOriginalForBoot(record: ExecutionDomainRecord, boot_id: string, core_id: string): void {
    const stage = this.load(record).initial
    if (stage.version !== 2 || stage.phase !== 'dispatching' || stage.backend.boot_id === boot_id
      || stage.backend.core_id !== core_id) return unknown()
    const receipt = this.receipt(stage)?.initial
    if (receipt?.state !== 'created' || receipt.sandbox_id !== record.sandbox_id) return unknown()
  }

  closeBeforeAcceptance(stage: BoundCreation): PrivateExecutionJournal<OpenSandboxCreateReceipt> | undefined {
    const value: OpenSandboxCreateReceipt = { version: 1, ...this.identity, backend: stage.backend, state: 'closed_before_acceptance', sandbox_id: null, reason_code: null }
    try { PrivateExecutionJournal.initialize(this.directory, this.receiptFile, value) }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error }
    return this.receipt(stage)
  }

  private matchesIdentity(value: Omit<OpenSandboxCreationRecord, 'version' | 'phase'>): boolean {
    return !!value && keys(value.owner, 'instance_id,runtime_id') && value.owner.instance_id === this.identity.owner.instance_id
      && value.owner.runtime_id === this.identity.owner.runtime_id && value.domain_id === this.identity.domain_id
      && value.execution_id === this.identity.execution_id && value.commitment_id === this.identity.commitment_id
      && value.plan_sha256 === this.identity.plan_sha256
  }
}
