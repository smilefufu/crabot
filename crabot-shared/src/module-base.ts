import { isMemoryDataRpcCall, type MemoryDataRpcMethod } from './memory-access.js'
import {
  RpcError as ChannelSdkRpcError,
  registerProtectedModuleRegistration,
  registerSensitiveRpcMatcher,
  type ChannelSensitiveRpcMethod,
} from './channel-sdk/module-base.js'

export {
  ModuleBase,
  RpcClient,
  RpcError,
  RpcCallError,
  rpcErrorHttpStatus,
  formatHandlerError,
  isRpcErrorLike,
  isSensitiveRpcCall,
  registerSensitiveRpcMatcher,
  registerProtectedModuleRegistration,
  type SensitiveRpcMatcher,
  type ProtectedRegistrationHook,
  type ChannelSensitiveRpcMethod,
  type ModuleConfig,
  type ModuleMetadata,
  type RpcTraceContext,
  type RpcHandlerContext,
  type SensitiveRpcTransportOptions,
  type TraceStoreInterface,
} from './channel-sdk/module-base.js'

type WorkspaceInterruptedExecutionRpcMethod =
  | 'verify_workspace_interrupted_recovery_execution'
  | 'capture_workspace_interrupted_recovery_execution'
  | 'stop_workspace_interrupted_recovery_workers'
  | 'prepare_workspace_interrupted_recovery_worker_stops'
  | 'complete_workspace_interrupted_recovery_worker_stops'

type HostOnlySensitiveRpcMethod =
  | 'resolve_request_permission_source'
  | 'resolve_request_permission_sources'
  | 'verify_memory_access'
  | 'get_agent_config'
  | 'resolve_worker_connection'
  | 'issue_agent_cli_credential'
  | 'verify_core_agent_runtime'
  | 'verify_execution_ready'
  | 'complete_core_agent_cutover'
  | 'complete_daily_reflection'
  | 'consume_daily_reflection_trigger'
  | 'trigger_schedule'
  | 'register_core_agent'
  | 'consume_admin_chat_assertion'
  | 'request_admin_chat_reactivation'
  | 'reactivate_admin_chat'
  | 'consume_workboard_admin_assertion'
  | 'consume_worker_operation_assertion'
  | 'process_message'
  | 'change_workboard_admin'
  | 'install_worker_implementation'
  | 'verify_worker_implementation'
  | 'cancel_worker_implementation_operation'
  | 'verify_workspace_relocation_job_query'
  | 'preview_workspace_relocation_recovery'
  | 'start_workspace_relocation_recovery'
  | 'get_workspace_relocation_status'
  | 'start_workspace_relocation'
  | 'verify_workspace_relocation_start'
  | 'verify_workspace_relocation_request'
  | 'quiesce_workspace_relocation_web'
  | 'verify_workspace_relocation_recovery_request'
  | 'verify_workspace_relocation_recovery_admission'
  | 'verify_workspace_relocation_finalization'
  | 'prepare_workspace_relocation_completion'
  | 'resume_workspace_relocation_web'
  | 'resume_workspace_relocation_recovery_web'
  | 'verify_workspace_relocation_recovery_release'
  | 'verify_workspace_relocation_recovery_finalization'
  | 'prepare_workspace_relocation_recovery_completion'
  | 'verify_workspace_relocation_recovery_runtime'
  | 'verify_workspace_relocation_recovery_root'
  | 'verify_workspace_relocation_runtime'
  | 'verify_workspace_relocation_root'
  | 'verify_workspace_relocation_coordinator'
  | 'capture_workspace_relocation_processes'
  | 'capture_workspace_relocation_workers'
  | 'stop_workspace_relocation_workers'
  | 'prepare_workspace_relocation_worker_stops'
  | 'complete_workspace_relocation_worker_stops'
  | 'verify_workspace_interrupted_recovery_runtime'
  | 'verify_workspace_interrupted_recovery_root'
  | 'prepare_workspace_interrupted_recovery_web'
  | 'resume_workspace_interrupted_recovery_web'
  | 'verify_workspace_interrupted_recovery_web'
  | WorkspaceInterruptedExecutionRpcMethod
  | 'agent_mcp'
  | 'agent_schedule_script'
  | 'get_execution_protection_status'
  | 'verify_admin_chat_execution_ready'
  | 'get_mcp_call_admission_status'
  | 'agent_builtin_shell'
  | 'agent_builtin_file'
  | 'managed_desktop'

