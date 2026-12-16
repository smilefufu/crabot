import { PrivateExecutionJournal } from './private-execution-journal.js'
import { ExecutionResourceLedger } from './execution-resource-ledger.js'
import type { ExecutionResourceBaseline, ExecutionResourceCommitment, ExecutionResourceLedgerSnapshot, ExecutionResourceOwner, ExecutionResourceVector } from './execution-resource-types.js'

const FILE = 'resource-commitments.json'
type CommitmentRef = Pick<ExecutionResourceCommitment, 'commitment_id' | 'owner' | 'execution_id'>

/** Single trusted writer only. Filesystem durability does not prove an OS execution stopped. */
export class DurableExecutionResourceLedger extends ExecutionResourceLedger {
  private blocked = false
  private readonly journal: PrivateExecutionJournal<ExecutionResourceLedgerSnapshot>
  protected beforeReservationPublish?: (commitment: ExecutionResourceCommitment) => void

  constructor(directory: string, capacity: ExecutionResourceVector,
    instanceLimits: ReadonlyMap<string, ExecutionResourceVector>, maxBytes: number, baselines: ReadonlyArray<ExecutionResourceBaseline> = []) {
    const journal=new PrivateExecutionJournal<ExecutionResourceLedgerSnapshot>(directory,FILE,maxBytes)
    super(capacity, instanceLimits, journal.initial, baselines)
    this.journal=journal
  }

  /** Explicit fresh-platform initialization; normal recovery never calls this on ENOENT. */
  static initialize(directory: string, baselines: ReadonlyArray<ExecutionResourceBaseline> = []): void {
    const snapshot: ExecutionResourceLedgerSnapshot = {version:3,baselines:structuredClone([...baselines]),pool_baselines:[],leases:[],commitments:[]}
    PrivateExecutionJournal.initialize(directory,FILE,snapshot)
  }

  get persistenceBlocked(): boolean { return this.blocked || super.persistenceBlocked }

  override reserve(owner: ExecutionResourceOwner, execution_id: string, resources: ExecutionResourceVector) {
    this.assertWritable()
    const result = super.reserve(owner, execution_id, resources)
    if (result.status === 'reserved') {
      try { this.beforeReservationPublish?.(structuredClone(result.commitment)) }
      catch (error) { this.blocked = true; throw error }
      this.persist()
    }
    return result
  }

  override commit(reference: CommitmentRef): ExecutionResourceCommitment {
    this.assertWritable()
    const result = super.commit(reference)
    this.persist()
    return result
  }

  override markUnknown(reference: CommitmentRef): ExecutionResourceCommitment {
    const result = super.markUnknown(reference)
    this.persist()
    return result
  }

  override release(reference: CommitmentRef, evidence: 'not_dispatched' | 'stopped'): boolean {
    const result = super.release(reference, evidence)
    if (result) this.persist()
    return result
  }

  private assertWritable(): void {
    if (this.blocked) throw new Error('Resource journal unavailable; new execution admission is blocked')
  }

  private persist(): void {
    try { this.journal.write(this.snapshot()) }
    catch {
      this.blocked=true
      throw new Error('Resource journal update failed; new execution admission is blocked')
    }
  }
}
