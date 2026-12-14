import { randomBytes } from 'node:crypto'
import { performance } from 'node:perf_hooks'
import type { Duplex } from 'node:stream'
import { isDeepStrictEqual, TextDecoder } from 'node:util'
import { ExecutionControlError } from './execution-control-error.js'
import { MacUserGuestChannels } from './macos-user-guest-channels.js'
import { macGuestWorkClient } from './macos-user-guest-work-client.js'
import type { MacUserGuestSessionFrame } from './macos-user-guest-channel-types.js'

type Bind = Extract<MacUserGuestSessionFrame, { event: 'bind' }>
type Original = Pick<Bind, 'installation_id' | 'instance_id' | 'core_generation' | 'vm_id'>
const unavailable = () => new ExecutionControlError('SERVICE_UNAVAILABLE')
const uuid = (v: unknown): v is string => typeof v === 'string' && v !== '00000000-0000-0000-0000-000000000000'
  && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(v)

/** Only the selected VMM supplies this stream. Each successful result belongs to its original Core and physical connection. */
export function bindMacUserGuestHost(transport: Duplex, original: () => Original): Promise<{ guest_boot_id: string; channels: MacUserGuestChannels; openWork: ReturnType<typeof macGuestWorkClient> }> {
  return new Promise((resolve, reject) => {
    const deadline = performance.now() + 5000, nonce = randomBytes(32).toString('hex')
    let expected: Original, bytes = 0, written = false, guestBoot: string | undefined, done = false
    const timer = setTimeout(fail, 5000)
    const current = () => isDeepStrictEqual(expected, original()) && !transport.destroyed
    function cleanup() {
      clearTimeout(timer); transport.off('readable', read); transport.off('error', fail); transport.off('end', fail); transport.off('close', fail)
    }
    function fail() {
      if (done) return
      done = true; cleanup(); transport.destroy(); reject(unavailable())
    }
    function finish() {
      if (!written || !guestBoot || done) return
      if (!current() || performance.now() >= deadline || transport.readableLength) return fail()
      cleanup()
      const channels = MacUserGuestChannels.host(transport, current)
      done = true; resolve({ channels, guest_boot_id: guestBoot, openWork: macGuestWorkClient(channels, expected.vm_id, current) })
    }
    function read() {
      try {
        if (!current() || performance.now() >= deadline) return fail()
        if (guestBoot) { if (transport.readableLength) fail(); return }
        if (!bytes) {
          const header: Buffer | null = transport.read(4)
          if (!header) return
          if (!Buffer.isBuffer(header) || header.length !== 4) return fail()
          bytes = header.readUInt32BE(0)
          if (!bytes || bytes > 4096) return fail()
        }
        const body: Buffer | null = transport.read(bytes)
        if (!body) return
        if (!Buffer.isBuffer(body) || body.length !== bytes) return fail()
        const frame = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body))
        if (!frame || typeof frame !== 'object' || Array.isArray(frame) || Object.keys(frame).sort().join(',') !== 'event,guest_boot_id,nonce,version'
          || frame.version !== 1 || frame.event !== 'bound' || frame.nonce !== nonce || !uuid(frame.guest_boot_id) || transport.readableLength) return fail()
        guestBoot = frame.guest_boot_id; finish()
      } catch { fail() }
    }
    try {
      expected = { ...original() }
      if (Object.keys(expected).sort().join(',') !== 'core_generation,installation_id,instance_id,vm_id'
        || !uuid(expected.installation_id) || !uuid(expected.core_generation) || !uuid(expected.vm_id)
        || typeof expected.instance_id !== 'string' || !/^[0-9a-f]{64}$/.test(expected.instance_id) || !current()
        || transport.readableLength || transport.readableEnded || transport.writableEnded) return fail()
      transport.on('readable', read); transport.once('error', fail); transport.once('end', fail); transport.once('close', fail)
      const frame: Bind = { version: 1, event: 'bind', ...expected, nonce }
      const body = Buffer.from(JSON.stringify(frame)), header = Buffer.alloc(4)
      header.writeUInt32BE(body.length)
      if (performance.now() >= deadline) return fail()
      transport.write(Buffer.concat([header, body]), error => {
        if (done) return
        try { if (error) return fail(); written = true; finish() } catch { fail() }
      })
    } catch { fail() }
  })
}
