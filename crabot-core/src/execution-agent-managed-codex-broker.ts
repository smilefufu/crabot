import { randomUUID } from 'node:crypto'
import { RuntimeRpcError } from 'crabot-shared'
import { managedCodexWorkerPrefix, parseAgentManagedCodexSessionRequest,
  type AgentManagedCodexSessionRequest, type AgentManagedCodexSessionResult } from 'crabot-shared/dist/agent-managed-codex-session.js'
import { CODEX_ADMIN_PROVIDER_KEY_ENV } from 'crabot-shared/dist/agent-worker-terminal.js'
import { parseAdminManagedCodexApprovalRequest, type AdminManagedCodexApprovalResult,
  type ManagedCodexHumanApproval } from 'crabot-shared/dist/admin-managed-codex-approval.js'
import { encodeExecutionFrame } from 'crabot-shared/dist/execution-frames.js'
import { parseManagedCodexRequest, parseManagedCodexResponse,
  type ManagedCodexOperation, type ManagedCodexResponse } from 'crabot-shared/dist/managed-codex-session.js'
import type { connectExecutionControl } from './execution-control-client.js'
import { ExecutionControlError } from './execution-control-protocol.js'
import { ExecutionDomainChannel } from './execution-domain-channel.js'
import { ExecutionDomainFrameExchange } from './execution-domain-frame-exchange.js'
import type { ExecutionResourceOwner } from './execution-resource-types.js'

type Client = Awaited<ReturnType<typeof connectExecutionControl>>
type Open = Extract<AgentManagedCodexSessionRequest, { operation: 'open' }>
interface Session {
  id: string
  owner: object
  worker: string
  incarnation: string
  thread?: string
  current: () => void
  humanBusy: boolean
  decision?: HumanDecision
  abort: AbortController
  opened: Promise<ExecutionDomainChannel>
  frames?: ExecutionDomainFrameExchange
  closing?: Promise<void>
  inFlight: boolean
  sequence: number
}
interface HumanDecision {
  public: ManagedCodexHumanApproval
  admin: object
  human: string
  turn: string
  approval: string
  consumed: boolean
}
interface HumanApprovalCaller {
  admin: object
  human_session: string
  verify: (target: Readonly<{ worker_id: string; incarnation_id: string; session_id: string; thread_id: string }>) => Promise<void>
}
const notReady = () => new ExecutionControlError('NOT_READY')
const unknown = () => new ExecutionControlError('OUTCOME_UNKNOWN')
const forbidden = () => new RuntimeRpcError('FORBIDDEN', '本次确认已失效，请重新核对原任务。')

/** A handle belongs to the original Agent child. Root owns the worker's durable domain association. */
export class ExecutionAgentManagedCodexBroker {
  private readonly sessions = new Map<string, Session>()

  constructor(private readonly connect: () => Promise<Client>, private readonly owner: ExecutionResourceOwner,
    private readonly bundled: boolean) {}

  async call(owner: object, input: unknown, current: () => void, workAllowed: () => void): Promise<AgentManagedCodexSessionResult> {
    current()
    const request = parseAgentManagedCodexSessionRequest(input)
    const verify = () => { current(); workAllowed() }
    if (request.operation === 'open') return this.open(owner, request, verify)
    const session = this.sessions.get(request.session_id)
    if (!session || session.owner !== owner) throw new RuntimeRpcError('FORBIDDEN', 'Original managed Codex session required')
    if (request.operation === 'close') {
      await this.close(session, verify)
      current()
      return { stopped: true }
    }
    if (request.command.operation === 'answer' && request.command.decision === 'accept') {
      throw new RuntimeRpcError('FORBIDDEN', '该审批需要经当前的人类授权入口确认。')
    }
    if (session.humanBusy) throw new ExecutionControlError('CAPACITY_WAIT')
    try {
      const reply = await this.exchange(session, request.command, verify)
      if (!reply.ok && reply.error !== 'NOT_READY') void this.close(session).catch(() => {})
      return { reply }
    } catch (error) {
      if (error instanceof ExecutionControlError && error.code === 'OUTCOME_UNKNOWN') void this.close(session).catch(() => {})
      throw error
    }
  }

