import { isExecutionTaskWorkspaceBinding, type ExecutionTaskWorkspaceBinding } from './agent-builtin-shell.js'
import { isManagedProviderHostname } from './agent-worker-terminal.js'
import { isExecutionWorkerRuntimeBinding, type ExecutionWorkerRuntimeBinding } from './execution-terminal.js'
import { isManagedCodexId, parseManagedCodexRequest, type ManagedCodexOperation, type ManagedCodexResponse } from './managed-codex-session.js'

export type AgentManagedCodexSessionRequest =
  | { operation: 'open'; incarnation_id: string; task_workspace: ExecutionTaskWorkspaceBinding;
      worker_runtime: ExecutionWorkerRuntimeBinding; provider_hostname: string; provider_key: string }
  | { operation: 'call'; session_id: string;
      command: { operation: 'observe' | 'interrupt' } | Extract<ManagedCodexOperation, { operation: 'submit' | 'answer' }> }
  | { operation: 'close'; session_id: string }

export type AgentManagedCodexSessionResult =
  | { session_id: string; thread_id: string }
  | { reply: ManagedCodexResponse }
  | { stopped: true }

export const MANAGED_CODEX_EXECUTION_PREFIX = 'worker-codex-'
export const managedCodexWorkerPrefix = (worker: string): string => MANAGED_CODEX_EXECUTION_PREFIX + worker + '-'

const invalid = (): never => { throw Object.assign(new Error('Invalid managed Codex session request'), { code: 'INVALID_PARAMS' }) }
function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

export function parseAgentManagedCodexSessionRequest(input: unknown): AgentManagedCodexSessionRequest {
  if (!record(input)) return invalid()
  const fields = Object.keys(input).sort().join(',')
  if (input.operation === 'open') {
    const { incarnation_id, task_workspace, worker_runtime, provider_hostname, provider_key } = input
    if (fields !== 'incarnation_id,operation,provider_hostname,provider_key,task_workspace,worker_runtime'
      || !isManagedCodexId(incarnation_id) || !isExecutionTaskWorkspaceBinding(task_workspace)
      || !isManagedCodexId(task_workspace.worker_id.slice(2)) || !isExecutionWorkerRuntimeBinding(worker_runtime)
      || !isManagedProviderHostname(provider_hostname) || typeof provider_key !== 'string' || !provider_key.trim()
      || provider_key.includes('\0') || Buffer.byteLength(provider_key) > 8192 || Buffer.from(provider_key).toString('utf8') !== provider_key) {
      return invalid()
    }
    return { operation: 'open', incarnation_id, task_workspace: { ...task_workspace },
      worker_runtime: { ...worker_runtime }, provider_hostname, provider_key }
  }
  if (!isManagedCodexId(input.session_id)) return invalid()
  const session_id = input.session_id
  if (input.operation === 'close' && fields === 'operation,session_id') return { operation: 'close', session_id }
  if (input.operation !== 'call' || fields !== 'command,operation,session_id'
    || !record(input.command) || 'id' in input.command) return invalid()
  try {
    const { id: _, ...command } = parseManagedCodexRequest(Buffer.from(JSON.stringify({ id: 1, ...input.command })))
    if (command.operation === 'open' || command.operation === 'retire') return invalid()
    return { operation: 'call', session_id, command } as AgentManagedCodexSessionRequest
  } catch { return invalid() }
}
