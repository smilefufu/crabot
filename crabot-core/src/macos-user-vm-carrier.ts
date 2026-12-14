import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import type { Duplex } from 'node:stream'
import path from 'node:path'
import { TextDecoder, isDeepStrictEqual } from 'node:util'
import { RuntimeRpcError, type WorkerProcessIdentity } from 'crabot-shared'
import { readMacUserSandboxVmTerminal } from './macos-user-vm-terminal.js'
import type { MacUserSandboxVmConfiguration, MacUserSandboxVmTerminalBinding } from './macos-user-vm-types.js'

interface PriorCarrier {
  binding: MacUserSandboxVmTerminalBinding
  core: WorkerProcessIdentity
  native: WorkerProcessIdentity
  nativeSha256: string
  terminalFd: number
}

interface CarrierHost {
  /** Original exclusive VM record, installation and resource reservation. No Actor-supplied proof. */
  assertOwner(): void
  requireCurrent(): Promise<void>
  hostBootId(): string
  /** Persist the original producer under the owner's existing launch intent before configure. */
  bindOriginal(binding: MacUserSandboxVmTerminalBinding): void
  confirmTerminalDirectory(binding: MacUserSandboxVmTerminalBinding): void
  commitPhysicalOutcome?(binding: MacUserSandboxVmTerminalBinding, outcome: 'stopped' | 'not_started'): void
  /** Current durable predecessor from the exclusive owner, with its pinned original terminal file. */
  previousForRecovery?(): PriorCarrier | null
  program(expectedSha256?: string): string
  inspectProcess(pid: number): WorkerProcessIdentity | null
  originalExited(original: WorkerProcessIdentity): boolean
  terminate(original: WorkerProcessIdentity): void
}
type Profile = Omit<MacUserSandboxVmConfiguration, 'version' | 'command' | 'parent_started'>
type Materials = readonly [number, number, number, number]
type TerminalOutcome = 'stopped' | 'not_started' | 'unknown'
const unavailable = () => new RuntimeRpcError('NOT_READY', '本机私有 VM 载体无法核验；请查看执行保护诊断后重试。')
const closed = (v: unknown, fields: string): v is Record<string, unknown> => !!v && typeof v === 'object'
  && !Array.isArray(v) && Object.keys(v).sort().join(',') === fields
const integer = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0
const uuid = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(v)
const failures = ['INVALID_CONFIGURATION', 'VIRTUALIZATION_UNAVAILABLE', 'VM_START_FAILED', 'VM_STOP_UNKNOWN', 'VSOCK_UNAVAILABLE', 'CONTROL_LOST']

/** Fixed carrier transport only. It neither verifies guest execution protection nor releases a resource ledger. */
export class MacUserSandboxVmCarrier {
  private attempt?: { session?: CarrierSession }
  constructor(private readonly host: CarrierHost) {
    if (process.platform !== 'darwin') throw unavailable()
    host.assertOwner()
  }

  /** Inspect only the bound attempt, including a failed launch which never returned a session. */
  reobserve(binding: MacUserSandboxVmTerminalBinding): TerminalOutcome {
    const attempt = this.attempt
    if (!attempt?.session?.matches(binding)) return 'unknown'
    return this.finish(attempt.session, attempt.session.observeTerminal('reobserve'))
  }

  /** Same-boot cold observation. A replacement Core cannot observe its predecessor's ChildProcess close. */
  reobservePrevious(expected: MacUserSandboxVmTerminalBinding): TerminalOutcome {
    try {
      if (this.attempt || this.host.assertOwner() !== undefined) return 'unknown'
      const source = this.host.previousForRecovery?.()
      if (!source || !isDeepStrictEqual(source.binding, expected)) return 'unknown'
      const original = structuredClone(source)
      const { core, native, binding } = original
      const sender = binding.subject
      if (typeof original.nativeSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(original.nativeSha256)
        || core.pid !== sender.parent_pid || core.started !== sender.parent_started || core.pid === native.pid
        || core.owner !== String(sender.owner_uid) || !path.isAbsolute(core.executable)
        || native.parent !== core.pid || native.pid !== sender.pid || native.started !== binding.started
        || native.owner !== core.owner || path.basename(native.executable) !== 'crabot-user-sandbox-vm') return 'unknown'

      return readMacUserSandboxVmTerminal(original.terminalFd, binding, {
        assertOwner: () => {
          if (this.attempt || this.host.assertOwner() !== undefined || this.host.hostBootId() !== binding.host_boot_id
            || this.host.program(original.nativeSha256) !== native.executable || !isDeepStrictEqual(expected, binding)
            || !isDeepStrictEqual(this.host.previousForRecovery?.(), original)) throw unavailable()
        },
        originalExited: () => this.host.originalExited(core) === true && this.host.originalExited(native) === true,
        confirmDurable: () => this.host.confirmTerminalDirectory(structuredClone(binding)),
      }).event
    } catch { return 'unknown' }
  }

