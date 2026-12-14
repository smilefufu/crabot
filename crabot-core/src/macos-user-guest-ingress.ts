import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { Duplex } from 'node:stream'
import { isDeepStrictEqual } from 'node:util'
import type { WorkerProcessIdentity } from 'crabot-shared'
import { controlUuid, ExecutionControlError } from './execution-control-protocol.js'
import { type MacGuestWorkConnection, macGuestOriginalChildGone } from './macos-user-guest-ordinary.js'

const init = '/run/crabot-mac-guest/init', socketUnit = 'crabot-mac-guest-vsock.socket', template = 'crabot-mac-guest-vsock@.service'
const components = ['macos_user_guest_activation.py','macos_user_guest_handoff.py','macos_user_guest_session.py',socketUnit,template]
const unavailable = (): never => { throw new ExecutionControlError('NOT_READY') }
function protectedBytes(file: string): Buffer {
  if (fs.realpathSync(file) !== file) return unavailable()
  for (let current = path.dirname(file);; current = path.dirname(current)) {
    const stat = fs.lstatSync(current)
    if (!stat.isDirectory() || stat.uid !== 0 || stat.mode & 0o022) return unavailable()
    if (current === '/') break
  }
  const fd = fs.openSync(file,fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
  try {
    const stat = fs.fstatSync(fd), data = Buffer.alloc(65537)
    if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== 0 || stat.mode & 0o022 || stat.size > 65536) return unavailable()
    const n = fs.readSync(fd,data,0,data.length,null)
    if (!n || n > 65536 || n !== stat.size) return unavailable()
    return data.subarray(0,n)
  } finally { fs.closeSync(fd) }
}

/** A marker or a VSOCK on an ordinary Linux installation cannot select this role. */
export function isInstalledMacPrivateGuest(root: string): boolean {
  if (process.platform !== 'linux' || process.getuid?.() !== 0 || process.geteuid?.() !== 0
    || !/^\/opt\/crabot-user-sandbox\/releases\/[0-9a-f]{64}$/.test(root)
    || !fs.existsSync(init) || !fs.readFileSync('/proc/cmdline','utf8').trim().split(/\s+/).includes('crabot.mac_guest=1')) return false
  if (fs.readlinkSync('/proc/1/exe') !== fs.realpathSync('/usr/lib/systemd/systemd')
    || fs.statfsSync(init,{bigint:true}).type !== 0x01021994n) return unavailable()
  for (const name of components) {
    const source = protectedBytes(path.join(root,'scripts/lib',name))
    if (!source.equals(protectedBytes(path.join(init,name)))) return unavailable()
    if ([socketUnit,template].includes(name) && !source.equals(protectedBytes('/run/systemd/system/'+name))) return unavailable()
  }
  return true
}

/** Only the already qualified original guest Root starts this fixed bridge inside its own infrastructure budget. */
export function startMacUserGuestIngress(root: string, assertOwner: () => void) {
  assertOwner()
  if (!isInstalledMacPrivateGuest(root)) return unavailable()
  const native = require('../../scripts/lib/process-identity.cjs')
  const child = spawn('/usr/bin/python3',['-I','-B',path.join(root,'scripts/lib/macos_user_guest_activation.py'),'ingress'],{
    cwd:'/',env:{PATH:'/usr/bin:/bin',LANG:'C'},stdio:['pipe','pipe','inherit','pipe'],
  })
  const info = child.stdio[3] as Duplex, transport = Duplex.from({readable:child.stdout!,writable:child.stdin!})
  const exit = new Promise<void>(resolve => child.once('close',()=>resolve()))
  let exited = false, birth: WorkerProcessIdentity | undefined, closing: Promise<void> | undefined
  child.once('close',()=>{ exited = true; transport.destroy(); info.destroy() })
  child.on('error',()=>{ transport.destroy(); info.destroy() })
  transport.on('error',()=>child.stdin?.destroy())
  const current = () => {
    assertOwner()
    if (!birth || !child.pid || exited || child.exitCode !== null || child.signalCode !== null
      || !isDeepStrictEqual(birth,native.inspectProcess(child.pid))) return unavailable()
  }
  const close = () => closing ??= (async () => {
    assertOwner()
    transport.destroy(); child.stdin?.destroy(); child.stdout?.destroy(); info.destroy()
    let timer: NodeJS.Timeout | undefined
    try {
      await Promise.race([exit,new Promise<never>((_,reject)=>{ timer=setTimeout(()=>reject(new ExecutionControlError('OUTCOME_UNKNOWN')),6500) })])
    } finally { clearTimeout(timer) }
    assertOwner()
    if (!macGuestOriginalChildGone(exited,child.pid,birth,native)) throw new ExecutionControlError('OUTCOME_UNKNOWN')
  })()
  const connection = new Promise<MacGuestWorkConnection>((resolve,reject) => {
    const bytes: Buffer[] = []
    let length = 0, done = false
    const fail = () => { if (!done) { done=true; reject(new ExecutionControlError('NOT_READY')) } }
    info.on('error',fail); child.once('close',fail)
    info.on('data',(chunk: Buffer)=>{
      if (!Buffer.isBuffer(chunk) || done || (length += chunk.length) > 74) { fail(); info.destroy(); return }
      bytes.push(chunk)
    })
    info.once('end',()=>{
      if (done) return
      try {
        const identities = /^([0-9a-f-]{36}) ([0-9a-f-]{36})\n$/.exec(Buffer.concat(bytes).toString('ascii'))
        if (!identities || length !== 74 || !controlUuid(identities[1]) || !controlUuid(identities[2])
          || fs.readFileSync('/proc/sys/kernel/random/boot_id','utf8').trim() !== identities[2]) return fail()
        const identity = child.pid && native.inspectProcess(child.pid)
        if (!identity || identity.pid !== child.pid || identity.parent !== process.pid || identity.owner !== '0'
          || identity.executable !== fs.realpathSync('/usr/bin/python3')) return fail()
        birth = Object.freeze({...identity})
        current(); done=true
        resolve({vmId:identities[1],guestBoot:identities[2],transport,requireCurrent:current})
      } catch { fail() }
    })
  })
  return {connection,close}
}
