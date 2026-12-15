/** Canonical fields: protocol-execution-control. */
import type { ExecutionControlReasonCode, ExecutionTaskWorkspaceBinding, WorkerProcessIdentity } from 'crabot-shared'
import type { ExecutionWorkerRuntimeBinding } from 'crabot-shared/dist/execution-terminal.js'
import type { UserSandboxChange, UserSandboxOwnerConfirmation, VerifiedUserSandboxSetting, VerifyUserSandboxHumanResult } from 'crabot-shared/dist/user-sandbox-setting.js'
import type { ExecutionResourceOwner } from './execution-resource-types.js'
import type { ExecutionDomainRecord } from './execution-domain-types.js'
import type { SystemExecutionTurnParams, SystemExecutionTurnResult } from 'crabot-shared/dist/system-execution-turn.js'

export type ExecutionControlMethod = 'get_status' | 'system_execution_turn' | 'read_user_sandbox_setting' | 'save_user_sandbox_setting' | 'confirm_disable_user_sandbox' | 'create_domain' | 'get_domain' | 'inspect_execution' | 'stop_domain' | 'retire_domain' | 'write_input' | 'read_output'
export type ExecutionControlErrorCode = 'INVALID_REQUEST' | 'UNAUTHORIZED' | 'STALE_INSTANCE' | 'NOT_READY' | 'CAPACITY_WAIT' | 'OUTCOME_UNKNOWN' | 'SERVICE_UNAVAILABLE'
export type { ExecutionControlReasonCode } from 'crabot-shared'
export type { ExecutionTaskWorkspaceBinding } from 'crabot-shared'

export interface ExecutionControlRequestBase {
  version: 1
  id: number
  generation: string
}
export interface ExecutionControlTurnRequest extends ExecutionControlRequestBase {
  method: 'system_execution_turn'
  turn: SystemExecutionTurnParams
}
export interface ExecutionControlTurnResult {
  owner: ExecutionResourceOwner
  turn: SystemExecutionTurnResult
}
export interface ExecutionControlStatusRequest extends ExecutionControlRequestBase {
  method: 'get_status'
}
export interface ExecutionControlUserSettingRequest extends ExecutionControlRequestBase {
  method: 'read_user_sandbox_setting'
}
export interface ExecutionControlSaveUserSettingRequest extends ExecutionControlRequestBase {
  method: 'save_user_sandbox_setting'
  change: UserSandboxChange
}

export interface ExecutionControlConfirmUserSettingRequest extends ExecutionControlRequestBase {
  method: 'confirm_disable_user_sandbox'
  change: UserSandboxChange
}

export interface ExecutionControlOwnerCheck extends ExecutionControlRequestBase {
  method: 'confirm_disable_user_sandbox'
  confirmation: UserSandboxOwnerConfirmation
}

export interface ExecutionControlConfirmedSave extends ExecutionControlSaveUserSettingRequest {
  confirmation: UserSandboxOwnerConfirmation
}

export interface ExecutionControlHumanCheck extends ExecutionControlRequestBase {
  check_id: string
  method: 'verify_user_sandbox_human'
  params: { challenge_id: string }
}

export interface ExecutionControlHumanReply extends ExecutionControlRequestBase {
  check_id: string
  result: VerifyUserSandboxHumanResult
}
export interface ExecutionControlCreateRequest extends ExecutionControlRequestBase {
  method: 'create_domain'
  execution_id: string
  profile_id: string
  workspace_id: string
  task_workspace?: ExecutionTaskWorkspaceBinding
  worker_runtime?: ExecutionWorkerRuntimeBinding
  provider_hostname?: string
}
export interface ExecutionControlDomainRequest extends ExecutionControlRequestBase {
  method: 'get_domain' | 'stop_domain'
  domain_id: string
}
export interface ExecutionControlRetireRequest extends ExecutionControlRequestBase {
  method: 'retire_domain'
  domain_id: string
}
export interface ExecutionControlInspectRequest extends ExecutionControlRequestBase {
  method: 'inspect_execution'
  execution_id: string
}
export interface ExecutionControlWriteRequest extends ExecutionControlRequestBase {
  method: 'write_input'
  domain_id: string
  input_sequence: number
  data_base64: string
}
export interface ExecutionControlReadRequest extends ExecutionControlRequestBase {
  method: 'read_output'
  domain_id: string
  offset: number
  max_bytes: number
}
export type ExecutionControlRequest = ExecutionControlStatusRequest | ExecutionControlTurnRequest | ExecutionControlUserSettingRequest | ExecutionControlSaveUserSettingRequest | ExecutionControlConfirmUserSettingRequest | ExecutionControlCreateRequest | ExecutionControlDomainRequest | ExecutionControlRetireRequest | ExecutionControlInspectRequest | ExecutionControlWriteRequest | ExecutionControlReadRequest

export interface ExecutionControlStatus {
  owner: ExecutionResourceOwner
  state: 'not_ready' | 'ready' | 'unknown'
  reason_codes: ExecutionControlReasonCode[]
}
export interface ExecutionControlDomain {
  domain_id: string
  execution_id: string
  state: ExecutionDomainRecord['state']
  stop_requested: boolean
  prior_runtime: boolean
}
export interface ExecutionControlOutputChunk {
  offset: number
  stream: 'stdout' | 'stderr'
  data_base64: string
}
export interface ExecutionControlOutput {
  chunks: ExecutionControlOutputChunk[]
  next_offset: number
  eof: boolean
  exit_code: number | null
}
export interface ExecutionControlUserSetting {
  runtime: ExecutionResourceOwner
  setting: VerifiedUserSandboxSetting
  owner_verification?: 'available'
}
export type ExecutionControlResult = ExecutionControlStatus | ExecutionControlTurnResult | ExecutionControlUserSetting | ExecutionControlDomain | ExecutionControlOutput | { accepted: true; input_sequence: number } | null
export type ExecutionControlResponse = { version: 1; id: number; ok: true; result: ExecutionControlResult } | { version: 1; id: number; ok: false; error: { code: ExecutionControlErrorCode } }
export interface ExecutionControlDescriptor {
  version: 1
  generation: string
  socket_name: string
  server: WorkerProcessIdentity
}
