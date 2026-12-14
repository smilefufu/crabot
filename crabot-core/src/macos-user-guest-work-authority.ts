import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { ChildProcess } from 'node:child_process'
import type { WorkerProcessIdentity } from 'crabot-shared'
import type { ExecutionControlActor } from './execution-control-authority.js'
import { ExecutionControlDispatch, type ExecutionControlOperations } from './execution-control-dispatch.js'
import { listenExecutionControl } from './execution-control-listener.js'
import { controlUuid, ExecutionControlError } from './execution-control-protocol.js'
import { ExecutionControlServer, type ExecutionControlLimits } from './execution-control-server.js'
import type { LinuxExecutionControlBudget } from './execution-managed-core-types.js'
import type { ExecutionBackendRoleLimit } from './execution-opensandbox-types.js'
import type { LinuxExecutionResourceIdentity } from './execution-domain-types.js'

const fixedGroup = '/crabot-mac-guest/control'
const cgroups = '/sys/fs/cgroup'
const workDirectory = '/run/crabot-mac-guest/work'
const entry = path.join(__dirname, 'macos-user-guest-work-service.js')
function denied(): never { throw new ExecutionControlError('UNAUTHORIZED') }
const hash = (values: string[]) => createHash('sha256').update(values.join('\0')).digest('hex')
const positive = (n: number) => Number.isSafeInteger(n) && n > 0

/** Values from the original guest Root's charged launch, never request fields. */
export interface OriginalGuestRole {
  child: ChildProcess
  uid: number
  gid: number
  dataDir: string
  vmId: string
  guestBoot: string
  cgroupInode: string
  limits: LinuxExecutionControlBudget
  requireChargedWorkspace(): void
}
function kernelText(file: string, maximum: number): string {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | fs.constants.O_NOFOLLOW)
  try {
    const s = fs.fstatSync(fd)
    if (!s.isFile() || file.startsWith(cgroups + '/') && (s.uid !== 0 || (s.mode & 0o022))) return denied()
    const bytes = Buffer.alloc(maximum + 1)
    let count = 0
    while (count < bytes.length) {
      const n = fs.readSync(fd, bytes, count, bytes.length - count, null)
      if (!n) break
      count += n
    }
    if (count > maximum) return denied()
    return bytes.toString('utf8', 0, count).trim()
  } finally { fs.closeSync(fd) }
}
function protectedPath(name: string, directory: boolean): void {
  if (fs.realpathSync(name) !== name) denied()
  for (let current = name;; current = path.dirname(current)) {
    const s = fs.lstatSync(current)
    if (s.uid !== 0 || (s.mode & 0o022) || (current === name && !directory ? !s.isFile() || s.nlink !== 1 : !s.isDirectory())) denied()
    if (current === '/') return
  }
}
function sameCgroupLimits(directory: string, inode: string, limits: LinuxExecutionControlBudget): boolean {
  const cpu = kernelText(directory+'/cpu.max',128).split(' ')
  return fs.statfsSync(directory,{bigint:true}).type === 0x63677270n && fs.statSync(directory,{bigint:true}).ino.toString() === inode
    && kernelText(directory+'/memory.max',128) === String(limits.memory_bytes) && kernelText(directory+'/memory.swap.max',128) === '0'
    && kernelText(directory+'/pids.max',128) === String(limits.pids) && cpu.length === 2 && cpu.every(n => /^[1-9][0-9]*$/.test(n))
    && BigInt(cpu[0])*1000000000n === BigInt(cpu[1])*BigInt(limits.nano_cpus)
}

/** Real, effective, saved and filesystem identities must all remain ordinary in the original guest. */
export function macGuestOrdinaryIdentity(status: string, uid: number, gid: number): boolean {
  const lines = status.split('\n')
  const field = (name: string) => lines.find(line => line.startsWith(name + ':'))?.slice(name.length + 1).trim()
  const ids = (name: string, expected: number) => field(name)?.split(/\s+/).join(',') === Array(4).fill(String(expected)).join(',')
  const groups = field('Groups')
  return ids('Uid', uid) && ids('Gid', gid) && groups !== undefined
    && (groups === '' || groups.split(/\s+/).every(group => group === String(gid))) && field('NoNewPrivs') === '1'
    && ['CapInh', 'CapPrm', 'CapEff', 'CapAmb'].every(name => /^0+$/.test(field(name) ?? ''))
}

/** The installed parent covers the ordinary service's one leaf and keeps all its memory and processes charged. */
export function inspectMacGuestControlParent(parent: ExecutionBackendRoleLimit, original: LinuxExecutionResourceIdentity, expectedChildren: 0 | 1 = 1): boolean {
  const directory = cgroups + parent.cgroup_path
  protectedPath(directory,true)
  return kernelText('/proc/sys/kernel/random/boot_id',64) === original.boot_id && sameCgroupLimits(directory,original.cgroup_inode,parent)
    && kernelText(directory+'/cgroup.procs',128) === '' && kernelText(directory+'/cgroup.stat',8192).split('\n').includes('nr_descendants ' + expectedChildren)
}

