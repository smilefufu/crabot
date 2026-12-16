import { createHash } from 'node:crypto'
import {
  isAgentBuiltinShellDomain, parseAgentBuiltinShellRequest,
  type AgentBuiltinShellDomain, type AgentBuiltinShellOutput, type AgentBuiltinShellRequest, type AgentBuiltinShellResult,
} from 'crabot-shared'
import type { connectExecutionControl } from './execution-control-client.js'
import { ExecutionDomainChannel } from './execution-domain-channel.js'
import type { ExecutionResourceOwner } from './execution-resource-types.js'

type Client = Awaited<ReturnType<typeof connectExecutionControl>>
type Prepare = Extract<AgentBuiltinShellRequest, { operation: 'prepare' }>
export type AgentBuiltinShellChannel = Pick<ExecutionDomainChannel,
  'domainId' | 'stdin' | 'stdout' | 'stderr' | 'exitCode' | 'assertCurrent' | 'revokeInput' | 'close'>

/** Only the execution owner for this instance may provide this private backend. */
export interface NativeAgentBuiltinShellBackend {
  open(request: Prepare, executionId: string, current: () => void, workAllowed: () => void, signal: AbortSignal): Promise<AgentBuiltinShellChannel>
  confirmStopped(domain: AgentBuiltinShellDomain, current: () => void): Promise<boolean>
}
type Outcome = AgentBuiltinShellOutput['outcome']
const maxStreamBytes = 1024 * 1024
const maxReadBytes = 32768
const shellProgram = "IFS= read -r -d '' source || :\nexec /bin/bash --noprofile --norc -c \"$source\" </dev/null"
const unavailable = (code = 'NOT_READY'): never => {
  throw Object.assign(new Error('Managed Bash is unavailable'), { code })
}

interface ShellCall {
  owner: object
  request: Prepare
  abort: AbortController
  opened: Promise<AgentBuiltinShellChannel>
  domain?: AgentBuiltinShellDomain
  channel?: AgentBuiltinShellChannel
  started: boolean
  offset: number
  bytes: { stdout: number; stderr: number }
  outcome: Outcome
  cleanup: AgentBuiltinShellOutput['cleanup']
  closing?: Promise<boolean>
  expiry?: NodeJS.Timeout
}

/** Owns independent Bash calls. A foreground promotion does not create another execution. */
export class ExecutionAgentBuiltinShellBroker {
  private readonly calls = new Map<string, ShellCall>()

  constructor(private readonly backend: (() => Promise<Client>) | NativeAgentBuiltinShellBackend, private readonly owner: ExecutionResourceOwner) {}

  async call(owner: object, input: unknown, current: () => void, workAllowed: () => void): Promise<AgentBuiltinShellResult> {
    current()
    const request = parseAgentBuiltinShellRequest(input)
    if (request.operation === 'prepare') return this.prepare(owner, request, current, workAllowed)
    if (request.operation === 'reconcile') return { stopped: await this.reconcile(request.domain, current) }
    const entry = this.calls.get(request.attempt_id)
    if (!entry || entry.owner !== owner) return unavailable('FORBIDDEN')
    if (request.operation === 'cancel') {
      const stopped = await this.close(entry, 'aborted')
      current()
      return { stopped }
    }
    if (!entry.channel) return unavailable()
    if (request.operation === 'read') return { output: this.read(entry, entry.channel, request.offset) }
    workAllowed()
    if (entry.started || entry.abort.signal.aborted) return unavailable()
    const source = Buffer.from(request.source, 'utf8')
    if (source.length !== entry.request.stdin_bytes || createHash('sha256').update(source).digest('hex') !== entry.request.source_sha256) {
      void this.close(entry, 'aborted')
      return unavailable('INVALID_PARAMS')
    }
    entry.started = true
    try {
      await entry.channel.assertCurrent()
      current()
      workAllowed()
      if (entry.abort.signal.aborted) return unavailable()
      await new Promise<void>((resolve, reject) => entry.channel!.stdin.write(source, error => error ? reject(error) : resolve()))
      current()
      this.expireAfter(entry, 30000)
      return { started: true }
    } catch {
      void this.close(entry, 'outcome_unknown')
      return unavailable('OUTCOME_UNKNOWN')
    }
  }

  revokeOwner(owner: object): void {
    for (const entry of this.calls.values()) if (entry.owner === owner) void this.close(entry, 'aborted')
  }

  async drain(): Promise<void> {
    await Promise.all([...this.calls.values()].map(entry => this.close(entry, 'aborted')))
  }

