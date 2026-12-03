import { createHash } from 'node:crypto'
import { BUILTIN_FILE_OUTPUT_BYTES, parseAgentBuiltinFileRequest, type AgentBuiltinFileOutput,
  type AgentBuiltinFileRequest, type AgentBuiltinFileResult } from 'crabot-shared'
import type { connectExecutionControl } from './execution-control-client.js'
import { ExecutionDomainChannel } from './execution-domain-channel.js'
import type { ExecutionResourceOwner } from './execution-resource-types.js'

type Client = Awaited<ReturnType<typeof connectExecutionControl>>
type Prepare = Extract<AgentBuiltinFileRequest, { operation: 'prepare' }>
type Outcome = AgentBuiltinFileOutput['outcome']
const helper = '/opt/crabot-runtime/crabot-agent/dist/engine/tools/local-host-helper.js'
const capacityWindowMs = 1000
const unavailable = (code = 'NOT_READY'): never => {
  throw Object.assign(new Error('Managed file execution is unavailable'), { code })
}

interface FileCall {
  owner: object
  request: Prepare
  abort: AbortController
  opened: Promise<ExecutionDomainChannel>
  channel?: ExecutionDomainChannel
  started: boolean
  offset: number
  stderrBytes: number
  outcome: Outcome
  cleanup: AgentBuiltinFileOutput['cleanup']
  timer?: NodeJS.Timeout
  closing?: Promise<boolean>
}

/** One sealed helper per file invocation. The Root ledger owns any unresolved domain. */
export class ExecutionAgentBuiltinFileBroker {
  private readonly calls = new Map<string, FileCall>()

  constructor(private readonly connect: () => Promise<Client>, private readonly owner: ExecutionResourceOwner) {}

  async call(owner: object, input: unknown, current: () => void, workAllowed: () => void): Promise<AgentBuiltinFileResult> {
    current()
    const request = parseAgentBuiltinFileRequest(input)
    if (request.operation === 'prepare') return this.prepare(owner, request, current, workAllowed)
    const entry = this.calls.get(request.attempt_id)
    if (!entry || entry.owner !== owner) return unavailable('FORBIDDEN')
    if (request.operation === 'cancel') {
      const stopped = await this.close(entry, 'outcome_unknown')
      current()
      return { stopped }
    }
    const channel = entry.channel
    if (!channel) return unavailable()
    if (request.operation === 'read') return { output: this.read(entry, channel, request.offset) }
    workAllowed()
    if (entry.started || entry.abort.signal.aborted) return unavailable()
    const bytes = Buffer.from(request.input_json)
    if (bytes.length !== entry.request.stdin_bytes || createHash('sha256').update(bytes).digest('hex') !== entry.request.input_sha256) {
      void this.close(entry, 'outcome_unknown')
      return unavailable('INVALID_PARAMS')
    }
    entry.started = true
    this.expire(entry, 130000)
    channel.stderr.on('data', (data: Buffer) => {
      entry.stderrBytes += data.length
      if (entry.stderrBytes > 65536) void this.close(entry, 'outcome_unknown')
    })
    try {
      await channel.assertCurrent()
      current()
      workAllowed()
      if (entry.abort.signal.aborted) return unavailable()
      await new Promise<void>((resolve, reject) => channel.stdin.write(bytes, error => error ? reject(error) : resolve()))
      current()
      return { started: true }
    } catch {
      void this.close(entry, 'outcome_unknown')
      return unavailable('OUTCOME_UNKNOWN')
    }
  }

  revokeOwner(owner: object): void {
    for (const entry of this.calls.values()) if (entry.owner === owner) void this.close(entry, 'outcome_unknown')
  }

  async drain(): Promise<void> {
    await Promise.all([...this.calls.values()].map(entry => this.close(entry, 'outcome_unknown')))
  }

