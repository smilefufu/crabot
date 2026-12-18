import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import type { WorkerProcessIdentity } from 'crabot-shared'
import type { LinuxExecutionManagedCoreBirth } from './execution-managed-core-types.js'
import { controlUuid } from './execution-control-protocol.js'
import { copyLinuxResourceIdentity } from './execution-resource-floor.js'

interface NativeInspector {
  inspectProcess(pid: number): WorkerProcessIdentity | null
  inspectProcessArguments(pid: number): string[]
}
const same = (left: WorkerProcessIdentity, right: WorkerProcessIdentity | null) => !!right
  && left.pid === right.pid && left.parent === right.parent && left.owner === right.owner
  && left.started === right.started && left.executable === right.executable
const positive = (value: number) => Number.isSafeInteger(value) && value > 0
const environment = { PATH: '/usr/bin:/bin', LANG: 'C', SYSTEMD_COLORS: '0', SYSTEMD_PAGER: 'cat' }

function read(file: string, maximum = 4096): string {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
  try {
    const info = fs.fstatSync(fd)
    if (!info.isFile() || file.startsWith('/sys/fs/cgroup/') && (info.uid !== 0 || info.mode & 0o022)) throw new Error('Invalid managed Core fact')
    const bytes = Buffer.alloc(maximum + 1);let length = 0, count = 0
    while (length < bytes.length && (count = fs.readSync(fd, bytes, length, bytes.length - length, null)) > 0) length += count
    if (length > maximum) throw new Error('Managed Core fact exceeds limit')
    return bytes.subarray(0, length).toString('utf8').trim()
  } finally { fs.closeSync(fd) }
}
function group(directory: string): void {
  if (fs.realpathSync(directory) !== directory) throw new Error('Managed Core group changed')
  for (let current = directory;; current = path.dirname(current)) {
    const info = fs.lstatSync(current)
    if (!info.isDirectory() || info.uid !== 0 || info.mode & 0o022) throw new Error('Unprotected managed Core group')
    for (const name of ['cgroup.procs', 'cgroup.threads', 'cgroup.subtree_control']) {
      const control = fs.lstatSync(path.join(current, name))
      if (!control.isFile() || control.uid !== 0 || control.mode & 0o022) throw new Error('Delegated managed Core control')
    }
    if (current === '/sys/fs/cgroup') return
    if (current === path.dirname(current)) throw new Error('Managed Core group outside cgroup filesystem')
  }
}

/** Readback only. The root startup owner supplies already-qualified installation and original birth facts. */
export class LinuxExecutionManagedCoreAuthority {
  private readonly managerReceipts = new WeakMap<LinuxExecutionManagedCoreBirth, string>()
  constructor(private readonly native: NativeInspector, private readonly lookup: (instance_id: string) => LinuxExecutionManagedCoreBirth | undefined,
    private readonly node: string, private readonly controllerEntry: string, private readonly coreEntry: string) {
    if (process.platform !== 'linux' || process.getuid?.() !== 0 || typeof lookup !== 'function'
      || [node, controllerEntry, coreEntry].some(value => !path.isAbsolute(value) || path.normalize(value) !== value || /[\0\r\n]/.test(value))) {
      throw new Error('Managed Core authority requires qualified root installation')
    }
  }

  readonly verify = (peer: WorkerProcessIdentity, instance_id: string): boolean => this.verifyPeer(peer, instance_id, false)

  /** Startup preparation only. This does not grant the controller business Core authority. */
  readonly verifyController = (peer: WorkerProcessIdentity, instance_id: string): boolean => this.verifyPeer(peer, instance_id, true)

