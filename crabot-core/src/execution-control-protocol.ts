import { isExecutionTaskWorkspaceBinding } from 'crabot-shared/dist/agent-builtin-shell.js'
import { isSystemExecutionTurnParams } from 'crabot-shared/dist/system-execution-turn.js'
import { isManagedProviderHostname } from 'crabot-shared/dist/agent-worker-terminal.js'
import { MANAGED_CODEX_EXECUTION_PREFIX, managedCodexWorkerPrefix } from 'crabot-shared/dist/agent-managed-codex-session.js'
import { isManagedCodexId } from 'crabot-shared/dist/managed-codex-session.js'
import { isExecutionWorkerRuntimeBinding } from 'crabot-shared/dist/execution-terminal.js'
import { isAdminUserSandboxSettingParams, isVerifiedUserSandboxSetting,
  type UserSandboxChange, type VerifiedUserSandboxSetting } from 'crabot-shared/dist/user-sandbox-setting.js'
import type { ExecutionControlCreateRequest, ExecutionControlRequest, ExecutionControlOutput } from './execution-control-types.js'

import { ExecutionControlError } from './execution-control-error.js'
export { ExecutionControlError, controlErrorCode } from './execution-control-error.js'

export const controlUuid = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(value)
export const controlId = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(value)
export const controlInteger = (value: unknown, minimum = 0): value is number => Number.isSafeInteger(value) && (value as number) >= minimum
const invalid = (): never => { throw new ExecutionControlError('INVALID_REQUEST') }

export function matchesSavedSetting(value: unknown, change: Readonly<UserSandboxChange>): value is VerifiedUserSandboxSetting {
  return isVerifiedUserSandboxSetting(value) && value.owner === change.owner && value.installation_id === change.installation_id
    && value.desired_policy === change.desired_policy
    && (value.settings_revision === change.expected_revision + 1
      || change.desired_policy === 'enabled' && value.settings_revision === change.expected_revision)
}

type DomainCreation = Omit<ExecutionControlCreateRequest, 'version' | 'id' | 'generation' | 'method'>

export const profileUsesPrivateWorkerRuntime = (profile: unknown): boolean =>
  profile === 'worker-terminal-v1' || profile === 'worker-codex-v1'

export const profileUsesTaskWorkspace = (profile: unknown): boolean =>
  profile === 'builtin-shell-v1' || profile === 'builtin-file-v1' || profile === 'workspace-git-v1' || profileUsesPrivateWorkerRuntime(profile)

export const workspaceGitExecutionPrefix = 'workspace-git-'

export function parseExecutionDomainCreation(value: unknown): DomainCreation {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return invalid()
  const request = value as Record<string, unknown>
  const task = profileUsesTaskWorkspace(request.profile_id)
  const worker = profileUsesPrivateWorkerRuntime(request.profile_id)
  const withProvider = Object.prototype.hasOwnProperty.call(request, 'provider_hostname')
  const codex = request.profile_id === 'worker-codex-v1'
  if (withProvider && (!worker || !isManagedProviderHostname(request.provider_hostname)) || codex && !withProvider) return invalid()
  const expected = ['execution_id', 'profile_id']
  if (withProvider) expected.push('provider_hostname')
  if (task) expected.push('task_workspace')
  if (worker) expected.push('worker_runtime')
  expected.push('workspace_id')
  if (Object.keys(request).sort().join(',') !== expected.join(',') || !controlId(request.execution_id) || !controlId(request.profile_id)
    || (request.workspace_id !== 'default' && !controlUuid(request.workspace_id))) return invalid()
  if (task && (request.workspace_id !== 'default' || !isExecutionTaskWorkspaceBinding(request.task_workspace))) return invalid()
  if (request.profile_id === 'workspace-git-v1') {
    const attempt = request.execution_id.slice(workspaceGitExecutionPrefix.length)
    if (!request.execution_id.startsWith(workspaceGitExecutionPrefix) || !controlUuid(attempt) || attempt !== attempt.toLowerCase()) return invalid()
  } else if (request.execution_id.startsWith(workspaceGitExecutionPrefix)) return invalid()
  if (worker && !isExecutionWorkerRuntimeBinding(request.worker_runtime)) return invalid()
  if (codex) {
    if (!isExecutionTaskWorkspaceBinding(request.task_workspace) || !isManagedCodexId(request.task_workspace.worker_id.slice(2))) return invalid()
    const prefix = managedCodexWorkerPrefix(request.task_workspace.worker_id)
    if (!request.execution_id.startsWith(prefix) || !isManagedCodexId(request.execution_id.slice(prefix.length))) return invalid()
  } else if (request.execution_id.startsWith(MANAGED_CODEX_EXECUTION_PREFIX)) return invalid()
  return request as unknown as DomainCreation
}

