import { isDeepStrictEqual } from 'node:util'
import { isExecutionControlStatus } from './execution-control-status.js'
import type { MacUserGuestChannels } from './macos-user-guest-channels.js'
import { createExecutionRpcSession, validateExecutionRpcLimits, type ExecutionRpcLimits } from './execution-rpc-session.js'
import { ExecutionControlError, parseExecutionControlRequest } from './execution-control-protocol.js'
import type { ExecutionControlRequest, ExecutionControlResult } from './execution-control-types.js'
import type { ExecutionResourceOwner } from './execution-resource-types.js'

/** A new control channel always proves the current Guest Root's actual account before it can be used. */
export function macGuestWorkClient(channels: MacUserGuestChannels, vmId: string, current: () => boolean) {
  let original: ExecutionResourceOwner | undefined
  return async (limits: ExecutionRpcLimits) => {
    const channelLimits = { ...limits }
    validateExecutionRpcLimits(channelLimits)
    const transport = await channels.open()
    const client = createExecutionRpcSession<ExecutionControlRequest,ExecutionControlResult>(transport, vmId, current, channelLimits,
      parseExecutionControlRequest, request => ['create_domain','stop_domain','retire_domain','write_input'].includes(request.method))
    try {
      const status = await client.call({method:'get_status'})
      if (!isExecutionControlStatus(status) || current() !== true || original && !isDeepStrictEqual(original,status.owner)) {
        channels.close(); throw new ExecutionControlError('STALE_INSTANCE')
      }
      original ??= Object.freeze({...status.owner})
      return {client, status}
    } catch (error) { client.close();throw error }
  }
}
