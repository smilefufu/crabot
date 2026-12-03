import fs from 'node:fs'
import path from 'node:path'
import { endianness } from 'node:os'
import type { WorkerProcessIdentity } from 'crabot-shared'
import { ExecutionControlError } from './execution-control-protocol.js'

interface Native {
  inspectProcess(pid: number): WorkerProcessIdentity | null
  inspectProcessArguments(pid: number): string[]
}
type Failure = 'PROCESS_CHANGED' | 'CONTROL_NAMESPACE' | 'MOUNT_VIEW' | 'BACKEND_NAMESPACE' | 'LISTENER_EXPOSED'
  | 'SERVER_LISTENER_MISSING' | 'BACKEND_PRIVILEGES' | 'UPLINK_PRIVILEGES' | 'UPLINK_ARGUMENTS' | 'OBSERVATION_UNAVAILABLE'
class NetworkFailure extends Error { constructor(readonly reason: Failure) { super(reason) } }
const fail = (reason: Failure): never => { throw new NetworkFailure(reason) }
const same = (a: WorkerProcessIdentity, b: WorkerProcessIdentity | null) => !!b && a.pid === b.pid && a.parent === b.parent
  && a.owner === b.owner && a.started === b.started && a.executable === b.executable
const positive = (n: number) => Number.isSafeInteger(n) && n > 0 && n <= 2147483647
function peer(value: WorkerProcessIdentity, owner: string): WorkerProcessIdentity {
  if (!value || !positive(value.pid) || value.pid === 1 || value.parent !== 1 || value.owner !== owner
    || typeof value.started !== 'string' || !value.started || value.started.length > 4096 || value.started.includes('\0')
    || typeof value.executable !== 'string' || value.executable.length > 4096 || !path.isAbsolute(value.executable)
    || path.normalize(value.executable) !== value.executable || value.executable.includes('\0')) return fail('PROCESS_CHANGED')
  return Object.freeze({ pid: value.pid, parent: value.parent, owner: value.owner, started: value.started, executable: value.executable })
}
function proc(): void {
  if (fs.statfsSync('/proc', { bigint: true }).type !== 0x9fa0n) fail('OBSERVATION_UNAVAILABLE')
}
function namespace(pid: number, kind: 'net' | 'mnt'): string {
  // Follow only the fixed kernel magic link, then verify the opened namespace FD.
  const fd = fs.openSync('/proc/' + pid + '/ns/' + kind, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK)
  try {
    const info = fs.fstatSync(fd, { bigint: true })
    if (!info.isFile() || info.ino <= 0n || fs.statfsSync('/proc/self/fd/' + fd, { bigint: true }).type !== 0x6e736673n) {
      return fail('OBSERVATION_UNAVAILABLE')
    }
    return info.dev + ':' + info.ino
  } finally { fs.closeSync(fd) }
}
function read(file: string, max: number): string {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
  try {
    if (!fs.fstatSync(fd).isFile() || fs.statfsSync('/proc/self/fd/' + fd, { bigint: true }).type !== 0x9fa0n) return fail('OBSERVATION_UNAVAILABLE')
    const bytes = Buffer.alloc(max + 1);let length = 0, count = 0
    while (length < bytes.length && (count = fs.readSync(fd, bytes, length, bytes.length - length, null)) > 0) length += count
    if (length > max) return fail('OBSERVATION_UNAVAILABLE')
    return bytes.subarray(0, length).toString('utf8').trim()
  } finally { fs.closeSync(fd) }
}
function processStatus(pid:number):Map<string,string> {
  const status=new Map<string,string>()
  for(const line of read('/proc/'+pid+'/status',16384).split('\n')) {
    const at=line.indexOf(':');if(at<1||status.has(line.slice(0,at)))return fail('OBSERVATION_UNAVAILABLE')
    status.set(line.slice(0,at),line.slice(at+1).trim())
  }
  return status
}
function loopback(address: string, ipv6: boolean): boolean {
  const little = endianness() === 'LE', v4 = (a: string) => little ? a.endsWith('7F') : a.startsWith('7F')
  if (!ipv6) return v4(address)
  return address === (little ? '00000000000000000000000001000000' : '00000000000000000000000000000001')
    || address.startsWith(little ? '0000000000000000FFFF0000' : '00000000000000000000FFFF') && v4(address.slice(24))
}
function sockets(pid: number): Set<string> {
  const directory = fs.opendirSync('/proc/' + pid + '/fd'), result = new Set<string>()
  try {
    let entry: fs.Dirent | null, count = 0
    while ((entry = directory.readSync()) !== null) {
      if (++count > 4096 || !/^[0-9]+$/.test(entry.name)) return fail('OBSERVATION_UNAVAILABLE')
      let link: string
      try { link = fs.readlinkSync('/proc/' + pid + '/fd/' + entry.name) }
      catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;throw error }
      const match = /^socket:\[([1-9][0-9]*)\]$/.exec(link)
      if (match) result.add(match[1])
    }
  } finally { directory.closeSync() }
  return result
}
export function assertExecutionManagementListener(pid: number, port: number): void {
  if (!positive(pid) || pid === 1 || !positive(port) || port > 65535) return fail('OBSERVATION_UNAVAILABLE')
  proc()
  if (namespace(pid, 'net') !== namespace(process.pid, 'net')) return fail('BACKEND_NAMESPACE')
  const owned = sockets(pid), found = new Set<string>()
  // Kernel ABI: docs.kernel.org/networking/proc_net_tcp.html. Both tables must be observable.
  for (const kind of ['tcp', 'tcp6'] as const) {
    const lines = read('/proc/self/net/' + kind, 256 * 1024).split('\n')
    if (!/^sl\s+local_address\s+(?:rem_address|remote_address)\s+st\s/.test(lines.shift() ?? '') || lines.length > 4096) return fail('OBSERVATION_UNAVAILABLE')
    for (const line of lines) {
      const fields = line.trim().split(/\s+/), parts = fields[1]?.split(':')
      if (fields.length < 4 || !parts || parts.length !== 2 || !(kind === 'tcp' ? /^[A-F0-9]{8}$/ : /^[A-F0-9]{32}$/).test(parts[0])
        || !/^[A-F0-9]{4}$/.test(parts[1]) || !/^[A-F0-9]{2}$/.test(fields[3])) return fail('OBSERVATION_UNAVAILABLE')
      if (fields[3] !== '0A') continue
      if (fields.length < 10 || !/^[1-9][0-9]*$/.test(fields[9])) return fail('OBSERVATION_UNAVAILABLE')
      if (!loopback(parts[0], kind === 'tcp6')) return fail('LISTENER_EXPOSED')
      if (parseInt(parts[1], 16) === port && owned.has(fields[9])) found.add(fields[9])
    }
  }
  if (!found.size || ![...sockets(pid)].some(inode => found.has(inode))) fail('SERVER_LISTENER_MISSING')
}

