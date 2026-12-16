import { EXECUTION_WORKLOAD_MAX_BODY_BYTES } from './execution-workload.js'
import { isExecutionTerminalText } from './execution-terminal.js'

export type PersonalLaunchSource =
  | { kind: 'spawn' }
  | { kind: 'resume'; parent_incarnation_id: string }
  | { kind: 'fork'; parent_incarnation_id: string; query_id: string }

export type PersonalFirstInput =
  | { kind: 'delivery'; delivery_id: string; text: string }
  | { kind: 'query'; query_id: string; text: string }

export type PersonalExternalWorkerRequest =
  | { operation: 'open'; worker_id: string; incarnation_id: string; impl: 'codex' | 'claude-code';
      source: PersonalLaunchSource; initial?: PersonalFirstInput }
  | { operation: 'input'; session_id: string; delivery_id: string; text: string }
  | { operation: 'observe'; session_id: string }
  | { operation: 'interrupt'; session_id: string }
  | { operation: 'close'; session_id: string }

export interface PersonalInputResult {
  readonly control_state: 'running' | 'waiting_text' | 'waiting_action' | 'exited'
  readonly disposition: 'accepted' | 'not_pasted' | 'pending_in_ui'
}
export type WorkerContractState = 'running' | 'idle' | 'exited'
export type WorkerTerminalView =
  | { kind: 'live_terminal'; text: string; captured_at: string }
  | { kind: 'final_terminal'; text: string; captured_at: string }
  | { kind: 'headless_text'; text: string; captured_at?: string }
  | { kind: 'unavailable'; unavailable_reason: string }

export type PersonalExternalWorkerResult =
  | { session_id: string; session_ref: string; initial_input?: PersonalInputResult }
  | { input: PersonalInputResult }
  | { state: WorkerContractState; terminal: WorkerTerminalView }
  | { acknowledged: true }
  | { stopped: true }

const invalid = (): never => { throw Object.assign(new Error('Invalid personal external Worker message'), { code: 'INVALID_PARAMS' }) }
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
const fields = (v: Record<string, unknown>, expected: string) => Object.keys(v).sort().join(',') === expected
const uuid = (v: unknown): v is string => typeof v === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(v)
const identity = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 256
  && !/[\u0000-\u001f\u007f-\u009f]/u.test(v) && Buffer.from(v).toString('utf8') === v
const text = (v: unknown): v is string => typeof v === 'string' && v.length <= EXECUTION_WORKLOAD_MAX_BODY_BYTES
  && Buffer.from(v).toString('utf8') === v
const inputText = (v: unknown): v is string => typeof v === 'string' && v.length <= EXECUTION_WORKLOAD_MAX_BODY_BYTES && isExecutionTerminalText(v)

export interface PersonalExternalSourceCheck {
  action: 'check' | 'claim'
  challenge_id: string
  request_sha256: string
}
export interface PersonalExternalSourceResult {
  verified: true
  challenge_id: string
}
export function parsePersonalExternalSourceCheck(v: unknown): PersonalExternalSourceCheck {
  if (!object(v) || !fields(v, 'action,challenge_id,request_sha256')
    || (v.action !== 'check' && v.action !== 'claim') || !uuid(v.challenge_id)
    || typeof v.request_sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(v.request_sha256)) return invalid()
  return { action: v.action, challenge_id: v.challenge_id, request_sha256: v.request_sha256 }
}
export function parsePersonalExternalSourceResult(check: PersonalExternalSourceCheck, v: unknown): PersonalExternalSourceResult {
  if (!object(v) || !fields(v, 'challenge_id,verified') || v.verified !== true || v.challenge_id !== check.challenge_id) return invalid()
  return { verified: true, challenge_id: check.challenge_id }
}