export type SensitiveRpcMethod = ChannelSensitiveRpcMethod | MemoryDataRpcMethod | HostOnlySensitiveRpcMethod

const HOST_SENSITIVE_RPC_METHODS = new Set<string>([
  'agent_builtin_shell',
  'agent_builtin_file',
  'get_execution_protection_status',
  'verify_admin_chat_execution_ready',
  'managed_desktop',
  'get_mcp_call_admission_status',
  'agent_mcp',
  'agent_schedule_script',
  'verify_workspace_interrupted_recovery_execution',
  'capture_workspace_interrupted_recovery_execution',
  'stop_workspace_interrupted_recovery_workers',
  'prepare_workspace_interrupted_recovery_worker_stops',
  'complete_workspace_interrupted_recovery_worker_stops',
  'resolve_request_permission_source',
  'resolve_request_permission_sources',
  'verify_workspace_relocation_job_query',
  'preview_workspace_relocation_recovery',
  'start_workspace_relocation_recovery',
  'get_workspace_relocation_status',
  'start_workspace_relocation',
  'verify_workspace_relocation_start',
  'verify_workspace_relocation_request',
  'quiesce_workspace_relocation_web',
  'verify_workspace_relocation_recovery_request',
  'verify_workspace_relocation_recovery_admission',
  'verify_workspace_relocation_recovery_runtime',
  'verify_workspace_relocation_recovery_root',
  'resume_workspace_relocation_recovery_web',
  'verify_workspace_relocation_recovery_release',
  'verify_workspace_relocation_recovery_finalization',
  'prepare_workspace_relocation_recovery_completion',
  'verify_workspace_relocation_finalization',
  'prepare_workspace_relocation_completion',
  'resume_workspace_relocation_web',
  'verify_workspace_relocation_runtime',
  'verify_workspace_relocation_root',
  'verify_workspace_relocation_coordinator',
  'capture_workspace_relocation_processes',
  'capture_workspace_relocation_workers',
  'stop_workspace_relocation_workers',
  'prepare_workspace_relocation_worker_stops',
  'complete_workspace_relocation_worker_stops',
  'verify_workspace_interrupted_recovery_runtime',
  'verify_workspace_interrupted_recovery_root',
  'prepare_workspace_interrupted_recovery_web',
  'resume_workspace_interrupted_recovery_web',
  'verify_workspace_interrupted_recovery_web',
  'verify_memory_access',
  'get_agent_config',
  'resolve_worker_connection',
  'issue_agent_cli_credential',
  'verify_core_agent_runtime',
  'verify_execution_ready',
  'complete_core_agent_cutover',
  'register_core_agent',
  'consume_admin_chat_assertion',
  'request_admin_chat_reactivation',
  'reactivate_admin_chat',
  'consume_workboard_admin_assertion',
  'consume_worker_operation_assertion',
  'change_workboard_admin',
  'install_worker_implementation',
  'verify_worker_implementation',
  'cancel_worker_implementation_operation',
  'complete_daily_reflection',
  'consume_daily_reflection_trigger',
])

registerSensitiveRpcMatcher((method, params) => {
  if (isMemoryDataRpcCall(method, params)) return true
  if (method === 'trigger_schedule') {
    return !!params && typeof params === 'object' && (params as { reflection_proof?: unknown }).reflection_proof !== undefined
  }
  if (method === 'process_message') {
    return !!params && typeof params === 'object' && (params as { source_type?: unknown }).source_type === 'admin_chat'
  }
  return HOST_SENSITIVE_RPC_METHODS.has(method)
})

registerProtectedModuleRegistration((moduleId, _moduleType, authorizationBearer) => {
  if (moduleId !== 'crabot-agent') return null
  if (!authorizationBearer) {
    throw new ChannelSdkRpcError('UNAUTHORIZED', 'Core Agent registration requires its runtime credential')
  }
  return { method: 'register_core_agent', bearer: authorizationBearer }
})
