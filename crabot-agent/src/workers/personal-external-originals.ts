import fs from 'node:fs'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { RuntimeRpcError, sha256CanonicalJson } from 'crabot-shared'
import { createWorkspaceMaintenanceFileAccess, sameIdentity, version } from '../core/workspace-maintenance-files.js'
import { ConversationRequestStore, requestSourceFor } from '../manager/conversation-request-store.js'
import { matchesRequestPermissionSource } from '../manager/request-permission-sources.js'
import { TrustedHumanInputStore } from '../manager/trusted-human-input-store.js'
import { validatePersistedContext } from './harness/context-store.js'
import { encodeSegment, isManagerKey, LedgerStore, managerKeyToFilename } from './harness/ledger-store.js'
import { externalWorkerPrincipalAdmission } from './execution-policy.js'
import { INPUT_DELIVERY_TIMEOUT_MS } from './harness/input-delivery-store.js'
import type { WorkerInputDeliveryReceipt } from './harness/input-delivery-store.js'
import { normalizeReceiptPreview } from './harness/receipt-store-io.js'
import { WorkspaceManager } from './harness/workspace-manager.js'

const denied = () => new RuntimeRpcError('FORBIDDEN', '无法从原个人安装核实本次任务、执行代、工作区或授权来源。')
const files = createWorkspaceMaintenanceFileAccess(denied)
const native = require('../../../scripts/lib/process-identity.cjs')
type Tool = 'codex' | 'claude-code'

function readDelivery(raw: string | undefined, id: string, workerId: string, manager: string) {
  if (raw === undefined) return
  const file = JSON.parse(raw)
  if (file.version !== 1 || !Array.isArray(file.receipts)) throw denied()
  const matches = file.receipts.filter((entry: WorkerInputDeliveryReceipt) => entry.delivery_id === id) as WorkerInputDeliveryReceipt[]
  if (matches.length > 1) throw denied()
  const receipt = matches[0]
  if (!receipt) return
  const deadlineAt = Date.parse(receipt.deadline_at), created = Date.parse(receipt.created_at)
  if (receipt.worker_id !== workerId || receipt.manager_key !== manager || typeof receipt.text_preview !== 'string'
    || !Number.isSafeInteger(created) || !Number.isSafeInteger(deadlineAt) || created >= deadlineAt) throw denied()
  return {
    deadlineAt, createdAt: receipt.created_at,
    matchesPreview: (text: string) => normalizeReceiptPreview(text) === receipt.text_preview,
    pending: receipt.state === 'pending' && receipt.phase === 'attempting' && receipt.raw === false
      && receipt.failure === undefined && receipt.manager_notification?.status === 'not_required',
  }
}

/** Fixed data root supplied by the qualified installation. Accepts no file names from the Agent. */
export class PersonalExternalWorkerOriginals {
  private readonly root: string
  private readonly identity: string
  constructor(private readonly selectedDataRoot: () => string) {
    try {
      this.root = selectedDataRoot()
      if (!path.isAbsolute(this.root) || fs.realpathSync(this.root) !== this.root) throw denied()
      this.identity = version(files.owned(this.root, true))
    } catch { throw denied() }
  }

