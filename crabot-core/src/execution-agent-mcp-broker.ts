import { createHash } from 'node:crypto'
import type { Readable, Writable } from 'node:stream'
import { decodeAgentMcpBytes, parseAgentMcpRequest, type AgentMcpRequest, type AgentMcpResult, type ManagedDesktopState } from 'crabot-shared'
import type { ExecutionAgentMcpHandle } from './execution-agent-mcp-types.js'
import type { ManagedScraplingDesktopPreparation } from './execution-agent-mcp-factory.js'
import type { ExecutionManagedDesktopChannel, ExecutionManagedDesktopViewer } from './execution-managed-desktop-channel.js'
import { ExecutionAgentMcpRegistry } from './execution-agent-mcp-registry.js'

type Open = Extract<AgentMcpRequest, { operation: 'open' }>
export interface AgentMcpByteChannel {
  stdin: Writable; stdout: Readable; stderr: Readable
  assertCurrent(): Promise<void>
}
export interface AgentMcpPreparation {
  readonly call_concurrency: 1 | 2
  channel: Promise<AgentMcpByteChannel>
  revokeInput(): void
  stop(): Promise<void>
  observeStopped(): Promise<boolean>
}
type Begin = (request: Open, signal: AbortSignal, desktop: ManagedScraplingDesktopPreparation | undefined,
  verifyCurrent: () => void) => AgentMcpPreparation
interface Row {
  owner: object; preparation_id: string; key: string; current: () => void; workAllowed: () => void; abort: AbortController
  phase: 'preparing' | 'prepared' | 'open' | 'closing'; offset: number; sequence: number; writing: boolean
  handle?: ExecutionAgentMcpHandle; preparation?: AgentMcpPreparation; channel?: AgentMcpByteChannel
}
interface DesktopGrant {
  readonly agent: object
  readonly dataDirectory: string
  readonly current: () => void
  readonly expiresAt: number
  row?: Row
  channel?: ExecutionManagedDesktopChannel
}
const workKey = (server: string): string => createHash('sha256').update(JSON.stringify(['default', server])).digest('hex')
const scraplingKey = workKey('scrapling')
const unavailable = (code = 'SERVICE_UNAVAILABLE'): never => { throw Object.assign(new Error('Managed MCP execution is unavailable; original cleanup may remain unconfirmed'), { code }) }

/** Direct authenticated child IPC only. The Agent never sees the Root domain or its connection. */
export class ExecutionAgentMcpBroker {
  private readonly rows = new Set<Row>()
  private readonly handles = new Map<string, Row>()
  private readonly preparations = new WeakMap<object, Map<string, Row>>()
  private active = 0
  private desktop?: DesktopGrant

  constructor(private readonly registry: ExecutionAgentMcpRegistry, private readonly begin: Begin,
    private readonly maximum: number, private readonly inFlight: number) {
    if (![maximum, inFlight].every(n => Number.isSafeInteger(n) && n > 0 && n <= 256)) throw new Error('Finite MCP broker capacity required')
  }

  get desktopState(): ManagedDesktopState {
    const grant = this.desktopGrant()
    if (!grant) return 'idle'
    if (!grant.row) return 'pending'
    if (grant.row.phase === 'closing') return 'stopping'
    return grant.channel && grant.row.phase === 'open' ? 'ready' : 'preparing'
  }

  /** Called only by the original human Admin about the current Agent. */
  prepareDesktop(agent: object, dataDirectory: string, current: () => void): void {
    current()
    if (this.desktopGrant() || [...this.rows].some(row => row.key === scraplingKey)) return unavailable('CAPACITY_WAIT')
    this.desktop = { agent, dataDirectory, current, expiresAt: performance.now() + 120_000 }
  }

  connectDesktopViewer(verifyHuman: () => void): Promise<ExecutionManagedDesktopViewer> {
    const grant = this.desktopGrant(), row = grant?.row
    if (!grant?.channel || !row || row.phase !== 'open') return Promise.reject(Object.assign(new Error('Managed desktop is not ready'), { code: 'NOT_READY' }))
    return grant.channel.connectViewer(() => {
      verifyHuman()
      this.verifyDesktop(grant, row)
    })
  }