  private async prepare(owner: object, request: Prepare, current: () => void, workAllowed: () => void): Promise<AgentBuiltinFileResult> {
    workAllowed()
    if (this.calls.size >= 32 || this.calls.has(request.attempt_id)) return unavailable('CAPACITY_WAIT')
    const abort = new AbortController()
    const opened = Promise.resolve().then(async () => {
      const client = await this.connect()
      try {
        current()
        workAllowed()
        if (abort.signal.aborted) return unavailable()
      } catch (error) {
        client.close()
        throw error
      }
      return ExecutionDomainChannel.open(client, this.owner, {
        execution_id: 'builtin-file-' + request.attempt_id, profile_id: 'builtin-file-v1',
        workspace_id: 'default', task_workspace: request.task_workspace,
      }, {
        version: 2, argv: ['/opt/crabot-runtime/bin/node', helper, '--task-workspace'],
        cwd: '/workspace', env: {}, stdin_bytes: request.stdin_bytes,
      }, { inputBytes: 65536, outputBytes: 65536, checks: 8, pollMs: 100, openMs: 45000, closeMs: 45000 }, abort.signal)
    })
    const entry: FileCall = { owner, request, abort, opened, started: false, offset: 0, stderrBytes: 0,
      outcome: 'running', cleanup: 'pending' }
    this.calls.set(request.attempt_id, entry)
    try {
      entry.channel = await opened
      current()
      workAllowed()
      if (abort.signal.aborted) return unavailable()
      this.expire(entry, 7500)
      return { prepared: true }
    } catch (error) {
      void this.close(entry, 'outcome_unknown')
      const code = (error as { code?: string } | null)?.code
      return unavailable(['FORBIDDEN', 'CAPACITY_WAIT', 'NOT_READY', 'OUTCOME_UNKNOWN', 'SERVICE_UNAVAILABLE'].includes(code ?? '') ? code : undefined)
    }
  }

  private read(entry: FileCall, channel: ExecutionDomainChannel, offset: number): AgentBuiltinFileOutput {
    if (offset !== entry.offset || !entry.started) {
      void this.close(entry, 'outcome_unknown')
      return unavailable('OUTCOME_UNKNOWN')
    }
    let data_base64 = ''
    if (entry.outcome === 'running') {
      const stream = channel.stdout
      if (stream.errored || channel.stderr.errored || stream.destroyed && !stream.readableEnded
        || channel.stderr.destroyed && !channel.stderr.readableEnded) {
        void this.close(entry, 'outcome_unknown')
      } else {
        const bytes: Buffer | null = stream.read(Math.min(32768, stream.readableLength))
        if (bytes?.length) {
          if (entry.offset + bytes.length > BUILTIN_FILE_OUTPUT_BYTES) void this.close(entry, 'outcome_unknown')
          else {
            entry.offset += bytes.length
            data_base64 = bytes.toString('base64')
          }
        }
        if (entry.outcome === 'running' && stream.readableEnded && channel.stderr.readableEnded) {
          void this.close(entry, channel.exitCode === null ? 'outcome_unknown' : 'exited')
        }
      }
    }
    return { data_base64, next_offset: entry.offset, outcome: entry.outcome, exit_code: channel.exitCode, cleanup: entry.cleanup }
  }

  private expire(entry: FileCall, milliseconds: number): void {
    clearTimeout(entry.timer)
    entry.timer = setTimeout(() => {
      if (entry.cleanup !== 'pending') this.calls.delete(entry.request.attempt_id)
      else void this.close(entry, 'outcome_unknown')
    }, milliseconds)
    entry.timer.unref?.()
  }

  private close(entry: FileCall, outcome: Exclude<Outcome, 'running'>): Promise<boolean> {
    if (entry.closing) return entry.closing
    clearTimeout(entry.timer)
    entry.outcome = outcome
    entry.abort.abort()
    entry.channel?.revokeInput()
    entry.closing = entry.opened.then(async channel => {
      await channel.close()
      entry.cleanup = 'complete'
      return true
    }).catch(async () => {
      const stopped = !!entry.channel?.domainId && await this.recheckStop(entry.channel.domainId, entry.request.attempt_id)
      entry.cleanup = stopped ? 'complete' : 'unknown'
      return stopped
    }).finally(() => this.expire(entry, 60000))
    return entry.closing
  }

  private async recheckStop(domain_id: string, attempt_id: string): Promise<boolean> {
    await new Promise<void>(resolve => setTimeout(resolve, capacityWindowMs))
    let client: Client | undefined
    let timer: NodeJS.Timeout | undefined
    try {
      client = await this.connect()
      const connection = client
      timer = setTimeout(() => connection.close(), 20000)
      const status = await connection.call({ method: 'get_status' })
      if (!status || !('owner' in status) || status.owner?.instance_id !== this.owner.instance_id
        || status.owner.runtime_id !== this.owner.runtime_id) return false
      const expected = 'builtin-file-' + attempt_id
      const original = await connection.call({ method: 'get_domain', domain_id })
      if (!original || !('domain_id' in original) || original.domain_id !== domain_id || original.execution_id !== expected
        || original.prior_runtime !== false || original.stop_requested !== true) return false
      const stopped = await connection.call({ method: 'stop_domain', domain_id })
      return !!stopped && 'domain_id' in stopped && stopped.domain_id === domain_id && stopped.execution_id === expected
        && stopped.prior_runtime === false && stopped.stop_requested === true && stopped.state === 'stopped'
    } catch { return false }
    finally { clearTimeout(timer); client?.close() }
  }
}