/** Local to the private Linux guest. The OS peer must be the Root's exact original ordinary child. */
export class MacUserGuestWorkAuthority {
  private readonly peer: WorkerProcessIdentity
  private readonly node = fs.realpathSync(process.execPath)
  private readonly owner: ExecutionControlActor['owner']
  private readonly limits: LinuxExecutionControlBudget
  private readonly native: {inspectProcess(pid: number): WorkerProcessIdentity | null; inspectProcessArguments(pid: number): string[]}

  constructor(private readonly role: Readonly<OriginalGuestRole>, private readonly group = fixedGroup) {
    if (process.platform !== 'linux' || process.getuid?.() !== 0 || process.geteuid?.() !== 0 || !role.child.pid
      || ![role.uid,role.gid].every(n => positive(n) && n <= 0xfffffffe) || !controlUuid(role.vmId) || !controlUuid(role.guestBoot)
      || group !== fixedGroup && group !== '/crabot.slice/crabot-execution.slice/crabot-execution-u' + role.uid + '.slice/crabot-execution-u' + role.uid + '-control.slice/guest-work'
      || !/^[1-9][0-9]{0,19}$/.test(role.cgroupInode) || role.dataDir !== path.resolve(role.dataDir) || role.dataDir === '/'
      || ![role.limits.memory_bytes,role.limits.pids,role.limits.nano_cpus].every(positive)) denied()
    this.role = Object.freeze({ ...role })
    this.limits = Object.freeze({ ...role.limits })
    this.native = require('../../scripts/lib/process-identity.cjs')
    const peer = this.native.inspectProcess(role.child.pid!)
    if (!peer || peer.parent !== process.pid || peer.owner !== String(role.uid) || peer.executable !== this.node) denied()
    this.peer = Object.freeze({ ...peer })
    this.owner = Object.freeze({ instance_id: hash([peer.owner,role.dataDir]),
      runtime_id: hash([role.guestBoot,role.vmId,peer.owner,String(peer.pid),peer.started]) })
    this.requireCurrent()
  }

  authorize(peer: WorkerProcessIdentity): ExecutionControlActor {
    if (!isDeepStrictEqual(peer, this.peer)) denied()
    this.requireCurrent()
    return Object.freeze({ peer: this.peer, uid: this.role.uid, owner: this.owner })
  }
  revalidate(actor: ExecutionControlActor): void {
    if (actor.uid !== this.role.uid || !isDeepStrictEqual(actor.owner, this.owner)) denied()
    this.authorize(actor.peer)
  }

  private requireCurrent(): void {
    try {
      const r = this.role, peer = this.peer, group = this.group, directory = cgroups + group
      r.requireChargedWorkspace()
      if (r.child.pid !== peer.pid || r.child.exitCode !== null || r.child.signalCode !== null
        || !isDeepStrictEqual(this.native.inspectProcess(peer.pid), peer) || kernelText('/proc/sys/kernel/random/boot_id', 64) !== r.guestBoot
        || fs.statfsSync(cgroups, {bigint:true}).type !== 0x63677270n || fs.statSync(directory,{bigint:true}).ino.toString() !== r.cgroupInode) denied()
      protectedPath(this.node,false); protectedPath(entry,false); protectedPath(directory,true)
      for (let current = directory;; current = path.dirname(current)) {
        for (const file of ['cgroup.procs','cgroup.threads','cgroup.subtree_control']) {
          const s = fs.lstatSync(path.join(current,file))
          if (!s.isFile() || s.uid !== 0 || (s.mode & 0o022)) denied()
        }
        if (current === cgroups) break
      }
      const status = kernelText('/proc/' + peer.pid + '/status', 16384)
      if (!macGuestOrdinaryIdentity(status, r.uid, r.gid)
        || !isDeepStrictEqual(this.native.inspectProcessArguments(peer.pid), [this.node,entry])
        || kernelText('/proc/' + peer.pid + '/cgroup',1024) !== '0::' + group
        || !sameCgroupLimits(directory,r.cgroupInode,this.limits)
        || kernelText(directory+'/cgroup.procs',128) !== String(peer.pid) || !kernelText(directory+'/cgroup.stat',8192).split('\n').includes('nr_descendants 0')) denied()
      r.requireChargedWorkspace()
      if (!isDeepStrictEqual(this.native.inspectProcess(peer.pid), peer)
        || fs.statSync(directory,{bigint:true}).ino.toString() !== r.cgroupInode
        || kernelText('/proc/' + peer.pid + '/cgroup',1024) !== '0::' + group) denied()
    } catch { denied() }
  }
}
/** Only the original guest Root calls this for its supervised child and genuine workspace/ledger operations. */
export function listenMacUserGuestWork(role: OriginalGuestRole, operations: ExecutionControlOperations, limits: ExecutionControlLimits, group = fixedGroup) {
  const authority = new MacUserGuestWorkAuthority(role,group)
  const native = require('../../scripts/lib/process-identity.cjs')
  return listenExecutionControl(workDirectory, native, generation =>
    new ExecutionControlServer(generation, authority, fd => native.inspectPeer(fd), new ExecutionControlDispatch(operations), limits))
}
