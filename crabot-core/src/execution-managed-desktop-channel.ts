import { PassThrough, type Readable, Writable } from 'node:stream'
import type { AgentMcpByteChannel } from './execution-agent-mcp-broker.js'
import { ExecutionControlError } from './execution-control-protocol.js'

const mcpData = 1
const viewOpen = 2
const viewInput = 3
const viewEnd = 4
const desktopReady = 5
const viewCredential = 6
const viewOutput = 7
const headerSize = 5
const generationSize = 4
const frameLimit = 16384
const outputLimit = 64 * 1024

type OriginalDomain = AgentMcpByteChannel & { revokeInput(): void }

export interface ExecutionManagedDesktopViewer {
  readonly credential: string
  readonly output: Readable
  send(bytes: Buffer): Promise<void>
  close(): Promise<void>
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((accept, deny) => { resolve = accept; reject = deny })
  void promise.catch(() => {})
  return { promise, resolve, reject }
}

interface View {
  readonly generation: number
  readonly credential: ReturnType<typeof deferred<string>>
  readonly output: PassThrough
  authenticated: boolean
  writing: boolean
  closing?: Promise<void>
}

function bounded<T>(operation: Promise<T>, deadlineMs: number): Promise<T> {
  let timer: NodeJS.Timeout
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new ExecutionControlError('NOT_READY')), deadlineMs)
  })
  return Promise.race([operation, deadline]).finally(() => clearTimeout(timer))
}

function sendBytes(stream: Writable, bytes: Buffer): Promise<void> {
  return new Promise((resolve, reject) => stream.write(bytes, error => error ? reject(error) : resolve()))
}

function displayGeneration(generation: number): Buffer {
  const field = Buffer.allocUnsafe(generationSize)
  field.writeUInt32BE(generation)
  return field
}

function outputSizeValid(kind: number, body: number): boolean {
  switch (kind) {
    case mcpData: return body >= 1 && body <= frameLimit
    case viewEnd: return body === generationSize
    case desktopReady: return body === 0
    case viewCredential: return body === generationSize + 8
    case viewOutput: return body > generationSize && body <= frameLimit
    default: return false
  }
}

/** Adapts one original protected domain. The Agent receives only its MCP streams. */
export class ExecutionManagedDesktopChannel implements AgentMcpByteChannel {
  readonly stdin: Writable
  readonly stdout = new PassThrough({ highWaterMark: outputLimit })
  readonly stderr: Readable
  private readonly ready = deferred<void>()
  private state: 'starting' | 'ready' | 'ended' = 'starting'
  private viewer?: View
  private generation = 0

  constructor(private readonly domain: OriginalDomain) {
    this.stderr = domain.stderr
    this.stdin = new Writable({
      highWaterMark: outputLimit,
      write: (bytes: Buffer, _encoding, complete) => {
        void this.sendMcp(bytes).then(() => complete(), complete)
      },
    })
    this.stdin.on('error', () => {})
    this.stdout.on('error', () => {})
    void this.readOutput().then(() => this.finish(), () => this.finish(new ExecutionControlError('OUTCOME_UNKNOWN')))
  }

  async waitForDesktop(): Promise<void> {
    await bounded(this.ready.promise, 20_000)
    this.assertReady()
  }

  assertCurrent = async (): Promise<void> => {
    this.assertReady()
    await this.domain.assertCurrent()
    this.assertReady()
  }

  async connectViewer(verifyHuman: () => void): Promise<ExecutionManagedDesktopViewer> {
    verifyHuman()
    await this.assertCurrent()
    verifyHuman()
    if (this.viewer || this.generation === 0xffffffff) throw new ExecutionControlError('CAPACITY_WAIT')
    const view: View = {
      generation: ++this.generation,
      credential: deferred<string>(), output: new PassThrough({ highWaterMark: outputLimit }),
      authenticated: false, writing: false,
    }
    this.viewer = view
    try {
      await this.writeFrame(viewOpen, displayGeneration(view.generation))
      const credential = await bounded(view.credential.promise, 8_000)
      verifyHuman()
      this.assertViewer(view)
      return { credential, output: view.output,
        send: bytes => this.sendInput(view, bytes, verifyHuman), close: () => this.closeViewer(view) }
    } catch (error) {
      await this.closeViewer(view).catch(() => {})
      throw error
    }
  }

  private async sendMcp(bytes: Buffer): Promise<void> {
    this.assertReady()
    if (bytes.length > outputLimit) throw new ExecutionControlError('CAPACITY_WAIT')
    for (let offset = 0; offset < bytes.length; offset += frameLimit) {
      await this.writeFrame(mcpData, bytes.subarray(offset, offset + frameLimit))
    }
  }