  async task(workerId: string, incarnationId: string, impl: Tool, signal: AbortSignal, deliveryId?: string) {
    if (!/^w-request-[0-9a-f]{64}$/.test(workerId)) throw denied()
    return this.withOriginals(signal, async (original, optional, directory) => {
      const context = validatePersistedContext(JSON.parse(original('agent', 'workers', workerId, 'context.json')), 'context.json')
      const key = context.manager_key
      if (!key || !isManagerKey(key) || !context.request || !context.principal_permissions) throw denied()
      const ledger = LedgerStore.parseCurrentLedger(key, original('agent', 'worker-ledgers', managerKeyToFilename(key)))
      if (!ledger.wrapped || !('ledger' in ledger.physical)) throw denied()
      const records = ledger.physical.ledger.workers.filter(item => item.worker_id === workerId)
      const worker = records[0]
      if (records.length !== 1 || worker.task.id !== workerId || worker.manager_key !== key || !worker.workspace_id
        || worker.origin.trigger_type !== 'message' || !isDeepStrictEqual(worker.origin.request, context.request)
        || worker.capacity_wait || worker.task.closed) throw denied()
      const mainlines = worker.incarnations.filter(item => item.forked_from === undefined)
      const incarnation = mainlines[0]
      if (mainlines.length !== 1 || worker.incarnations.filter(item => item.incarnation_id === incarnationId).length !== 1
        || !incarnation || incarnation.impl !== impl || incarnation.incarnation_id !== incarnationId
        || incarnation.seq !== 1 || incarnation.ended_at || incarnation.ended_reason
        || incarnation.query_id !== undefined || typeof incarnation.session_ref !== 'string') throw denied()
      const stop = incarnation.stop_evidence
      if (stop && (incarnation.state !== 'idle' || stop.halt?.halt_reason !== 'turn_end' || !Number.isFinite(Date.parse(stop.halt.halted_at)))) throw denied()
      const ready = worker.task.status === 'running' && !worker.task.halt && (incarnation.state === 'running' || incarnation.state === 'idle')
      const turnEnded = worker.task.status === 'halted' && incarnation.state === 'idle' && worker.task.halt?.halt_reason === 'turn_end'
        && Number.isFinite(Date.parse(worker.task.halt.halted_at))
      let phase: 'opening' | 'active'
      if (worker.task.status === 'queued' && !worker.task.halt && incarnation.session_ref === '' && incarnation.state === 'running') phase = 'opening'
      else if (incarnation.session_ref !== '' && (ready || turnEnded)) phase = 'active'
      else throw denied()

      const manager = ['agent', 'managers', encodeSegment(key)]
      const sources = TrustedHumanInputStore.decodeState(key, JSON.parse(original(...manager, 'request-sources.json')))
      const byId = new Map(sources.inputs.map(source => [source.source_id, source]))
      const requests = ConversationRequestStore.decodeState(key, JSON.parse(original(...manager, 'requests.json')), byId)
      const request = requests.requests.find(item => item.request_id === context.request!.request_id)
      const input = request && byId.get(request.source_id)
      if (!request || !input || request.status !== 'open' || request.source_sha256 !== context.request.source_sha256
        || !request.worker_ids.includes(workerId) || context.creator_friend_id !== (input.sender_friend_id ?? undefined)
        || worker.origin.creator_friend_id !== context.creator_friend_id || context.target_session?.type !== 'group'
        || context.target_session.channel_id !== input.message.session.channel_id || context.target_session.session_id !== input.message.session.session_id
        || worker.report_to.channel_id !== context.target_session.channel_id || worker.report_to.session_id !== context.target_session.session_id
        || context.request.execution_scope === 'group' && request.delivery.kind === 'requester_private') throw denied()

      const catalog = JSON.parse(original('workspace-control', 'catalog.json'))
      const registered = catalog.workspaces?.find((item: { workspace_id?: string }) => item.workspace_id === worker.workspace_id)
      if (!registered || worker.workspace_id !== 'default' && registered.root !== incarnation.workspace) throw denied()
      const workspaces = new WorkspaceManager(path.join(this.root, 'workspaces'), this.root)
      const workspace = await workspaces.resolveExisting(workerId, incarnation.workspace, worker.workspace_id)
      if (workspace.root !== incarnation.workspace || workspace.runtime_root !== path.join(this.root, 'agent', 'worker-runtime', workerId)) throw denied()
      directory(workspace.runtime_root)
      const delivery = deliveryId === undefined ? undefined
        : readDelivery(optional('agent', 'workers', workerId, 'input-deliveries.json'), deliveryId, workerId, key)
      const started = Date.parse(incarnation.started_at)
      if (!Number.isSafeInteger(started)) throw denied()
      const scope = context.request.execution_scope, principal = context.principal_permissions
      const permits = (kind: 'group' | 'friend', current: unknown) => {
        const origin = request.permission_sources[kind]
        return !!origin && (scope === 'request' || kind === 'group') && matchesRequestPermissionSource(current, kind, origin.subject_id)
          && (phase !== 'opening' || isDeepStrictEqual(current.resolved, principal))
          && externalWorkerPrincipalAdmission(current.resolved).status === 'allowed'
      }
      const cwd = fs.lstatSync(workspace.root, { bigint: true })
      if (!cwd.isDirectory() || !cwd.ino || fs.realpathSync(workspace.root) !== workspace.root) throw denied()
      const runtime = files.owned(workspace.runtime_root, true)
      const { status: _status, halt: _halt, ...task } = worker.task
      const binding = sha256CanonicalJson({
        task, origin: worker.origin, manager: key, principal, reportTo: worker.report_to, permissionSources: request.permission_sources,
        requestId: request.request_id, requestCreated: request.created_at, delivery: request.delivery, selection: request.selection,
        workspace: workspace.root, workspaceId: worker.workspace_id, runtime: workspace.runtime_root,
        cwdId: cwd.dev + ':' + cwd.ino, runtimeId: runtime.dev + ':' + runtime.ino,
        incarnation: incarnationId, impl, started, instructions: incarnation.workspace_instructions ?? null, git: incarnation.workspace_git ?? null,
      })
      return {
        binding, source: requestSourceFor(input), permissionSources: {
          group: { ...request.permission_sources.group, kind: 'group' as const },
          friend: request.permission_sources.friend ? { ...request.permission_sources.friend, kind: 'friend' as const } : null,
        }, scope, manager: key, reportTo: worker.report_to, principal,
        workspace: { root: workspace.root, workspace_id: worker.workspace_id, runtime_root: workspace.runtime_root },
        phase, sessionRef: incarnation.session_ref, firstDeadlineAt: started + INPUT_DELIVERY_TIMEOUT_MS, delivery, permits,
      }
    })
  }

