import type { ExecutionControlRequestBase } from './execution-control-types.js'
import type { LinuxExecutionManagedCoreRecord } from './execution-managed-core-types.js'
import type { WorkerProcessIdentity } from 'crabot-shared'

/** Canonical fields: protocol-execution-control §1.4. No caller-selected program or path. */
export interface ExecutionStartupReadRequest extends ExecutionControlRequestBase {
  method: 'get_core' | 'check_controller'
  uid: number
}
export interface ExecutionStartupStartRequest extends ExecutionControlRequestBase {
  method: 'start_core'
  uid: number
}
export interface ExecutionStartupStopRequest extends ExecutionControlRequestBase {
  method: 'stop_core'
  uid: number
  startup_id: string
}
export interface ExecutionStartupPrepareRequest extends ExecutionControlRequestBase {
  method: 'prepare_instance'
  uid: number
}
export interface ExecutionStartupRecoverRequest extends ExecutionControlRequestBase {
  method: 'recover_instance'
  uid: number
}
export type ExecutionStartupRequest = ExecutionStartupReadRequest | ExecutionStartupStartRequest | ExecutionStartupStopRequest | ExecutionStartupPrepareRequest | ExecutionStartupRecoverRequest
export interface ExecutionStartupState {
  uid: number
  instance_id: string
  phase: LinuxExecutionManagedCoreRecord['phase']
  startup_id: string | null
  controller: WorkerProcessIdentity | null
  work_settled: boolean
}
export interface ExecutionControllerProof {
  verified: true
  instance_id: string
  startup_id: string
}
export interface ExecutionInstancePrepared {
  uid: number
  instance_id: string
  prepared: true
}
export interface ExecutionInstanceRecovered {
  uid: number
  instance_id: string
  settled: true
  prepared: boolean
}
export type ExecutionStartupResult = ExecutionStartupState | ExecutionControllerProof | ExecutionInstancePrepared | ExecutionInstanceRecovered
