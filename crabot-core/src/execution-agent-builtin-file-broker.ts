import { isExecutionControlStatus } from './execution-control-status.js'
import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { BUILTIN_FILE_DOMAIN_CALLS, BUILTIN_FILE_OUTPUT_BYTES, WORKSPACE_GIT_OUTPUT_BYTES,
  parseAgentBuiltinFileRequest, parseWorkspaceGitInput, type AgentBuiltinFileOutput,
  type AgentBuiltinFileRequest, type AgentBuiltinFileResult } from 'crabot-shared'
import type { connectExecutionControl } from './execution-control-client.js'
import { controlUuid, workspaceGitExecutionPrefix } from './execution-control-protocol.js'
import { ExecutionDomainChannel } from './execution-domain-channel.js'
import type { ExecutionResourceOwner } from './execution-resource-types.js'

type Client = Awaited<ReturnType<typeof connectExecutionControl>>
type Prepare = Extract<AgentBuiltinFileRequest, { operation: 'prepare' }>
type Outcome = AgentBuiltinFileOutput['outcome']
const helper = '/opt/crabot-runtime/crabot-agent/dist/engine/tools/local-host-helper.js'
const gitHelper = '/opt/crabot-runtime/crabot-agent/dist/workers/harness/workspace-git-helper.js'
const capacityWindowMs = 1000
const idleMs = 6000
const reuseMs = 50000
const unavailable = (code = 'NOT_READY'): never => {
  throw Object.assign(new Error('Managed file execution is unavailable'), { code })
}

interface FileDomain {
  owner: object
  original: Prepare
  executionId: string
  abort: AbortController
  opened: Promise<ExecutionDomainChannel>
  channel?: ExecutionDomainChannel
  active?: FileCall
  operations: number
  stderrBytes: number
  admitUntil: number
  idleUntil: number
  idleTimer?: NodeJS.Timeout
  closing?: Promise<boolean>
}

interface FileCall {
  domain: FileDomain
  request: Prepare
  started: boolean
  offset: number
  responsePrefix?: Buffer
  exitCode: number | null
  outcome: Outcome
  cleanup: AgentBuiltinFileOutput['cleanup']
  timer?: NodeJS.Timeout
}

/** Each invocation is separately authorized. Only an idle domain for the exact Worker execution may be reused. */
export class ExecutionAgentBuiltinFileBroker {
  private readonly calls = new Map<string, FileCall>()
  private readonly domains = new Set<FileDomain>()

  constructor(private readonly connect: () => Promise<Client>, private readonly owner: ExecutionResourceOwner) {}

  async call(owner: object, input: unknown, current: () => void, workAllowed: () => void): Promise<AgentBuiltinFileResult> {
    current()
    const request = parseAgentBuiltinFileRequest(input)
    if (request.operation === 'prepare') return this.prepare(owner, request, current, workAllowed)
    const entry = this.calls.get(request.attempt_id)
    if (!entry || entry.domain.owner !== owner) return unavailable('FORBIDDEN')
    const domain = entry.domain
    if (request.operation === 'cancel') {
      // A delayed cancel from a completed call cannot interrupt another file operation.
      if (domain.active && domain.active !== entry) return { stopped: false }
      const stopped = await this.close(domain)
      current()
      return { stopped }
    }
    const channel = domain.channel
    if (!channel) return unavailable()
    if (request.operation === 'read') return { output: this.read(entry, channel, request.offset) }
    workAllowed()
    if (entry.started || domain.active !== entry || domain.abort.signal.aborted) return unavailable()
    const bytes = Buffer.from(request.input_json)
    if (bytes.length !== entry.request.stdin_bytes || createHash('sha256').update(bytes).digest('hex') !== entry.request.input_sha256) {
      void this.close(domain)
      return unavailable('INVALID_PARAMS')
    }
    const git = entry.request.inspection === 'workspace_git'
    if (git) {
      try { parseWorkspaceGitInput(request.input_json) } catch {
        void this.close(domain)
        return unavailable('INVALID_PARAMS')
      }
    } else if (entry.request.incarnation_id) {
      let callId: unknown
      try { callId = JSON.parse(request.input_json)?.call_id } catch { /* Invalid input below. */ }
      if (!controlUuid(callId)) {
        void this.close(domain)
        return unavailable('INVALID_PARAMS')
      }
      entry.responsePrefix = Buffer.from('{"protocol_version":1,"call_id":' + JSON.stringify(callId) + ',"ok":true,')
    }
    entry.started = true
    this.deadline(entry, git ? 5000 : 130000)
    try {
      await channel.assertCurrent()
      current()
      workAllowed()
      if (domain.active !== entry || domain.abort.signal.aborted) return unavailable()
      await new Promise<void>((resolve, reject) => channel.stdin.write(bytes, error => error ? reject(error) : resolve()))
      current()
      return { started: true }
    } catch {
      void this.close(domain)
      return unavailable('OUTCOME_UNKNOWN')
    }
  }

