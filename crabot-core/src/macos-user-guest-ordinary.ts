import fs from 'node:fs'
import path from 'node:path'
import { spawn, type ChildProcess } from 'node:child_process'
import { isDeepStrictEqual } from 'node:util'
import type { Duplex } from 'node:stream'
import type { WorkerProcessIdentity } from 'crabot-shared'
import type { LinuxExecutionServiceConfiguration } from './execution-linux-service.js'
import { controlUuid, ExecutionControlError } from './execution-control-protocol.js'
import type { OriginalGuestRole } from './macos-user-guest-work-authority.js'

/** Supplied only by the fixed guest ingress after it binds the original host's physical connection. */
export interface MacGuestWorkConnection {
  vmId: string
  guestBoot: string
  transport: Duplex
  requireCurrent(): void
}

type Control = LinuxExecutionServiceConfiguration['controls'][number]
const failed = (): never => { throw new ExecutionControlError('NOT_READY') }
const unknown = (): never => { throw new ExecutionControlError('OUTCOME_UNKNOWN') }
const kernel = '/sys/fs/cgroup'
function read(directory: string, control: string): string {
  const fd = fs.openSync(path.join(directory,control), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW)
  try {
    const stat = fs.fstatSync(fd), bytes = Buffer.alloc(8193)
    if (!stat.isFile() || stat.uid !== 0 || stat.mode & 0o022) return failed()
    const count = fs.readSync(fd,bytes,0,bytes.length,null)
    if (count >= bytes.length) return failed()
    return bytes.toString('ascii',0,count).trim()
  } finally { fs.closeSync(fd) }
}
function write(directory: string, control: string, value: string): void {
  const fd = fs.openSync(path.join(directory,control),fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW)
  try {
    const stat = fs.fstatSync(fd)
    if (!stat.isFile() || stat.uid !== 0 || stat.mode & 0o022 || fs.writeSync(fd,value) !== value.length) failed()
  } finally { fs.closeSync(fd) }
}
export function macGuestOriginalChildGone(closed: boolean, pid: number | undefined, birth: WorkerProcessIdentity | undefined,
  native: {inspectProcess(pid: number): WorkerProcessIdentity | null; isProcessExited(pid: number): boolean}): boolean {
  if (!closed) return false
  if (pid === undefined) return birth === undefined
  try {
    const current = native.inspectProcess(pid)
    if (!current) return native.isProcessExited(pid) === true
    return !!birth && current.pid === pid && typeof current.started === 'string' && current.started.length > 0 && current.started !== birth.started
  } catch { return false }
}
function programs(python: string) {
  const root = path.resolve(__dirname,'../..'), bootstrap = path.join(root,'scripts/lib/macos_user_guest_exec.py')
  if (process.platform !== 'linux' || process.getuid?.() !== 0 || process.geteuid?.() !== 0
    || process.execPath !== path.join(root,'.product-runtime/node/bin/node') || !python.startsWith(root + '/')
    || ![python, bootstrap].every(f => {
      const s = fs.lstatSync(f)
      return fs.realpathSync(f) === f && s.isFile() && s.nlink === 1 && s.uid === 0 && !(s.mode & 0o022)
    })) return failed()
  return bootstrap
}
function waitBound(child: ChildProcess, vm: MacGuestWorkConnection, instance: string): Promise<void> {
  return new Promise((resolve,reject) => {
    const end = (ok: boolean) => {
      clearTimeout(timer)
      child.off('close',closed); child.off('error',closed); child.off('message',bound)
      ok ? resolve() : reject(new ExecutionControlError('NOT_READY'))
    }
    const bound = (ack: unknown) => end(isDeepStrictEqual(ack,{version:1,event:'bound_guest_work_service'}))
    const closed = () => end(false), timer = setTimeout(closed,5000)
    child.once('close',closed); child.once('error',closed); child.once('message',bound)
    child.send({version:1,vm_id:vm.vmId,guest_boot_id:vm.guestBoot,instance_id:instance}, error => { if (error) closed() })
  })
}

