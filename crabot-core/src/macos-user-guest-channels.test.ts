import { Duplex } from 'node:stream'
import { afterEach, expect, it, vi } from 'vitest'
import { MacUserGuestChannels } from './macos-user-guest-channels.js'
import { ExecutionControlError } from './execution-control-protocol.js'
import { ExecutionControlWire } from './execution-control-wire.js'

class Link extends Duplex {
  peer!: Link
  override _read() {}
  override _write(bytes: Buffer, _encoding: BufferEncoding, callback: (error?: Error | null) => void) {
    queueMicrotask(() => { if (!this.peer.destroyed) this.peer.push(Buffer.from(bytes)); callback() })
  }
  override _destroy(error: Error | null, callback: (error?: Error | null) => void) {
    queueMicrotask(() => this.peer.destroy()); callback(error)
  }
}
const active: MacUserGuestChannels[] = []
const tick = async () => { for (let i = 0; i < 4; i++) await new Promise<void>(resolve => setImmediate(resolve)) }
function fixture(accept?: (stream: Duplex) => Promise<void>) {
  const left = new Link(), right = new Link(); left.peer = right; right.peer = left
  let current = true
  const accepted: Duplex[] = []
  const host = MacUserGuestChannels.host(left, () => current)
  const guest = MacUserGuestChannels.guest(right, () => current, async stream => { accepted.push(stream); await accept?.(stream) })
  active.push(host, guest)
  return { host, guest, left, right, accepted, revoke: () => { current = false } }
}
function packet(value: unknown): Buffer {
  const bytes = Buffer.from(JSON.stringify(value)), header = Buffer.alloc(4); header.writeUInt32BE(bytes.length)
  return Buffer.concat([header, bytes])
}
const echo = async (stream: Duplex) => { stream.on('data', bytes => stream.write(bytes)) }
async function exchange(stream: Duplex, body: Buffer): Promise<Buffer> {
  const output: Buffer[] = []; let count = 0
  const result = new Promise<Buffer>((resolve, reject) => {
    const cleanup = () => { stream.off('data', data); stream.off('error', failed) }
    const failed = (error: Error) => { cleanup(); reject(error) }
    const data = (bytes: Buffer) => { output.push(bytes); count += bytes.length; if (count === body.length) { cleanup(); resolve(Buffer.concat(output)) } }
    stream.on('data', data); stream.once('error', failed)
  })
  const written = new Promise<void>((resolve, reject) => stream.write(body, error => error ? reject(error) : resolve()))
  const [, bytes] = await Promise.all([written, result])
  return bytes
}
afterEach(() => { for (const mux of active.splice(0)) mux.close(); vi.useRealTimers() })

