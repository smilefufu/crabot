import type { Duplex } from 'node:stream'
import { TextDecoder } from 'node:util'
import { ExecutionControlError } from './execution-control-protocol.js'

/** One bounded JSON channel. No frame body or parser exception is logged. */
export class ExecutionControlWire {
  private readonly header = Buffer.alloc(4)
  private headerBytes = 0
  private payload?: Buffer
  private payloadBytes = 0
  private pendingBytes = 0
  private readonly writes = new Set<(error: Error) => void>()
  private closed = false

  constructor(private readonly socket: Duplex, private readonly maxFrameBytes: number, private readonly maxPendingBytes: number,
    private readonly message: (value: unknown) => void, private readonly disconnected: () => void) {
    if (![maxFrameBytes,maxPendingBytes].every(value => Number.isSafeInteger(value) && value > 0) || maxFrameBytes > 1024*1024) {
      throw new Error('Execution control wire requires finite byte limits')
    }
    socket.on('data', this.receive)
    socket.on('error', this.close)
    socket.once('end', this.close)
    socket.once('close', this.close)
  }

  send(value: object): Promise<void> {
    if (this.closed) return Promise.reject(new ExecutionControlError('SERVICE_UNAVAILABLE'))
    let bytes: Buffer
    try { bytes = Buffer.from(JSON.stringify(value)) } catch { return Promise.reject(new ExecutionControlError('SERVICE_UNAVAILABLE')) }
    if (!bytes.length || bytes.length > this.maxFrameBytes || bytes.length+4 > this.maxPendingBytes-this.pendingBytes) {
      return Promise.reject(new ExecutionControlError('CAPACITY_WAIT'))
    }
    const packet = Buffer.allocUnsafe(bytes.length+4)
    packet.writeUInt32BE(bytes.length); bytes.copy(packet,4)
    this.pendingBytes += packet.length
    return new Promise((resolve,reject) => {
      const finish = (error?: Error) => {
        if (!this.writes.delete(fail)) return
        this.pendingBytes -= packet.length
        if (error) reject(new ExecutionControlError('SERVICE_UNAVAILABLE'))
        else resolve()
      }
      const fail = (error: Error) => finish(error)
      this.writes.add(fail)
      try { this.socket.write(packet, error => finish(error ?? undefined)) }
      catch { finish(new ExecutionControlError('SERVICE_UNAVAILABLE')) }
    })
  }

  readonly close = (): void => {
    if (this.closed) return
    this.closed = true
    this.socket.off('data',this.receive)
    this.payload = undefined
    for (const fail of Array.from(this.writes)) fail(new ExecutionControlError('SERVICE_UNAVAILABLE'))
    this.socket.destroy()
    this.disconnected()
  }

  private readonly receive = (chunk: Buffer): void => {
    if (this.closed) return
    try {
      let offset = 0
      while (offset < chunk.length && !this.closed) {
        if (!this.payload) {
          const count = Math.min(4-this.headerBytes,chunk.length-offset)
          chunk.copy(this.header,this.headerBytes,offset); this.headerBytes += count; offset += count
          if (this.headerBytes !== 4) continue
          const size = this.header.readUInt32BE(0)
          if (!size || size > this.maxFrameBytes) throw new Error('frame')
          this.payload = Buffer.allocUnsafe(size); this.payloadBytes = 0; this.headerBytes = 0
        }
        const count = Math.min(this.payload.length-this.payloadBytes,chunk.length-offset)
        chunk.copy(this.payload,this.payloadBytes,offset); this.payloadBytes += count; offset += count
        if (this.payloadBytes !== this.payload.length) continue
        const payload = this.payload
        this.payload = undefined; this.payloadBytes = 0
        this.message(JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(payload)))
      }
    } catch { this.close() }
  }
}
