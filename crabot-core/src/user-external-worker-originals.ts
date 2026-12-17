import { isDeepStrictEqual } from 'node:util'
import { RuntimeRpcError, type ConversationRequestSource } from 'crabot-shared'
import type { PersonalExternalWorkerRequest } from 'crabot-shared/dist/personal-external-worker.js'
import { OriginalWorkerRequestSources, type VerifiedWorkerConnection, type WorkerProvider } from './user-external-worker-private-check.js'
import type { PersonalExternalWorkerNativeSession, PersonalExternalWorkerOrigin } from './user-external-worker-owner.js'
import type { UserExternalWorkerPresence } from './user-external-worker-presence.js'

type Open = Extract<PersonalExternalWorkerRequest, { operation: 'open' }>
type Subjects = ConstructorParameters<typeof OriginalWorkerRequestSources>[2]
type Task = {
  source: ConversationRequestSource; scope: 'group' | 'request'; permissionSources: Subjects
  binding: string
  workspace: { root: string; workspace_id: string; runtime_root: string }
  phase: 'opening' | 'active'; sessionRef: string; firstDeadlineAt: number
  delivery?: { deadlineAt: number; createdAt: string; pending: boolean; matchesPreview(text: string): boolean }
  parent?: { incarnation_id: string; session_ref: string; seq: number }
  initialReceipt?: { pending: boolean }
  permits(kind: 'group' | 'friend', current: unknown): boolean
}
type Policy = WorkerProvider | { mode: 'native_account' | 'existing_host'; revision: number }
type Injection = { env: Record<string, string>; runtimeFiles?: Record<string, string> }
export interface InstalledWorkerTaskReader {
  connectionPolicy(impl: Open['impl'], signal: AbortSignal): Promise<Policy>
  injection(impl: Open['impl'], mode: Policy['mode'], connection?: VerifiedWorkerConnection['connection']): Injection
  task(workerId: string, incarnationId: string, impl: Open['impl'], signal: AbortSignal, deliveryId?: string, derived?: Open): Promise<Task>
}
/** Binding a qualified carrier is read-only. Only its existing launch/claim methods may act on the original installation. */
type BoundCarrier = Promise<Omit<PersonalExternalWorkerOrigin, 'permissionRead' | 'launch'> & {
  /** The fixed host must certify this account scope and the vendor-only credential boundary. */
  verifyConnection(mode: Policy['mode'], signal: AbortSignal): Promise<void>
  launch(presence: Readonly<UserExternalWorkerPresence>, verify: () => Promise<void>, signal: AbortSignal,
    injection: Injection): Promise<PersonalExternalWorkerNativeSession>
}>
export type InstalledWorkerCarrier = ((request: Open, workspace: Task['workspace'], signal: AbortSignal) => BoundCarrier) & {
  /** This qualified native path must verify the original parent's native session and tree before acting. */
  bindContinuation?(request: Open, workspace: Task['workspace'], parent: NonNullable<Task['parent']>, signal: AbortSignal): BoundCarrier
}

const denied = () => new RuntimeRpcError('FORBIDDEN', '本次外部 Worker 的原任务、投递或当前授权无法核实。')

export function installedWorkerOpen(reader: InstalledWorkerTaskReader, carrier: InstalledWorkerCarrier) {
  return async (request: Open, signal: AbortSignal): Promise<PersonalExternalWorkerOrigin> => {
    const derived = request.source.kind !== 'spawn'
    const initial = request.initial
    if (!initial || (request.source.kind === 'fork' ? initial.kind !== 'query' || initial.query_id !== request.source.query_id
      : initial.kind !== 'delivery')) throw denied()
    const firstId = initial.kind === 'delivery' ? initial.delivery_id : initial.query_id
    const read = (signal: AbortSignal, deliveryId?: string) => reader.task(
      request.worker_id, request.incarnation_id, request.impl, signal, deliveryId, derived ? request : undefined)
    const first = await read(signal, derived ? undefined : firstId)
    function firstReady(current: Task) {
      return current.phase === 'opening' && (derived ? current.initialReceipt?.pending === true : current.delivery === undefined)
        && current.firstDeadlineAt > Date.now()
    }
    if (signal.aborted || !firstReady(first)) throw denied()
    const policy = await reader.connectionPolicy(request.impl, signal)
    const workspace = structuredClone(first.workspace)
    let host: Awaited<BoundCarrier>
    if (derived) {
      if (!first.parent || !carrier.bindContinuation) throw denied()
      host = await carrier.bindContinuation(request, workspace, structuredClone(first.parent), signal)
    } else host = await carrier(request, workspace, signal)
    let latest = first, nativeRef: string | undefined
    let checkedInput: { id: string; deadlineAt: number; createdAt: string } | undefined
    const permissions = new OriginalWorkerRequestSources(first.source, first.scope, first.permissionSources, (kind, current) => latest.permits(kind, current))
    async function reload(signal: AbortSignal, deliveryId?: string) {
      await host.verify(signal)
      if (nativeRef === undefined) {
        if (!isDeepStrictEqual(policy, await reader.connectionPolicy(request.impl, signal))) throw denied()
        await host.verifyConnection(policy.mode, signal)
      }
      const current = await read(signal, deliveryId)
      if (signal.aborted || current.binding !== first.binding || current.firstDeadlineAt !== first.firstDeadlineAt) throw denied()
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
      verify: async signal => {
        const current = await reload(signal)
        if (derived && current.phase === 'opening' && !firstReady(current)) throw denied()
        if (derived && nativeRef !== undefined) {
          const keptParentSession = nativeRef === first.parent!.session_ref
          if (keptParentSession !== (request.source.kind === 'resume')) throw denied()
        }
      },
      permissionRead: async (operation, signal) => {
        if (operation.operation === 'open' && isDeepStrictEqual(operation, request)) {
          const current = await reload(signal, derived ? undefined : firstId)
          if (!firstReady(current)) throw denied()
          return { sources: permissions, deadlineAt: first.firstDeadlineAt,
            ...(policy.mode === 'admin_provider' ? { provider: policy } : {}) }
        }
        if (request.source.kind === 'fork' || operation.operation !== 'input' || operation.delivery_id === firstId) throw denied()
        const current = await reload(signal, operation.delivery_id)
        if (current.phase !== 'active') throw denied()
        const { deadlineAt, createdAt } = currentDelivery(current, operation.text)
        checkedInput = { id: operation.delivery_id, deadlineAt, createdAt }
        return { sources: permissions, deadlineAt }
      },
      claimOpen: async signal => {
        const current = await reload(signal, derived ? undefined : firstId)
        if (derived ? !firstReady(current) : current.phase !== 'opening' || currentDelivery(current, initial.text).deadlineAt !== first.firstDeadlineAt) throw denied()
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
      launch: async (presence, verify, signal, connection) => {
        const injection = reader.injection(request.impl, policy.mode, connection)
        try {
          const session = await host.launch(presence, verify, signal, injection)
          nativeRef = session.session_ref
          return session
        } finally {
          for (const name of Object.keys(injection.env)) delete injection.env[name]
        }
      },
    }
  }
}
