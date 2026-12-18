import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import type { WorkerProcessIdentity } from 'crabot-shared'
import type { LinuxExecutionControlBudget } from './execution-managed-core-types.js'
import type { ExecutionBackendRoleLimit } from './execution-opensandbox-types.js'
import type { LinuxExecutionResourceIdentity } from './execution-domain-types.js'
import { copyLinuxResourceIdentity } from './execution-resource-floor.js'

interface Native {
  inspectProcess(pid: number): WorkerProcessIdentity | null
  inspectProcessArguments(pid: number): string[]
}
interface Definition {
  unit: string
  fragment: string
  fragment_sha256: string
  start: { path: string; argv: ReadonlyArray<string> }
  executable: string
  uid: number
  gid: number
  limits: LinuxExecutionControlBudget
  parent: ExecutionBackendRoleLimit
  parent_identity: LinuxExecutionResourceIdentity
}
interface Birth { peer: WorkerProcessIdentity; identity: LinuxExecutionResourceIdentity; argv: string[] }
type Failure = 'DEFINITION_UNVERIFIED' | 'MANAGER_UNVERIFIED' | 'PROCESS_CHANGED' | 'RESOURCE_UNVERIFIED' | 'OBSERVATION_UNAVAILABLE'
class ServiceFailure extends Error { constructor(readonly reason: Failure) { super(reason) } }
const fail = (reason: Failure): never => { throw new ServiceFailure(reason) }
const absolute = (value: string) => typeof value === 'string' && value !== '/' && path.isAbsolute(value) && path.normalize(value) === value && !/[\0\r\n]/.test(value)
const quantity = (n: number) => Number.isSafeInteger(n) && n > 0
const same = (a: WorkerProcessIdentity, b: WorkerProcessIdentity | null) => !!b && a.pid === b.pid && a.parent === b.parent
  && a.owner === b.owner && a.started === b.started && a.executable === b.executable
const environment = { PATH: '/usr/bin:/bin', LANG: 'C', SYSTEMD_COLORS: '0', SYSTEMD_PAGER: 'cat' }
const properties = ['Id','LoadState','Transient','FragmentPath','DropInPaths','NeedDaemonReload','MainPID','InvocationID','ControlGroup',
  'Job','ActiveState','SubState','User','Group','NoNewPrivileges','Type','MemoryMax','MemorySwapMax','TasksMax']
const parentProperties = ['Id','InvocationID','ControlGroup','Job','MemoryMax','MemorySwapMax','TasksMax']

function read(file: string, max = 4096): Buffer {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
  try {
    const s = fs.fstatSync(fd)
    if (!s.isFile() || file.startsWith('/sys/fs/cgroup/') && (s.uid !== 0 || s.mode & 0o022)) return fail('RESOURCE_UNVERIFIED')
    const bytes = Buffer.alloc(max + 1);let length = 0, count = 0
    while (length < bytes.length && (count = fs.readSync(fd, bytes, length, bytes.length - length, null)) > 0) length += count
    if (length > max) return fail('OBSERVATION_UNAVAILABLE')
    return bytes.subarray(0, length)
  } finally { fs.closeSync(fd) }
}
const text = (file: string, max?: number) => read(file, max).toString('utf8').trim()
function command(file: string, argv: string[]): Promise<string> {
  return new Promise((resolve, reject) => execFile(file, argv, { env: environment, cwd: '/', timeout: 5000, maxBuffer: 32768, encoding: 'utf8' },
    (error, stdout) => error ? reject(new ServiceFailure('MANAGER_UNVERIFIED')) : resolve(stdout.trim())))
}
async function facts(unit: string, names: string[]): Promise<Map<string, string>> {
  const output = await command('/usr/bin/systemctl', ['--system','--no-pager','--no-ask-password','show',unit,...names.map(n => '--property=' + n)])
  const result = new Map<string, string>()
  for (const line of output.split('\n')) {
    const at = line.indexOf('='), name = line.slice(0, at)
    if (at < 1 || !names.includes(name) || result.has(name)) return fail('MANAGER_UNVERIFIED')
    result.set(name, line.slice(at + 1))
  }
  if (result.size !== names.length) return fail('MANAGER_UNVERIFIED')
  return result
}
function protectedPath(file: string, directory: boolean): void {
  if (fs.realpathSync(file) !== file) fail('DEFINITION_UNVERIFIED')
  for (let current = file;; current = path.dirname(current)) {
    const s = fs.lstatSync(current), leaf = current === file && !directory
    if (s.uid !== 0 || s.mode & 0o022 || (leaf ? !s.isFile() || s.nlink !== 1 : !s.isDirectory())) fail('DEFINITION_UNVERIFIED')
    if (current === path.dirname(current)) return
  }
}
function argv(value: unknown): value is string[] {
  return Array.isArray(value) && value.length > 0 && value.length <= 32 && value.every(v => typeof v === 'string' && v.length <= 4096 && !/[\0\r\n]/.test(v))
    && Buffer.byteLength(JSON.stringify(value)) <= 16384
}

