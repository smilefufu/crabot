import { isDeepStrictEqual } from 'node:util'
import type { PersonalInputResult } from 'crabot-shared/dist/personal-external-worker.js'
import type { ConversationRequestAuthority } from '../manager/conversation-request-authority.js'
import { requestSourceFor } from '../manager/conversation-request-store.js'
import type { RequestPermissionSource } from '../manager/request-permission-sources.js'
import type { InputDeliveryStore, WorkerInputDeliveryReceipt } from './harness/input-delivery-store.js'
import { workerRequestSource, type WorkerRequestGuard } from './harness/request-guard.js'
import type { LedgerWorker } from './harness/ledger-types.js'
import { executionAdmission } from './execution-policy.js'
import type { WorkerImplId } from './types.js'
import type { PersonalExternalWorkerSources } from './personal-external-source.js'
import type { PersonalExternalWorkerTransport } from './personal-external-spawn.js'

interface OriginalInput {
  readonly sessionId: string
  readonly impl: WorkerImplId
  readonly permissionKind: RequestPermissionSource['kind']
  readonly caller: ConversationRequestAuthority
  readonly receipt: WorkerInputDeliveryReceipt
  readonly text: string
  readonly guard: WorkerRequestGuard
  authorize(): Promise<void>
  currentSession(worker: LedgerWorker): boolean
}

export class PersonalExternalInputFailure extends Error {
  constructor(readonly certainty: 'not_delivered' | 'unknown') {
    super(certainty === 'not_delivered' ? '无法核实本次普通输入的原请求、原会话或当前权限。' : '这次输入是否已经接受尚未核实，请查看原会话。')
  }
}

export async function sendPersonalExternalInput(
  transport: PersonalExternalWorkerTransport, sources: PersonalExternalWorkerSources, store: InputDeliveryStore,
  original: OriginalInput, entered: () => void,
): Promise<PersonalInputResult> {
  const { receipt, caller, permissionKind } = original
  const deadline = Date.parse(receipt.deadline_at)
  const request = { operation: 'input', session_id: original.sessionId, delivery_id: receipt.delivery_id, text: original.text } as const
  const verifyOriginal = () => caller.run(
    async source => source.kind === permissionKind && executionAdmission(original.impl, workerRequestSource(source).resolved).status === 'allowed'
      ? { allowed: true } : { allowed: false, reason: '原会话权限来源不支持本次输入。' },
    async frame => {
      await original.authorize()
      const persisted = await store.get(receipt.worker_id, receipt.delivery_id)
      const bound = await original.guard.load(receipt.worker_id)
      if (!bound || !original.currentSession(bound.worker) || bound.worker.task.status === 'closed' || bound.request.status !== 'open'
        || bound.request.request_id !== frame.request.request_id || !isDeepStrictEqual(bound.source, frame.source)
        || bound.worker.manager_key !== receipt.manager_key || frame.request.manager_key !== receipt.manager_key
        || persisted?.state !== 'pending' || persisted.phase !== 'attempting' || persisted.raw
        || persisted.worker_id !== receipt.worker_id || persisted.manager_key !== receipt.manager_key
        || persisted.deadline_at !== receipt.deadline_at || Date.now() >= deadline) throw new PersonalExternalInputFailure('not_delivered')
      return frame
    })
  try { await verifyOriginal() } catch { throw new PersonalExternalInputFailure('not_delivered') }
  let rejectedClaim = false
  try {
    const result = await sources.during(request, deadline, async (challenge, action) => {
      try {
        const frame = await verifyOriginal()
        const reply = await transport.permission({ kind: permissionKind, source: requestSourceFor(frame.source) }, challenge, deadline)
        if (!reply || !isDeepStrictEqual(reply.source, frame.current) || !isDeepStrictEqual(reply.source, (await verifyOriginal()).current)) {
          throw new PersonalExternalInputFailure('not_delivered')
        }
        if (action === 'claim') entered()
      } catch (error) {
        if (action === 'claim') rejectedClaim = true
        throw error
      }
    }, () => transport.call(request, deadline))
    if (!('input' in result)) throw new PersonalExternalInputFailure('unknown')
    return result.input
  } catch {
    throw new PersonalExternalInputFailure(rejectedClaim ? 'not_delivered' : 'unknown')
  }
}
