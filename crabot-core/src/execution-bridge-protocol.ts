import type { ExecutionBridgeRequest } from './execution-bridge-types.js'
import { controlBase64, controlInteger, controlUuid, ExecutionControlError } from './execution-control-protocol.js'

export function parseExecutionBridgeRequest(value:unknown):ExecutionBridgeRequest {
  if(!value||typeof value!=='object'||Array.isArray(value))throw new ExecutionControlError('INVALID_REQUEST')
  const input=value as Record<string,unknown>
  const invalid=():never=>{throw new ExecutionControlError('INVALID_REQUEST')}
  if(input.version!==1||!controlInteger(input.id,1))return invalid()
  let fields:string[]
  switch(input.method) {
    case 'authenticate':
      fields=['domain_id','token','mode']
      if(!controlUuid(input.domain_id)||typeof input.token!=='string'||!/^[a-f0-9]{64}$/.test(input.token)||!['owner','observe'].includes(input.mode as string))return invalid()
      break
    case 'write':fields=['data_base64'];controlBase64(input.data_base64);break
    case 'read':
      fields=['offset','max_bytes']
      if(!controlInteger(input.offset)||!controlInteger(input.max_bytes,1)||input.max_bytes>32768)return invalid()
      break
    default:return invalid()
  }
  const keys=['version','id','method',...fields]
  if(Object.keys(input).length!==keys.length||Object.keys(input).some(key=>!keys.includes(key)))return invalid()
  return input as unknown as ExecutionBridgeRequest
}
