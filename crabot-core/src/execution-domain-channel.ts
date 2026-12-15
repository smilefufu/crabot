import { isExecutionControlStatus } from './execution-control-status.js'
import { Readable, Writable } from 'node:stream'
import type { connectExecutionControl } from './execution-control-client.js'
import type { ExecutionControlCreateRequest, ExecutionControlDomain, ExecutionControlResult } from './execution-control-types.js'
import type { ExecutionResourceOwner } from './execution-resource-types.js'
import type { ExecutionWorkloadRequest } from './execution-workload-types.js'
import { controlId, controlUuid, ExecutionControlError, parseExecutionDomainCreation, validateExecutionOutput } from './execution-control-protocol.js'
import { encodeExecutionWorkloadRequest } from './execution-workload.js'

type Client = Awaited<ReturnType<typeof connectExecutionControl>>
type Command = Parameters<Client['call']>[0]
type Creation = Omit<ExecutionControlCreateRequest, 'version' | 'id' | 'generation' | 'method'>
interface Limits { inputBytes: number; outputBytes: number; pollMs: number; openMs: number; closeMs: number; checks: number }
type WriteCallback = (error?: Error | null) => void
const failure = (error: unknown): ExecutionControlError => new ExecutionControlError(error instanceof ExecutionControlError ? error.code : 'SERVICE_UNAVAILABLE')
const wait = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))
const maxIdlePollMs = 1000
const controlCapacityWindowMs = 1000

/** Owns one authenticated Root connection and one original domain, never a host process or platform key. */
export class ExecutionDomainChannel {
  readonly stdin: Writable
  readonly stdout: Readable
  readonly stderr: Readable
  private phase: 'opening' | 'open' | 'failed' | 'closing' | 'closed' = 'opening'
  private domain?: ExecutionControlDomain
  private sequence = 0
  private offset = 0
  private active = 0
  private checking = 0
  private verification = Promise.resolve()
  private nextVerificationAt = 0
  private pumping = false
  private scheduled = false
  private outputTimer?: NodeJS.Timeout
  private outputPollMs: number
  private nextOutputReadAt = 0
  private outputReadEnabled = true
  private waitingForReadCapacity = false
  private ended = false
  private observedExit: number | null = null
  private openingUntil: number | null = null
  private createCapacityRejected = false
  private disposed = false
  private confirmedStop = false
  private closing?: Promise<void>

  private constructor(private readonly client: Client, private readonly owner: ExecutionResourceOwner,
    private readonly creation: Creation, private readonly limits: Limits, private readonly verifyInput?: () => void) {
    this.outputPollMs = limits.pollMs
    this.stdout = new DomainOutput(limits.outputBytes, () => this.scheduleRead())
    this.stderr = new DomainOutput(limits.outputBytes, () => this.scheduleRead())
    this.stdin = new DomainInput(limits.inputBytes, bytes => this.send(bytes))
    // Failures can arrive before an SDK installs its stream listeners. Never print payload/errors.
    for (const stream of [this.stdin, this.stdout, this.stderr]) stream.on('error', () => {})
    this.stdin.on('error', error => this.fail(error))
    for (const stream of [this.stdin, this.stdout, this.stderr]) stream.on('close', () => {
      if (this.phase === 'open' && !this.ended) this.fail(new ExecutionControlError('OUTCOME_UNKNOWN'))
    })
  }