  private async sendInput(view: View, bytes: Buffer, verifyHuman: () => void): Promise<void> {
    this.assertViewer(view)
    verifyHuman()
    if (!Buffer.isBuffer(bytes) || bytes.length < 1 || bytes.length > frameLimit - generationSize) {
      throw new ExecutionControlError('INVALID_REQUEST')
    }
    if (view.writing) throw new ExecutionControlError('CAPACITY_WAIT')
    view.writing = true
    try { await this.writeFrame(viewInput, Buffer.concat([displayGeneration(view.generation), bytes])) }
    finally { view.writing = false }
  }

  private closeViewer(view: View): Promise<void> {
    if (this.viewer !== view) return Promise.resolve()
    if (view.closing) return view.closing
    view.output.destroy()
    view.credential.reject(new ExecutionControlError('NOT_READY'))
    view.closing = this.writeFrame(viewEnd, displayGeneration(view.generation))
    return view.closing
  }

  private assertReady(): void {
    if (this.state !== 'ready') throw new ExecutionControlError('NOT_READY')
  }

  private assertViewer(view: View): void {
    this.assertReady()
    if (this.viewer !== view || view.closing || !view.authenticated) throw new ExecutionControlError('NOT_READY')
  }

  private writeFrame(kind: number, payload: Buffer): Promise<void> {
    this.assertReady()
    const header = Buffer.allocUnsafe(headerSize)
    header[0] = kind
    header.writeUInt32BE(payload.length, 1)
    return sendBytes(this.domain.stdin, Buffer.concat([header, payload]))
  }

  private async readOutput(): Promise<void> {
    let remaining: Buffer<ArrayBufferLike> = Buffer.alloc(0)
    for await (const chunk of this.domain.stdout) {
      if (!Buffer.isBuffer(chunk) || chunk.length > outputLimit) throw new ExecutionControlError('OUTCOME_UNKNOWN')
      remaining = remaining.length ? Buffer.concat([remaining, chunk]) : chunk
      while (remaining.length >= headerSize) {
        const kind = remaining[0], size = remaining.readUInt32BE(1)
        if (!outputSizeValid(kind, size)) throw new ExecutionControlError('OUTCOME_UNKNOWN')
        const complete = headerSize + size
        if (remaining.length < complete) break
        await this.acceptFrame(kind, remaining.subarray(headerSize, complete))
        remaining = remaining.subarray(complete)
      }
    }
    if (remaining.length || this.state !== 'ready') throw new ExecutionControlError('OUTCOME_UNKNOWN')
  }

  private async acceptFrame(kind: number, payload: Buffer): Promise<void> {
    if (kind === desktopReady) {
      if (this.state !== 'starting') throw new ExecutionControlError('OUTCOME_UNKNOWN')
      this.state = 'ready'
      this.ready.resolve()
      return
    }
    this.assertReady()
    if (kind === mcpData) {
      await sendBytes(this.stdout, Buffer.from(payload))
      return
    }
    const generation = payload.readUInt32BE(0)
    if (generation === 0 || generation > this.generation) throw new ExecutionControlError('OUTCOME_UNKNOWN')
    const view = this.viewer
    if (!view || generation !== view.generation) return
    if (kind === viewEnd) {
      this.viewer = undefined
      view.credential.reject(new ExecutionControlError('NOT_READY'))
      view.output.end()
      return
    }
    if (view.closing) return
    const bytes = payload.subarray(generationSize)
    if (kind === viewCredential) {
      const password = bytes.toString('latin1')
      if (view.authenticated || !/^[A-Za-z0-9]{8}$/.test(password)) throw new ExecutionControlError('OUTCOME_UNKNOWN')
      view.authenticated = true
      view.credential.resolve(password)
      return
    }
    if (!view.authenticated) throw new ExecutionControlError('OUTCOME_UNKNOWN')
    if (view.output.readableLength + bytes.length > outputLimit) {
      void this.closeViewer(view).catch(() => {})
      return
    }
    view.output.write(Buffer.from(bytes))
  }

  private finish(error?: ExecutionControlError): void {
    this.state = 'ended'
    const view = this.viewer
    this.viewer = undefined
    const unavailable = error ?? new ExecutionControlError('NOT_READY')
    this.ready.reject(unavailable)
    view?.credential.reject(unavailable)
    view?.output.destroy()
    this.stdin.destroy()
    if (error) {
      this.domain.revokeInput()
      this.stdout.destroy(error)
    } else this.stdout.end()
  }
}