  revokeOwner(owner: object): void {
    for (const domain of this.domains) if (domain.owner === owner) void this.close(domain)
  }

  async drain(): Promise<void> {
    await Promise.all([...this.domains].map(domain => this.close(domain)))
  }

  private async prepare(owner: object, request: Prepare, current: () => void, workAllowed: () => void): Promise<AgentBuiltinFileResult> {
    workAllowed()
    if (this.calls.size >= 128 || this.calls.has(request.attempt_id)) return unavailable('CAPACITY_WAIT')
    let domain = request.incarnation_id ? [...this.domains].find(existing =>
      existing.owner === owner && existing.original.incarnation_id === request.incarnation_id
      && isDeepStrictEqual(existing.original.task_workspace, request.task_workspace)
      && !existing.active && this.mayRetain(existing) && performance.now() < existing.idleUntil) : undefined
    if (!domain) {
      if (this.domains.size >= 32) return unavailable('CAPACITY_WAIT')
      domain = this.open(owner, request, current, workAllowed)
      this.domains.add(domain)
    }
    clearTimeout(domain.idleTimer)
    const entry: FileCall = { domain, request, started: false, offset: 0,
      exitCode: null, outcome: 'running', cleanup: 'pending' }
    domain.active = entry
    domain.operations++
    domain.stderrBytes = 0
    this.calls.set(request.attempt_id, entry)
    try {
      await domain.opened
      current()
      workAllowed()
      if (domain.active !== entry || domain.abort.signal.aborted) return unavailable()
      this.deadline(entry, 7500)
      return { prepared: true }
    } catch (error) {
      void this.close(domain)
      const code = (error as { code?: string } | null)?.code
      return unavailable(['FORBIDDEN', 'CAPACITY_WAIT', 'NOT_READY', 'OUTCOME_UNKNOWN', 'SERVICE_UNAVAILABLE'].includes(code ?? '') ? code : undefined)
    }
  }

