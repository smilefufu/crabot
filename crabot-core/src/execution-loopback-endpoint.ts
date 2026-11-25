import { ExecutionControlError } from './execution-control-protocol.js'

export interface ExecutionLoopbackEndpoint {address:string;headers:Record<string,string>}

/** Parses an already authorized data endpoint; it never establishes domain ownership. */
export function parseExecutionLoopbackEndpoint(value:ExecutionLoopbackEndpoint):{port:number;headers:Record<string,string>} {
  try {
    if(typeof value.address!=='string'||value.address.length>256||!value.headers||typeof value.headers!=='object'||Array.isArray(value.headers)||Object.keys(value.headers).length>1)throw new Error('endpoint')
    const parsed=new URL(value.address)
    if(parsed.protocol!=='http:'||parsed.hostname!=='127.0.0.1'||!parsed.port||parsed.pathname!=='/'||parsed.search||parsed.hash||parsed.username||parsed.password)throw new Error('endpoint')
    const headers:Record<string,string>={}
    for(const [key,text] of Object.entries(value.headers)) {
      if(key.toLowerCase()!=='x-execd-access-token'||typeof text!=='string'||text.length>1024||/[\r\n\0]/.test(text))throw new Error('endpoint')
      headers[key]=text
    }
    return {port:Number(parsed.port),headers}
  }catch{throw new ExecutionControlError('SERVICE_UNAVAILABLE')}
}