  private finish(session: CarrierSession, result: TerminalOutcome): TerminalOutcome {
    if (result !== 'unknown' && this.attempt?.session === session) this.attempt = undefined
    return result
  }

  async launch(input: Profile, materials: Materials): Promise<{ transport: Duplex; stop(): Promise<TerminalOutcome> }> {
    if (this.attempt) throw unavailable()
    const attempt: { session?: CarrierSession } = {}
    this.attempt = attempt
    try {
      if (!closed(input, 'cpu_count,disk,initrd_sha256,kernel_sha256,memory_bytes,terminal,vm_id') || !uuid(input.vm_id)
        || !integer(input.cpu_count) || !integer(input.memory_bytes) || input.memory_bytes % 1048576 !== 0
        || typeof input.kernel_sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(input.kernel_sha256)
        || typeof input.initrd_sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(input.initrd_sha256)
        || !closed(input.disk, 'bytes,device,inode') || !integer(input.disk.bytes)
        || typeof input.disk.device !== 'string' || !/^[1-9][0-9]{0,19}$/.test(input.disk.device)
        || typeof input.disk.inode !== 'string' || !/^[1-9][0-9]{0,19}$/.test(input.disk.inode)
        || !closed(input.terminal, 'device,inode')
        || typeof input.terminal.device !== 'string' || !/^[1-9][0-9]{0,19}$/.test(input.terminal.device)
        || typeof input.terminal.inode !== 'string' || !/^[1-9][0-9]{0,19}$/.test(input.terminal.inode)
        || !Array.isArray(materials) || materials.length !== 4 || new Set(materials).size !== 4
        || !materials.every(fd => integer(fd) && fd > 2)) throw unavailable()
      const profile = Object.freeze({ ...input, disk: Object.freeze({ ...input.disk }), terminal: Object.freeze({ ...input.terminal }) }), fds = [...materials] as [number, number, number, number]
      this.host.assertOwner(); await this.host.requireCurrent(); this.host.assertOwner()
      const observed = this.host.inspectProcess(process.pid), program = this.host.program()
      if (!observed || observed.pid !== process.pid || observed.owner !== String(process.getuid!()) || observed.owner === '0'
        || !/^[0-9]+:[0-9]+$/.test(observed.started) || !path.isAbsolute(program)
        || path.basename(program) !== 'crabot-user-sandbox-vm') throw unavailable()
      const parent = { ...observed }, config: MacUserSandboxVmConfiguration = { ...profile, version: 1, command: 'configure', parent_started: parent.started }
      const boot = this.host.hostBootId()
      if (!uuid(boot)) throw unavailable()
      const session = attempt.session = new CarrierSession(program, config, fds, parent, boot, this.host)
      await session.open()
      return { transport: session.transport, stop: async () => this.finish(session, await session.stop()) }
    } catch {
      if (attempt.session) this.finish(attempt.session, await attempt.session.stop())
      else if (this.attempt === attempt) this.attempt = undefined
      throw unavailable()
    }
  }
}

class CarrierSession {
  private readonly child: ChildProcess
  readonly transport: Duplex
  private original?: WorkerProcessIdentity
  private binding?: MacUserSandboxVmTerminalBinding
  private readonly terminalFd: number
  private readonly seen = new Set<string>()
  private readonly changes = new Set<() => void>()
  private buffer = Buffer.alloc(0)
  private stdoutBytes = 0
  private stderrBytes = 0
  private inputBytes = 0
  private configured = false
  private connectSent = false
  private stopSent = false
  private invalid = false
  private failed = false
  private ended = false
  private readonly exited: Promise<void>
  private stopping?: Promise<TerminalOutcome>

