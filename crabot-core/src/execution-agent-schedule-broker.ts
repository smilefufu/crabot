import { createHash, randomUUID } from 'node:crypto'
import { finished } from 'node:stream/promises'
import {
  isAgentScheduleScriptDomain, parseAgentScheduleScriptRequest, type AgentScheduleScriptDomain,
  type AgentScheduleScriptOutcome, type AgentScheduleScriptRequest, type AgentScheduleScriptResult,
} from 'crabot-shared'
import type { connectExecutionControl } from './execution-control-client.js'
import { ExecutionDomainChannel } from './execution-domain-channel.js'
import type { ExecutionResourceOwner } from './execution-resource-types.js'
import type { ExecutionControlDomain } from './execution-control-types.js'

type Client = Awaited<ReturnType<typeof connectExecutionControl>>
type Prepare = Extract<AgentScheduleScriptRequest, { operation: 'prepare' }>
type Kind = AgentScheduleScriptOutcome['kind']
const maxOutputBytes = 1024 * 1024
const outputTailBytes = 50000
const unavailable = (code = 'NOT_READY'): never => {
  throw Object.assign(new Error('Managed schedule script execution is unavailable'), { code })
}

function boundedTail(bytes: Buffer): Buffer {
  let start = Math.max(0, bytes.length - outputTailBytes)
  while (start < bytes.length && (bytes[start] & 0xc0) === 0x80) start++
  return bytes.subarray(start)
}

interface Run {
  owner: object
  handle: string
  request: Prepare
  abort: AbortController
  opened: Promise<ExecutionDomainChannel>
  channel?: ExecutionDomainChannel
  domain?: AgentScheduleScriptDomain
  claimed: boolean
  preparedTimer?: NodeJS.Timeout
  closing?: Promise<boolean>
}

/** The scheduler supplies frozen bytes. This broker owns the domain, never task delivery. */
export class ExecutionAgentScheduleBroker {
  private readonly runs = new Map<string, Run>()

  constructor(private readonly connect: () => Promise<Client>, private readonly owner: ExecutionResourceOwner) {}

  async call(owner: object, input: unknown, current: () => void, workAllowed: () => void): Promise<AgentScheduleScriptResult> {
    current()
    const request = parseAgentScheduleScriptRequest(input)
    switch (request.operation) {
      case 'prepare':
        workAllowed()
        return this.prepare(owner, request, current, workAllowed)
      case 'run': {
        workAllowed()
        const run = [...this.runs.values()].find(item => item.handle === request.handle_id && item.owner === owner)
        if (!run || !run.channel || !run.domain || run.claimed || run.abort.signal.aborted) return unavailable('NOT_READY')
        run.claimed = true
        clearTimeout(run.preparedTimer)
        const source = Buffer.from(request.source, 'utf8')
        if (source.length !== run.request.stdin_bytes || createHash('sha256').update(source).digest('hex') !== run.request.source_sha256) {
          void this.cancel(run)
          return unavailable('INVALID_PARAMS')
        }
        return { outcome: await this.run(run, run.channel, source, current, workAllowed) }
      }
      case 'cancel': {
        const run = this.runs.get(request.preparation_id)
        if (run && run.owner === owner) void this.cancel(run)
        return { cancelled: true }
      }
      case 'reconcile':
        return { stopped: await this.reconcile(request.domain, current, true) }
    }
  }

  revokeOwner(owner: object): void {
    for (const run of this.runs.values()) if (run.owner === owner) this.revoke(run)
  }

  retireOwner(owner: object): void {
    for (const run of this.runs.values()) if (run.owner === owner) void this.cancel(run)
  }

  async drain(): Promise<void> {
    await Promise.all([...this.runs.values()].map(run => this.cancel(run)))
  }