  static async open(client: Client, owner: ExecutionResourceOwner, creation: Creation, launch: ExecutionWorkloadRequest, limits: Limits, signal?: AbortSignal,
    onPreparing?: (channel: ExecutionDomainChannel) => void, verifyInput?: () => void): Promise<ExecutionDomainChannel> {
    let channel: ExecutionDomainChannel | undefined, timer: NodeJS.Timeout | undefined, cancel: (() => void) | undefined
    try {
      if (signal?.aborted) throw new ExecutionControlError('NOT_READY')
      if (![limits.inputBytes, limits.outputBytes, limits.pollMs, limits.openMs, limits.closeMs, limits.checks].every(n => Number.isSafeInteger(n) && n > 0)
        || limits.inputBytes > 1048576 || limits.outputBytes > 1048576 || limits.pollMs > 1000
        || limits.openMs > 2147483647 || limits.closeMs > 2147483647 || limits.checks > 128
        || Object.keys(owner).sort().join(',') !== 'instance_id,runtime_id'
        || !/^[a-f0-9]{64}$/.test(owner.instance_id) || !/^[a-f0-9]{64}$/.test(owner.runtime_id)) throw new ExecutionControlError('INVALID_REQUEST')
      const verifiedCreation = parseExecutionDomainCreation(creation)
      let frame: Buffer
      try { frame = encodeExecutionWorkloadRequest(launch) } catch { throw new ExecutionControlError('INVALID_REQUEST') }
      if (frame.length > limits.inputBytes) throw new ExecutionControlError('CAPACITY_WAIT')
      channel = new ExecutionDomainChannel(client, { ...owner }, structuredClone(verifiedCreation), { ...limits }, verifyInput)
      const current = channel
      onPreparing?.(current)
      // Only preparation owns this signal; published service cancellation is separate.
      cancel = () => { void current.close().catch(() => {}) }
      signal?.addEventListener('abort', cancel, { once: true })
      if (signal?.aborted) cancel()
      current.openingUntil = Date.now() + limits.openMs
      timer = setTimeout(() => { current.fail(new ExecutionControlError('OUTCOME_UNKNOWN')); current.disposeClient() }, limits.openMs)
      await current.ownerReady()
      const created = await current.createDomain()
      if (created.prior_runtime) throw new ExecutionControlError('STALE_INSTANCE')
      current.domain = created
      current.operating()
      while (current.domain.state === 'preparing') {
        await wait(limits.pollMs); current.operating()
        current.domain = current.domainResult(await current.call({ method: 'get_domain', domain_id: current.domain.domain_id }))
        current.operating()
      }
      current.phase = 'open'
      await current.send(frame)
      current.openForInput()
      current.openingUntil = null
      return current
    } catch (error) {
      clearTimeout(timer)
      const cleanupFailed = channel ? await channel.close().then(() => false, () => true) : false
      if (!channel) client.close()
      if (channel && (channel.sequence > 0 || channel.createCapacityRejected && cleanupFailed)) {
        throw new ExecutionControlError('OUTCOME_UNKNOWN')
      }
      throw failure(error)
    } finally { clearTimeout(timer); if (cancel) signal?.removeEventListener('abort', cancel) }
  }

  get exitCode(): number | null { return this.observedExit }
  get domainId(): string | undefined { return this.domain?.domain_id }
  get stopConfirmed(): boolean { return this.phase === 'closed' && this.confirmedStop }

  /** Serializes only short fresh proofs, not MCP/business requests; one private writer slot is reserved. */
  assertCurrent = (): Promise<void> => this.verify(false)

  /** For request/reply payloads that cannot produce meaningful unsolicited output. */
  setOutputReadEnabled(enabled: boolean): void {
    if (this.outputReadEnabled === enabled) return
    this.outputReadEnabled = enabled
    if (enabled) this.scheduleRead()
    else if (!this.waitingForReadCapacity) this.clearOutputTimer()
  }

  /** Withdraw queued and future input without claiming exit or issuing a service stop. */
  revokeInput(): void { this.fail(new ExecutionControlError('STALE_INSTANCE')) }