  constructor(private readonly program: string, private readonly config: MacUserSandboxVmConfiguration, materials: [number, number, number, number],
    private readonly parent: WorkerProcessIdentity, boot: string, private readonly host: CarrierHost) {
    this.terminalFd = materials[3]
    this.child = spawn(program, [], { cwd: '/', env: { PATH: '/usr/bin:/bin', LANG: 'C' },
      stdio: ['pipe', 'pipe', 'pipe', materials[0], materials[1], materials[2], 'pipe', materials[3]] })
    const channels: readonly (NodeJS.ReadableStream | NodeJS.WritableStream | null | undefined)[] = this.child.stdio
    this.transport = channels[6] as Duplex
    this.exited = new Promise(resolve => this.child.once('close', () => { this.ended = true; this.changed(); resolve() }))
    this.child.once('spawn', () => {
      try {
        const peer = this.child.pid ? host.inspectProcess(this.child.pid) : null
        if (!peer || peer.pid !== this.child.pid || peer.parent !== parent.pid || peer.owner !== parent.owner
          || !/^[0-9]+:[0-9]+$/.test(peer.started) || path.normalize(peer.executable) !== path.normalize(program)) throw unavailable()
        this.original = { ...peer }
        const binding: MacUserSandboxVmTerminalBinding = { vm_id: config.vm_id, started: peer.started, host_boot_id: boot,
          subject: { pid: peer.pid, parent_pid: parent.pid, parent_started: parent.started, owner_uid: Number(parent.owner) },
          terminal: { ...config.terminal } }
        host.assertOwner()
        if (host.bindOriginal(structuredClone(binding)) !== undefined) throw unavailable()
        this.binding = binding
      } catch { this.fail() }
    })
    this.child.once('error', () => this.fail())
    this.child.stdin!.on('error', () => this.fail())
    this.child.stdout!.on('data', (bytes: Buffer) => this.receive(bytes))
    this.child.stdout!.on('error', () => this.fail())
    this.child.stdout!.on('end', () => { if (this.buffer.length || !this.seen.has('stopped')) this.fail() })
    this.child.stderr!.on('data', (bytes: Buffer) => { this.stderrBytes += bytes.length; if (this.stderrBytes > 8192) this.fail() })
    this.child.stderr!.on('error', () => this.fail())
    this.transport.on('error', () => { if (!this.stopSent) this.fail() })
  }

  async open(): Promise<void> {
    await this.wait('ready', 5000); await this.current()
    this.configured = true; await this.send(this.config)
    await this.wait('running', 65000); await this.current()
    this.connectSent = true; await this.send({ version: 1, command: 'connect', vm_id: this.config.vm_id })
    await this.wait('connected', 65000); await this.current()
  }

  matches(binding: MacUserSandboxVmTerminalBinding): boolean {
    return !!this.binding && isDeepStrictEqual(binding, this.binding)
  }

  observeTerminal(source: 'stop' | 'reobserve'): TerminalOutcome {
    const original = this.original, binding = this.binding
    if (!this.ended || !original || !binding) return 'unknown'
    try {
      const record = readMacUserSandboxVmTerminal(this.terminalFd, binding, {
        assertOwner: () => this.host.assertOwner(),
        originalExited: () => this.host.originalExited(original),
        confirmDurable: () => this.host.confirmTerminalDirectory(structuredClone(binding)),
      })
      if (record.event === 'not_started') {
        if (this.seen.has('running') || this.seen.has('stopped')) return 'unknown'
      } else if (source === 'stop' && (this.invalid || !this.seen.has('stopped'))) return 'unknown'
      if (this.host.commitPhysicalOutcome?.(structuredClone(binding), record.event) !== undefined) return 'unknown'
      return record.event
    } catch { return 'unknown' }
  }

  stop(): Promise<TerminalOutcome> {
    return this.stopping ??= this.stopOriginal()
  }

  private async stopOriginal(): Promise<TerminalOutcome> {
    if (!this.ended && !this.invalid && !this.failed && this.configured && !this.stopSent) {
      this.stopSent = true
      try { await this.send({ version: 1, command: 'stop', vm_id: this.config.vm_id }) } catch { this.fail() }
    } else if (!this.ended) this.child.stdin!.end()
    if (!await this.waitClose(30000)) {
      if (this.original) try { this.host.terminate(this.original) } catch { /* Retain the original attempt as unknown. */ }
      await this.waitClose(5000)
    }
    return this.observeTerminal('stop')
  }

  private async current(): Promise<void> {
    this.host.assertOwner(); await this.host.requireCurrent(); this.host.assertOwner()
    if (this.invalid || this.failed || this.ended || this.seen.has('stopped') || !this.binding || !this.original || this.host.program() !== this.program
      || !isDeepStrictEqual(this.parent, this.host.inspectProcess(this.parent.pid))
      || !isDeepStrictEqual(this.original, this.host.inspectProcess(this.original.pid))) throw unavailable()
  }

  private send(frame: object): Promise<void> {
    const bytes = Buffer.from(JSON.stringify(frame) + '\n')
    this.inputBytes += bytes.length
    if (bytes.length > 8192 || this.inputBytes > 16384 || this.ended) return Promise.reject(unavailable())
    return new Promise((resolve, reject) => this.child.stdin!.write(bytes, error => error ? reject(unavailable()) : resolve()))
  }

