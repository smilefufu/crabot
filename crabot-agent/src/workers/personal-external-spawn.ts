import { createHash, randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { RpcCallError, RuntimeRpcError } from 'crabot-shared'
import type { PersonalWorkerPresences } from './harness/personal-worker-presence.js'
import type { LedgerWorker } from './harness/ledger-types.js'
import type { RequestOperationFrame } from '../manager/conversation-request-authority.js'
import type { IncarnationHandle, SpawnSpec } from './types.js'
import type { InputDeliveryStore } from './harness/input-delivery-store.js'
import type { WorkerRequestGuard } from './harness/request-guard.js'

type OpenRequest = {
  operation: 'open'
  worker_id: string
  incarnation_id: string
  impl: 'codex' | 'claude-code'
  source: { kind: 'spawn' }
  initial?: { kind: 'delivery'; delivery_id: string; text: string }
}
type OpenIdentity = Pick<OpenRequest, 'worker_id' | 'incarnation_id' | 'impl'>
type SpawnCapacity = Omit<NonNullable<LedgerWorker['capacity_wait']>, 'request_sha256'>

export class PersonalOpenAtCapacity extends RpcCallError {
  readonly #first?: SpawnCapacity & { worker_id: string }

  constructor(open: OpenRequest) {
    super('CAPACITY_WAIT', '原外部 Worker 尚未派发，本实例的三个名额已被占用。')
    if (open.source.kind === 'spawn') {
      this.#first = {
        worker_id: open.worker_id,
        incarnation_id: open.incarnation_id,
        impl: open.impl,
        ...(open.initial
          ? { initial: { delivery_id: open.initial.delivery_id, sha256: createHash('sha256').update(open.initial.text, 'utf8').digest('hex') } }
          : {}),
      }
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

// A normal adapter error cannot mint a waiting proof: only the owner's pre-launch capacity check can.
function launchPersonalSpawn<T>(owner: PersonalWorkerPresences, request: OpenRequest, deadline: number,
  authorize: () => Promise<void>, start: () => Promise<T>): Promise<T> {
  return owner.run(request, authorize, start, {
    onFull: () => Date.now() < deadline
      ? new PersonalOpenAtCapacity(request)
      : new RuntimeRpcError('OUTCOME_UNKNOWN', '本次操作的结果无法核实，请从原任务查看执行情况。'),
  })
}

interface OriginalSpawn {
  spec: SpawnSpec
  impl: 'codex' | 'claude-code'
  frame: RequestOperationFrame
  worker: LedgerWorker
  guard: WorkerRequestGuard
  deadline: number
  originalDelivery?: string
  recheck(): Promise<void>
  now(): string
}

async function verifyOriginal({ spec, impl, frame, guard, worker, recheck }: OriginalSpawn): Promise<void> {
  await recheck()
  const bound = await guard.load(spec.worker_id)
  const incarnation = bound?.worker.incarnations.find(item => item.incarnation_id === spec.incarnation_id)
  if (!bound || bound.request.status !== 'open' || bound.request.request_id !== frame.request.request_id
    || !isDeepStrictEqual(bound.source, frame.source) || !isDeepStrictEqual(bound.worker.origin.request, worker.origin.request)
    || bound.worker.task.status !== 'queued' || bound.worker.manager_key !== worker.manager_key
    || !isDeepStrictEqual(bound.worker.report_to, worker.report_to) || bound.worker.workspace_id !== spec.workspace.workspace_id
    || !incarnation || incarnation.impl !== impl || incarnation.seq !== 1 || incarnation.workspace !== spec.workspace.root
    || incarnation.session_ref !== '') {
    throw new RuntimeRpcError('FORBIDDEN', '原任务、工作区或派发目标发生变化。')
  }
}

/** A source can be claimed once. Only create the initial delivery after capacity was secured. */
export async function openPersonalExternalSpawn(
  route: { owner: PersonalWorkerPresences; start(): Promise<IncarnationHandle> },
  receipts: InputDeliveryStore, original: OriginalSpawn,
): Promise<IncarnationHandle> {
  const { spec, impl, frame, deadline, now, originalDelivery } = original
  const { worker_id, incarnation_id } = spec
  const delivery_id = originalDelivery ?? randomUUID()
  if (!incarnation_id || await receipts.get(worker_id, delivery_id)) {
    throw new RuntimeRpcError('OUTCOME_UNKNOWN', '原首次投递已经尝试或无法核实。')
  }
  const request = { operation: 'open', source: { kind: 'spawn' }, impl, worker_id, incarnation_id,
    initial: { kind: 'delivery', delivery_id, text: spec.prompt } } as const
  let written = false
  const begin = async () => {
    const created = now()
    const receipt = await receipts.create({
      delivery_id, worker_id, manager_key: frame.request.manager_key, raw: false, text_preview: spec.prompt,
      created_at: created, updated_at: created, deadline_at: new Date(deadline).toISOString(),
      state: 'pending', phase: 'attempting', manager_notification: { status: 'not_required' },
    })
    written = true
    if (receipt.state !== 'pending' || !isDeepStrictEqual(receipt, await receipts.get(worker_id, delivery_id))) {
      throw new RuntimeRpcError('FORBIDDEN', '原首次投递收据已过期或无法读回。')
    }
    await verifyOriginal(original)
  }
  try {
    const check = async () => {
      await verifyOriginal(original)
      if (Date.parse(now()) >= deadline) throw new RuntimeRpcError('NOT_READY', '原首次投递已过期。')
    }
    const handle = await launchPersonalSpawn(route.owner, request, deadline, check, async () => {
      await begin()
      return route.start()
    })
    if (handle.worker_id !== worker_id || handle.incarnation_id !== incarnation_id || handle.impl !== impl || handle.seq !== 1) {
      throw new RuntimeRpcError('OUTCOME_UNKNOWN', '首次投递的原执行器无法核实。')
    }
    const input = handle.initial_input
    if (!input) throw new RuntimeRpcError('OUTCOME_UNKNOWN', '首次投递回执无法核实。')
    if (input.disposition === 'accepted') {
      const settled = await receipts.settleDelivered(worker_id, delivery_id, now())
      if (settled.receipt.state !== 'delivered') throw new RuntimeRpcError('OUTCOME_UNKNOWN', '原首次输入未能在有效期内确认。')
    } else if (input.disposition === 'pending_in_ui') {
      await receipts.updatePendingPhase(worker_id, delivery_id, 'pending_in_ui', now())
    } else {
      await receipts.settleFailed(worker_id, delivery_id, { reason_code: 'delivery_attempt_failed',
        reason: '工具确认这次首次输入未贴入。', certainty: 'not_delivered' }, now())
    }
    return handle
  } catch (error) {
    if (!written) throw error
    const reason = '本次首次投递未取得可核实的结果。'
    try {
      await receipts.settleFailed(worker_id, delivery_id, { reason_code: 'delivery_attempt_failed', reason, certainty: 'unknown' }, now())
    } catch {
      // A partially published or unreadable receipt also leaves the original attempt unresolved.
    }
    throw new RuntimeRpcError('OUTCOME_UNKNOWN', reason)
  }
}
