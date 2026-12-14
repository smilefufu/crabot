import { randomUUID } from 'node:crypto'
import { performance } from 'node:perf_hooks'
import { Duplex, PassThrough } from 'node:stream'
import { afterEach, expect, it, vi } from 'vitest'
import { bindMacUserGuestHost } from './macos-user-guest-session.js'
import { MacUserGuestChannels } from './macos-user-guest-channels.js'

const close: (() => void)[] = []
afterEach(() => { vi.useRealTimers(); for (const fn of close.splice(0)) fn() })
function packet(value: unknown) {
  const data = Buffer.from(JSON.stringify(value)), header = Buffer.alloc(4)
  header.writeUInt32BE(data.length); return Buffer.concat([header, data])
}
function fixture() {
  const rx = new PassThrough(), tx = new PassThrough(), host = Duplex.from({ readable: rx, writable: tx })
  const guest = Duplex.from({ readable: tx, writable: rx })
  host.on('error', () => {}); guest.on('error', () => {})
  const original = { installation_id: randomUUID(), instance_id: '1'.repeat(64), core_generation: randomUUID(), vm_id: randomUUID() }
  const current = vi.fn(() => ({ ...original })), boot = randomUUID()
  close.push(() => { host.destroy(); guest.destroy() })
  return { host, guest, original, current, boot }
}
it('binds the original four local identifiers before opening a real channel and refreshes the nonce for every connection', async () => {
  const nonces = []
  for (let i = 0; i < 2; ++i) {
    const f = fixture(), accepted = vi.fn(async () => {})
    f.guest.once('data', bytes => {
      const first = JSON.parse(bytes.subarray(4)); expect(first).toEqual({ version: 1, event: 'bind', ...f.original, nonce: expect.stringMatching(/^[0-9a-f]{64}$/) })
      nonces.push(first.nonce)
      const ack = packet({ version: 1, event: 'bound', nonce: first.nonce, guest_boot_id: f.boot })
      f.guest.write(ack.subarray(0, 2)); f.guest.write(ack.subarray(2, 9)); f.guest.write(ack.subarray(9))
      const mux = MacUserGuestChannels.guest(f.guest, () => true, accepted)
      close.push(() => mux.close())
    })
    const bound = await bindMacUserGuestHost(f.host, f.current)
    expect(bound.guest_boot_id).toBe(f.boot); expect(accepted).not.toHaveBeenCalled()
    await bound.channels.open(); expect(accepted).toHaveBeenCalledOnce()
    expect(bound).not.toHaveProperty('execution_ready')
    bound.channels.close()
  }
  expect(new Set(nonces).size).toBe(2)
})
it.each(['nonce', 'wrong-role', 'extra', 'bad-boot', 'duplicate', 'size', 'invalid-utf8', 'stale'] as const)('rejects %s and closes the original connection', async reason => {
  const f = fixture()
  f.guest.once('data', bytes => {
    const bind = JSON.parse(bytes.subarray(4)), frame: Record<string, unknown> = { version: 1, event: 'bound', nonce: bind.nonce, guest_boot_id: f.boot }
    if (reason === 'nonce') frame.nonce = '0'.repeat(64)
    if (reason === 'wrong-role') frame.event = 'open'
    if (reason === 'extra') frame.execution_ready = true
    if (reason === 'bad-boot') frame.guest_boot_id = 'pid-1'
    if (reason === 'stale') f.current.mockReturnValue({ ...f.original, core_generation: randomUUID() })
    const bytesOut = packet(frame)
    if (reason === 'size') bytesOut.writeUInt32BE(4097)
    if (reason === 'invalid-utf8') bytesOut[8] = 255
    f.guest.write(reason === 'duplicate' ? Buffer.concat([bytesOut, bytesOut]) : bytesOut)
  })
  await expect(bindMacUserGuestHost(f.host, f.current)).rejects.toThrow()
  expect(f.host.destroyed).toBe(true)
})
it.each([4999, 5000])('sends the first bind only while the original identity proof is current at %i ms', async elapsed => {
  const f = fixture(), write = vi.spyOn(f.host, 'write')
  const now = vi.spyOn(performance, 'now').mockReturnValue(0)
  f.current.mockImplementation(() => {
    now.mockReturnValue(elapsed)
    return { ...f.original }
  })
  f.guest.once('data', bytes => {
    const bind = JSON.parse(bytes.subarray(4))
    f.guest.write(packet({ version: 1, event: 'bound', nonce: bind.nonce, guest_boot_id: f.boot }))
  })
  try {
    const result = bindMacUserGuestHost(f.host, f.current)
    if (elapsed < 5000) {
      const session = await result
      expect(session.guest_boot_id).toBe(f.boot)
      expect(write).toHaveBeenCalledOnce()
      session.channels.close()
    } else {
      await expect(result).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' })
      expect(write).not.toHaveBeenCalled()
      expect(f.host.destroyed).toBe(true)
    }
  } finally { now.mockRestore() }
})
it('bounds a silent peer and never opens a channel', async () => {
  vi.useFakeTimers()
  const f = fixture(), result = bindMacUserGuestHost(f.host, f.current)
  const rejected = expect(result).rejects.toThrow()
  await vi.advanceTimersByTimeAsync(5000); await rejected
  expect(f.host.destroyed).toBe(true)
})
