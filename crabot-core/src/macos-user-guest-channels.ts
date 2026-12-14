import { Duplex } from 'node:stream'
import { performance } from 'node:perf_hooks'
import { ExecutionControlWire } from './execution-control-wire.js'
import { ExecutionControlError } from './execution-control-error.js'
import type { MacUserGuestChannelFrame } from './macos-user-guest-channel-types.js'

const windowBytes = 65536, payloadBytes = 32768, writeBytes = 131080
const unavailable = () => new ExecutionControlError('SERVICE_UNAVAILABLE')
const positive = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0
const keys = (v: object, fields: string) => Object.keys(v).sort().join(',') === fields
const codes = ['NOT_READY', 'CAPACITY_WAIT', 'SERVICE_UNAVAILABLE']
type Item = { frame: MacUserGuestChannelFrame; bytes: number; resolve(): void; reject(error: Error): void }
type Accept = (channel: Duplex) => Promise<void>

function parse(value: unknown): MacUserGuestChannelFrame {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw unavailable()
  const frame = value as Record<string, unknown>
  if (frame.version !== 1 || !positive(frame.channel_id)) throw unavailable()
  switch (frame.event) {
    case 'open': case 'opened': case 'close': case 'closed':
      if (!keys(frame, 'channel_id,event,version')) throw unavailable()
      break
    case 'window':
      if (!keys(frame, 'bytes,channel_id,event,version') || !positive(frame.bytes) || frame.bytes > windowBytes) throw unavailable()
      break
    case 'data': {
      if (!keys(frame, 'channel_id,data_base64,event,version') || typeof frame.data_base64 !== 'string'
        || !frame.data_base64.length || frame.data_base64.length > 43692) throw unavailable()
      const bytes = Buffer.from(frame.data_base64, 'base64')
      if (!bytes.length || bytes.length > payloadBytes || bytes.toString('base64') !== frame.data_base64) throw unavailable()
      break
    }
    case 'rejected':
      if (!keys(frame, 'channel_id,code,event,version') || typeof frame.code !== 'string' || !codes.includes(frame.code)) throw unavailable()
      break
    default: throw unavailable()
  }
  return frame as MacUserGuestChannelFrame
}

/** Byte transport after trusted VM/guest binding. Opened/closed are never execution or exit proofs. */
export class MacUserGuestChannels {
  private readonly channels = new Map<number, GuestChannel>()
  private readonly wire: ExecutionControlWire
  private readonly queue: Item[] = []
  private queuedBytes = 0
  private sending = false
  private closed = false
  private nextId = 1
  private incomingId = 0
  private rateAt = performance.now()
  private frames = 0
  private sentAt = performance.now()
  private sentFrames = 0
  private pacingTimer?: NodeJS.Timeout
  private resumePacing?: () => void

  private constructor(transport: Duplex, private readonly current: () => boolean, private readonly accept?: Accept) {
    transport.on('error', () => {})
    try { if (current() !== true) throw unavailable() } catch { transport.destroy(); throw unavailable() }
    this.wire = new ExecutionControlWire(transport, 49152, 98312, value => {
      try {
        if (this.current() !== true) throw unavailable()
        if (performance.now() - this.rateAt >= 1000) { this.rateAt = performance.now(); this.frames = 0 }
        if (++this.frames > 1024) throw unavailable()
        this.receive(parse(value))
      } catch { this.close() }
    }, () => this.close())
  }

  static host(transport: Duplex, current: () => boolean): MacUserGuestChannels { return new MacUserGuestChannels(transport, current) }
  static guest(transport: Duplex, current: () => boolean, accept: Accept): MacUserGuestChannels {
    if (typeof accept !== 'function') throw unavailable()
    return new MacUserGuestChannels(transport, current, accept)
  }

  async open(): Promise<Duplex> {
    if (this.closed || this.accept) throw unavailable()
    if (this.channels.size >= 8 || !Number.isSafeInteger(this.nextId)) throw new ExecutionControlError('CAPACITY_WAIT')
    const channel = new GuestChannel(this, this.nextId++)
    this.channels.set(channel.id, channel)
    try {
      await this.post({ version: 1, event: 'open', channel_id: channel.id })
      await channel.ready
      return channel
    } catch (error) { throw error instanceof ExecutionControlError ? error : unavailable() }
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    clearTimeout(this.pacingTimer); this.resumePacing?.()
    this.wire?.close()
    for (const item of this.queue.splice(0)) item.reject(unavailable())
    this.queuedBytes = 0
    for (const channel of this.channels.values()) channel.dispose(unavailable())
    this.channels.clear()
  }

