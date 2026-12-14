import { execFile } from 'node:child_process'
import { isDeepStrictEqual } from 'node:util'
import { RuntimeRpcError } from 'crabot-shared'
import type { WorkerProcessIdentity } from 'crabot-shared'
import type { UserSandboxChange } from 'crabot-shared/dist/user-sandbox-setting.js'

interface OwnerSubject { bus_name: string; bus_id: string; peer: WorkerProcessIdentity }
interface OwnerHost {
  assertOwner(): void
  /** Root's original registered helper, human login and Admin generation; never request-supplied native identity. */
  currentSubject(change: Readonly<UserSandboxChange>, signal: AbortSignal): Promise<OwnerSubject>
  inspectProcess(pid: number): WorkerProcessIdentity | null
}
const bus = ['org.freedesktop.DBus', '/org/freedesktop/DBus', 'org.freedesktop.DBus']
const login = ['org.freedesktop.login1', '/org/freedesktop/login1', 'org.freedesktop.login1.Manager']
const policy = ['org.freedesktop.PolicyKit1', '/org/freedesktop/PolicyKit1/Authority', 'org.freedesktop.PolicyKit1.Authority']
const env = { PATH: '/usr/bin:/bin', LANG: 'C', SYSTEMD_COLORS: '0', SYSTEMD_PAGER: 'cat' }
const denied = () => new RuntimeRpcError('FORBIDDEN', '本次沙盒设置未取得有效的本人确认。')
const unavailable = () => new RuntimeRpcError('NOT_READY', '本机本人验证暂不可用，请核对系统认证服务和本机登录会话。')
const tuple = (value: unknown, length: number): value is unknown[] => Array.isArray(value) && value.length === length
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
const uuid = (value: string) => /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value)

/** Fixed native authentication only. Registration, charged helper launch and setting receipts have separate owners. */
export class LinuxUserOwnerAuthentication {
  private busy = false
  constructor(private readonly host: OwnerHost) {
    if (process.platform !== 'linux' || process.getuid?.() !== 0) throw unavailable()
    host.assertOwner()
  }

  async authenticate(input: Readonly<UserSandboxChange>, signal: AbortSignal): Promise<() => Promise<void>> {
    if (this.busy) throw unavailable()
    this.busy = true
    try {
      const change = Object.freeze({ ...input })
      this.current(change, signal)
      if (change.desired_policy !== 'disabled' || !uuid(change.challenge_id) || !uuid(change.installation_id)) throw denied()
      const subject = structuredClone(await this.host.currentSubject(change, signal))
      if (typeof subject.bus_name !== 'string' || subject.bus_name.length > 255 || !/^:[0-9]+\.[0-9]+$/.test(subject.bus_name)
        || typeof subject.bus_id !== 'string' || !/^[0-9a-f]{32}$/.test(subject.bus_id)
        || !subject.peer || !Number.isSafeInteger(subject.peer.pid) || subject.peer.pid <= 1
        || !/^[1-9][0-9]*$/.test(change.owner) || Number(change.owner) > 0xfffffffe || subject.peer.owner !== change.owner) throw denied()
      const before = await this.inspect(subject, change, signal)
      this.requireResult(await this.authorize(subject, change, signal, false), false)
      this.requireResult(await this.authorize(subject, change, signal, true), true)
      if (!isDeepStrictEqual(before, await this.inspect(subject, change, signal))) throw denied()
      this.requireResult(await this.authorize(subject, change, signal, false), false)
      const verify = async () => {
        this.current(change, signal)
        if (!isDeepStrictEqual(subject, await this.host.currentSubject(change, signal))
          || !isDeepStrictEqual(before, await this.inspect(subject, change, signal))) throw denied()
        this.current(change, signal)
      }
      await verify()
      return verify
    } finally { this.busy = false }
  }

  private current(change: Readonly<UserSandboxChange>, signal: AbortSignal): void {
    this.host.assertOwner()
    if (signal.aborted || !Number.isSafeInteger(change.expires_at) || change.expires_at <= Date.now()
      || change.expires_at > Date.now() + 60_000) throw denied()
  }

  private async command(args: string[], type: string, change: Readonly<UserSandboxChange>, signal: AbortSignal,
    maximum = 5000): Promise<unknown> {
    this.current(change, signal)
    const timeout = Math.min(maximum, change.expires_at - Date.now())
    if (timeout <= 0) throw denied()
    const stdout = await new Promise<string>((resolve, reject) => {
      let failed = false, completed = false, output = ''
      const child = execFile('/usr/bin/busctl',
        ['--system', '--json=short', '--allow-interactive-authorization=no', '--timeout=' + timeout + 'ms', ...args],
        { env, cwd: '/', timeout, maxBuffer: 8192, killSignal: 'SIGKILL', signal, encoding: 'utf8' },
        (error, text) => { failed = !!error;completed = true;output = text })
      // Abort callbacks may precede native exit. Keep this attempt occupied until the original child and pipes close.
      child.once('close', () => {
        if (signal.aborted || change.expires_at <= Date.now()) reject(denied())
        else if (failed || !completed) reject(unavailable())
        else resolve(output)
      })
    })
    this.current(change, signal)
    let value: unknown
    try { value = JSON.parse(stdout) } catch { throw unavailable() }
    if (!object(value) || Object.keys(value).sort().join(',') !== 'data,type' || value.type !== type) throw unavailable()
    if (args[0] === 'get-property') return value.data
    if (!tuple(value.data, 1)) throw unavailable()
    return value.data[0]
  }