  close(): Promise<void> {
    if (this.closing) return this.closing
    this.phase = 'closing'
    this.clearOutputTimer()
    this.stdin.destroy(); this.stdout.destroy(); this.stderr.destroy()
    this.closing = Promise.resolve().then(async () => {
      const deadline = Date.now() + this.limits.closeMs
      const timer = setTimeout(() => this.disposeClient(), this.limits.closeMs)
      let consumed:ExecutionControlDomain|undefined
      try {
        while (this.active||this.checking||this.pumping) { if (Date.now() >= deadline) throw new ExecutionControlError('OUTCOME_UNKNOWN'); await wait(this.limits.pollMs) }
        if (!this.domain && this.createCapacityRejected) this.domain = await this.failedCapacityDomain()
        if (!this.domain) return
        let domain = this.domainResult(await this.call({ method: 'stop_domain', domain_id: this.domain.domain_id }))
        while (domain.state !== 'stopped') {
          if (Date.now() >= deadline) throw new ExecutionControlError('OUTCOME_UNKNOWN')
          await wait(this.limits.pollMs)
          domain = this.domainResult(await this.call({ method: 'get_domain', domain_id: this.domain.domain_id }))
        }
        if (this.createCapacityRejected && (domain.prior_runtime || !domain.stop_requested)) {
          throw new ExecutionControlError('OUTCOME_UNKNOWN')
        }
        consumed=domain
      } catch { throw new ExecutionControlError('OUTCOME_UNKNOWN') }
      finally {
        if(consumed) {
          this.confirmedStop = consumed.prior_runtime === false && consumed.stop_requested === true
          try{await this.client.consumeStopped?.(consumed,deadline)}catch{ /* Metadata failure cannot revoke known business stop. */ }
        }
        clearTimeout(timer); this.disposeClient(); this.phase = 'closed'
      }
    })
    return this.closing
  }

  private async createDomain(): Promise<ExecutionControlDomain> {
    try {
      return this.domainResult(await this.call({ method: 'create_domain', ...this.creation }))
    } catch (error) {
      if (error instanceof ExecutionControlError && error.code === 'CAPACITY_WAIT') this.createCapacityRejected = true
      throw error
    }
  }

  private async failedCapacityDomain(): Promise<ExecutionControlDomain | undefined> {
    const result = await this.call({ method: 'inspect_execution', execution_id: this.creation.execution_id })
    if (result === null) return
    const domain = this.domainResult(result)
    if (!controlUuid(domain.domain_id) || domain.prior_runtime) throw new ExecutionControlError('OUTCOME_UNKNOWN')
    if (domain.state === 'stopped' && domain.stop_requested) return
    if (domain.state !== 'unknown' || domain.stop_requested) throw new ExecutionControlError('OUTCOME_UNKNOWN')
    return domain
  }

  private verify(writer: boolean): Promise<void> {
    try { this.openForInput() } catch (error) { return Promise.reject(error) }
    if (!writer && this.checking >= this.limits.checks) return Promise.reject(new ExecutionControlError('CAPACITY_WAIT'))
    this.checking++
    const checking = this.verification.then(async () => {
      try { await this.verifyCurrentDomain() }
      catch (error) {
        if (!(error instanceof ExecutionControlError) || error.code !== 'CAPACITY_WAIT') throw error
        this.openForInput()
        // Restart the whole read-only proof after the rate window. No earlier result authorizes input.
        await wait(controlCapacityWindowMs)
        await this.verifyCurrentDomain()
      }
    })
    this.verification = checking.catch(() => {})
    return checking.finally(() => { this.checking-- })
  }

  private async verifyCurrentDomain(): Promise<void> {
    // A fresh proof uses two Root requests and may be followed by one write.
    // Pace the entire group before checking so output and readiness share the budget.
    this.openForInput()
    const delay = Math.ceil(this.nextVerificationAt - performance.now())
    if (delay > 0) {
      await wait(delay)
      this.openForInput()
    }
    this.nextVerificationAt = performance.now() + 3 * this.limits.pollMs
    await this.ownerReady()
    this.openForInput()
    const domain = this.domainResult(await this.call({ method: 'get_domain', domain_id: this.domain!.domain_id }))
    this.openForInput()
    if (domain.prior_runtime) throw new ExecutionControlError('STALE_INSTANCE')
    if (domain.state !== 'ready' || domain.stop_requested) throw new ExecutionControlError('NOT_READY')
  }

