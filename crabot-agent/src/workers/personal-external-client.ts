import { RpcCallError, RpcError, type RpcClient, RuntimeRpcError } from 'crabot-shared'
import {
  parsePersonalExternalWorkerRequest,
  parsePersonalExternalWorkerResult,
  type PersonalExternalWorkerRequest,
  type PersonalExternalWorkerResult,
} from 'crabot-shared/dist/personal-external-worker.js'

class PersonalOpenAtCapacity extends RpcCallError {}

export function isPersonalExternalWorkerOpenAtCapacity(error: unknown): boolean {
  return error instanceof PersonalOpenAtCapacity
}

function uncertain(operation: PersonalExternalWorkerRequest['operation']): RuntimeRpcError {
  return operation === 'observe'
    ? new RuntimeRpcError('NOT_READY', '无法读取原外部 Worker 的当前状态。')
    : new RuntimeRpcError('OUTCOME_UNKNOWN', '本次操作的结果无法核实，请从原任务查看执行情况。')
}

/** Use the current Agent's private connection once. Core owns the native session and every capacity decision. */
export async function callPersonalExternalWorker(
  client: Pick<RpcClient, 'callModuleManagerSensitive'>,
  bearer: string | undefined,
  request: PersonalExternalWorkerRequest,
  deadlineAt: number,
): Promise<PersonalExternalWorkerResult> {
  const original = parsePersonalExternalWorkerRequest(request)
  if (!bearer) throw new RpcError('FORBIDDEN', '原 Agent 运行凭据不可用。')
  const timeoutMs = deadlineAt - Date.now()
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2_147_483_647) {
    throw new RuntimeRpcError('NOT_READY', '原外部 Worker 请求的有效时间不可用。')
  }

  let reply: unknown
  try {
    reply = await client.callModuleManagerSensitive('agent_user_external_worker', original, 'crabot-agent', {
      authorizationBearer: bearer, timeoutMs,
    })
  } catch (error) {
    if (Date.now() >= deadlineAt) throw uncertain(original.operation)
    if (error instanceof RpcError && error.code === 'FORBIDDEN') throw error
    if (error instanceof RpcCallError) {
      // Only this fixed open can establish that the original native launch was never dispatched.
      if (original.operation === 'open' && error.code === 'CAPACITY_WAIT') {
        throw new PersonalOpenAtCapacity(error.code, '原外部 Worker 尚未派发，本实例的三个名额已被占用。')
      }
      if (['INVALID_PARAMS', 'FORBIDDEN', 'UNAUTHORIZED', 'NOT_READY', 'CAPACITY_WAIT', 'OUTCOME_UNKNOWN'].includes(error.code)) {
        throw error
      }
    }
    throw uncertain(original.operation)
  }
  if (Date.now() >= deadlineAt) throw uncertain(original.operation)
  try { return parsePersonalExternalWorkerResult(original, reply) }
  catch { throw uncertain(original.operation) }
}