  private async prepare(owner: object, request: Prepare, current: () => void, workAllowed: () => void): Promise<AgentBuiltinShellResult> {
    workAllowed()
    if (this.calls.size >= 32 || this.calls.has(request.attempt_id)) return unavailable('CAPACITY_WAIT')
    const execution_id = 'builtin-shell-' + request.attempt_id
    const abort = new AbortController()
    const opened = Promise.resolve().then(async () => {
      const verify = () => {
        current()
        workAllowed()
        if (abort.signal.aborted) return unavailable()
      }
      if (typeof this.backend !== 'function') {
        verify()
        return this.backend.open(request, execution_id, current, workAllowed, abort.signal)
      }
      const client = await this.backend()
      try { verify() } catch (error) {
        client.close()
        throw error
      }
      return ExecutionDomainChannel.open(client, this.owner, { execution_id, profile_id: 'builtin-shell-v1',
        workspace_id: 'default', task_workspace: request.task_workspace },
      { version: 2, argv: ['/bin/bash', '--noprofile', '--norc', '-c', shellProgram], cwd: '/workspace',
        env: {}, stdin_bytes: request.stdin_bytes },
      { inputBytes: 65536, outputBytes: 65536, checks: 8, pollMs: 100, openMs: 45000, closeMs: 45000 }, abort.signal)
    })
    const entry: ShellCall = { owner, request, abort, opened, started: false, offset: 0,
      bytes: { stdout: 0, stderr: 0 }, outcome: 'running', cleanup: 'pending' }
    this.calls.set(request.attempt_id, entry)
    try {
      entry.channel = await opened
      current()
      workAllowed()
      if (entry.abort.signal.aborted) return unavailable()
      const domain = { domain_id: entry.channel.domainId, execution_id }
      if (!isAgentBuiltinShellDomain(domain)) return unavailable('OUTCOME_UNKNOWN')
      entry.domain = domain
      this.expireAfter(entry, 7500)
      return { prepared: true, domain }
    } catch (error) {
      void this.close(entry, 'aborted')
      const code = (error as { code?: string } | null)?.code
      return unavailable(['FORBIDDEN', 'CAPACITY_WAIT', 'NOT_READY', 'OUTCOME_UNKNOWN', 'SERVICE_UNAVAILABLE'].includes(code ?? '') ? code : undefined)
    }
  }

  private read(entry: ShellCall, channel: AgentBuiltinShellChannel, offset: number): AgentBuiltinShellOutput {
    if (offset !== entry.offset || !entry.started) {
      void this.close(entry, 'outcome_unknown')
      return unavailable('OUTCOME_UNKNOWN')
    }
    const chunks: AgentBuiltinShellOutput['chunks'] = []
    let remaining = maxReadBytes
    if (entry.outcome === 'running') {
      this.expireAfter(entry, 30000)
      for (const name of ['stdout', 'stderr'] as const) {
        const stream = channel[name]
        if (stream.errored || (!stream.readableEnded && stream.destroyed)) {
          void this.close(entry, 'outcome_unknown')
          break
        }
        const bytes: Buffer | null = stream.read(Math.min(remaining, stream.readableLength))
        if (!bytes?.length) continue
        const capped = bytes.subarray(0, maxStreamBytes - entry.bytes[name])
        if (capped.length) chunks.push({ stream: name, data_base64: capped.toString('base64') })
        entry.bytes[name] += capped.length
        entry.offset += capped.length
        remaining -= bytes.length
        if (capped.length !== bytes.length) {
          void this.close(entry, 'output_limit')
          break
        }
      }
      if (entry.outcome === 'running' && channel.stdout.readableEnded && channel.stderr.readableEnded) {
        void this.close(entry, channel.exitCode === null ? 'outcome_unknown' : 'exited')
      }
    }
    return { chunks, next_offset: entry.offset, outcome: entry.outcome, exit_code: channel.exitCode, cleanup: entry.cleanup }
  }

  private expireAfter(entry: ShellCall, milliseconds: number): void {
    clearTimeout(entry.expiry)
    entry.expiry = setTimeout(() => {
      if (entry.cleanup === 'complete') this.forget(entry)
      else void this.close(entry, 'aborted')
    }, milliseconds)
    entry.expiry.unref?.()
  }

  private close(entry: ShellCall, reason: Exclude<Outcome, 'running'>): Promise<boolean> {
    if (entry.closing) return entry.closing
    clearTimeout(entry.expiry)
    entry.outcome = reason
    entry.abort.abort()
    entry.channel?.revokeInput()
    entry.closing = entry.opened.then(async channel => {
      await channel.close()
      entry.cleanup = 'complete'
      this.expireAfter(entry, 60000)
      return true
    }).catch(() => {
      entry.cleanup = 'unknown'
      if (!entry.domain) this.forget(entry)
      return false
    })
    return entry.closing
  }

  private async reconcile(domain: AgentBuiltinShellDomain, current: () => void): Promise<boolean> {
    let client: Client | undefined
    try {
      if (typeof this.backend !== 'function') {
        current()
        const stopped = await this.backend.confirmStopped(domain, current)
        current()
        if (stopped !== true) return false
        this.forgetStopped(domain)
        return true
      }
      client = await this.backend()
      current()
      const found = await client.call({ method: 'get_domain', domain_id: domain.domain_id })
      current()
      if (!found || !('domain_id' in found) || found.domain_id !== domain.domain_id || found.execution_id !== domain.execution_id
        || (found.state !== 'stopped' && found.stop_requested)) return false
      const stopped = await client.call({ method: 'stop_domain', domain_id: domain.domain_id })
      current()
      if (!stopped || !('domain_id' in stopped) || stopped.domain_id !== domain.domain_id || stopped.execution_id !== domain.execution_id
        || stopped.state !== 'stopped' || !stopped.stop_requested) return false
      this.forgetStopped(domain)
      try{await client.consumeStopped?.(stopped,Date.now())}catch{ /* Retain only the metadata handle; business stop is confirmed. */ }
      return true
    } catch {
      return false
    } finally {
      client?.close()
    }
  }

  private forgetStopped(domain: AgentBuiltinShellDomain): void {
    for (const entry of this.calls.values()) {
      if (entry.domain?.domain_id === domain.domain_id && entry.domain.execution_id === domain.execution_id) this.forget(entry)
    }
  }

  private forget(entry: ShellCall): void {
    clearTimeout(entry.expiry)
    if (this.calls.get(entry.request.attempt_id) === entry) this.calls.delete(entry.request.attempt_id)
  }
}