  async stopDesktop(): Promise<void> {
    const grant = this.desktopGrant()
    if (!grant) return
    const row = grant.row
    if (!row) { this.desktop = undefined;return }
    this.revoke(row)
    try { await row.handle!.close() } catch {
      await this.registry.reconcile(row.key)
      if (this.rows.has(row)) return unavailable('OUTCOME_UNKNOWN')
    }
  }

  revokeDesktopPreparation(agent: object): void {
    if (this.desktop?.agent === agent && !this.desktop.row) this.desktop = undefined
  }

  private desktopGrant(): DesktopGrant | undefined {
    if (this.desktop && !this.desktop.row && this.desktop.expiresAt <= performance.now()) this.desktop = undefined
    return this.desktop
  }

  private verifyDesktop(grant: DesktopGrant, row: Row): void {
    if (this.desktop !== grant || grant.row !== row || row.phase === 'closing' || !this.rows.has(row)) return unavailable('NOT_READY')
    row.current()
    row.workAllowed()
    grant.current()
  }

  private claimDesktop(row: Row): ManagedScraplingDesktopPreparation | undefined {
    const grant = this.desktopGrant()
    if (!grant || grant.row || grant.agent !== row.owner || row.key !== scraplingKey) return
    grant.row = row
    return {
      dataDirectory: grant.dataDirectory,
      assertCurrent: () => this.verifyDesktop(grant, row),
      publish: channel => { this.verifyDesktop(grant, row);grant.channel = channel },
    }
  }

  async call(owner: object, input: unknown, current: () => void, workAllowed: () => void = () => {}): Promise<AgentMcpResult> {
    current()
    const request = parseAgentMcpRequest(input)
    if (request.operation === 'cancel') {
      const row = this.preparations.get(owner)?.get(request.preparation_id)
      if (row && row.phase !== 'open') {
        this.revoke(row)
        if (row.handle) void row.handle.close().catch(() => {})
      }
      return { cancelled: true }
    }
    if (this.active >= this.inFlight) return unavailable('CAPACITY_WAIT')
    this.active++
    try {
      if (request.operation === 'open') return await this.open(owner, request, current, workAllowed)
      const row = this.handles.get(request.handle_id)
      if (!row || row.owner !== owner) return unavailable('FORBIDDEN')
      current();row.current()
      if (request.operation === 'close') {
        this.revoke(row)
        try { await row.handle!.close() } catch {
          await this.registry.reconcile(row.key)
          if (this.rows.has(row)) return unavailable('OUTCOME_UNKNOWN')
        }
        current();return { closed: true }
      }
      if (request.operation === 'verify') {
        if (!['prepared', 'open'].includes(row.phase) || !row.channel) return unavailable('NOT_READY')
        await row.handle!.assertCurrent();current()
        if (!['prepared', 'open'].includes(row.phase)) return unavailable('NOT_READY')
        row.phase = 'open';return { verified: true }
      }
      if (row.phase !== 'open' || !row.channel) return unavailable('NOT_READY')
      if (request.operation === 'read') return this.read(row, request)
      if (request.operation !== 'write') return unavailable('INVALID_PARAMS')
      if (row.writing || request.input_sequence !== row.sequence + 1) return unavailable('OUTCOME_UNKNOWN')
      row.writing = true;row.sequence = request.input_sequence
      try {
        await row.handle!.assertCurrent();current()
        if (row.phase !== 'open') return unavailable('NOT_READY')
        const bytes = decodeAgentMcpBytes(request.data_base64)
        await new Promise<void>((resolve, reject) => row.channel!.stdin.write(bytes, error => error ? reject(error) : resolve()))
        current();return { accepted: true, input_sequence: request.input_sequence }
      } finally { row.writing = false }
    } catch (error) {
      const code = (error as { code?: string }).code
      return unavailable(['FORBIDDEN', 'CAPACITY_WAIT', 'NOT_READY', 'OUTCOME_UNKNOWN', 'INVALID_PARAMS'].includes(code ?? '') ? code : undefined)
    } finally { this.active-- }
  }