it('provides independent byte channels without an execution-ready or stopped claim', async () => {
  const f = fixture(echo), [a, b] = await Promise.all([f.host.open(), f.host.open()])
  expect(await exchange(a, Buffer.from('first'))).toEqual(Buffer.from('first'))
  expect(await exchange(b, Buffer.from('second'))).toEqual(Buffer.from('second'))
  expect(f.accepted).toHaveLength(2); expect(a).not.toHaveProperty('execution_ready')
  a.destroy(); await tick()
  expect(f.accepted[0].destroyed).toBe(true); expect(b.destroyed).toBe(false)
  expect(await exchange(b, Buffer.from('still open'))).toEqual(Buffer.from('still open'))
  const next = await f.host.open(); expect(await exchange(next, Buffer.from('new'))).toEqual(Buffer.from('new'))
})
it('counts all eight existing channels, admits no ninth and allows reuse only after acknowledgement', async () => {
  const f = fixture(echo), streams = await Promise.all(Array.from({ length: 8 }, () => f.host.open()))
  await expect(f.host.open()).rejects.toThrow('CAPACITY_WAIT')
  streams[0].destroy()
  await expect(f.host.open()).rejects.toThrow('CAPACITY_WAIT')
  await tick(); expect((await f.host.open()).destroyed).toBe(false)
  expect(f.accepted).toHaveLength(9)
})
it('rejects only the original opening when its fixed service is unavailable', async () => {
  let first = true
  const f = fixture(async stream => { if (first) { first = false; throw new ExecutionControlError('CAPACITY_WAIT') }; await echo(stream) })
  await expect(f.host.open()).rejects.toThrow('CAPACITY_WAIT')
  const next = await f.host.open(); expect(await exchange(next, Buffer.from('ok'))).toEqual(Buffer.from('ok'))
  expect(f.left.destroyed).toBe(false)
})
it('handles crossed closes without closing a healthy sibling', async () => {
  const f = fixture(echo), a = await f.host.open(), b = await f.host.open()
  a.destroy(); f.accepted[0].destroy(); await tick()
  expect(f.left.destroyed).toBe(false); expect(f.right.destroyed).toBe(false)
  expect(await exchange(b, Buffer.from('sibling'))).toEqual(Buffer.from('sibling'))
})
it('applies consumer backpressure with a 64 KiB window and resumes the original writer', async () => {
  const f = fixture(), stream = await f.host.open(), received = f.accepted[0]
  let done = false
  const body = Buffer.alloc(100000, 0x61)
  const written = new Promise<void>((resolve, reject) => stream.write(body, error => { done = true; error ? reject(error) : resolve() }))
  await tick(); expect(done).toBe(false); expect(received.readableLength).toBe(65536)
  const chunks: Buffer[] = []; received.on('data', bytes => chunks.push(bytes))
  await written; await tick(); expect(Buffer.concat(chunks)).toEqual(body)
})
it('bounds a queued write before making a large copy and forbids text decoding of credit-counted bytes', async () => {
  const f = fixture(), stream = await f.host.open()
  expect(() => stream.write(Buffer.alloc(131081))).toThrow('CAPACITY_WAIT')
  expect(() => stream.setEncoding('utf8')).toThrow('INVALID_REQUEST')
  expect(f.left.destroyed).toBe(false)
})
it('paces a valid bulk stream without tripping the peer metadata frame limit', async () => {
  const f = fixture(echo), stream = await f.host.open(), block = Buffer.alloc(65536, 0x61)
  for (let i = 0; i < 384; i++) expect((await exchange(stream, block)).equals(block)).toBe(true)
  expect(f.left.destroyed).toBe(false)
}, 15000)
it.each([
  { version: 2, event: 'opened', channel_id: 1 },
  { version: 1, event: 'opened', channel_id: 1, extra: true },
  { version: 1, event: 'opened', channel_id: 1 },
  { version: 1, event: 'open', channel_id: 2 },
  { version: 1, event: 'closed', channel_id: 99 },
  { version: 1, event: 'data', channel_id: 1, data_base64: 'YQ' },
  { version: 1, event: 'data', channel_id: 1, data_base64: '' },
  { version: 1, event: 'window', channel_id: 1, bytes: 65537 },
  { version: 1, event: 'rejected', channel_id: 1, code: 'secret detail' },
])('closes the physical carrier on a malformed, duplicated or wrong-direction frame %#', async frame => {
  const f = fixture(), stream = await f.host.open(); await tick()
  f.right.write(packet(frame)); await tick()
  expect(f.left.destroyed).toBe(true); expect(stream.destroyed).toBe(true)
})
it('rejects data beyond the originally granted receive window', async () => {
  const f = fixture(), stream = await f.host.open(); await tick()
  for (let i = 0; i < 3; i++) f.right.write(packet({ version: 1, event: 'data', channel_id: 1, data_base64: Buffer.alloc(32768).toString('base64') }))
  await tick(); expect(f.left.destroyed).toBe(true); expect(stream.destroyed).toBe(true)
})
it('rejects cumulative send credit above the original window', async () => {
  const f = fixture(), stream = await f.host.open(); await tick()
  f.right.write(packet({ version: 1, event: 'window', channel_id: 1, bytes: 1 }))
  await tick(); expect(f.left.destroyed).toBe(true); expect(stream.destroyed).toBe(true)
})
it('refuses receive credit before the fixed service has opened', async () => {
  const f = fixture(() => new Promise(() => {})), opening = f.host.open()
  const refusal = expect(opening).rejects.toThrow('SERVICE_UNAVAILABLE')
  await tick()
  f.right.write(packet({ version: 1, event: 'window', channel_id: 1, bytes: 65536 }))
  await tick(); expect(f.left.destroyed).toBe(true); await refusal
})
it('discards already credited in-flight data during close and preserves its sibling', async () => {
  const f = fixture(echo), a = await f.host.open(), b = await f.host.open(); await tick()
  f.right.write(packet({ version: 1, event: 'data', channel_id: 1, data_base64: 'YQ==' }))
  a.destroy(); await tick()
  expect(a.readableLength).toBe(0); expect(f.left.destroyed).toBe(false)
  expect(await exchange(b, Buffer.from('sibling'))).toEqual(Buffer.from('sibling'))
})
it('closes all original channels when close acknowledgement never arrives', async () => {
  const f = fixture(echo), a = await f.host.open(), b = await f.host.open(); await tick()
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
  f.right._write = () => {}
  a.destroy(); await tick()
  expect(b.destroyed).toBe(false)
  await vi.advanceTimersByTimeAsync(5001)
  expect(f.left.destroyed).toBe(true); expect(b.destroyed).toBe(true)
  await expect(f.host.open()).rejects.toThrow('SERVICE_UNAVAILABLE')
})
it('carries a maximum inner control frame across its smaller receive window', async () => {
  let guestWire: ExecutionControlWire | undefined
  const f = fixture(async stream => {
    guestWire = new ExecutionControlWire(stream, 65536, 131080, value => {
      void guestWire!.send(value as object)
    }, () => {})
  })
  const stream = await f.host.open(), value = { text: 'x'.repeat(65525) }
  expect(Buffer.byteLength(JSON.stringify(value))).toBe(65536)
  let resolve!: (value: unknown) => void
  const response = new Promise<unknown>(done => { resolve = done })
  const hostWire = new ExecutionControlWire(stream, 65536, 131080, resolve, () => {})
  await hostWire.send(value)
  expect(await response).toEqual(value)
  hostWire.close(); await tick()
  expect(f.left.destroyed).toBe(false)
})
it('rechecks the original owner before writing queued bytes to the physical channel', async () => {
  const f = fixture(), first = await f.host.open(), next = await f.host.open()
  await tick()
  const originalWrite = f.left._write.bind(f.left)
  let acknowledge!: () => void
  const sent = vi.spyOn(f.left, '_write').mockImplementationOnce((bytes, encoding, callback) => {
    originalWrite(bytes, encoding, error => { acknowledge = () => callback(error) })
  })
  first.write('first', () => {})
  await tick()
  expect(f.accepted[0].readableLength).toBe(5)
  const queued = new Promise<Error | null | undefined>(resolve => next.write('pending', error => resolve(error)))
  f.revoke()
  acknowledge()
  await tick()
  expect(sent).toHaveBeenCalledTimes(1)
  expect(await queued).toBeInstanceOf(Error)
  expect(first.destroyed).toBe(true)
  expect(next.destroyed).toBe(true)
  await expect(f.host.open()).rejects.toThrow('SERVICE_UNAVAILABLE')
})
it('invalidates all logical connections when the original owner is no longer current', async () => {
  const f = fixture(echo), a = await f.host.open(), b = await f.host.open()
  f.revoke(); a.write('refused', () => {}); await tick()
  expect(a.destroyed).toBe(true); expect(b.destroyed).toBe(true)
  await expect(f.host.open()).rejects.toThrow('SERVICE_UNAVAILABLE')
})
it('bounds unresolved opening and closes the physical carrier without retry', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
  const f = fixture(() => new Promise(() => {})), opening = f.host.open()
  const rejection = expect(opening).rejects.toThrow('SERVICE_UNAVAILABLE')
  await tick(); expect(f.accepted).toHaveLength(1)
  await vi.advanceTimersByTimeAsync(5001); await rejection
  expect(f.left.destroyed).toBe(true); expect(f.accepted[0].destroyed).toBe(true)
})
