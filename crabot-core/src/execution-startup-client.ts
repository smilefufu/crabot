import type { WorkerProcessIdentity } from 'crabot-shared'
import { connectExecutionChannel } from './execution-control-client.js'
import { controlUuid, ExecutionControlError } from './execution-control-protocol.js'
import { executionStartupMutation, parseExecutionStartupRequest } from './execution-startup-protocol.js'
import type { ExecutionStartupRequest, ExecutionStartupResult } from './execution-startup-types.js'

export async function connectExecutionStartup(directory: string,
  inspectPeer: (fd: number) => Pick<WorkerProcessIdentity, 'owner' | 'pid' | 'started'> | null,
  limits: { inFlight: number; frameBytes: number; pendingBytes: number; requestMs: number }) {
  const channel = await connectExecutionChannel<ExecutionStartupRequest, ExecutionStartupResult>(directory, inspectPeer, limits,
    parseExecutionStartupRequest, r => executionStartupMutation(r.method))
  return { close: channel.close, call: async (command: Parameters<typeof channel.call>[0]): Promise<ExecutionStartupResult> => {
    const result = await channel.call(command)
    try {
      if (!result || Array.isArray(result) || !/^[a-f0-9]{64}$/.test(result.instance_id)) throw new Error('result')
      if (command.method === 'check_controller') {
        if (Object.keys(result).sort().join(',') !== 'instance_id,startup_id,verified' || !('verified' in result) || result.verified !== true
          || !controlUuid(result.startup_id)) throw new Error('proof')
      } else if (command.method === 'prepare_instance') {
        if (Object.keys(result).sort().join(',') !== 'instance_id,prepared,uid' || !('prepared' in result)
          || result.prepared !== true || result.uid !== command.uid) throw new Error('prepared')
      } else if (command.method === 'recover_instance') {
        if (Object.keys(result).sort().join(',') !== 'instance_id,prepared,settled,uid' || !('settled' in result)
          || result.settled !== true || typeof result.prepared !== 'boolean' || result.uid !== command.uid) throw new Error('recovered')
      } else {
        if (Object.keys(result).sort().join(',') !== 'controller,instance_id,phase,startup_id,uid,work_settled' || !('phase' in result) || result.uid !== command.uid
          || !['idle','starting','running','stopping'].includes(result.phase) || typeof result.work_settled !== 'boolean'
          || (result.phase === 'idle' ? result.startup_id !== null : !controlUuid(result.startup_id))
          || command.method === 'start_core' && result.phase !== 'running'
          || command.method === 'stop_core' && (result.phase !== 'idle' || !result.work_settled)) throw new Error('state')
        const peer = result.controller
        if (peer !== null && (!peer || Object.keys(peer).sort().join(',') !== 'executable,owner,parent,pid,started'
          || !Number.isSafeInteger(peer.pid) || peer.pid < 1 || peer.parent !== 1 || peer.owner !== String(command.uid)
          || typeof peer.executable !== 'string' || !peer.executable.startsWith('/') || typeof peer.started !== 'string' || !peer.started)
          || result.phase === 'idle' && peer !== null || ['running','stopping'].includes(result.phase) && peer === null) throw new Error('controller')
      }
      return result
    } catch {
      channel.close()
      throw new ExecutionControlError(executionStartupMutation(command.method) ? 'OUTCOME_UNKNOWN' : 'SERVICE_UNAVAILABLE')
    }
  } }
}