export function controlBase64(value: unknown, maxBytes = 32768): Buffer {
  if (typeof value !== 'string' || value.length > Math.ceil(maxBytes / 3) * 4 || value.length % 4 !== 0) return invalid()
  const bytes = Buffer.from(value, 'base64')
  if (bytes.length > maxBytes || bytes.toString('base64') !== value) return invalid()
  return bytes
}

/** The wire never chooses a UID, host path, command, environment or raw engine parameter. */
export function parseExecutionControlRequest(value: unknown): ExecutionControlRequest {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return invalid()
  const input = value as Record<string, unknown>
  if (input.version !== 1 || !controlInteger(input.id, 1) || !controlUuid(input.generation)) return invalid()
  const base = ['version','id','generation','method']
  let fields: string[]
  switch (input.method) {
    case 'system_execution_turn':
      if (!isSystemExecutionTurnParams(input.turn)) return invalid()
      fields = ['turn']
      break
    case 'confirm_disable_user_sandbox':
      if (input.id !== 1 || !isAdminUserSandboxSettingParams({ action: 'confirm_disable', change: input.change })) return invalid()
      fields = ['change']
      break
    case 'save_user_sandbox_setting':
      if (input.id !== 1 || !isAdminUserSandboxSettingParams({ action: 'save', change: input.change })) return invalid()
      fields = ['change']
      break
    case 'read_user_sandbox_setting':
    case 'get_status': fields = []; break
    case 'create_domain': {
      const { version, id, generation, method, ...creation } = input
      return { version, id, generation, method, ...parseExecutionDomainCreation(creation) }
    }
    case 'get_domain': case 'stop_domain': case 'retire_domain':
      fields = ['domain_id']
      if (!controlId(input.domain_id)) return invalid()
      break
    case 'inspect_execution':
      fields = ['execution_id']
      if (!controlId(input.execution_id)) return invalid()
      break
    case 'write_input':
      fields = ['domain_id','input_sequence','data_base64']
      if (!controlId(input.domain_id) || !controlInteger(input.input_sequence, 1)) return invalid()
      controlBase64(input.data_base64)
      break
    case 'read_output':
      fields = ['domain_id','offset','max_bytes']
      if (!controlId(input.domain_id) || !controlInteger(input.offset) || !controlInteger(input.max_bytes, 1) || input.max_bytes > 32768) return invalid()
      break
    default: return invalid()
  }
  const allowed = [...base,...fields]
  if (Object.keys(input).length !== allowed.length || Object.keys(input).some(key => !allowed.includes(key))) return invalid()
  return input as unknown as ExecutionControlRequest
}

/** Validates an untrusted output response without establishing ownership or whole-domain exit. */
export function validateExecutionOutput(value: unknown, offset: number, maximum: number): ExecutionControlOutput {
  const input=value as ExecutionControlOutput
  if (!controlInteger(offset)||!controlInteger(maximum,1)||maximum>32768||!input||!Array.isArray(input.chunks)||input.chunks.length>128||typeof input.eof!=='boolean'
    ||input.exit_code!==null&&(!controlInteger(input.exit_code,-1)||input.exit_code>2147483647))throw new ExecutionControlError('SERVICE_UNAVAILABLE')
  let next=offset,length=0
  const chunks=input.chunks.map(chunk=>{
    if(!chunk||chunk.offset!==next||!['stdout','stderr'].includes(chunk.stream))throw new ExecutionControlError('SERVICE_UNAVAILABLE')
    let bytes:Buffer
    try{bytes=controlBase64(chunk.data_base64,maximum-length)}catch{throw new ExecutionControlError('SERVICE_UNAVAILABLE')}
    if(!bytes.length)throw new ExecutionControlError('SERVICE_UNAVAILABLE')
    length+=bytes.length;next+=bytes.length
    return {offset:chunk.offset,stream:chunk.stream,data_base64:chunk.data_base64}
  })
  if(!controlInteger(next)||input.next_offset!==next||length>maximum)throw new ExecutionControlError('SERVICE_UNAVAILABLE')
  return {chunks,next_offset:next,eof:input.eof,exit_code:input.exit_code}
}