  private async ownerReady(): Promise<void> {
    this.operating()
    const result = await this.call({ method: 'get_status' })
    this.operating()
    if (!isExecutionControlStatus(result) || result.owner.instance_id !== this.owner.instance_id || result.owner.runtime_id !== this.owner.runtime_id) throw new ExecutionControlError('STALE_INSTANCE')
    if (result.state !== 'ready' || !Array.isArray(result.reason_codes) || result.reason_codes.length) throw new ExecutionControlError('NOT_READY')
  }

  private async send(bytes: Buffer): Promise<void> {
    for (let position = 0; position < bytes.length; position += 32768) {
      await this.verify(true)
      this.openForInput()
      this.verifyInput?.()
      if (!Number.isSafeInteger(this.sequence + 1)) throw new ExecutionControlError('OUTCOME_UNKNOWN')
      const sequence = ++this.sequence
      const result = await this.call({ method: 'write_input', domain_id: this.domain!.domain_id, input_sequence: sequence,
        data_base64: bytes.subarray(position, position + 32768).toString('base64') })
      if (!result || Object.keys(result).sort().join(',') !== 'accepted,input_sequence' || !('accepted' in result)
        || result.accepted !== true || result.input_sequence !== sequence) throw new ExecutionControlError('OUTCOME_UNKNOWN')
      this.outputPollMs = this.limits.pollMs
      if (this.outputTimer && !this.waitingForReadCapacity) {
        this.clearOutputTimer()
        this.scheduleRead()
      }
    }
  }

  private scheduleRead(): void {
    if (!this.outputReadEnabled || this.scheduled || this.outputTimer || this.phase !== 'open' || this.ended) return
    this.scheduled = true
    queueMicrotask(() => { this.scheduled = false; void this.readOutput() })
  }

  private async readOutput(): Promise<void> {
    if (!this.outputReadEnabled || this.pumping || this.phase !== 'open' || this.ended) return
    this.pumping = true
    try {
      while (this.outputReadEnabled && this.phase === 'open' && !this.ended) {
        const maximum = Math.min(32768, this.limits.outputBytes - this.stdout.readableLength - this.stderr.readableLength)
        if (maximum <= 0) return
        const startedAt = performance.now()
        const delay = Math.ceil(this.nextOutputReadAt - startedAt)
        if (delay > 0) {
          this.deferOutput(delay)
          return
        }
        let result: ExecutionControlResult
        try {
          result = await this.call({ method: 'read_output', domain_id: this.domain!.domain_id, offset: this.offset, max_bytes: maximum })
        } catch (error) {
          if (!(error instanceof ExecutionControlError) || error.code !== 'CAPACITY_WAIT' || this.waitingForReadCapacity) throw error
          if (this.phase !== 'open') return
          // Wait through the Root rate window. The rejected read has not advanced our output cursor.
          this.waitingForReadCapacity = true
          this.deferOutput(controlCapacityWindowMs)
          return
        }
        if (this.phase !== 'open') return
        this.waitingForReadCapacity = false
        const output = validateExecutionOutput(result, this.offset, maximum)
        // A backlog still shares Root's request budget with fresh proofs and stop.
        if (output.chunks.length) this.nextOutputReadAt = startedAt + this.limits.pollMs
        this.offset = output.next_offset
        if (output.exit_code !== null) {
          if (this.observedExit !== null && this.observedExit !== output.exit_code) throw new ExecutionControlError('OUTCOME_UNKNOWN')
          this.observedExit = output.exit_code
        }
        for (const chunk of output.chunks) {
          if (this.phase !== 'open') return
          (chunk.stream === 'stdout' ? this.stdout : this.stderr).push(Buffer.from(chunk.data_base64, 'base64'))
        }
        if (output.eof) { this.ended = true; this.stdout.push(null); this.stderr.push(null); return }
        if (!output.chunks.length) {
          if (this.outputReadEnabled) this.deferOutput(this.outputPollMs)
          this.outputPollMs = Math.min(maxIdlePollMs, this.outputPollMs * 2)
          return
        }
        this.outputPollMs = this.limits.pollMs
      }
    } catch (error) { this.fail(error) }
    finally { this.pumping = false }
  }

