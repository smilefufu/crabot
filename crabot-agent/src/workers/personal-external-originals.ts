import fs from 'node:fs'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { RuntimeRpcError, sha256CanonicalJson } from 'crabot-shared'
import type { PersonalExternalWorkerRequest } from 'crabot-shared/dist/personal-external-worker.js'
import { findTranslator } from './connections/registry.js'
import type { ResolvedWorkerConnection } from './connections/types.js'
import type { IncarnationRef, WorkerWorkspaceGitContext, WorkerConnectionConfig } from './types.js'
import type { ExecutableIncarnation, LedgerWorker } from './harness/ledger-types.js'
import type { WorkerQueryReceipt } from './harness/query-receipt-store.js'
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

type Open = Extract<PersonalExternalWorkerRequest, { operation: 'open' }>
type Parent = { incarnation_id: string; session_ref: string; seq: number }

function receipt<T>(raw: string | undefined, match: (entry: T) => boolean): T | undefined {
  if (raw === undefined) return
  const file = JSON.parse(raw)
  if (file.version !== 1 || !Array.isArray(file.receipts)) throw denied()
  const matches = (file.receipts as T[]).filter(match)
  if (matches.length > 1) throw denied()
  return matches[0]
}

function readDelivery(raw: string | undefined, id: string, workerId: string, manager: string) {
  const item = receipt<WorkerInputDeliveryReceipt>(raw, entry => entry.delivery_id === id)
  if (!item) return
  const deadlineAt = Date.parse(item.deadline_at), created = Date.parse(item.created_at)
  if (item.worker_id !== workerId || item.manager_key !== manager || typeof item.text_preview !== 'string'
    || !Number.isSafeInteger(created) || !Number.isSafeInteger(deadlineAt) || created >= deadlineAt) throw denied()
  const ordinary = item.state === 'pending' && item.raw === false && item.failure === undefined
    && item.manager_notification?.status === 'not_required'
  return {
    deadlineAt, createdAt: item.created_at, preview: item.text_preview,
    matchesPreview: (text: string) => normalizeReceiptPreview(text) === item.text_preview,
    pending: ordinary && item.phase === 'attempting', continuing: ordinary && item.phase === 'continuing',
  }
}

function derivedReceipt(request: Open, original: (name: string) => string, manager: string) {
  const { source, initial, worker_id } = request
  if (source.kind === 'resume' && initial?.kind === 'delivery') {
    const item = readDelivery(original('input-deliveries.json'), initial.delivery_id, worker_id, manager)
    if (!item || item.deadlineAt - Date.parse(item.createdAt) > INPUT_DELIVERY_TIMEOUT_MS) throw denied()
    return { id: initial.delivery_id, createdAt: item.createdAt, deadlineAt: item.deadlineAt, preview: item.preview, pending: item.continuing }
  }
  if (source.kind !== 'fork' || initial?.kind !== 'query' || initial.query_id !== source.query_id) throw denied()
  const item = receipt<WorkerQueryReceipt>(original('query-receipts.json'), entry => entry.query_id === source.query_id)
  if (!item || item.worker_id !== worker_id || item.manager_key !== manager || typeof item.question_preview !== 'string') throw denied()
  const created = Date.parse(item.created_at), deadlineAt = Date.parse(item.establishment_deadline_at)
  if (!Number.isSafeInteger(created) || deadlineAt !== created + 30_000) throw denied()
  return { id: item.query_id, createdAt: item.created_at, deadlineAt, preview: item.question_preview,
    pending: item.state === 'starting' && item.fork_seq === undefined && item.failure === undefined && item.manager_notification?.status === 'not_required' }
}

function originalParent(worker: LedgerWorker, request: Open) {
  const { source, incarnation_id, impl } = request
  if (source.kind === 'spawn' || source.parent_incarnation_id === incarnation_id) throw denied()
  const mainlines = worker.incarnations.filter(i => i.forked_from === undefined)
  const matches = worker.incarnations.filter(i => i.incarnation_id === source.parent_incarnation_id)
  const target = worker.incarnations.filter(i => i.incarnation_id === incarnation_id)
  const parent = matches[0], child = target[0]
  const latest = mainlines.at(-1)
  if (matches.length !== 1 || !parent || parent.impl !== impl || parent.forked_from !== undefined || parent.query_id !== undefined
    || typeof parent.session_ref !== 'string' || !parent.session_ref || !Number.isSafeInteger(parent.seq) || parent.seq < 1
    || target.length > 1 || worker.task.status === 'closed' || worker.task.halt?.stop_unverified) throw denied()
  if (child && (child.impl !== impl || child.workspace !== parent.workspace || !child.session_ref
    || child.seq === parent.seq || !Number.isSafeInteger(child.seq) || child.seq < 1 || child.ended_at || child.ended_reason
    || (child.state !== 'running' && child.state !== 'idle'))) throw denied()
  if (source.kind === 'fork') {
    if (parent !== latest || parent.ended_at || parent.ended_reason || (parent.state !== 'idle' && parent.state !== 'running')
      || !(worker.task.status === 'running' && !worker.task.halt || worker.task.status === 'halted' && worker.task.halt?.halt_reason === 'turn_end')
      || child && (child.forked_from !== parent.incarnation_id || child.query_id !== source.query_id || child.session_ref === parent.session_ref)
      || worker.incarnations.some(i => i.query_id === source.query_id && i !== child)) throw denied()
  } else {
    if (parent.state !== 'exited' || !parent.ended_at || !Number.isSafeInteger(Date.parse(parent.ended_at))
      || !parent.ended_reason || !['completed', 'failed', 'crashed'].includes(parent.ended_reason)) throw denied()
    if (child) {
      if (latest !== child || mainlines.at(-2) !== parent || child.forked_from !== undefined
        || child.query_id !== undefined || child.session_ref !== parent.session_ref) throw denied()
    } else if (latest !== parent || worker.task.status !== 'halted' || !worker.task.halt
      || !['turn_end', 'crashed'].includes(worker.task.halt.halt_reason)) throw denied()
  }
  return { parent, child }
}

