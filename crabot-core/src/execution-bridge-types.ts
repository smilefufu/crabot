import type { ExecutionControlErrorCode, ExecutionControlOutput } from './execution-control-types.js'

export interface ExecutionBridgeRequestBase {
  version: 1
  id: number
}
export interface ExecutionBridgeAuthRequest extends ExecutionBridgeRequestBase {
  method: 'authenticate'
  domain_id: string
  token: string
  mode: 'owner' | 'observe'
}
export interface ExecutionBridgeWriteRequest extends ExecutionBridgeRequestBase {
  method: 'write'
  data_base64: string
}
export interface ExecutionBridgeReadRequest extends ExecutionBridgeRequestBase {
  method: 'read'
  offset: number
  max_bytes: number
}
export type ExecutionBridgeRequest = ExecutionBridgeAuthRequest | ExecutionBridgeWriteRequest | ExecutionBridgeReadRequest
export type ExecutionBridgeResponse = { version: 1; id: number; ok: true; result: { authenticated: true } | { accepted: true } | ExecutionControlOutput } | { version: 1; id: number; ok: false; error: { code: ExecutionControlErrorCode } }