  private verifyPeer(peer: WorkerProcessIdentity, instance_id: string, controllerOnly: boolean): boolean {
    try {
      const birth = this.lookup(instance_id)
      if (!birth || !/^[a-f0-9]{64}$/.test(instance_id) || birth.instance_id !== instance_id || !positive(birth.uid)
        || birth.uid > 0xfffffffe || peer.owner !== String(birth.uid) || !controlUuid(birth.startup_id)
        || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,199}\.service$/.test(birth.unit)
        || !path.isAbsolute(birth.cgroup_path) || path.normalize(birth.cgroup_path) !== birth.cgroup_path
        || path.basename(birth.cgroup_path) !== birth.unit || /[\0\r\n]/.test(birth.cgroup_path)
        || !Object.values(birth.limits).every(positive) || Object.keys(birth.limits).sort().join(',') !== 'memory_bytes,nano_cpus,pids') return false
      const identity = copyLinuxResourceIdentity(birth.identity), controller = birth.controller
      if (controller.owner !== peer.owner || controller.parent !== 1 || !positive(controller.pid)
        || !positive(peer.pid) || typeof controller.started !== 'string' || !controller.started || typeof peer.started !== 'string' || !peer.started
        || (controllerOnly ? !same(controller, peer) : peer.parent !== controller.pid || peer.pid === controller.pid)
        || controller.executable !== this.node || peer.executable !== this.node
        || !same(controller, this.native.inspectProcess(controller.pid)) || !same(peer, this.native.inspectProcess(peer.pid))) return false
      const processes = controllerOnly ? [[controller, this.controllerEntry]] as const : [[controller, this.controllerEntry], [peer, this.coreEntry]] as const
      for (const [process, entry] of processes) {
        const args = this.native.inspectProcessArguments(process.pid)
        if (args.length !== 2 || args[0] !== this.node || args[1] !== entry
          || read('/proc/' + process.pid + '/cgroup', 1024) !== '0::' + birth.cgroup_path) return false
      }
      const directory = '/sys/fs/cgroup' + birth.cgroup_path
      group(directory)
      const inode = () => fs.statSync(directory, { bigint: true }).ino.toString()
      if (read('/proc/sys/kernel/random/boot_id', 64) !== identity.boot_id || inode() !== identity.cgroup_inode) return false
      const receipt = JSON.stringify([instance_id, birth.uid, birth.startup_id, birth.unit, birth.cgroup_path, identity, birth.limits, controller])
      if (Buffer.byteLength(receipt) > 8192) return false
      if (this.managerReceipts.get(birth) !== receipt) {
        const names = ['Id', 'LoadState', 'Transient', 'FragmentPath', 'ControlGroup', 'InvocationID', 'MainPID', 'Job', 'Description', 'MemoryMax', 'TasksMax']
        const output = execFileSync('/usr/bin/systemctl', ['show', birth.unit, ...names.map(name => '--property=' + name)],
          { env: environment, cwd: '/', timeout: 5000, maxBuffer: 8192, encoding: 'utf8' }).trim()
        const facts = new Map(output.split('\n').map(line => { const at = line.indexOf('=');return [line.slice(0, at), line.slice(at + 1)] }))
        if (facts.size !== names.length || facts.get('Id') !== birth.unit || facts.get('LoadState') !== 'loaded' || facts.get('Transient') !== 'yes'
          || facts.get('FragmentPath') !== '/run/systemd/transient/' + birth.unit || facts.get('Job') !== ''
          || facts.get('ControlGroup') !== birth.cgroup_path || facts.get('InvocationID') !== identity.invocation_id
          || facts.get('MainPID') !== String(controller.pid) || facts.get('Description') !== 'crabot-managed-core-' + birth.startup_id
          || facts.get('MemoryMax') !== String(birth.limits.memory_bytes) || facts.get('TasksMax') !== String(birth.limits.pids)) return false
      }
      if (read(directory + '/memory.max', 128) !== String(birth.limits.memory_bytes) || read(directory + '/memory.swap.max', 128) !== '0'
        || read(directory + '/pids.max', 128) !== String(birth.limits.pids)) return false
      const cpu = read(directory + '/cpu.max', 128).split(' ')
      if (cpu.length !== 2 || !cpu.every(value => /^[1-9][0-9]*$/.test(value))
        || BigInt(cpu[0]) * 1000000000n !== BigInt(birth.limits.nano_cpus) * BigInt(cpu[1])) return false
      const live = inode() === identity.cgroup_inode && [controller, peer].every(process =>
        read('/proc/' + process.pid + '/cgroup', 1024) === '0::' + birth.cgroup_path && same(process, this.native.inspectProcess(process.pid)))
      if (live) this.managerReceipts.set(birth, receipt)
      return live
    } catch { return false }
  }
}