function matchesInitialPreview(text: string, preview: string) {
  if (normalizeReceiptPreview(text) === preview) return true
  // Query and resume append the observed Git context after the original receipt has been created.
  const marker = text.lastIndexOf('\n\n<workspace-git-observation>\n')
  return marker >= 0 && text.endsWith('\n</workspace-git-observation>') && normalizeReceiptPreview(text.slice(0, marker)) === preview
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

  /** Read only the original Admin's non-secret policy. Never initialize or repair it from Core. */
  async connectionPolicy(impl: Tool, signal: AbortSignal): Promise<WorkerConnectionConfig & { revision: number }> {
    return this.withOriginals(signal, async original => {
      const config = JSON.parse(original('admin', 'config', 'worker-implementations.json'))
      const policy = config?.implementations?.[impl], connection = policy?.connection as WorkerConnectionConfig | undefined
      if (!Number.isSafeInteger(config?.revision) || config.revision < 1 || policy?.enabled !== true || !connection) throw denied()
      const revision: number = config.revision
      if (connection.mode === 'native_account' || connection.mode === 'existing_host') {
        if (Object.keys(connection).length !== 1) throw denied()
        return { mode: connection.mode, revision }
      }
      if (connection.mode !== 'admin_provider' || Object.keys(connection).sort().join(',') !== 'mode,model_id,provider_id'
        || typeof connection.provider_id !== 'string' || !connection.provider_id
        || typeof connection.model_id !== 'string' || !connection.model_id) throw denied()
      return { mode: connection.mode, revision, provider_id: connection.provider_id, model_id: connection.model_id }
    })
  }

  injection(impl: Tool, mode: WorkerConnectionConfig['mode'], connection?: ResolvedWorkerConnection) {
    const translator = findTranslator(impl, mode)
    if (!translator || (mode === 'admin_provider') !== !!connection) throw denied()
    return translator.buildInjection({ connection })
  }

  async task(workerId: string, incarnationId: string, impl: Tool, signal: AbortSignal, deliveryId?: string, derived?: Open) {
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
      let incarnation: ExecutableIncarnation, phase: 'opening' | 'active', sessionRef: string
      let parent: Parent | undefined, initialReceipt: ReturnType<typeof derivedReceipt> | undefined
      if (derived) {
        if (derived.worker_id !== workerId || derived.incarnation_id !== incarnationId || derived.impl !== impl || !derived.initial) throw denied()
        const originalRun = originalParent(worker, derived)
        incarnation = originalRun.parent
        parent = { incarnation_id: incarnation.incarnation_id!, session_ref: incarnation.session_ref, seq: incarnation.seq }
        phase = originalRun.child ? 'active' : 'opening'
        sessionRef = originalRun.child?.session_ref ?? ''
        initialReceipt = derivedReceipt(derived, name => original('agent', 'workers', workerId, name), key)
        if (!matchesInitialPreview(derived.initial.text, initialReceipt.preview)) throw denied()
      } else {
        const mainlines = worker.incarnations.filter(item => item.forked_from === undefined)
        const first = mainlines[0]
        if (mainlines.length !== 1 || worker.incarnations.filter(item => item.incarnation_id === incarnationId).length !== 1
          || !first || first.impl !== impl || first.incarnation_id !== incarnationId
          || first.seq !== 1 || first.ended_at || first.ended_reason
          || first.query_id !== undefined || typeof first.session_ref !== 'string') throw denied()
        incarnation = first
        const stop = incarnation.stop_evidence
        if (stop && (incarnation.state !== 'idle' || stop.halt?.halt_reason !== 'turn_end' || !Number.isFinite(Date.parse(stop.halt.halted_at)))) throw denied()
        const ready = worker.task.status === 'running' && !worker.task.halt && (incarnation.state === 'running' || incarnation.state === 'idle')
        const turnEnded = worker.task.status === 'halted' && incarnation.state === 'idle' && worker.task.halt?.halt_reason === 'turn_end'
          && Number.isFinite(Date.parse(worker.task.halt.halted_at))
        if (worker.task.status === 'queued' && !worker.task.halt && incarnation.session_ref === '' && incarnation.state === 'running') phase = 'opening'
        else if (incarnation.session_ref !== '' && (ready || turnEnded)) phase = 'active'
        else throw denied()
        sessionRef = incarnation.session_ref
      }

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
        incarnation: incarnationId, impl, started, ...(parent && initialReceipt ? { parent, source: derived!.source, first: {
          id: initialReceipt.id, createdAt: initialReceipt.createdAt, deadlineAt: initialReceipt.deadlineAt, preview: initialReceipt.preview } } : {}), instructions: incarnation.workspace_instructions ?? null, git: incarnation.workspace_git ?? null,
      })
      return {
        binding, source: requestSourceFor(input), permissionSources: {
          group: { ...request.permission_sources.group, kind: 'group' as const },
          friend: request.permission_sources.friend ? { ...request.permission_sources.friend, kind: 'friend' as const } : null,
        }, scope, manager: key, reportTo: worker.report_to, principal,
        workspace: { root: workspace.root, workspace_id: worker.workspace_id, runtime_root: workspace.runtime_root },
        phase, sessionRef, firstDeadlineAt: initialReceipt?.deadlineAt ?? started + INPUT_DELIVERY_TIMEOUT_MS, delivery, permits, parent, initialReceipt,
      }
    })
  }

  /** Read the sequence number actually assigned by the vendor adapter to this incarnation. */
  async prepareContinuation(impl: Tool, parent: IncarnationRef, git: WorkerWorkspaceGitContext,
    workspace: { root: string; runtime_root?: string; workspace_id?: string }) {
    const worker = parent.worker_id
    if (!['codex', 'claude-code'].includes(impl) || !/^w-request-[0-9a-f]{64}$/.test(worker)
      || git.worker_id !== worker || !git.incarnation_id || git.incarnation_id === parent.incarnation_id || !git.baseline
      || !parent.incarnation_id || !parent.session_ref || !Number.isSafeInteger(parent.seq) || parent.seq < 1
      || git.workspace_root !== workspace.root || !workspace.workspace_id || !workspace.runtime_root) throw denied()
    const segments = ['agent', 'worker-adapters', impl, worker]
    const dir = path.join(this.root, ...segments), expected = structuredClone(git)
    const { runtime_root, workspace_id } = workspace
    const checkMeta = (meta: Record<string, unknown>, seq: number, ref: string) => {
      if (meta.seq !== seq || meta.session_id !== ref || meta.workspace_root !== expected.workspace_root
        || meta.runtime_root !== runtime_root || meta.workspace_id !== workspace_id) throw denied()
    }
    function* sequences() {
      const list = fs.opendirSync(dir)
      try {
        for (let entry = list.readSync(); entry; entry = list.readSync()) {
          const match = /^meta-([1-9][0-9]*)\.json$/.exec(entry.name)
          if (!match) continue
          const seq = Number(match[1])
          if (!Number.isSafeInteger(seq)) throw denied()
          yield seq
        }
      } finally { list.closeSync() }
    }
    const signal = new AbortController().signal
    const before = await this.withOriginals(signal, async (original, _optional, directory) => {
      directory(dir)
      checkMeta(JSON.parse(original(...segments, `meta-${parent.seq}.json`)), parent.seq, parent.session_ref)
      const recorded = JSON.parse(original(...segments, `workspace-git-${parent.seq}.json`))
      if (recorded.incarnation_id !== parent.incarnation_id || recorded.worker_id !== worker
        || recorded.workspace_root !== expected.workspace_root) throw denied()
      let floor = parent.seq
      for (const seq of sequences()) floor = Math.max(floor, seq)
      return { floor, identity: version(files.owned(dir, true)) }
    })
    return (sessionRef: string) => this.withOriginals(signal, async (original, _optional, directory) => {
      directory(dir)
      const current = version(files.owned(dir, true))
      if (!sameIdentity(before.identity, current, true)) throw denied()
      let found: number | undefined
      for (const seq of sequences()) {
        if (seq <= before.floor) continue
        const recorded = JSON.parse(original(...segments, `workspace-git-${seq}.json`))
        if (recorded.incarnation_id !== expected.incarnation_id) continue
        if (found !== undefined || !isDeepStrictEqual(recorded, expected)) throw denied()
        checkMeta(JSON.parse(original(...segments, `meta-${seq}.json`)), seq, sessionRef)
        found = seq
      }
      if (found === undefined || current !== version(files.owned(dir, true))) throw denied()
      return found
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
      if (versions.has(name) && versions.get(name) !== id) throw denied()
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
