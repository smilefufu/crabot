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

export interface ExecutionResourceBaseline {
  baseline_id: string
  instance_id: string
  resources: ExecutionResourceVector
}

export interface ExecutionResourcePoolBaseline {
  baseline_id: string
  pool_id: string
  slot_id: number
  kind: 'control' | 'work'
  resources: ExecutionResourceVector
  commitment_resources: ExecutionResourceVector
}

export interface ExecutionResourcePoolLeaseBinding {
  lease_id: string
  baseline_id: string
  pool_id: string
  slot_id: number
  boot_id: string
  binding_sha256: string
  uid: number
  gid: number
}

export interface ExecutionControlPoolLease extends ExecutionResourcePoolLeaseBinding {
  kind: 'control'
  instance_id: string
  startup_id: string
  state: 'reserved' | 'committed' | 'unknown'
}

export interface ExecutionWorkPoolLease extends ExecutionResourcePoolLeaseBinding {
  kind: 'work'
  owner: ExecutionResourceOwner
  domain_id: string
  execution_id: string
  commitment_id: string
}

export type ExecutionResourcePoolLease = ExecutionControlPoolLease | ExecutionWorkPoolLease

export interface ExecutionResourceLedgerSnapshot {
  version: 3
  baselines: ExecutionResourceBaseline[]
  pool_baselines: ExecutionResourcePoolBaseline[]
  leases: ExecutionResourcePoolLease[]
  commitments: ExecutionResourceCommitment[]
}