  private async open(owner: object, request: Open, current: () => void, workAllowed: () => void): Promise<AgentMcpResult> {
    workAllowed()
    let entries = this.preparations.get(owner)
    if (!entries) { entries = new Map();this.preparations.set(owner, entries) }
    if (entries.has(request.preparation_id) || this.rows.size >= this.maximum) return unavailable('CAPACITY_WAIT')
    const key = workKey(request.server_name)
    const row: Row = { owner, preparation_id: request.preparation_id, key, current, workAllowed, abort: new AbortController(), phase: 'preparing', offset: 0, sequence: 0, writing: false }
    // Register cancellation and finite occupancy before the first asynchronous observation.
    this.rows.add(row);entries.set(request.preparation_id, row)
    try {
      await this.registry.reconcile(key, owner);current();workAllowed()
      if (row.abort.signal.aborted) return unavailable('NOT_READY')
      if (request.require_idle && [...this.rows].some(other => other !== row && other.key === key)) return unavailable('OUTCOME_UNKNOWN')
      row.handle = this.registry.register(owner, key, {
        revokeInput: () => this.revoke(row),
        assertCurrent: async () => { row.workAllowed();if (!row.channel) return unavailable();await row.channel.assertCurrent();row.workAllowed() },
        stop: async () => { this.revoke(row);await row.preparation?.stop() },
        observeStopped: async () => {
          const stopped = row.preparation ? await row.preparation.observeStopped() : row.phase === 'closing'
          if (stopped === true) this.forget(row)
          return stopped === true
        },
      }, current)
      row.preparation = this.begin(request, row.abort.signal, this.claimDesktop(row), () => {
        current()
        workAllowed()
        row.abort.signal.throwIfAborted()
      })
      row.channel = await row.preparation.channel;current();workAllowed()
      if (row.abort.signal.aborted) return unavailable('NOT_READY')
      await row.handle.assertCurrent();current()
      if (row.abort.signal.aborted) return unavailable('NOT_READY')
      row.phase = 'prepared';this.handles.set(row.handle.handle_id, row)
      return { opened: true, handle_id: row.handle.handle_id, call_concurrency: row.preparation.call_concurrency }
    } catch (error) {
      this.revoke(row)
      if (row.handle) {
        try { await row.handle.close() } catch { return unavailable('OUTCOME_UNKNOWN') }
      } else this.forget(row)
      throw error
    }
  }

  private read(row: Row, request: Extract<AgentMcpRequest, { operation: 'read' }>): AgentMcpResult {
    if (request.offset !== row.offset) return unavailable('OUTCOME_UNKNOWN')
    const chunks: Array<{ stream: 'stdout' | 'stderr'; data_base64: string }> = []
    let remaining = request.max_bytes
    for (const name of ['stdout', 'stderr'] as const) {
      const stream = row.channel![name]
      if (stream.readableObjectMode || stream.readableEncoding || stream.errored || stream.destroyed && !stream.readableEnded) return unavailable('OUTCOME_UNKNOWN')
      // read(0) requests bounded upstream input without putting the stream in flowing mode.
      const bytes: Buffer | null = stream.read(Math.min(remaining, stream.readableLength))
      if (bytes?.length) {
        if (!Buffer.isBuffer(bytes) || bytes.length > remaining) return unavailable('OUTCOME_UNKNOWN')
        chunks.push({ stream: name, data_base64: bytes.toString('base64') });remaining -= bytes.length
      }
    }
    row.offset += request.max_bytes - remaining
    if (!Number.isSafeInteger(row.offset)) return unavailable('OUTCOME_UNKNOWN')
    return { chunks, next_offset: row.offset, eof: row.channel!.stdout.readableEnded && row.channel!.stderr.readableEnded }
  }

  private revoke(row: Row): void {
    row.phase = 'closing';row.abort.abort();row.preparation?.revokeInput()
  }
  private forget(row: Row): void {
    this.rows.delete(row);this.preparations.get(row.owner)?.delete(row.preparation_id)
    if (row.handle) this.handles.delete(row.handle.handle_id)
    if (this.desktop?.row === row) this.desktop = undefined
  }
}
