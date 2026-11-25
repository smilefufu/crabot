import type { ExecutionControlErrorCode, ExecutionControlRequest, ExecutionControlOutput } from './execution-control-types.js'

export class ExecutionControlError extends Error {
  constructor(readonly code: ExecutionControlErrorCode) { super(code) }
}
export const controlErrorCode = (value: unknown): value is ExecutionControlErrorCode => typeof value === 'string'
  && ['INVALID_REQUEST','UNAUTHORIZED','STALE_INSTANCE','NOT_READY','CAPACITY_WAIT','OUTCOME_UNKNOWN','SERVICE_UNAVAILABLE'].includes(value)

export const controlUuid = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(value)
export const controlId = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(value)
export const controlInteger = (value: unknown, minimum = 0): value is number => Number.isSafeInteger(value) && (value as number) >= minimum
const invalid = (): never => { throw new ExecutionControlError('INVALID_REQUEST') }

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
    case 'get_status': fields = []; break
    case 'create_domain':
      fields = ['execution_id','profile_id','workspace_id']
      if (!controlId(input.execution_id) || !controlId(input.profile_id)
        || input.workspace_id !== 'default' && !controlUuid(input.workspace_id)) return invalid()
      break
    case 'get_domain': case 'stop_domain':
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