  private async withOriginals<T>(signal: AbortSignal, inspect: (
    original: (...segments: string[]) => string, optional: (...segments: string[]) => string | undefined,
    directory: (name: string) => void,
  ) => Promise<T>): Promise<T> {
    const directories = new Map<string, string>(), versions = new Map<string, string>()
    const pins: unknown[] = []
    let missing: string | undefined
    const checkRoot = () => {
      if (signal.aborted || this.selectedDataRoot() !== this.root || fs.realpathSync(this.root) !== this.root
        || !sameIdentity(this.identity, version(files.owned(this.root, true)), true)) throw denied()
    }
    const directory = (name: string) => {
      if (directories.has(name)) return
      if (name !== this.root) directory(path.dirname(name))
      const id = version(files.owned(name, true))
      if (process.platform === 'win32') pins.push(native.pinDirectory(name))
      directories.set(name, id)
    }
    const read = (name: string) => {
      directory(path.dirname(name))
      const id = version(files.owned(name))
      versions.set(name, id)
      return files.readBoundBytes(name, id).toString('utf8')
    }
    const original = (...segments: string[]) => read(path.join(this.root, ...segments))
    const optional = (...segments: string[]) => {
      try { return original(...segments) }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        missing = path.join(this.root, ...segments)
      }
    }
    try {
      checkRoot()
      const result = await inspect(original, optional, directory)
      for (const [name, id] of directories) if (!sameIdentity(id, version(files.owned(name, true)), true)) throw denied()
      for (const [name, id] of versions) if (id !== version(files.owned(name))) throw denied()
      if (missing) {
        try { fs.lstatSync(missing); throw denied() }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
      }
      checkRoot()
      return result
    } catch { throw denied() }
    finally { for (const pin of pins.reverse()) native.releaseDirectoryPin(pin) }
  }
}