function bounded<T>(value: T): T {
  if (Buffer.byteLength(JSON.stringify(value)) > EXECUTION_WORKLOAD_MAX_BODY_BYTES) return invalid()
  return value
}
function launchSource(v: unknown): PersonalLaunchSource {
  if (!object(v)) return invalid()
  if (v.kind === 'spawn' && fields(v, 'kind')) return { kind: v.kind }
  if (!uuid(v.parent_incarnation_id)) return invalid()
  if (v.kind === 'resume' && fields(v, 'kind,parent_incarnation_id')) return { kind: v.kind, parent_incarnation_id: v.parent_incarnation_id }
  if (v.kind === 'fork' && fields(v, 'kind,parent_incarnation_id,query_id') && uuid(v.query_id)) {
    return { kind: v.kind, parent_incarnation_id: v.parent_incarnation_id, query_id: v.query_id }
  }
  return invalid()
}
function firstInput(v: unknown, source: PersonalLaunchSource): PersonalFirstInput {
  if (!object(v) || !inputText(v.text)) return invalid()
  if (source.kind === 'fork') {
    if (!fields(v, 'kind,query_id,text') || v.kind !== 'query' || v.query_id !== source.query_id) return invalid()
    return { kind: v.kind, query_id: source.query_id, text: v.text }
  }
  if (!fields(v, 'delivery_id,kind,text') || v.kind !== 'delivery' || !uuid(v.delivery_id)) return invalid()
  return { kind: v.kind, delivery_id: v.delivery_id, text: v.text }
}
export function parsePersonalExternalWorkerRequest(v: unknown): PersonalExternalWorkerRequest {
  if (!object(v)) return invalid()
  const { operation } = v
  if (operation === 'open') {
    const hasInitial = Object.hasOwn(v, 'initial')
    if (!fields(v, hasInitial ? 'impl,incarnation_id,initial,operation,source,worker_id' : 'impl,incarnation_id,operation,source,worker_id')
      || !identity(v.worker_id) || !uuid(v.incarnation_id) || (v.impl !== 'codex' && v.impl !== 'claude-code')) return invalid()
    const source = launchSource(v.source)
    return bounded({ operation, worker_id: v.worker_id, incarnation_id: v.incarnation_id, impl: v.impl, source,
      ...(hasInitial ? { initial: firstInput(v.initial, source) } : {}) })
  }
  if (!uuid(v.session_id)) return invalid()
  if (operation === 'input' && fields(v, 'delivery_id,operation,session_id,text') && uuid(v.delivery_id) && inputText(v.text)) {
    return bounded({ operation, session_id: v.session_id, delivery_id: v.delivery_id, text: v.text })
  }
  if ((operation === 'observe' || operation === 'interrupt' || operation === 'close') && fields(v, 'operation,session_id')) {
    return { operation, session_id: v.session_id }
  }
  return invalid()
}
function inputResult(v: unknown): PersonalInputResult {
  if (!object(v) || !fields(v, 'control_state,disposition')) return invalid()
  const { control_state, disposition } = v
  if ((control_state !== 'running' && control_state !== 'waiting_text' && control_state !== 'waiting_action' && control_state !== 'exited')
    || (disposition !== 'accepted' && disposition !== 'not_pasted' && disposition !== 'pending_in_ui')) return invalid()
  return { control_state, disposition }
}
function terminalView(v: unknown): WorkerTerminalView {
  if (!object(v)) return invalid()
  const { kind, captured_at } = v
  if (kind === 'unavailable' && fields(v, 'kind,unavailable_reason') && text(v.unavailable_reason)) {
    return { kind, unavailable_reason: v.unavailable_reason }
  }
  if (!text(v.text)) return invalid()
  if (kind === 'headless_text' && fields(v, 'kind,text')) return { kind, text: v.text }
  if ((kind === 'live_terminal' || kind === 'final_terminal' || kind === 'headless_text')
    && fields(v, 'captured_at,kind,text') && text(captured_at)) return { kind, text: v.text, captured_at }
  return invalid()
}
export function parsePersonalExternalWorkerResult(request: PersonalExternalWorkerRequest, v: unknown): PersonalExternalWorkerResult {
  if (!object(v)) return invalid()
  switch (request.operation) {
    case 'open':
      if (!fields(v, request.initial ? 'initial_input,session_id,session_ref' : 'session_id,session_ref')
        || !uuid(v.session_id) || !identity(v.session_ref)) return invalid()
      return bounded({ session_id: v.session_id, session_ref: v.session_ref,
        ...(request.initial ? { initial_input: inputResult(v.initial_input) } : {}) })
    case 'input':
      if (fields(v, 'input')) return { input: inputResult(v.input) }
      return invalid()
    case 'observe':
      if (!fields(v, 'state,terminal') || (v.state !== 'running' && v.state !== 'idle' && v.state !== 'exited')) return invalid()
      return bounded({ state: v.state, terminal: terminalView(v.terminal) })
    case 'interrupt':
      if (fields(v, 'acknowledged') && v.acknowledged === true) return { acknowledged: true }
      return invalid()
    case 'close':
      if (fields(v, 'stopped') && v.stopped === true) return { stopped: true }
      return invalid()
  }
}