  /** Internal FIFO; bounded before encoding or starting another physical write. */
  post(frame: MacUserGuestChannelFrame): Promise<void> {
    try { if (this.closed || this.current() !== true) throw unavailable(); parse(frame) } catch { this.close(); return Promise.reject(unavailable()) }
    const bytes = Buffer.byteLength(JSON.stringify(frame)) + 4
    if (this.queue.length >= 128 || bytes > 1048576 - this.queuedBytes) { this.close(); return Promise.reject(unavailable()) }
    this.queuedBytes += bytes
    return new Promise((resolve, reject) => {
      this.queue.push({ frame, bytes, resolve, reject })
      void this.pump()
    })
  }

  forget(channel: GuestChannel): void {
    if (this.channels.get(channel.id) === channel) this.channels.delete(channel.id)
  }

  private async pump(): Promise<void> {
    if (this.sending) return
    this.sending = true
    try {
      while (!this.closed && this.queue.length) {
        const item = this.queue[0]
        await this.pace()
        if (this.closed) return
        if (this.current() !== true) throw unavailable()
        let timer: NodeJS.Timeout | undefined
        try {
          await Promise.race([this.wire.send(item.frame), new Promise<never>((_, reject) => { timer = setTimeout(() => reject(unavailable()), 5000) })])
        } finally { clearTimeout(timer) }
        if (this.queue[0] !== item) return
        this.queue.shift(); this.queuedBytes -= item.bytes; item.resolve()
      }
    } catch { this.close() } finally { this.sending = false }
  }

  private async pace(): Promise<void> {
    const elapsed = performance.now() - this.sentAt
    if (elapsed >= 1000) { this.sentAt = performance.now(); this.sentFrames = 0 }
    if (this.sentFrames >= 256) {
      await new Promise<void>(resolve => { this.resumePacing = resolve; this.pacingTimer = setTimeout(resolve, Math.max(1, 1000 - elapsed)) })
      this.resumePacing = undefined
      this.sentAt = performance.now(); this.sentFrames = 0
    }
    this.sentFrames++
  }

  private receive(frame: MacUserGuestChannelFrame): void {
    if (frame.event === 'open') {
      if (!this.accept || frame.channel_id !== this.incomingId + 1) throw unavailable()
      this.incomingId = frame.channel_id
      if (this.channels.size >= 8) {
        void this.post({ version: 1, event: 'rejected', channel_id: frame.channel_id, code: 'CAPACITY_WAIT' }).catch(() => this.close())
        return
      }
      const channel = new GuestChannel(this, frame.channel_id)
      this.channels.set(channel.id, channel)
      void this.acceptChannel(channel)
      return
    }
    const channel = this.channels.get(frame.channel_id)
    if (!channel) throw unavailable()
    switch (frame.event) {
      case 'opened':
        if (this.accept) throw unavailable()
        channel.activate(); break
      case 'rejected':
        if (this.accept || channel.active) throw unavailable()
        channel.dispose(new ExecutionControlError(frame.code)); this.forget(channel); break
      case 'window': channel.credit(frame.bytes); break
      case 'data': channel.receive(Buffer.from(frame.data_base64, 'base64')); break
      case 'close': channel.remoteClose(); break
      case 'closed': channel.remoteAcknowledged(); break
    }
  }

  private async acceptChannel(channel: GuestChannel): Promise<void> {
    try {
      await this.accept!(channel)
      if (this.closed || channel.destroyed) return
      const opened = this.post({ version: 1, event: 'opened', channel_id: channel.id })
      if (!this.closed) channel.activate()
      await opened
    } catch (error) {
      if (this.closed) return
      const code = error instanceof ExecutionControlError && codes.includes(error.code) ? error.code : 'SERVICE_UNAVAILABLE'
      channel.dispose(unavailable())
      try { await this.post({ version: 1, event: 'rejected', channel_id: channel.id, code: code as 'NOT_READY' | 'CAPACITY_WAIT' | 'SERVICE_UNAVAILABLE' }) }
      catch { this.close() }
      this.forget(channel)
    }
  }
}

class GuestChannel extends Duplex {
  active = false
  readonly ready: Promise<void>
  private resolveReady!: () => void
  private rejectReady!: (error: Error) => void
  private openingTimer?: NodeJS.Timeout
  private closingTimer?: NodeJS.Timeout
  private sendCredit = 0
  private receiveCredit = 0
  private granting = false
  private wake?: () => void
  private suppressed = false
  private localClosing = false
  private remoteClosing = false
  private peerAcknowledged = false
  private acknowledgedPeer = false

