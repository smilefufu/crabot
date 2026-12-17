import { launchPersonalSpawn } from './personal-external-client.js'
import type { PersonalWorkerPresences } from './harness/personal-worker-presence.js'
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { RuntimeRpcError } from 'crabot-shared'
import type { PersonalExternalWorkerRequest, PersonalExternalWorkerResult } from 'crabot-shared/dist/personal-external-worker.js'
import type { RequestOperationFrame } from '../manager/conversation-request-authority.js'
import { requestSourceFor } from '../manager/conversation-request-store.js'
import type { ResolveRequestPermissionSourceParams, ResolveRequestPermissionSourceResult } from '../manager/request-permission-sources.js'
import type { IncarnationHandle, SpawnSpec } from './types.js'
import type { InputDeliveryStore } from './harness/input-delivery-store.js'
import type { LedgerWorker } from './harness/ledger-types.js'
import type { WorkerRequestGuard } from './harness/request-guard.js'
import type { PersonalExternalWorkerSources } from './personal-external-source.js'

export interface PersonalExternalWorkerTransport {
  connection(impl: 'codex' | 'claude-code', challengeId: string, deadline: number): Promise<void>
  permission(params: ResolveRequestPermissionSourceParams, challengeId: string, deadline: number): Promise<ResolveRequestPermissionSourceResult>
  call(request: PersonalExternalWorkerRequest, deadline: number): Promise<PersonalExternalWorkerResult>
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
  transport: PersonalExternalWorkerTransport | { owner: PersonalWorkerPresences; start(): Promise<IncarnationHandle> },
  sources: PersonalExternalWorkerSources, receipts: InputDeliveryStore, original: OriginalSpawn,
): Promise<{ sessionId?: string; handle: IncarnationHandle }> {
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
    let handle: IncarnationHandle, sessionId: string | undefined
    if ('owner' in transport) {
      const check = async () => {
        await verifyOriginal(original)
        if (Date.parse(now()) >= deadline) throw new RuntimeRpcError('NOT_READY', '原首次投递已过期。')
      }
      handle = await launchPersonalSpawn(transport.owner, request, deadline, check, async () => {
        await begin()
        return transport.start()
      })
      if (handle.worker_id !== worker_id || handle.incarnation_id !== incarnation_id || handle.impl !== impl || handle.seq !== 1) {
        throw new RuntimeRpcError('OUTCOME_UNKNOWN', '首次投递的原执行器无法核实。')
      }
    } else {
      const permission = { kind: frame.current.kind, source: requestSourceFor(frame.source) }
      const result = await sources.during(request, deadline, async (challenge, action) => {
        await verifyOriginal(original)
        const reply = await transport.permission(permission, challenge, deadline)
        if (!reply || !isDeepStrictEqual(reply.source, frame.current)) throw new RuntimeRpcError('FORBIDDEN', '原派工权限已变化。')
        await verifyOriginal(original)
        if (action === 'claim') {
          await transport.connection(impl, challenge, deadline)
          await verifyOriginal(original)
          await begin()
        }
      }, () => transport.call(request, deadline))
      if (!('session_id' in result)) throw new RuntimeRpcError('OUTCOME_UNKNOWN', '首次投递回执无法核实。')
      sessionId = result.session_id
      handle = { worker_id, incarnation_id, impl, seq: 1, session_ref: result.session_ref, initial_input: result.initial_input }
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
    return { sessionId, handle }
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