  /** Only the trusted Admin bridge may supply this caller; its verifier must check the live human and original task. */
  async callHuman(caller: HumanApprovalCaller, input: unknown): Promise<AdminManagedCodexApprovalResult> {
    const request = parseAdminManagedCodexApprovalRequest(input)
    if (!caller.admin || typeof caller.admin !== 'object' || !/^[a-f0-9]{64}$/.test(caller.human_session)
      || typeof caller.verify !== 'function') throw forbidden()
    const session = [...this.sessions.values()].find(value => request.operation === 'observe'
      ? value.worker === request.worker_id && value.incarnation === request.incarnation_id
      : value.decision?.public.decision_id === request.decision_id)
    if (!session?.thread || session.closing) throw forbidden()
    if (session.humanBusy || session.inFlight) throw new ExecutionControlError('CAPACITY_WAIT')
    const decision = session.decision
    const sameHuman = (value: HumanDecision) => value.admin === caller.admin && value.human === caller.human_session
    const validDecision = (): HumanDecision => {
      if (!decision || session.decision !== decision || !sameHuman(decision) || decision.consumed) throw forbidden()
      if (Date.now() >= decision.public.expires_at) { session.decision = undefined; throw forbidden() }
      return decision
    }
    const deadline = request.operation === 'answer' ? validDecision().public.expires_at : Date.now() + 60_000
    const target = Object.freeze({ worker_id: session.worker, incarnation_id: session.incarnation,
      session_id: session.id, thread_id: session.thread })
    const verify = async () => {
      session.current()
      const remaining = deadline - Date.now()
      if (remaining <= 0) throw forbidden()
      let timer: NodeJS.Timeout | undefined
      const expired = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(forbidden()), remaining) })
      try { await Promise.race([caller.verify(target), expired]) }
      finally { clearTimeout(timer) }
      session.current()
      if (Date.now() >= deadline || session.closing || this.sessions.get(session.id) !== session) throw forbidden()
    }
    session.humanBusy = true
    try {
      await verify()
      const reply = await this.exchange(session, { operation: 'observe' }, session.current)
      if (!reply.ok) throw new ExecutionControlError(reply.error)
      if (!('observation' in reply.result)) throw unknown()
      const { turn, approval } = reply.result.observation
      await verify()
      const sameAction = !!decision && turn?.id === decision.turn && approval?.id === decision.approval
        && approval.command === decision.public.command
      if (request.operation === 'observe') {
        if (!turn || !approval) { session.decision = undefined; return { approval: null } }
        if (sameAction && decision?.consumed) throw forbidden()
        let pending = decision
        if (!sameAction || !pending || !sameHuman(pending) || Date.now() >= pending.public.expires_at) {
          pending = { admin: caller.admin, human: caller.human_session, turn: turn.id, approval: approval.id,
            consumed: false, public: { decision_id: randomUUID(), worker_id: session.worker, incarnation_id: session.incarnation,
              command: approval.command, expires_at: Date.now() + 60_000 } }
          session.decision = pending
        }
        return { approval: { ...pending.public } }
      }
      const selected = validDecision()
      if (!sameAction) { session.decision = undefined; throw forbidden() }
      selected.consumed = true
      const answer = await this.exchange(session, { operation: 'answer', approval_id: selected.approval,
        decision: request.decision }, session.current)
      if (!answer.ok) throw new ExecutionControlError(answer.error)
      if (!('accepted' in answer.result)) throw unknown()
      try { await verify() } catch { throw unknown() }
      return { accepted: true }
    } catch (error) {
      if (session.decision && !session.decision.consumed) session.decision = undefined
      if (error instanceof ExecutionControlError && error.code === 'OUTCOME_UNKNOWN') void this.close(session).catch(() => {})
      throw error
    } finally { session.humanBusy = false }
  }

  revokeOwner(owner: object): void {
    for (const session of this.sessions.values()) {
      if (session.owner === owner) void this.close(session).catch(() => {})
    }
  }

  async drain(): Promise<void> {
    await Promise.allSettled([...this.sessions.values()].map(session => this.close(session)))
  }

  private async open(owner: object, request: Open, verify: () => void): Promise<AgentManagedCodexSessionResult> {
    verify()
    if (!this.bundled) throw new RuntimeRpcError('NOT_READY', '工作镜像缺少已核验的 Codex。请管理员准备匹配的发行。')
    const worker = request.task_workspace.worker_id
    if (this.sessions.size >= 16 || [...this.sessions.values()].some(session => session.worker === worker)) {
      throw new ExecutionControlError('CAPACITY_WAIT')
    }
    const id = randomUUID(), abort = new AbortController()
    const opened = Promise.resolve().then(async () => {
      const client = await this.connect()
      try {
        verify()
        return await ExecutionDomainChannel.open(client, this.owner, {
          execution_id: managedCodexWorkerPrefix(worker) + request.incarnation_id,
          profile_id: 'worker-codex-v1', workspace_id: 'default',
          task_workspace: request.task_workspace, worker_runtime: request.worker_runtime, provider_hostname: request.provider_hostname,
        }, {
          version: 1, cwd: '/workspace',
          argv: ['/opt/crabot-runtime/bin/node', '/opt/crabot-runtime/crabot-agent/dist/workers/codex/managed-app-server-main.js'],
          env: { [CODEX_ADMIN_PROVIDER_KEY_ENV]: request.provider_key },
        }, { inputBytes: 65536, outputBytes: 65536, checks: 8, pollMs: 100, openMs: 45000, closeMs: 45000 },
        abort.signal, undefined, verify)
      } catch (error) {
        client.close()
        throw error
      }
    })
    const created: Session = { id, owner, worker, incarnation: request.incarnation_id, current: verify,
      humanBusy: false, abort, opened, sequence: 0, inFlight: false }
    this.sessions.set(id, created)
    try {
      created.frames = new ExecutionDomainFrameExchange(await opened)
      const reply = await this.exchange(created, { operation: 'open' }, verify)
      if (!reply.ok) throw new ExecutionControlError(reply.error)
      if (!('thread_id' in reply.result)) throw unknown()
      created.thread = reply.result.thread_id
      return { session_id: id, thread_id: reply.result.thread_id }
    } catch (error) {
      await this.close(created)
      throw error
    }
  }

  private async exchange(session: Session, operation: ManagedCodexOperation, verify: () => void): Promise<ManagedCodexResponse> {
    if (!session.frames || session.closing && operation.operation !== 'retire') throw notReady()
    if (session.inFlight) throw new ExecutionControlError('CAPACITY_WAIT')
    verify()
    const request = { ...operation, id: session.sequence + 1 }
    const bytes = encodeExecutionFrame(request)
    parseManagedCodexRequest(bytes.subarray(4))
    session.sequence = request.id
    session.inFlight = true
    try {
      const reply = parseManagedCodexResponse(await session.frames.exchange(bytes), request)
      if (session.closing && operation.operation !== 'retire') throw unknown()
      verify()
      return reply
    } catch { throw unknown() }
    finally { session.inFlight = false }
  }

  private close(session: Session, verify?: () => void): Promise<void> {
    if (session.closing) return session.closing
    if (!session.frames) session.abort.abort()
    session.closing = Promise.resolve().then(async () => {
      const domain = await session.opened.catch(() => undefined)
      if (!domain) return
      if (verify && !session.inFlight) await this.exchange(session, { operation: 'retire' }, verify).catch(() => {})
      await domain.close()
    }).finally(() => { this.sessions.delete(session.id) })
    return session.closing
  }
}