  constructor(private readonly mux: MacUserGuestChannels, readonly id: number) {
    super({ highWaterMark: windowBytes })
    this.on('error', () => {})
    this.ready = new Promise((resolve, reject) => { this.resolveReady = resolve; this.rejectReady = reject })
    void this.ready.catch(() => {})
    this.openingTimer = setTimeout(() => mux.close(), 5000)
  }
  activate(): void {
    if (this.active || this.destroyed) throw unavailable()
    this.active = true; clearTimeout(this.openingTimer); this.resolveReady(); this.wake?.(); this.grant()
  }
  credit(bytes: number): void {
    if (!this.active || bytes > windowBytes - this.sendCredit) throw unavailable()
    this.sendCredit += bytes; this.wake?.()
  }
  receive(bytes: Buffer): void {
    if (!this.active || bytes.length > this.receiveCredit) throw unavailable()
    this.receiveCredit -= bytes.length
    if (!this.destroyed) { this.push(bytes); this.grant() }
  }
  override _read(): void { this.grant() }
  override read(size?: number): Buffer | null { const bytes = super.read(size); this.grant(); return bytes }
  override setEncoding(_encoding: BufferEncoding): this { throw new ExecutionControlError('INVALID_REQUEST') }
  override write(chunk: any, encoding?: BufferEncoding | ((error?: Error | null) => void), callback?: (error?: Error | null) => void): boolean {
    const selected = typeof encoding === 'string' ? encoding : 'utf8'
    if (!Buffer.isEncoding(selected) || typeof chunk !== 'string' && !(chunk instanceof Uint8Array)) throw new ExecutionControlError('INVALID_REQUEST')
    const size = typeof chunk === 'string' ? Buffer.byteLength(chunk, selected) : chunk.byteLength
    if (size > writeBytes - this.writableLength) throw new ExecutionControlError('CAPACITY_WAIT')
    const bytes = typeof chunk === 'string' ? Buffer.from(chunk, selected) : Buffer.from(chunk)
    return super.write(bytes, typeof encoding === 'function' ? encoding : callback)
  }
  override _write(bytes: Buffer, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
    void this.send(bytes).then(() => callback(), error => callback(error instanceof Error ? error : unavailable()))
  }
  override _final(callback: (error?: Error | null) => void): void { this.destroy(); callback() }
  override _destroy(error: Error | null, callback: (error?: Error | null) => void): void {
    clearTimeout(this.openingTimer); this.rejectReady(error ?? unavailable()); this.wake?.()
    if (!this.suppressed) {
      if (this.remoteClosing) this.acknowledge()
      else if (this.active) {
        this.localClosing = true; this.closingTimer = setTimeout(() => this.mux.close(), 5000)
        void this.mux.post({ version: 1, event: 'close', channel_id: this.id }).catch(() => this.mux.close())
      } else this.mux.close()
    }
    callback(error)
  }
  dispose(error: Error): void {
    this.suppressed = true; clearTimeout(this.openingTimer); clearTimeout(this.closingTimer); this.destroy(error)
  }
  remoteClose(): void {
    if (!this.active || this.remoteClosing) throw unavailable()
    this.remoteClosing = true
    if (this.destroyed) this.acknowledge()
    else this.destroy()
  }
  remoteAcknowledged(): void {
    if (!this.localClosing || this.peerAcknowledged) throw unavailable()
    this.peerAcknowledged = true; clearTimeout(this.closingTimer); this.finishClose()
  }
  private acknowledge(): void {
    if (this.acknowledgedPeer) return
    this.acknowledgedPeer = true
    void this.mux.post({ version: 1, event: 'closed', channel_id: this.id }).then(() => this.finishClose(), () => this.mux.close())
  }
  private finishClose(): void {
    if ((!this.localClosing || this.peerAcknowledged) && (!this.remoteClosing || this.acknowledgedPeer)) this.mux.forget(this)
  }
  private async send(bytes: Buffer): Promise<void> {
    let offset = 0
    while (offset < bytes.length) {
      if (this.destroyed) throw unavailable()
      if (!this.active || !this.sendCredit) { await new Promise<void>(resolve => { this.wake = resolve }); continue }
      const count = Math.min(payloadBytes, this.sendCredit, bytes.length - offset)
      this.sendCredit -= count
      await this.mux.post({ version: 1, event: 'data', channel_id: this.id, data_base64: bytes.subarray(offset, offset + count).toString('base64') })
      offset += count
    }
  }
  private grant(): void {
    if (this.granting || !this.active || this.destroyed) return
    this.granting = true
    queueMicrotask(() => {
      this.granting = false
      if (this.destroyed) return
      const bytes = windowBytes - this.readableLength - this.receiveCredit
      if (bytes > 0) {
        this.receiveCredit += bytes
        void this.mux.post({ version: 1, event: 'window', channel_id: this.id, bytes }).catch(() => this.mux.close())
      }
    })
  }
}