/** Holds this original cgroup even if setup or cleanup cannot establish the child's real exit. */
export async function launchMacGuestOrdinary(python: string, control: Control, vm: MacGuestWorkConnection,
  checkRegistered: (expectedChildren: 0 | 1) => void, assertOwner: () => void) {
  const bootstrap = programs(python), { uid,gid,data_dir } = control.account, limits = control.launch.limits
  const base = 'crabot-execution-u' + uid, parentGroup = '/crabot.slice/crabot-execution.slice/' + base + '.slice/' + base + '-control.slice'
  if (!Number.isSafeInteger(uid) || !Number.isSafeInteger(gid) || uid <= 0 || gid <= 0 || uid >= 0xffffffff || gid >= 0xffffffff
    || control.launch.parent.cgroup_path !== parentGroup || !controlUuid(vm.vmId) || !controlUuid(vm.guestBoot)) return failed()
  const parent = kernel + parentGroup, leaf = parent + '/guest-work'
  const keep = () => { vm.requireCurrent(); checkRegistered(1); vm.requireCurrent() }
  vm.requireCurrent(); checkRegistered(0)
  if (fs.realpathSync(parent) !== parent || fs.statfsSync(parent,{bigint:true}).type !== 0x63677270n
    || fs.statSync(parent,{bigint:true}).ino.toString() !== control.launch.parent_identity.cgroup_inode) return failed()
  const controllers = read(parent,'cgroup.controllers').split(/\s+/)
  if (!['cpu','memory','pids'].every(c => controllers.includes(c))) return failed()
  write(parent,'cgroup.subtree_control','+cpu +memory +pids')
  checkRegistered(0)
  fs.mkdirSync(leaf) // Existing or uncertain prior work keeps the reservation.
  const inode = fs.statSync(leaf,{bigint:true}).ino.toString()
  let child: ChildProcess | undefined, birth: WorkerProcessIdentity | undefined, exited = false
  const native = require('../../scripts/lib/process-identity.cjs')
  const originalLeaf = () => {
    assertOwner()
    if (fs.realpathSync(leaf) !== leaf || fs.statSync(leaf,{bigint:true}).ino.toString() !== inode
      || fs.statSync(parent,{bigint:true}).ino.toString() !== control.launch.parent_identity.cgroup_inode) unknown()
  }
  let closing: Promise<void> | undefined
  const close = () => closing ??= (async () => {
    originalLeaf()
    if (child?.connected) child.disconnect()
    child?.stdin?.destroy(); child?.stdout?.destroy()
    if (child && !exited) await new Promise<void>((resolve,reject) => {
      const done = () => { clearTimeout(timer); resolve() }, timer = setTimeout(() => { child!.off('close',done); reject(new ExecutionControlError('OUTCOME_UNKNOWN')) },5000)
      child!.once('close',done)
    })
    originalLeaf()
    if (child && !macGuestOriginalChildGone(exited,child.pid,birth,native)
      || read(leaf,'cgroup.procs') || !read(leaf,'cgroup.stat').split('\n').includes('nr_descendants 0')
      || !read(leaf,'cgroup.events').split('\n').includes('populated 0')) unknown()
    fs.rmdirSync(leaf)
  })()
  try {
    for (const name of ['cpu.max','memory.max','memory.swap.max','pids.max']) {
      originalLeaf()
      const expected = read(parent,name)
      write(leaf,name,expected)
      if (read(leaf,name) !== expected) failed()
    }
    keep(); originalLeaf()
    const member = fs.openSync(path.join(leaf,'cgroup.procs'),fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW)
    try {
      child = spawn(python,['-I','-B',bootstrap,String(uid),String(gid)],{
        cwd:'/',env:{PATH:'/usr/bin:/bin',LANG:'C'},stdio:['pipe','pipe','inherit','ipc',member],
      })
    } finally { fs.closeSync(member) }
    child.once('close',() => { exited = true })
    await waitBound(child,vm,control.instance_id)
    keep(); originalLeaf()
    const program = child, actual = program.pid && native.inspectProcess(program.pid)
    if (!actual || actual.parent !== process.pid || actual.owner !== String(uid) || actual.executable !== process.execPath) return failed()
    birth = {...actual}
    const role: OriginalGuestRole = { child:program, uid,gid,dataDir:data_dir,vmId:vm.vmId,guestBoot:vm.guestBoot,cgroupInode:inode,limits,requireChargedWorkspace:keep }
    return { role, attach() {
      keep()
      if (!program.stdin || !program.stdout || !program.connected || vm.transport.destroyed) return failed()
      const disconnect = () => { if (program.connected) program.disconnect() }
      vm.transport.once('close',disconnect); vm.transport.once('error',disconnect)
      program.once('close',() => { vm.transport.off('close',disconnect); vm.transport.off('error',disconnect); vm.transport.destroy() })
      program.stdin.once('error',disconnect); program.stdout.once('error',disconnect)
      vm.transport.pipe(program.stdin); program.stdout.pipe(vm.transport)
    },close }
  } catch (error) { await close(); throw error }
}
