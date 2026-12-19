/** Canonical wire fields: protocol-execution-control §6.4. Sensitive direct Agent IPC only. */
export type AgentMcpRequest =
  | { operation: 'open'; preparation_id: string; server_name: string; command: string; args: string[]; env: Record<string, string>; require_idle?: true }
  | { operation: 'cancel'; preparation_id: string }
  | { operation: 'verify' | 'close'; handle_id: string }
  | { operation: 'write'; handle_id: string; input_sequence: number; data_base64: string }
  | { operation: 'read'; handle_id: string; offset: number; max_bytes: number }
export interface AgentMcpOutputChunk { stream: 'stdout' | 'stderr'; data_base64: string }
export type AgentMcpResult =
  | { opened: true; handle_id: string; call_concurrency: 1 | 2 }
  | { cancelled: true }
  | { verified: true }
  | { closed: true }
  | { accepted: true; input_sequence: number }
  | { chunks: AgentMcpOutputChunk[]; next_offset: number; eof: boolean }

const uuid = (s: unknown): s is string => typeof s === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(s)
const invalid = (): never => { throw Object.assign(new Error('Invalid managed MCP frame'), { code: 'INVALID_PARAMS' }) }
const text = (s: unknown): s is string => typeof s === 'string' && !s.includes('\0') && Buffer.byteLength(s) <= 32764
const integer = (n: unknown, minimum = 0): n is number => Number.isSafeInteger(n) && Number(n) >= minimum
const fields = (v: unknown, expected: string): void => {
  if (!v || typeof v !== 'object' || Array.isArray(v) || Object.keys(v).sort().join(',') !== expected) invalid()
}

export function decodeAgentMcpBytes(value: unknown, maximum = 32768): Buffer {
  if (typeof value !== 'string' || value.length > Math.ceil(maximum / 3) * 4 || value.length % 4 || /[^A-Za-z0-9+/=]/.test(value)) return invalid()
  const bytes = Buffer.from(value, 'base64')
  if (bytes.length > maximum || bytes.toString('base64') !== value) return invalid()
  return bytes
}

export function parseAgentMcpRequest(value: unknown): AgentMcpRequest {
  const v = value as AgentMcpRequest
  if (!v || typeof v !== 'object' || Array.isArray(v)) return invalid()
  if (v.operation === 'open') {
    const strict = Object.hasOwn(v, 'require_idle')
    fields(v, strict ? 'args,command,env,operation,preparation_id,require_idle,server_name' : 'args,command,env,operation,preparation_id,server_name')
    if (strict && v.require_idle !== true) return invalid()
    if (!uuid(v.preparation_id) || typeof v.server_name !== 'string' || !v.server_name.length || v.server_name.length > 128
      || v.server_name.trim() !== v.server_name || /[\u0000-\u001f\u007f]/u.test(v.server_name)
      || !text(v.command) || !v.command || !Array.isArray(v.args) || v.args.length > 255 || !v.args.every(text)
      || !v.env || typeof v.env !== 'object' || Array.isArray(v.env)) return invalid()
    const entries = Object.entries(v.env)
    if (entries.length > 256 || !entries.every(([k, s]) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(k) && text(s))
      || Buffer.byteLength(JSON.stringify(v)) > 32764) return invalid()
  } else if (v.operation === 'cancel') {
    fields(v, 'operation,preparation_id');if (!uuid(v.preparation_id)) return invalid()
  } else {
    if (!('handle_id' in v) || !uuid(v.handle_id)) return invalid()
    if (v.operation === 'verify' || v.operation === 'close') fields(v, 'handle_id,operation')
    else if (v.operation === 'write') {
      fields(v, 'data_base64,handle_id,input_sequence,operation')
      if (!integer(v.input_sequence, 1) || !decodeAgentMcpBytes(v.data_base64).length) return invalid()
    } else if (v.operation === 'read') {
      fields(v, 'handle_id,max_bytes,offset,operation')
      if (!integer(v.offset) || !integer(v.max_bytes, 1) || v.max_bytes > 32768) return invalid()
    } else return invalid()
  }
  return structuredClone(v)
}

export function parseAgentMcpResult(request: AgentMcpRequest, value: unknown): AgentMcpResult {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return invalid()
  const v = value as AgentMcpResult
  if (request.operation === 'open') {
    fields(v, 'call_concurrency,handle_id,opened')
    if (!('opened' in v) || v.opened !== true || !uuid(v.handle_id) || v.call_concurrency !== 1 && v.call_concurrency !== 2) return invalid()
  } else if (request.operation === 'read') {
    fields(v, 'chunks,eof,next_offset')
    if (!('chunks' in v) || !Array.isArray(v.chunks) || v.chunks.length > 2 || typeof v.eof !== 'boolean' || !integer(v.next_offset)) return invalid()
    let size = 0
    for (const c of v.chunks) {
      fields(c, 'data_base64,stream')
      if (c.stream !== 'stdout' && c.stream !== 'stderr') return invalid()
      size += decodeAgentMcpBytes(c.data_base64, request.max_bytes).length
    }
    if (size > request.max_bytes || request.offset + size !== v.next_offset || !Number.isSafeInteger(v.next_offset)) return invalid()
  } else if (request.operation === 'write') {
    fields(v, 'accepted,input_sequence')
    if (!('accepted' in v) || v.accepted !== true || v.input_sequence !== request.input_sequence) return invalid()
  } else {
    const key = request.operation === 'cancel' ? 'cancelled' : request.operation === 'verify' ? 'verified' : 'closed'
    fields(v, key);if ((v as unknown as Record<string, unknown>)[key] !== true) return invalid()
  }
  return structuredClone(v)
}
