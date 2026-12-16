import { isDeepStrictEqual } from 'node:util'
import { RuntimeRpcError, type ConversationRequestSource } from 'crabot-shared'
import type { PersonalExternalWorkerRequest } from 'crabot-shared/dist/personal-external-worker.js'
import { OriginalWorkerRequestSources } from './user-external-worker-private-check.js'
import type { PersonalExternalWorkerOrigin } from './user-external-worker-owner.js'

type Open = Extract<PersonalExternalWorkerRequest, { operation: 'open' }>
type Subjects = ConstructorParameters<typeof OriginalWorkerRequestSources>[2]
type Task = {
  source: ConversationRequestSource; scope: 'group' | 'request'; permissionSources: Subjects
  binding: string
  workspace: { root: string; workspace_id: string; runtime_root: string }
  phase: 'opening' | 'active'; sessionRef: string; firstDeadlineAt: number
  delivery?: { deadlineAt: number; createdAt: string; pending: boolean; matchesPreview(text: string): boolean }
  permits(kind: 'group' | 'friend', current: unknown): boolean
}
export interface InstalledWorkerTaskReader {
  task(workerId: string, incarnationId: string, impl: Open['impl'], signal: AbortSignal, deliveryId?: string): Promise<Task>
}
/** Binding a qualified carrier is read-only. Only its existing launch/claim methods may act on the original installation. */
export type InstalledWorkerCarrier = (request: Open, workspace: Task['workspace'], signal: AbortSignal) => Promise<Omit<PersonalExternalWorkerOrigin, 'permissionRead'>>

const denied = () => new RuntimeRpcError('FORBIDDEN', '本次外部 Worker 的原任务、投递或当前授权无法核实。')

export function installedWorkerOpen(reader: InstalledWorkerTaskReader, carrier: InstalledWorkerCarrier) {
  return async (request: Open, signal: AbortSignal): Promise<PersonalExternalWorkerOrigin> => {
    if (request.source.kind !== 'spawn' || request.initial?.kind !== 'delivery') throw denied()
    const firstInput = request.initial, firstId = firstInput.delivery_id
    const read = (signal: AbortSignal, deliveryId?: string) => reader.task(request.worker_id, request.incarnation_id, request.impl, signal, deliveryId)
    const first = await read(signal, firstId)
    if (signal.aborted || first.phase !== 'opening' || first.delivery || !(first.firstDeadlineAt > Date.now())) throw denied()
    const host = await carrier(request, structuredClone(first.workspace), signal)
    let latest = first, nativeRef: string | undefined
    let checkedInput: { id: string; deadlineAt: number; createdAt: string } | undefined
    const permissions = new OriginalWorkerRequestSources(first.source, first.scope, first.permissionSources, (kind, current) => latest.permits(kind, current))
    async function reload(signal: AbortSignal, deliveryId?: string) {
      await host.verify(signal)
      const current = await read(signal, deliveryId)
      if (signal.aborted || current.binding !== first.binding) throw denied()
      if (current.phase === 'active' && current.sessionRef !== nativeRef) throw denied()
      if (current.phase === 'opening' && latest.phase === 'active') throw denied()
      latest = current
      return current
    }
    function currentDelivery(task: Task, text: string) {
      // A conflicting preview invalidates the physical receipt. Only the original Agent challenge verifies the full text.
      if (!task.delivery?.pending || !(task.delivery.deadlineAt > Date.now()) || !task.delivery.matchesPreview(text)) throw denied()
      return task.delivery
    }
    return {
      verify: async signal => { await reload(signal) },
      permissionRead: async (operation, signal) => {
        if (operation.operation === 'open' && isDeepStrictEqual(operation, request)) {
          const current = await reload(signal, firstId)
          if (current.phase !== 'opening' || current.delivery) throw denied()
          return { sources: permissions, deadlineAt: first.firstDeadlineAt }
        }
        if (operation.operation !== 'input' || operation.delivery_id === firstId) throw denied()
        const current = await reload(signal, operation.delivery_id)
        if (current.phase !== 'active') throw denied()
        const { deadlineAt, createdAt } = currentDelivery(current, operation.text)
        checkedInput = { id: operation.delivery_id, deadlineAt, createdAt }
        return { sources: permissions, deadlineAt }
      },
      claimOpen: async signal => {
        const current = await reload(signal, firstId)
        if (current.phase !== 'opening' || currentDelivery(current, firstInput.text).deadlineAt !== first.firstDeadlineAt) throw denied()
        await host.claimOpen(signal)
      },
      claimInput: async (id, text, signal) => {
        const current = await reload(signal, id)
        const receipt = currentDelivery(current, text)
        if (!checkedInput || checkedInput.id !== id || current.phase !== 'active' || receipt.deadlineAt !== checkedInput.deadlineAt
          || receipt.createdAt !== checkedInput.createdAt) throw denied()
        checkedInput = undefined
        await host.claimInput(id, text, signal)
      },
      launch: async (presence, verify, signal) => {
        const session = await host.launch(presence, verify, signal)
        nativeRef = session.session_ref
        return session
      },
    }
  }
}