  private deferOutput(ms: number): void {
    this.outputTimer = setTimeout(() => { this.outputTimer = undefined; this.scheduleRead() }, ms)
  }

  private clearOutputTimer(): void {
    clearTimeout(this.outputTimer)
    this.outputTimer = undefined
  }

  private domainResult(value: ExecutionControlResult): ExecutionControlDomain {
    if (!value || Object.keys(value).sort().join(',') !== 'domain_id,execution_id,prior_runtime,state,stop_requested'
      || !('domain_id' in value) || !controlId(value.domain_id) || value.execution_id !== this.creation.execution_id
      || this.domain && value.domain_id !== this.domain.domain_id || !['preparing','ready','stopping','unknown','stopped'].includes(value.state)
      || typeof value.prior_runtime !== 'boolean' || typeof value.stop_requested !== 'boolean') throw new ExecutionControlError('OUTCOME_UNKNOWN')
    return { ...value }
  }
  private async call(command: Command): Promise<ExecutionControlResult> {
    this.active++
    try { return await this.client.call(command) } catch (error) { throw failure(error) }
    finally { this.active-- }
  }
  private operating(): void {
    if (this.openingUntil !== null && Date.now() >= this.openingUntil) throw new ExecutionControlError('OUTCOME_UNKNOWN')
    if (this.phase !== 'opening' && this.phase !== 'open') throw new ExecutionControlError('NOT_READY')
  }
  private openForInput(): void { this.operating(); if (this.phase !== 'open' || this.ended) throw new ExecutionControlError('NOT_READY') }
  private disposeClient(): void { if (!this.disposed) { this.disposed = true; this.client.close() } }
  private fail(error: unknown): void {
    if (this.phase === 'closing' || this.phase === 'closed' || this.phase === 'failed') return
    this.phase = 'failed'
    this.clearOutputTimer()
    for (const stream of [this.stdin, this.stdout, this.stderr]) stream.destroy(failure(error))
  }
}

class DomainInput extends Writable {
  constructor(private readonly capacity: number, send: (bytes: Buffer) => Promise<void>) {
    super({ highWaterMark: capacity,
      write: (bytes: Buffer, _encoding, callback) => { void send(bytes).then(() => callback(), error => callback(failure(error))) },
      final: callback => callback(new ExecutionControlError('NOT_READY')) })
  }
  override write(chunk: any, encoding?: BufferEncoding | WriteCallback, callback?: WriteCallback): boolean {
    const selected = typeof encoding === 'string' ? encoding : 'utf8'
    if (!Buffer.isEncoding(selected) || typeof chunk !== 'string' && !(chunk instanceof Uint8Array)) throw new ExecutionControlError('INVALID_REQUEST')
    const size = typeof chunk === 'string' ? Buffer.byteLength(chunk, selected) : chunk.byteLength
    if (size > this.capacity - this.writableLength) throw new ExecutionControlError('CAPACITY_WAIT')
    const bytes = typeof chunk === 'string' ? Buffer.from(chunk, selected) : Buffer.from(chunk)
    return super.write(bytes, typeof encoding === 'function' ? encoding : callback)
  }
}

class DomainOutput extends Readable {
  constructor(capacity: number, private readonly wake: () => void) { super({ highWaterMark: capacity }) }
  override setEncoding(_encoding: BufferEncoding): this { throw new ExecutionControlError('INVALID_REQUEST') }
  override _read(): void { this.wake() }
  override read(size?: number): Buffer | null { const bytes = super.read(size); if (bytes !== null) this.wake(); return bytes }
}