/** Fixed root-managed service readback only; never starts a unit or adopts a replacement after binding. */
export class LinuxExecutionServiceAuthority {
  private readonly definition: Definition
  private birth: Birth | null = null
  private pending?: Promise<WorkerProcessIdentity | null>
  private failure: Failure | null = null

  constructor(private readonly native: Native, definition: Definition, private readonly assertOwner: () => void) {
    if (process.platform !== 'linux' || process.getuid?.() !== 0 || process.geteuid?.() !== 0 || typeof assertOwner !== 'function') fail('DEFINITION_UNVERIFIED')
    this.definition = structuredClone(definition)
    const d = this.definition
    if (!/^[A-Za-z][A-Za-z0-9_.-]{0,199}\.service$/.test(d.unit) || ![d.fragment,d.start?.path,d.executable,d.parent?.cgroup_path].every(absolute)
      || path.basename(d.fragment) !== d.unit || !/^[a-f0-9]{64}$/.test(d.fragment_sha256) || !argv(d.start?.argv) || d.start.argv[0] !== d.start.path
      || ![d.uid,d.gid].every(n => Number.isSafeInteger(n) && n >= 0 && n <= 0xfffffffe)
      || ![d.limits?.memory_bytes,d.limits?.pids,d.limits?.nano_cpus,d.parent?.memory_bytes,d.parent?.pids,d.parent?.nano_cpus].every(quantity)
      || !/^[A-Za-z0-9_-]{1,220}\.slice$/.test(d.parent.parent) || path.basename(d.parent.cgroup_path) !== d.parent.parent
      || d.limits.memory_bytes > d.parent.memory_bytes || d.limits.pids > d.parent.pids || d.limits.nano_cpus > d.parent.nano_cpus) fail('DEFINITION_UNVERIFIED')
    d.parent_identity = copyLinuxResourceIdentity(d.parent_identity)
    assertOwner()
  }

  get lastFailure(): Failure | null { this.assertOwner();return this.failure }
  claim(): Promise<WorkerProcessIdentity | null> {
    this.assertOwner()
    if (this.birth) return Promise.resolve(this.current())
    return this.pending ??= this.bind().finally(() => { this.pending = undefined })
  }
  current(): WorkerProcessIdentity | null {
    this.assertOwner()
    try {
      if (!this.birth) return fail('MANAGER_UNVERIFIED')
      this.verify(this.birth);this.assertOwner();this.failure = null;return { ...this.birth.peer }
    } catch (error) { return this.unavailable(error) }
  }

  currentResourceFacts(): (WorkerProcessIdentity & LinuxExecutionResourceIdentity) | null {
    const peer = this.current()
    return peer && this.birth ? { ...peer, ...this.birth.identity } : null
  }