  private receive(bytes: Buffer): void {
    if (this.invalid) return
    this.stdoutBytes += bytes.length
    if (this.stdoutBytes > 32768) { this.fail(); return }
    let offset = 0
    try {
      while (offset < bytes.length && !this.invalid) {
        const newline = bytes.indexOf(10, offset), end = newline < 0 ? bytes.length : newline
        if (this.buffer.length + end - offset > 8192) throw unavailable()
        this.buffer = Buffer.concat([this.buffer, bytes.subarray(offset, end)])
        offset = end + 1
        if (newline < 0) break
        const frame: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(this.buffer))
        this.buffer = Buffer.alloc(0)
        this.event(frame)
      }
    } catch { this.fail() }
  }

  private event(value: unknown): void {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw unavailable()
    const frame = value as Record<string, unknown>, kind = frame.event
    if (frame.version !== 1 || typeof kind !== 'string' || this.seen.has(kind)) throw unavailable()
    if (kind !== 'ready' && !this.seen.has('ready')) throw unavailable()
    switch (kind) {
      case 'ready':
        if (!closed(frame, 'available,event,subject,version') || frame.available !== true || !this.original
          || !closed(frame.subject, 'owner_uid,parent_pid,parent_started,pid')
          || frame.subject.pid !== this.original.pid || frame.subject.parent_pid !== this.parent.pid
          || frame.subject.parent_started !== this.parent.started || frame.subject.owner_uid !== Number(this.parent.owner)) throw unavailable()
        break
      case 'failed':
        if (!closed(frame, 'code,event,version,vm_id') || frame.vm_id !== null && frame.vm_id !== this.config.vm_id
          || typeof frame.code !== 'string' || !failures.includes(frame.code)) throw unavailable()
        this.failed = true; this.child.stdin!.end()
        break
      case 'running':
        if (!closed(frame, 'cpu_count,event,memory_bytes,version,vm_id') || !this.configured || this.stopSent
          || frame.vm_id !== this.config.vm_id || frame.cpu_count !== this.config.cpu_count
          || frame.memory_bytes !== this.config.memory_bytes) throw unavailable()
        break
      case 'connected':
        if (!closed(frame, 'event,version,vm_id') || !this.configured || !this.connectSent || this.stopSent
          || frame.vm_id !== this.config.vm_id) throw unavailable()
        break
      case 'stopped':
        if (!closed(frame, 'event,version,vm_id') || !this.configured || frame.vm_id !== this.config.vm_id) throw unavailable()
        break
      default: throw unavailable()
    }
    this.seen.add(kind); this.changed()
  }

  private wait(kind: string, milliseconds: number): Promise<void> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { cleanup(); this.fail(); reject(unavailable()) }, milliseconds)
      const cleanup = () => { clearTimeout(timer); this.changes.delete(check) }
      const check = () => {
        if (this.invalid || this.failed || this.ended) { cleanup(); reject(unavailable()) }
        else if (this.seen.has(kind)) { cleanup(); resolve() }
      }
      this.changes.add(check); check()
    })
  }
  private async waitClose(milliseconds: number): Promise<boolean> {
    if (this.ended) return true
    let timer: NodeJS.Timeout | undefined
    try { return await Promise.race([this.exited.then(() => true), new Promise<false>(resolve => { timer = setTimeout(() => resolve(false), milliseconds) })]) }
    finally { clearTimeout(timer) }
  }
  private changed(): void { for (const callback of this.changes) callback() }
  private fail(): void {
    if (this.invalid) return
    this.invalid = true; this.buffer = Buffer.alloc(0)
    this.child.stdin!.end(); this.transport.destroy(); this.changed()
  }
}

export function createMacUserSandboxVmCarrier(coreRoot: string,
  owner: Pick<CarrierHost, 'assertOwner' | 'requireCurrent' | 'bindOriginal' | 'confirmTerminalDirectory' | 'commitPhysicalOutcome' | 'previousForRecovery'>): MacUserSandboxVmCarrier {
  if (process.platform !== 'darwin') throw unavailable()
  const native = require('../../scripts/lib/process-identity.cjs'), build = require('../../scripts/lib/native-build.cjs')
  const { probeKnownProcessExit } = require('../../scripts/lib/known-process-exit.cjs')
  return new MacUserSandboxVmCarrier({ assertOwner: () => owner.assertOwner(), requireCurrent: () => owner.requireCurrent(),
    hostBootId: () => execFileSync('/usr/sbin/sysctl', ['-n', 'kern.bootsessionuuid'],
      { encoding: 'utf8', env: { PATH: '/usr/bin:/bin', LANG: 'C' }, timeout: 1000, maxBuffer: 256 }).trim().toLowerCase(),
    bindOriginal: binding => owner.bindOriginal(binding), confirmTerminalDirectory: binding => owner.confirmTerminalDirectory(binding),
    commitPhysicalOutcome: (binding, outcome) => owner.commitPhysicalOutcome?.(binding, outcome),
    previousForRecovery: () => owner.previousForRecovery?.() ?? null,
    program: expectedSha256 => build.resolveMacUserSandboxVm(coreRoot, expectedSha256), inspectProcess: (pid: number) => native.inspectProcess(pid),
    originalExited: original => probeKnownProcessExit([original]).state === 'stopped',
    terminate: original => native.terminateKnownProcess(original) })
}