  private call(target: string[], method: string, signature: string, values: string[], type: string,
    change: Readonly<UserSandboxChange>, signal: AbortSignal): Promise<unknown> {
    return this.command(['call', ...target, method, signature, ...values], type, change, signal)
  }

  private property(path: string, name: string, type: string, change: Readonly<UserSandboxChange>, signal: AbortSignal): Promise<unknown> {
    const role = path.startsWith('/org/freedesktop/login1/user/') ? 'User' : 'Session'
    return this.command(['get-property', login[0], path, 'org.freedesktop.login1.' + role, name], type, change, signal)
  }

  private async inspect(subject: OwnerSubject, change: Readonly<UserSandboxChange>, signal: AbortSignal) {
    const name = subject.bus_name, peer = subject.peer
    if (await this.command(['call', ...bus, 'GetId'], 's', change, signal) !== subject.bus_id
      || await this.call(bus, 'GetNameOwner', 's', [name], 's', change, signal) !== name
      || await this.call(bus, 'GetConnectionUnixUser', 's', [name], 'u', change, signal) !== Number(change.owner)
      || await this.call(bus, 'GetConnectionUnixProcessID', 's', [name], 'u', change, signal) !== peer.pid
      || !isDeepStrictEqual(peer, this.host.inspectProcess(peer.pid))) throw denied()
    const service = await this.call(bus, 'GetNameOwner', 's', [login[0]], 's', change, signal)
    if (typeof service !== 'string' || !/^:[0-9]+\.[0-9]+$/.test(service)) throw denied()
    const user = await this.call(login, 'GetUserByPID', 'u', [String(peer.pid)], 'o', change, signal)
    if (user !== '/org/freedesktop/login1/user/_' + change.owner
      || await this.property(user, 'UID', 'u', change, signal) !== Number(change.owner)) throw denied()
    const display = await this.property(user, 'Display', '(so)', change, signal)
    if (!tuple(display, 2) || typeof display[0] !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(display[0])
      || typeof display[1] !== 'string' || !/^\/org\/freedesktop\/login1\/session\/[a-zA-Z0-9_]{1,256}$/.test(display[1])) throw denied()
    const path = display[1], owner = await this.property(path, 'User', '(uo)', change, signal)
    const id = await this.property(path, 'Id', 's', change, signal)
    const active = await this.property(path, 'Active', 'b', change, signal)
    const remote = await this.property(path, 'Remote', 'b', change, signal)
    const seat = await this.property(path, 'Seat', '(so)', change, signal)
    const type = await this.property(path, 'Type', 's', change, signal)
    const born = await this.property(path, 'TimestampMonotonic', 't', change, signal)
    if (!tuple(owner, 2) || owner[0] !== Number(change.owner) || owner[1] !== user || id !== display[0]
      || active !== true || remote !== false || !tuple(seat, 2) || typeof seat[0] !== 'string'
      || !/^[a-zA-Z0-9_-]{1,64}$/.test(seat[0]) || seat[1] !== '/org/freedesktop/login1/seat/' + seat[0]
      || !['tty', 'x11', 'wayland'].includes(type as string) || typeof born !== 'number' || !Number.isSafeInteger(born) || born <= 0
      || await this.call(bus, 'GetNameOwner', 's', [login[0]], 's', change, signal) !== service
      || await this.command(['call', ...bus, 'GetId'], 's', change, signal) !== subject.bus_id) throw denied()
    this.current(change, signal)
    if (!isDeepStrictEqual(peer, this.host.inspectProcess(peer.pid))) throw denied()
    return { service, user, display, owner, id, seat, type, born }
  }

  private authorize(subject: OwnerSubject, change: Readonly<UserSandboxChange>, signal: AbortSignal, interactive: boolean): Promise<unknown> {
    return this.command(['call', ...policy, 'CheckAuthorization', '(sa{sv})sa{ss}us', 'system-bus-name',
      '1', 'name', 's', subject.bus_name, 'org.crabot.user-sandbox.disable', '0', interactive ? '1' : '0', change.challenge_id],
    '(bba{ss})', change, signal, interactive ? 55_000 : 5000)
  }

  private requireResult(value: unknown, authenticated: boolean): void {
    if (!tuple(value, 3) || typeof value[0] !== 'boolean' || typeof value[1] !== 'boolean' || !object(value[2])) throw unavailable()
    if (value[0] !== authenticated || value[1] === authenticated
      || 'polkit.retains_authorization_after_challenge' in value[2] || 'polkit.temporary_authorization_id' in value[2]) throw denied()
  }
}
