export interface AgentScheduleScriptDomain {
  domain_id: string
  execution_id: string
}

export type AgentScheduleScriptRequest =
  | { operation: 'prepare'; preparation_id: string; source_sha256: string; stdin_bytes: number; timeout_seconds: number }
  | { operation: 'run'; handle_id: string; source: string }
  | { operation: 'cancel'; preparation_id: string }
  | { operation: 'reconcile'; domain: AgentScheduleScriptDomain }

export interface AgentScheduleScriptOutcome {
  kind: 'exit' | 'aborted' | 'timed_out' | 'output_limit' | 'outcome_unknown'
  exit_code: number | null
  stdout_bytes: number
  stderr_bytes: number
  stdout_has_non_whitespace: boolean
  output_tail: string
  cleanup: 'complete' | 'unknown'
}

export type AgentScheduleScriptResult =
  | { prepared: true; handle_id: string; domain: AgentScheduleScriptDomain }
  | { outcome: AgentScheduleScriptOutcome }
  | { cancelled: true }
  | { stopped: boolean }

const scheduleScriptPrefix = 'schedule-script-'
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/
const invalid = (): never => { throw Object.assign(new Error('Invalid managed schedule script request'), { code: 'INVALID_PARAMS' }) }
const exact = (value: object, keys: string) => Object.keys(value).sort().join(',') === keys
const id = (value: unknown): value is string => typeof value === 'string' && uuid.test(value)
const integer = (value: unknown, min: number, max: number): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max
const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value)

export function isAgentScheduleScriptDomain(value: unknown): value is AgentScheduleScriptDomain {
  return record(value) && exact(value, 'domain_id,execution_id') && id(value.domain_id)
    && typeof value.execution_id === 'string' && value.execution_id.startsWith(scheduleScriptPrefix)
    && id(value.execution_id.slice(scheduleScriptPrefix.length))
}

export function isAgentScheduleScriptOutcome(value: unknown): value is AgentScheduleScriptOutcome {
  const maxObservedBytes = 1024 * 1024 + 32768
  return record(value) && exact(value, 'cleanup,exit_code,kind,output_tail,stderr_bytes,stdout_bytes,stdout_has_non_whitespace')
    && typeof value.kind === 'string' && ['exit', 'aborted', 'timed_out', 'output_limit', 'outcome_unknown'].includes(value.kind)
    && (value.exit_code === null ? value.kind !== 'exit' : integer(value.exit_code, -1, 2147483647))
    && integer(value.stdout_bytes, 0, maxObservedBytes) && integer(value.stderr_bytes, 0, maxObservedBytes)
    && typeof value.stdout_has_non_whitespace === 'boolean' && typeof value.output_tail === 'string'
    && Buffer.byteLength(value.output_tail, 'utf8') <= 50000
    && (value.cleanup === 'complete' || value.cleanup === 'unknown')
}

export function parseAgentScheduleScriptRequest(value: unknown): AgentScheduleScriptRequest {
  if (!record(value)) return invalid()
  switch (value.operation) {
    case 'prepare':
      if (!exact(value, 'operation,preparation_id,source_sha256,stdin_bytes,timeout_seconds') || !id(value.preparation_id)
        || typeof value.source_sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(value.source_sha256)
        || !integer(value.stdin_bytes, 1, 65536) || !integer(value.timeout_seconds, 1, 600)) return invalid()
      return { operation: 'prepare', preparation_id: value.preparation_id, source_sha256: value.source_sha256,
        stdin_bytes: value.stdin_bytes, timeout_seconds: value.timeout_seconds }
    case 'run':
      if (!exact(value, 'handle_id,operation,source') || !id(value.handle_id) || typeof value.source !== 'string'
        || !integer(Buffer.byteLength(value.source, 'utf8'), 1, 65536)) return invalid()
      return { operation: 'run', handle_id: value.handle_id, source: value.source }
    case 'cancel':
      if (!exact(value, 'operation,preparation_id') || !id(value.preparation_id)) return invalid()
      return { operation: 'cancel', preparation_id: value.preparation_id }
    case 'reconcile':
      if (!exact(value, 'domain,operation') || !isAgentScheduleScriptDomain(value.domain)) return invalid()
      return { operation: 'reconcile', domain: { ...value.domain } }
    default:
      return invalid()
  }
}
