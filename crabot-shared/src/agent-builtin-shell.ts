export interface ExecutionTaskWorkspaceBinding {
  layout: 'default_task' | 'legacy_task'
  worker_id: string
  device: string
  inode: string
}

export interface AgentBuiltinShellDomain {
  domain_id: string
  execution_id: string
}

export type AgentBuiltinShellRequest =
  | { operation: 'prepare'; attempt_id: string; task_workspace: ExecutionTaskWorkspaceBinding; source_sha256: string; stdin_bytes: number }
  | { operation: 'start'; attempt_id: string; source: string }
  | { operation: 'read'; attempt_id: string; offset: number }
  | { operation: 'cancel'; attempt_id: string }
  | { operation: 'reconcile'; domain: AgentBuiltinShellDomain }

export interface AgentBuiltinShellOutput {
  chunks: Array<{ stream: 'stdout' | 'stderr'; data_base64: string }>
  next_offset: number
  outcome: 'running' | 'exited' | 'aborted' | 'output_limit' | 'outcome_unknown'
  exit_code: number | null
  cleanup: 'pending' | 'complete' | 'unknown'
}

export type AgentBuiltinShellResult =
  | { prepared: true; domain: AgentBuiltinShellDomain }
  | { started: true }
  | { output: AgentBuiltinShellOutput }
  | { stopped: boolean }

const uuid = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(value)
const requestWorkerId = (value: unknown): value is string => typeof value === 'string' && /^w-request-[0-9a-f]{64}$/.test(value)
const uint64 = (value: unknown): value is string => typeof value === 'string' && /^(?:0|[1-9][0-9]{0,19})$/.test(value)
  && BigInt(value) <= 18446744073709551615n
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
const exact = (value: object, keys: string) => Object.keys(value).sort().join(',') === keys
const integer = (value: unknown, minimum: number, maximum: number): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= minimum && value <= maximum
const invalid = (): never => { throw Object.assign(new Error('Invalid managed Bash request'), { code: 'INVALID_PARAMS' }) }

export function isExecutionTaskWorkspaceBinding(value: unknown): value is ExecutionTaskWorkspaceBinding {
  return record(value) && exact(value, 'device,inode,layout,worker_id')
    && (value.layout === 'default_task' || value.layout === 'legacy_task')
    && typeof value.worker_id === 'string'
    && ((value.worker_id.startsWith('w-') && uuid(value.worker_id.slice(2)))
      || (value.layout === 'default_task' && requestWorkerId(value.worker_id)))
    && uint64(value.device) && uint64(value.inode) && value.inode !== '0'
}

export function isAgentBuiltinShellDomain(value: unknown): value is AgentBuiltinShellDomain {
  return record(value) && exact(value, 'domain_id,execution_id') && uuid(value.domain_id)
    && typeof value.execution_id === 'string' && value.execution_id.startsWith('builtin-shell-')
    && uuid(value.execution_id.slice('builtin-shell-'.length))
}

export function parseAgentBuiltinShellRequest(value: unknown): AgentBuiltinShellRequest {
  if (!record(value)) return invalid()
  if (value.operation === 'reconcile') {
    if (!exact(value, 'domain,operation') || !isAgentBuiltinShellDomain(value.domain)) return invalid()
    return { operation: 'reconcile', domain: { ...value.domain } }
  }
  if (!uuid(value.attempt_id)) return invalid()
  const attempt_id = value.attempt_id
  switch (value.operation) {
    case 'prepare':
      if (!exact(value, 'attempt_id,operation,source_sha256,stdin_bytes,task_workspace')
        || !isExecutionTaskWorkspaceBinding(value.task_workspace) || typeof value.source_sha256 !== 'string'
        || !/^[a-f0-9]{64}$/.test(value.source_sha256) || !integer(value.stdin_bytes, 1, 65536)) return invalid()
      return { operation: 'prepare', attempt_id, task_workspace: { ...value.task_workspace },
        source_sha256: value.source_sha256, stdin_bytes: value.stdin_bytes }
    case 'start':
      if (!exact(value, 'attempt_id,operation,source') || typeof value.source !== 'string'
        || value.source.includes('\0') || !integer(Buffer.byteLength(value.source, 'utf8'), 1, 65536)) return invalid()
      return { operation: 'start', attempt_id, source: value.source }
    case 'read':
      if (!exact(value, 'attempt_id,offset,operation') || !integer(value.offset, 0, 2097152)) return invalid()
      return { operation: 'read', attempt_id, offset: value.offset }
    case 'cancel':
      if (!exact(value, 'attempt_id,operation')) return invalid()
      return { operation: 'cancel', attempt_id }
    default:
      return invalid()
  }
}
