import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import {
  managedWorkerExecutable,
  parseAgentWorkerTerminalRequest,
  type AgentWorkerTerminalRequest,
  type AgentWorkerTerminalResult,
} from 'crabot-shared/dist/agent-worker-terminal.js'
import { RuntimeRpcError } from 'crabot-shared'
import type { connectExecutionControl } from './execution-control-client.js'
import { ExecutionControlError } from './execution-control-protocol.js'
import { openExecutionWorkerTerminal, type ExecutionWorkerTerminal } from './execution-worker-terminal.js'
import type { ExecutionResourceOwner } from './execution-resource-types.js'

type Client = Awaited<ReturnType<typeof connectExecutionControl>>
type Open = Extract<AgentWorkerTerminalRequest, { operation: 'open' }>
interface Entry {
  id: string
  owner: object
  workerId: string
  incarnation: string
  abort: AbortController
  opened: Promise<ExecutionWorkerTerminal>
  terminal?: ExecutionWorkerTerminal
  closing?: Promise<void>
}
const unavailable = () => new ExecutionControlError('NOT_READY')
const isUncertain = (error: unknown): boolean => error instanceof ExecutionControlError && error.code === 'OUTCOME_UNKNOWN'

/** Handles are local to one original Agent child, even across replacement in the same Core. */
export class ExecutionAgentWorkerTerminalBroker {
  private readonly terminals = new Map<string, Entry>()

  constructor(private readonly connect: () => Promise<Client>, private readonly owner: ExecutionResourceOwner,
    private readonly releaseRoot: string) {}

  async call(owner: object, input: unknown, current: () => void, workAllowed: () => void): Promise<AgentWorkerTerminalResult> {
    current()
    const request = parseAgentWorkerTerminalRequest(input)
    if (request.operation === 'open') return this.open(owner, request, current, workAllowed)
    const entry = this.terminals.get(request.terminal_id)
    if (!entry || entry.owner !== owner) throw new RuntimeRpcError('FORBIDDEN', 'Original worker terminal required')
    if (request.operation === 'close') {
      await this.close(entry, true)
      current()
      return { stopped: true }
    }
    if (!entry.terminal || entry.closing) throw unavailable()
    workAllowed()
    try {
      const reply = await entry.terminal.request(request.command)
      current()
      if (!reply.ok && reply.error !== 'NOT_READY') void this.close(entry, false).catch(() => {})
      return { reply }
    } catch (error) {
      if (isUncertain(error)) void this.close(entry, false).catch(() => {})
      throw error
    }
  }

  revokeOwner(owner: object): void {
    for (const entry of this.terminals.values()) {
      if (entry.owner !== owner) continue
      void entry.terminal?.close().catch(() => {})
      void this.close(entry, false).catch(() => {})
    }
  }

  async drain(): Promise<void> {
    await Promise.allSettled([...this.terminals.values()].map(entry => this.close(entry, false)))
  }

  private async open(owner: object, request: Open, current: () => void, workAllowed: () => void): Promise<AgentWorkerTerminalResult> {
    workAllowed()
    if (this.terminals.size >= 16 || [...this.terminals.values()].some(entry => entry.owner === owner
      && entry.workerId === request.task_workspace.worker_id && entry.incarnation === request.incarnation_id)) {
      throw new ExecutionControlError('CAPACITY_WAIT')
    }
    const executable = managedWorkerExecutable(request.executor)
    const available = () => {
      const relative = executable.slice('/opt/crabot-runtime/'.length)
      const installed = path.join(this.releaseRoot, relative)
      const stat = fs.lstatSync(installed)
      return stat.isFile() && stat.uid === 0 && (stat.mode & 0o111) !== 0 && (stat.mode & 0o022) === 0
        && fs.realpathSync(installed) === installed
    }
    let qualified = false
    try { qualified = available() } catch { /* Missing or unverified immutable material. */ }
    if (!qualified) throw new RuntimeRpcError('NOT_READY', '工作域缺少已核验的外部执行器。')
    const id = randomUUID(), abort = new AbortController()
    const verify = () => { current(); workAllowed() }
    const opened = Promise.resolve().then(() => openExecutionWorkerTerminal(this.connect, this.owner, {
      incarnation_id: request.incarnation_id, task_workspace: request.task_workspace, worker_runtime: request.worker_runtime,
    }, { version: 1, argv: [executable, ...request.args], cwd: '/workspace', env: request.env }, verify, abort.signal))
    const entry: Entry = { id, owner, workerId: request.task_workspace.worker_id, incarnation: request.incarnation_id, abort, opened }
    this.terminals.set(id, entry)
    try {
      entry.terminal = await opened
      verify()
      if (entry.closing || abort.signal.aborted) throw unavailable()
      return { terminal_id: id }
    } catch (error) {
      await this.close(entry, false)
      throw error
    }
  }

  private close(entry: Entry, graceful: boolean): Promise<void> {
    if (entry.closing) return entry.closing
    entry.abort.abort()
    entry.closing = Promise.resolve().then(async () => {
      const terminal = await entry.opened.catch(() => undefined)
      if (!terminal) return
      if (graceful) await terminal.request({ operation: 'stop' }).catch(() => {})
      await terminal.close()
    }).finally(() => { this.terminals.delete(entry.id) })
    return entry.closing
  }
}