  private open(owner: object, request: Prepare, current: () => void, workAllowed: () => void): FileDomain {
    const abort = new AbortController()
    const git = request.inspection === 'workspace_git'
    const executionId = (git ? workspaceGitExecutionPrefix : 'builtin-file-') + request.attempt_id
    const limits = { inputBytes: 65536, outputBytes: 65536, checks: 8, pollMs: 100, openMs: 45000, closeMs: 45000 }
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
      const argv = git ? ['/opt/crabot-runtime/bin/node', gitHelper]
        : ['/opt/crabot-runtime/bin/node', helper, request.incarnation_id ? '--task-workspace-stream' : '--task-workspace']
      const program = { argv, cwd: '/workspace', env: {} }
      const channel = await ExecutionDomainChannel.open(client, this.owner, {
        execution_id: executionId, profile_id: git ? 'workspace-git-v1' : 'builtin-file-v1',
        workspace_id: 'default', task_workspace: request.task_workspace,
      }, request.incarnation_id ? { version: 1, ...program } : { version: 2, ...program, stdin_bytes: request.stdin_bytes }, limits, abort.signal)
      domain.channel = channel
      domain.admitUntil = performance.now() + reuseMs
      channel.stderr.on('data', (data: Buffer) => {
        domain.stderrBytes += data.length
        if (domain.stderrBytes > 65536) void this.close(domain)
      })
      channel.stdout.on('readable', () => {
        if (!domain.active?.started && channel.stdout.readableLength) void this.close(domain)
      })
      channel.stdout.on('end', () => {
        if (!domain.active) void this.close(domain)
      })
      return channel
    })
    const domain: FileDomain = { owner, original: request, executionId, abort, opened,
      operations: 0, stderrBytes: 0, admitUntil: 0, idleUntil: 0 }
    return domain
  }

  private read(entry: FileCall, channel: ExecutionDomainChannel, offset: number): AgentBuiltinFileOutput {
    const domain = entry.domain
    if (offset !== entry.offset || !entry.started) {
      if (domain.active === entry) void this.close(domain)
      return unavailable('OUTCOME_UNKNOWN')
    }
    let data_base64 = ''
    if (entry.outcome === 'running') {
      const stream = channel.stdout
      if (stream.errored || channel.stderr.errored || stream.destroyed && !stream.readableEnded
        || channel.stderr.destroyed && !channel.stderr.readableEnded) {
        void this.close(domain)
      } else {
        const bytes: Buffer | null = stream.read(Math.min(32768, stream.readableLength))
        if (bytes?.length) {
          const end = entry.offset + bytes.length
          const prefix = entry.responsePrefix
          const missing = prefix ? Math.max(0, prefix.length - entry.offset) : 0
          const newline = prefix ? bytes.indexOf(10) : -1
          const invalidPrefix = prefix && missing > 0 && !bytes.subarray(0, missing).equals(prefix.subarray(entry.offset, end))
          const invalidEnd = newline >= 0 && (newline !== bytes.length - 1 || stream.readableLength !== 0)
          const limit = entry.request.inspection === 'workspace_git' ? WORKSPACE_GIT_OUTPUT_BYTES : BUILTIN_FILE_OUTPUT_BYTES
          if (end > limit || invalidPrefix || invalidEnd) {
            void this.close(domain)
          } else {
            entry.offset = end
            data_base64 = bytes.toString('base64')
            if (newline >= 0) this.completeStreamCall(entry)
          }
        }
        if (entry.outcome === 'running' && stream.readableEnded && channel.stderr.readableEnded) {
          entry.exitCode = entry.responsePrefix ? null : channel.exitCode
          if (entry.exitCode !== null) entry.outcome = 'exited'
          void this.close(domain)
        }
      }
    }
    return { data_base64, next_offset: entry.offset, outcome: entry.outcome, exit_code: entry.exitCode, cleanup: entry.cleanup }
  }

  private mayRetain(domain: FileDomain): boolean {
    const channel = domain.channel
    return !!channel && !domain.closing && !channel.stdout.destroyed && !channel.stdout.readableEnded
      && !channel.stderr.destroyed && !channel.stderr.readableEnded && channel.stdout.readableLength === 0
      && domain.operations < BUILTIN_FILE_DOMAIN_CALLS && performance.now() < domain.admitUntil
  }

  private completeStreamCall(entry: FileCall): void {
    const domain = entry.domain
    entry.outcome = 'exited'
    entry.exitCode = 0
    if (!this.mayRetain(domain)) {
      void this.close(domain)
      return
    }
    entry.cleanup = 'retained'
    this.expireReceipt(entry)
    domain.active = undefined
    const now = performance.now()
    domain.idleUntil = Math.min(now + idleMs, domain.admitUntil)
    domain.idleTimer = setTimeout(() => void this.close(domain), Math.max(0, domain.idleUntil - now))
    domain.idleTimer.unref?.()
  }

  private deadline(entry: FileCall, milliseconds: number): void {
    clearTimeout(entry.timer)
    entry.timer = setTimeout(() => void this.close(entry.domain), milliseconds)
    entry.timer.unref?.()
  }

  private expireReceipt(entry: FileCall): void {
    clearTimeout(entry.timer)
    entry.timer = setTimeout(() => {
      if (this.calls.get(entry.request.attempt_id) === entry) this.calls.delete(entry.request.attempt_id)
    }, 60000)
    entry.timer.unref?.()
  }

  private close(domain: FileDomain): Promise<boolean> {
    if (domain.closing) return domain.closing
    const entry = domain.active
    clearTimeout(domain.idleTimer)
    if (entry) {
      clearTimeout(entry.timer)
      if (entry.outcome === 'running') entry.outcome = 'outcome_unknown'
    }
    domain.closing = domain.opened.then(async channel => {
      await channel.close()
      return true
    }).catch(async () => !!domain.channel?.domainId && this.recheckStop(domain.channel.domainId, domain.executionId))
      .then(stopped => {
        if (entry) {
          entry.cleanup = stopped ? 'complete' : 'unknown'
          this.expireReceipt(entry)
        }
        return stopped
      }).finally(() => {
        domain.active = undefined
        this.domains.delete(domain)
      })
    domain.abort.abort()
    domain.channel?.revokeInput()
    return domain.closing
  }

  private async recheckStop(domain_id: string, execution_id: string): Promise<boolean> {
    await new Promise<void>(resolve => setTimeout(resolve, capacityWindowMs))
    let client: Client | undefined
    let timer: NodeJS.Timeout | undefined
    try {
      client = await this.connect()
      const connection = client
      timer = setTimeout(() => connection.close(), 20000)
      const status = await connection.call({ method: 'get_status' })
      if (!isExecutionControlStatus(status) || status.owner.instance_id !== this.owner.instance_id
        || status.owner.runtime_id !== this.owner.runtime_id) return false
      const original = await connection.call({ method: 'get_domain', domain_id })
      if (!original || !('domain_id' in original) || original.domain_id !== domain_id || original.execution_id !== execution_id
        || original.prior_runtime !== false || original.stop_requested !== true) return false
      const stopped = await connection.call({ method: 'stop_domain', domain_id })
      const complete=!!stopped && 'domain_id' in stopped && stopped.domain_id === domain_id && stopped.execution_id === execution_id
        && stopped.prior_runtime === false && stopped.stop_requested === true && stopped.state === 'stopped'
      if(complete) {
        try{await connection.consumeStopped?.(stopped,Date.now())}catch{ /* Business stop is known; metadata remains pending. */ }
      }
      return complete
    } catch { return false }
    finally { clearTimeout(timer); client?.close() }
  }
}