  private async prepare(owner: object, request: Prepare, current: () => void, workAllowed: () => void): Promise<AgentScheduleScriptResult> {
    if (this.runs.size >= 32 || this.runs.has(request.preparation_id)) return unavailable('CAPACITY_WAIT')
    const executionId = 'schedule-script-' + randomUUID()
    const abort = new AbortController()
    const opened = Promise.resolve().then(async () => {
      current()
      workAllowed()
      if (abort.signal.aborted) return unavailable()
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
        execution_id: executionId, profile_id: 'schedule-script-v1', workspace_id: 'default',
      }, {
        version: 2, argv: ['/bin/bash', '--noprofile', '--norc', '-s'], cwd: '/workspace', env: {},
        stdin_bytes: request.stdin_bytes,
      }, { inputBytes: 65536, outputBytes: 65536, checks: 8, pollMs: 100, openMs: 45000, closeMs: 45000 }, abort.signal)
    })
    const run: Run = { owner, handle: randomUUID(), request, abort, opened, claimed: false }
    this.runs.set(request.preparation_id, run)
    try {
      run.channel = await opened
      current()
      workAllowed()
      if (abort.signal.aborted) return unavailable()
      const domain = { domain_id: run.channel.domainId, execution_id: executionId }
      if (!isAgentScheduleScriptDomain(domain)) return unavailable('OUTCOME_UNKNOWN')
      run.domain = domain
      run.preparedTimer = setTimeout(() => { void this.cancel(run) }, 7500)
      return { prepared: true, handle_id: run.handle, domain }
    } catch (error) {
      void this.cancel(run)
      const code = (error as { code?: string } | null)?.code
      return unavailable(['FORBIDDEN', 'CAPACITY_WAIT', 'OUTCOME_UNKNOWN', 'SERVICE_UNAVAILABLE'].includes(code ?? '') ? code : undefined)
    }
  }

  private async run(run: Run, channel: ExecutionDomainChannel, source: Buffer, current: () => void,
    workAllowed: () => void): Promise<AgentScheduleScriptOutcome> {
    let kind: Kind = 'exit'
    let stdoutBytes = 0, stderrBytes = 0, nonWhitespace = false
    let tail: Buffer = Buffer.alloc(0)
    const text = new TextDecoder('utf-8')
    const stop = (reason: Kind) => {
      if (kind === 'exit') kind = reason
      void this.cancel(run)
    }
    const capture = (stream: 'stdout' | 'stderr', bytes: Buffer) => {
      if (stream === 'stdout') {
        stdoutBytes += bytes.length
        if (!nonWhitespace) nonWhitespace = /\S/.test(text.decode(bytes, { stream: true }))
      } else stderrBytes += bytes.length
      tail = boundedTail(Buffer.concat([tail, bytes]))
      if (stdoutBytes > maxOutputBytes || stderrBytes > maxOutputBytes) stop('output_limit')
    }
    const ended = Promise.all([finished(channel.stdout, { cleanup: true }), finished(channel.stderr, { cleanup: true })])
    void ended.catch(() => {})
    const stdout = (bytes: Buffer) => capture('stdout', bytes)
    const stderr = (bytes: Buffer) => capture('stderr', bytes)
    channel.stdout.on('data', stdout)
    channel.stderr.on('data', stderr)
    const timer = setTimeout(() => stop('timed_out'), run.request.timeout_seconds * 1000)
    try {
      await channel.assertCurrent()
      current()
      workAllowed()
      if (run.abort.signal.aborted) return unavailable()
      await new Promise<void>((resolve, reject) => channel.stdin.write(source, error => error ? reject(error) : resolve()))
      await ended
      if (channel.exitCode === null) kind = 'outcome_unknown'
    } catch {
      if (kind === 'exit') kind = run.abort.signal.aborted ? 'aborted' : 'outcome_unknown'
    } finally {
      clearTimeout(timer)
      channel.stdout.off('data', stdout)
      channel.stderr.off('data', stderr)
    }
    const cleanup = await this.cancel(run) || (run.domain !== undefined && await this.reconcile(run.domain, current, false))
    current()
    // A replacement character can occupy more bytes than the invalid input it represents.
    const outputTail = boundedTail(Buffer.from(tail.toString('utf8'))).toString('utf8')
    return { kind, exit_code: channel.exitCode, stdout_bytes: stdoutBytes, stderr_bytes: stderrBytes,
      stdout_has_non_whitespace: nonWhitespace || /\S/.test(text.decode()), output_tail: outputTail,
      cleanup: cleanup ? 'complete' : 'unknown' }
  }

  private revoke(run: Run): void {
    clearTimeout(run.preparedTimer)
    run.abort.abort()
    run.channel?.revokeInput()
  }

  private cancel(run: Run): Promise<boolean> {
    if (run.closing) return run.closing
    this.revoke(run)
    run.closing = run.opened.then(async channel => {
      await channel.close()
      this.forget(run)
      return true
    }).catch(() => {
      if (!run.domain) this.forget(run)
      return false
    })
    return run.closing
  }

  private async reconcile(domain: AgentScheduleScriptDomain, current: () => void, allowInitialStop: boolean): Promise<boolean> {
    let client: Client | undefined
    try {
      client = await this.connect()
      current()
      const result = await client.call({ method: 'get_domain', domain_id: domain.domain_id })
      current()
      if (!result || !('domain_id' in result) || result.domain_id !== domain.domain_id || result.execution_id !== domain.execution_id) return false
      const terminal = result.state === 'stopped' && result.stop_requested === true
      const initial = allowInitialStop && result.state !== 'stopped' && result.stop_requested === false
      if (!terminal && !initial) return false
      // A stopped domain can still own a sealed work slot until Root retires it.
      const stopped = await client.call({ method: 'stop_domain', domain_id: domain.domain_id })
      current()
      const complete=this.observedStopped(stopped, domain)
      if(complete) {
        try{await client.consumeStopped?.(stopped as ExecutionControlDomain,Date.now())}catch{ /* Business stop is known; metadata remains pending. */ }
      }
      return complete
    } catch { return false }
    finally { client?.close() }
  }

  private observedStopped(result: Awaited<ReturnType<Client['call']>>, domain: AgentScheduleScriptDomain): boolean {
    if (!result || !('domain_id' in result) || result.domain_id !== domain.domain_id || result.execution_id !== domain.execution_id
      || result.state !== 'stopped' || result.stop_requested !== true) return false
    for (const run of this.runs.values()) {
      if (run.domain?.domain_id === domain.domain_id) this.forget(run)
    }
    return true
  }

  private forget(run: Run): void {
    if (this.runs.get(run.request.preparation_id) === run) this.runs.delete(run.request.preparation_id)
  }
}
