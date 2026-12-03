/** The current Admin to Core transport in protocol-execution-control §6.4.1. */
import { decodeAgentMcpBytes } from './agent-mcp.js'
import { RuntimeRpcError } from './runtime-rpc.js'

export type ManagedDesktopState = 'idle' | 'pending' | 'preparing' | 'ready' | 'stopping'
export type ManagedDesktopRequest =
  | { operation: 'status' | 'prepare' | 'stop' | 'open_view'; session_id: string }
  | { operation: 'read_view' | 'close_view'; session_id: string; viewer_id: string }
  | { operation: 'write_view'; session_id: string; viewer_id: string; data_base64: string }
export type ManagedDesktopResult =
  | { state: ManagedDesktopState }
  | { viewer_id: string; credential: string }
  | { data_base64: string; eof: boolean }
  | { accepted: true }

export const managedDesktopByteLimit = 16380
const states: readonly ManagedDesktopState[] = ['idle', 'pending', 'preparing', 'ready', 'stopping']
const invalid = (): never => { throw new RuntimeRpcError('INVALID_PARAMS', 'Invalid managed desktop request or result') }
const uuid = (value: unknown) => typeof value === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(value)
const fields = (value: object, keys: string) => Object.keys(value).sort().join(',') === keys
const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value)

export function decodeManagedDesktopBytes(value: unknown): Buffer {
  try { return decodeAgentMcpBytes(value, managedDesktopByteLimit) }
  catch { return invalid() }
}

export function parseManagedDesktopRequest(value: unknown): ManagedDesktopRequest {
  if (!object(value) || typeof value.session_id !== 'string' || !/^[0-9a-f]{64}$/.test(value.session_id)) return invalid()
  switch (value.operation) {
    case 'status':
    case 'prepare':
    case 'stop':
    case 'open_view':
      if (!fields(value, 'operation,session_id')) return invalid()
      break
    case 'read_view':
    case 'close_view':
      if (!fields(value, 'operation,session_id,viewer_id') || !uuid(value.viewer_id)) return invalid()
      break
    case 'write_view':
      if (!fields(value, 'data_base64,operation,session_id,viewer_id')
        || !uuid(value.viewer_id) || !decodeManagedDesktopBytes(value.data_base64).length) return invalid()
      break
    default: return invalid()
  }
  return structuredClone(value) as ManagedDesktopRequest
}

export function parseManagedDesktopResult(request: ManagedDesktopRequest, value: unknown): ManagedDesktopResult {
  if (!object(value)) return invalid()
  switch (request.operation) {
    case 'status':
    case 'prepare':
    case 'stop':
      if (!fields(value, 'state') || !states.includes(value.state as ManagedDesktopState)) return invalid()
      break
    case 'open_view':
      if (!fields(value, 'credential,viewer_id') || !uuid(value.viewer_id)
        || typeof value.credential !== 'string' || !/^[A-Za-z0-9]{8}$/.test(value.credential)) return invalid()
      break
    case 'read_view':
      if (!fields(value, 'data_base64,eof') || typeof value.eof !== 'boolean') return invalid()
      decodeManagedDesktopBytes(value.data_base64)
      break
    case 'close_view':
    case 'write_view':
      if (!fields(value, 'accepted') || value.accepted !== true) return invalid()
  }
  return structuredClone(value) as ManagedDesktopResult
}