  private async bind(): Promise<WorkerProcessIdentity | null> {
    try {
      const d = this.definition;this.fragment()
      const before = await facts(d.unit, properties);this.assertOwner()
      const parent = await facts(d.parent.parent, parentProperties);this.assertOwner()
      if (parent.get('Id') !== d.parent.parent || parent.get('InvocationID') !== d.parent_identity.invocation_id || parent.get('Job') !== ''
        || parent.get('ControlGroup') !== d.parent.cgroup_path || parent.get('MemoryMax') !== String(d.parent.memory_bytes)
        || parent.get('MemorySwapMax') !== '0' || parent.get('TasksMax') !== String(d.parent.pids)) return fail('RESOURCE_UNVERIFIED')
      if (before.get('Id') !== d.unit || before.get('LoadState') !== 'loaded' || before.get('Transient') !== 'no' || before.get('FragmentPath') !== d.fragment
        || before.get('DropInPaths') !== '' || before.get('NeedDaemonReload') !== 'no' || before.get('Job') !== '' || before.get('ActiveState') !== 'active'
        || before.get('SubState') !== 'running' || before.get('User') !== 'root' || before.get('Group') !== 'root' || before.get('NoNewPrivileges') !== 'yes'
        || before.get('Type') !== 'exec' || before.get('MemoryMax') !== String(d.limits.memory_bytes) || before.get('MemorySwapMax') !== '0'
        || before.get('TasksMax') !== String(d.limits.pids) || before.get('ControlGroup') !== this.group()
        || !/^[1-9][0-9]*$/.test(before.get('MainPID') ?? '')) return fail('MANAGER_UNVERIFIED')
      const pid = Number(before.get('MainPID')), peer = this.native.inspectProcess(pid)
      if (!Number.isSafeInteger(pid) || pid < 2 || pid > 2147483647 || !peer) return fail('PROCESS_CHANGED')
      const object = '/org/freedesktop/systemd1/unit/' + d.unit.replace(/[^A-Za-z0-9]/g, c => '_' + c.charCodeAt(0).toString(16))
      const execution = JSON.parse(await command('/usr/bin/busctl', ['--system','--json=short','--no-pager','get-property',
        'org.freedesktop.systemd1',object,'org.freedesktop.systemd1.Service','ExecStartEx']));this.assertOwner()
      const start = execution.data?.[0]
      if (execution.type !== 'a(sasasttttuii)' || !Array.isArray(execution.data) || execution.data.length !== 1 || !Array.isArray(start) || start.length !== 10
        || start[0] !== d.start.path || JSON.stringify(start[1]) !== JSON.stringify(d.start.argv) || JSON.stringify(start[2]) !== '["no-env-expand"]') return fail('MANAGER_UNVERIFIED')
      const after = await facts(d.unit, properties);this.assertOwner()
      if (properties.some(name => before.get(name) !== after.get(name))) return fail('MANAGER_UNVERIFIED')
      const birth: Birth = { peer: { ...peer }, identity: copyLinuxResourceIdentity({ boot_id: d.parent_identity.boot_id,
        cgroup_inode: fs.statSync('/sys/fs/cgroup' + this.group(), { bigint: true }).ino.toString(), invocation_id: before.get('InvocationID')! }),
        argv: this.native.inspectProcessArguments(pid) }
      if (!argv(birth.argv)) return fail('PROCESS_CHANGED')
      this.verify(birth);this.assertOwner();this.birth = structuredClone(birth);this.failure = null;return { ...birth.peer }
    } catch (error) { return this.unavailable(error) }
  }
  private unavailable(error: unknown): null {
    this.assertOwner();this.failure = error instanceof ServiceFailure ? error.reason : 'OBSERVATION_UNAVAILABLE';return null
  }
  private group(): string { return this.definition.parent.cgroup_path + '/' + this.definition.unit }
  private fragment(): void {
    const d = this.definition;protectedPath(d.fragment, false)
    if (createHash('sha256').update(read(d.fragment, 65536)).digest('hex') !== d.fragment_sha256) fail('DEFINITION_UNVERIFIED')
  }
  private limits(group: string, expected: LinuxExecutionControlBudget, identity: LinuxExecutionResourceIdentity): void {
    const directory = '/sys/fs/cgroup' + group
    protectedPath(directory, true)
    for (let current = directory;; current = path.dirname(current)) {
      for (const name of ['cgroup.procs','cgroup.threads','cgroup.subtree_control']) {
        const s = fs.lstatSync(current + '/' + name)
        if (!s.isFile() || s.uid !== 0 || s.mode & 0o022) fail('RESOURCE_UNVERIFIED')
      }
      if (current === '/sys/fs/cgroup') break
    }
    if (fs.statSync(directory, { bigint: true }).ino.toString() !== identity.cgroup_inode || text(directory + '/memory.max') !== String(expected.memory_bytes)
      || text(directory + '/memory.swap.max') !== '0' || text(directory + '/pids.max') !== String(expected.pids)) fail('RESOURCE_UNVERIFIED')
    const cpu = text(directory + '/cpu.max').split(' ')
    if (cpu.length !== 2 || !cpu.every(n => /^[1-9][0-9]*$/.test(n)) || BigInt(cpu[0]) * 1000000000n !== BigInt(expected.nano_cpus) * BigInt(cpu[1])) fail('RESOURCE_UNVERIFIED')
  }
  private verify(birth: Birth): void {
    const d = this.definition, p = birth.peer
    if (fs.statfsSync('/sys/fs/cgroup', { bigint: true }).type !== 0x63677270n || text('/proc/sys/kernel/random/boot_id', 64) !== d.parent_identity.boot_id) fail('RESOURCE_UNVERIFIED')
    if (p.parent !== 1 || p.owner !== String(d.uid) || p.executable !== d.executable || !same(p, this.native.inspectProcess(p.pid))) fail('PROCESS_CHANGED')
    const currentArgv = this.native.inspectProcessArguments(p.pid)
    if (!argv(currentArgv) || JSON.stringify(currentArgv) !== JSON.stringify(birth.argv) || text('/proc/' + p.pid + '/cgroup', 1024) !== '0::' + this.group()) fail('PROCESS_CHANGED')
    const status = new Map(text('/proc/' + p.pid + '/status', 16384).split('\n').map(line => { const at = line.indexOf(':');return [line.slice(0, at), line.slice(at + 1).trim()] }))
    if (status.get('Uid')?.split(/\s+/).join(',') !== [d.uid,d.uid,d.uid,d.uid].join(',') || status.get('Gid')?.split(/\s+/).join(',') !== [d.gid,d.gid,d.gid,d.gid].join(',')
      || status.get('NoNewPrivs') !== '1') fail('PROCESS_CHANGED')
    this.fragment();this.limits(d.parent.cgroup_path, d.parent, d.parent_identity);this.limits(this.group(), d.limits, birth.identity)
    if (text('/proc/' + p.pid + '/cgroup', 1024) !== '0::' + this.group() || !same(p, this.native.inspectProcess(p.pid))) fail('PROCESS_CHANGED')
    if (fs.statSync('/sys/fs/cgroup' + d.parent.cgroup_path, { bigint: true }).ino.toString() !== d.parent_identity.cgroup_inode
      || fs.statSync('/sys/fs/cgroup' + this.group(), { bigint: true }).ino.toString() !== birth.identity.cgroup_inode) fail('RESOURCE_UNVERIFIED')
  }
}
