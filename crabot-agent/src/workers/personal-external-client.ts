import { createHash } from 'node:crypto'
import { RpcCallError, RpcError, type RpcClient, RuntimeRpcError } from 'crabot-shared'
import type { PersonalWorkerPresences } from './harness/personal-worker-presence.js'
import type { LedgerWorker } from './harness/ledger-types.js'
import {
  parsePersonalExternalWorkerRequest,
  parsePersonalExternalWorkerResult,
  type PersonalExternalWorkerRequest,
  type PersonalExternalWorkerResult,
} from 'crabot-shared/dist/personal-external-worker.js'

type Open = Extract<PersonalExternalWorkerRequest, { operation: 'open' }>
type OpenIdentity = Pick<Open, 'worker_id' | 'incarnation_id' | 'impl'>
type SpawnCapacity = Omit<NonNullable<LedgerWorker['capacity_wait']>, 'request_sha256'>

class PersonalOpenAtCapacity extends RpcCallError {
  readonly #first?: SpawnCapacity & { worker_id: string }

  constructor(open: Open) {
    super('CAPACITY_WAIT', '原外部 Worker 尚未派发，本实例的三个名额已被占用。')
    if (open.source.kind === 'spawn' && open.initial?.kind !== 'query') {
      this.#first = { worker_id: open.worker_id, incarnation_id: open.incarnation_id, impl: open.impl,
        ...(open.initial ? { initial: { delivery_id: open.initial.delivery_id, sha256: createHash('sha256').update(open.initial.text, 'utf8').digest('hex') } } : {}) }
    }
  }

  firstOpen(expected: OpenIdentity): SpawnCapacity | undefined {
    const original = this.#first
    if (!original || original.worker_id !== expected.worker_id || original.incarnation_id !== expected.incarnation_id || original.impl !== expected.impl) return
    return { incarnation_id: original.incarnation_id, impl: original.impl, ...(original.initial ? { initial: { ...original.initial } } : {}) }
  }
}

export function personalSpawnCapacity(error: unknown, expected: OpenIdentity): SpawnCapacity | undefined {
  if (error instanceof PersonalOpenAtCapacity) return error.firstOpen(expected)
}

export function isPersonalExternalWorkerOpenAtCapacity(error: unknown): boolean {
  return error instanceof PersonalOpenAtCapacity
}

function uncertain(operation: PersonalExternalWorkerRequest['operation']): RuntimeRpcError {
  return operation === 'observe'
    ? new RuntimeRpcError('NOT_READY', '无法读取原外部 Worker 的当前状态。')
    : new RuntimeRpcError('OUTCOME_UNKNOWN', '本次操作的结果无法核实，请从原任务查看执行情况。')
}

// A normal adapter error cannot mint a waiting proof: only the owner's pre-launch capacity check can.
export function launchPersonalSpawn<T>(owner: PersonalWorkerPresences, request: Open, deadline: number,
  authorize: () => Promise<void>, start: () => Promise<T>): Promise<T> {
  return owner.run(request, authorize, start, {
    onFull: () => Date.now() < deadline ? new PersonalOpenAtCapacity(request) : uncertain('open'),
  })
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
        throw new PersonalOpenAtCapacity(original)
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
