import { randomUUID } from 'node:crypto'
import { RuntimeRpcError } from 'crabot-shared'
import { managedCodexWorkerPrefix, parseAgentManagedCodexSessionRequest,
  type AgentManagedCodexSessionRequest, type AgentManagedCodexSessionResult } from 'crabot-shared/dist/agent-managed-codex-session.js'
import { CODEX_ADMIN_PROVIDER_KEY_ENV } from 'crabot-shared/dist/agent-worker-terminal.js'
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
  abort: AbortController
  opened: Promise<ExecutionDomainChannel>
  frames?: ExecutionDomainFrameExchange
  closing?: Promise<void>
  inFlight: boolean
  sequence: number
}
const notReady = () => new ExecutionControlError('NOT_READY')
const unknown = () => new ExecutionControlError('OUTCOME_UNKNOWN')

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
    try {
      const reply = await this.exchange(session, request.command, verify)
      if (!reply.ok && reply.error !== 'NOT_READY') void this.close(session).catch(() => {})
      return { reply }
    } catch (error) {
      if (error instanceof ExecutionControlError && error.code === 'OUTCOME_UNKNOWN') void this.close(session).catch(() => {})
      throw error
    }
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
    const created: Session = { id, owner, worker, abort, opened, sequence: 0, inFlight: false }
    this.sessions.set(id, created)
    try {
      created.frames = new ExecutionDomainFrameExchange(await opened)
      const reply = await this.exchange(created, { operation: 'open' }, verify)
      if (!reply.ok) throw new ExecutionControlError(reply.error)
      if (!('thread_id' in reply.result)) throw unknown()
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
