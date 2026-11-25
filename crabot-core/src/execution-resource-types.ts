/** Canonical fields: protocol-execution-safety §10. */
export interface ExecutionResourceVector {
  memory_bytes: number
  pids: number
}

export interface ExecutionResourceOwner {
  instance_id: string
  runtime_id: string
}

export interface ExecutionResourceCommitment {
  commitment_id: string
  owner: ExecutionResourceOwner
  execution_id: string
  resources: ExecutionResourceVector
  state: 'reserved' | 'committed' | 'unknown'
}

export interface ExecutionResourceLedgerSnapshot {
  version: 1
  commitments: ExecutionResourceCommitment[]
}
