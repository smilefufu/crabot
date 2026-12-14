import fs from 'node:fs'
import { Duplex } from 'node:stream'
import { isDeepStrictEqual } from 'node:util'
import { MacUserGuestWorkRelay } from './macos-user-guest-work-relay.js'
import { controlUuid } from './execution-control-protocol.js'

/** The measured guest Root spawns this exact ordinary entry, below its charged control limit. */
function start(): void {
  if (process.platform !== 'linux' || !process.getuid?.() || process.getuid() !== process.geteuid!()
    || !process.connected || process.argv.length !== 2 || fs.realpathSync(process.argv[1]) !== __filename) throw Error('unqualified guest service')
  const native = require('../../scripts/lib/process-identity.cjs')
  const parent = native.inspectPeerCredentials(3)
  if (parent?.owner !== '0' || parent.pid !== process.ppid || !parent.started) throw Error('unverified guest Root parent')
  const physical = Duplex.from({readable:process.stdin, writable:process.stdout})
  let relay: MacUserGuestWorkRelay | undefined
  const close = () => {
    relay?.close(); physical.destroy()
    if (process.connected) process.disconnect()
  }
  const timer = setTimeout(close, 5000)
  const current = () => process.connected && parent.pid === process.ppid && isDeepStrictEqual(parent,native.inspectPeerCredentials(3))
  process.on('disconnect', close);physical.once('close',close)
  process.once('message', (input: unknown) => {
    clearTimeout(timer)
    try {
      if (!current() || !input || typeof input !== 'object' || Array.isArray(input)
        || Object.keys(input).sort().join(',') !== 'guest_boot_id,instance_id,version,vm_id') throw Error('invalid guest source')
      const m = input as Record<string,unknown>
      if (m.version !== 1 || !controlUuid(m.vm_id) || !controlUuid(m.guest_boot_id) || typeof m.instance_id !== 'string'
        || fs.readFileSync('/proc/sys/kernel/random/boot_id','utf8').trim() !== m.guest_boot_id) throw Error('guest boot changed')
      relay = new MacUserGuestWorkRelay(physical,m.vm_id,current,{inFlight:16,frameBytes:65536,pendingBytes:131080,requestMs:45000},m.instance_id)
      process.once('message',close)
      process.send!({version:1,event:'bound_guest_work_service'}, error => { if (error) close() })
    } catch { close() }
  })
}
if (require.main === module) {
  try { start() } catch {
    process.exitCode = 1
    process.stdin.destroy()
    if (process.connected) process.disconnect()
  }
}
