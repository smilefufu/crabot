import { isExecutionTaskWorkspaceBinding, type ExecutionTaskWorkspaceBinding } from './agent-builtin-shell.js'

export const BUILTIN_FILE_INPUT_BYTES = 65536
export const BUILTIN_FILE_OUTPUT_BYTES = 32 * 1024 * 1024
export const WORKSPACE_GIT_OUTPUT_BYTES = 4 * 1024 * 1024
export const BUILTIN_FILE_DOMAIN_CALLS = 16

export type AgentBuiltinFileRequest =
  | { operation: 'prepare'; attempt_id: string; task_workspace: ExecutionTaskWorkspaceBinding; input_sha256: string; stdin_bytes: number; incarnation_id?: string; inspection?: 'workspace_git' }
  | { operation: 'start'; attempt_id: string; input_json: string }
  | { operation: 'read'; attempt_id: string; offset: number }
  | { operation: 'cancel'; attempt_id: string }

export interface AgentBuiltinFileOutput {
  data_base64: string
  next_offset: number
  outcome: 'running' | 'exited' | 'outcome_unknown'
  exit_code: number | null
  cleanup: 'pending' | 'complete' | 'unknown' | 'retained'
}

export type AgentBuiltinFileResult =
  | { prepared: true }
  | { started: true }
  | { output: AgentBuiltinFileOutput }
  | { stopped: boolean }

const exact = (value: object, keys: string): boolean => Object.keys(value).sort().join(',') === keys
const integer = (value: unknown, minimum: number, maximum: number): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= minimum && value <= maximum
const invalid = (): never => { throw Object.assign(new Error('Invalid managed file request'), { code: 'INVALID_PARAMS' }) }
const uuid = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(value)

export function parseWorkspaceGitInput(line: string): { head?: string | null } {
  if (line === '{}\n') return {}
  if (line === '{"head":null}\n') return { head: null }
  const match = /^\{"head":"([0-9a-f]{40}|[0-9a-f]{64})"\}\n$/.exec(line)
  return match ? { head: match[1] } : invalid()
}

export function parseAgentBuiltinFileRequest(input: unknown): AgentBuiltinFileRequest {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return invalid()
  const value = input as Record<string, unknown>
  const attempt_id = value.attempt_id
  if (!uuid(attempt_id)) return invalid()
  switch (value.operation) {
    case 'prepare': {
      const fields = 'input_sha256,operation,stdin_bytes,task_workspace'
      const { incarnation_id } = value
      const git = value.inspection === 'workspace_git' && exact(value, 'attempt_id,input_sha256,inspection,operation,stdin_bytes,task_workspace')
      if (!(git || exact(value, 'attempt_id,' + fields) || uuid(incarnation_id) && exact(value, 'attempt_id,incarnation_id,' + fields))
        || typeof value.input_sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(value.input_sha256)
        || !integer(value.stdin_bytes, 1, BUILTIN_FILE_INPUT_BYTES)
        || !isExecutionTaskWorkspaceBinding(value.task_workspace)) return invalid()
      const session = uuid(incarnation_id) ? { incarnation_id } : {}
      return { operation: 'prepare', attempt_id, input_sha256: value.input_sha256,
        stdin_bytes: value.stdin_bytes, task_workspace: { ...value.task_workspace },
        ...(git ? { inspection: 'workspace_git' } : session) }
    }
    case 'start': {
      const input_json = value.input_json
      if (!exact(value, 'attempt_id,input_json,operation') || typeof input_json !== 'string'
        || !integer(Buffer.byteLength(input_json), 2, BUILTIN_FILE_INPUT_BYTES) || !input_json.endsWith('\n')
        || /[\0\r\n]/.test(input_json.slice(0, -1)) || Buffer.from(input_json).toString('utf8') !== input_json) return invalid()
      return { operation: 'start', attempt_id, input_json }
    }
    case 'read':
      if (!exact(value, 'attempt_id,offset,operation') || !integer(value.offset, 0, BUILTIN_FILE_OUTPUT_BYTES)) return invalid()
      return { operation: 'read', attempt_id, offset: value.offset }
    case 'cancel':
      if (!exact(value, 'attempt_id,operation')) return invalid()
      return { operation: 'cancel', attempt_id }
    default:
      return invalid()
  }
}