/** Necessary readback only. Trusted launchers still prove programs, units, budgets and TAP/egress policy. */
export class LinuxExecutionManagementNetwork {
  private readonly control: WorkerProcessIdentity
  private readonly anchor: WorkerProcessIdentity
  private readonly network: string
  private readonly hostNetwork: string
  private readonly mount: string
  private failure: Failure | null = null

  constructor(private readonly native: Native, control: WorkerProcessIdentity, anchor: WorkerProcessIdentity, private readonly assertOwner: () => void) {
    if (process.platform !== 'linux' || process.getuid?.() !== 0 || process.geteuid?.() !== 0 || typeof assertOwner !== 'function') throw new ExecutionControlError('NOT_READY')
    assertOwner()
    this.control = peer(control, '0');this.anchor = peer(anchor, '0')
    if (control.pid !== process.pid || control.pid === anchor.pid) throw new ExecutionControlError('NOT_READY')
    proc();this.original(this.control);this.original(this.anchor)
    this.network = namespace(control.pid, 'net');this.hostNetwork = namespace(1, 'net');this.mount = namespace(1, 'mnt')
    this.original(this.control);this.original(this.anchor);assertOwner()
  }

  get lastFailure(): Failure | null { this.assertOwner();return this.failure }
  verifyControl(): boolean { return this.check(() => this.foundation()) }
  verifyBackend(engine: WorkerProcessIdentity, server: WorkerProcessIdentity, port: number): boolean {
    return this.check(() => {
      this.foundation()
      const peers = [peer(engine, '0'), peer(server, '0')]
      if (new Set([this.control.pid, this.anchor.pid, ...peers.map(p => p.pid)]).size !== 4 || !positive(port) || port > 65535) return fail('BACKEND_NAMESPACE')
      for (const p of peers) {
        this.original(p)
        if (namespace(p.pid, 'net') !== this.network) return fail('BACKEND_NAMESPACE')
        if (namespace(p.pid, 'mnt') !== this.mount) return fail('MOUNT_VIEW')
      }
      const status=processStatus(peers[0].pid)
      if(status.get('Uid')?.split(/\s+/).join(',')!=='0,0,0,0'||status.get('NoNewPrivs')!=='1'
        ||['CapEff','CapPrm','CapInh','CapBnd','CapAmb'].some(key=>{
          const value=status.get(key)
          return !/^[a-f0-9]{16}$/.test(value??'')||(BigInt('0x'+value)&(1n<<33n))!==0n
        })||read('/proc/'+peers[0].pid+'/attr/current',1024)!=='unconfined')return fail('BACKEND_PRIVILEGES')
      assertExecutionManagementListener(peers[1].pid, port)
      for (const p of peers) this.original(p)
      this.foundation()
    })
  }
  verifyUplink(original: WorkerProcessIdentity, uid: number, gid: number): boolean {
    return this.check(() => {
      this.foundation()
      if (!Number.isSafeInteger(uid) || uid < 1 || uid > 0xfffffffe || !Number.isSafeInteger(gid) || gid < 1 || gid > 0xfffffffe) return fail('UPLINK_PRIVILEGES')
      const p = peer(original, String(uid));this.original(p)
      if (namespace(p.pid, 'net') !== this.hostNetwork) return fail('BACKEND_NAMESPACE')
      const status=processStatus(p.pid)
      if (status.get('Uid')?.split(/\s+/).join(',') !== [uid, uid, uid, uid].join(',')
        || status.get('Gid')?.split(/\s+/).join(',') !== [gid, gid, gid, gid].join(',') || status.get('Groups') !== ''
        || status.get('NoNewPrivs') !== '1' || status.get('Seccomp') !== '2'
        || ['CapEff', 'CapPrm', 'CapInh', 'CapBnd', 'CapAmb'].some(k => !/^0+$/.test(status.get(k) ?? ''))) return fail('UPLINK_PRIVILEGES')
      const args = this.native.inspectProcessArguments(p.pid)
      if (args.length !== 5 || ![p.executable, 'slirp4netns'].includes(args[0]) || args[1] !== '--netns-type=tapfd'
        || args[2] !== '--disable-host-loopback' || args[3] !== '--enable-seccomp' || !/^[1-9][0-9]{0,6}$/.test(args[4])
        || Number(args[4]) < 3 || Number(args[4]) > 1048575) return fail('UPLINK_ARGUMENTS')
      this.original(p);this.foundation()
    })
  }

  private original(p: WorkerProcessIdentity): void { if (!same(p, this.native.inspectProcess(p.pid))) fail('PROCESS_CHANGED') }
  private foundation(): void {
    proc();this.original(this.control);this.original(this.anchor)
    if (namespace(1, 'net') !== this.hostNetwork || this.network === this.hostNetwork
      || namespace(this.control.pid, 'net') !== this.network || namespace(this.anchor.pid, 'net') !== this.network) return fail('CONTROL_NAMESPACE')
    if (namespace(1, 'mnt') !== this.mount || namespace(this.control.pid, 'mnt') !== this.mount || namespace(this.anchor.pid, 'mnt') !== this.mount) return fail('MOUNT_VIEW')
    this.original(this.control);this.original(this.anchor)
  }
  private check(observe: () => void): boolean {
    this.assertOwner()
    try { observe();this.assertOwner();this.failure = null;return true }
    catch (error) { this.assertOwner();this.failure = error instanceof NetworkFailure ? error.reason : 'OBSERVATION_UNAVAILABLE';return false }
  }
}
