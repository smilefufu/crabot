import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { RuntimeRpcError } from 'crabot-shared'
import type { WorkerProcessIdentity } from 'crabot-shared'
import type { UserSandboxChange } from 'crabot-shared/dist/user-sandbox-setting.js'

export interface MacUserSandboxOwnerSubject {
  pid: number
  parent_pid: number
  parent_started: string
  owner_uid: number
  audit_session: number
  security_session: number
}
export interface MacUserSandboxOwnerReady {
  version: 1
  stage: 'ready'
  available: boolean
  subject: MacUserSandboxOwnerSubject
}
export interface MacUserSandboxOwnerRequest {
  version: 1
  purpose: 'disable_user_sandbox'
  challenge_sha256: string
  owner_uid: number
  expires_at: number
}
export interface MacUserSandboxOwnerResult {
  version: 1
  stage: 'result'
  challenge_sha256: string
  outcome: 'authenticated' | 'denied' | 'cancelled' | 'expired' | 'unavailable'
  subject: MacUserSandboxOwnerSubject
}
interface OwnerHost {
  assertOwner(): void
  /** Original installation, human login and Admin generation; no request-supplied OS proof. */
  requireCurrent(change: Readonly<UserSandboxChange>, signal: AbortSignal): Promise<void>
  /** Fixed selected helper, qualified by the original startup facility. Never a user-configured program. */
  program(): string
  inspectProcess(pid: number): WorkerProcessIdentity | null
}
const denied = () => new RuntimeRpcError('FORBIDDEN', '本次沙盒设置未取得有效的本人确认。')
const unavailable = () => new RuntimeRpcError('NOT_READY', '本机本人验证暂不可用，请核对原生程序和本机本人登录会话。')
const closed = (value: unknown, fields: string): value is Record<string, unknown> => !!value && typeof value === 'object'
  && !Array.isArray(value) && Object.keys(value).sort().join(',') === fields
const number = (v: unknown, max = Number.MAX_SAFE_INTEGER): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 && v <= max
const uuid = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(v)
const text = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 256 && !/[\u0000-\u001f\u007f]/.test(v)

/** OS authentication only. Trusted startup, persistent settings and confirmation receipts have separate owners. */
export class MacUserOwnerAuthentication {
  private busy = false
  constructor(private readonly host: OwnerHost) {
    if (process.platform !== 'darwin') throw unavailable()
    host.assertOwner()
  }

  async authenticate(input: Readonly<UserSandboxChange>, signal: AbortSignal): Promise<void> {
    if (this.busy) throw unavailable()
    this.busy = true
    try {
      if (!closed(input, 'admin_runtime_id,challenge_id,desired_policy,expected_revision,expires_at,human_session,installation_id,owner')) throw denied()
      const change = Object.freeze({ ...input })
      if (!uuid(change.challenge_id) || !uuid(change.installation_id) || !text(change.admin_runtime_id) || !text(change.human_session)
        || change.desired_policy !== 'disabled' || !number(change.expected_revision)
        || !/^[1-9][0-9]*$/.test(change.owner) || Number(change.owner) > 0xfffffffe) throw denied()
      this.current(change, signal)
      await this.host.requireCurrent(change, signal)
      this.current(change, signal)
      const observedParent = this.host.inspectProcess(process.pid), program = this.host.program()
      const parent = observedParent ? { ...observedParent } : null
      if (!parent || parent.pid !== process.pid || parent.owner !== change.owner
        || !path.isAbsolute(program) || path.basename(program) !== 'crabot-user-sandbox-owner') throw unavailable()
      const request: MacUserSandboxOwnerRequest = { version: 1, purpose: 'disable_user_sandbox', owner_uid: Number(change.owner),
        expires_at: change.expires_at, challenge_sha256: createHash('sha256').update(JSON.stringify([
          change.challenge_id, change.expires_at, change.installation_id, change.owner,
          change.admin_runtime_id, change.human_session, change.desired_policy, change.expected_revision,
        ])).digest('hex') }
      const { stdout, peer } = await this.command(program, parent, request, change, signal)
      this.current(change, signal)
      const lines = stdout.split('\n')
      if (lines.length !== 3 || lines[2] !== '' || lines.slice(0, 2).some(line => !line || Buffer.byteLength(line) > 8192)) throw unavailable()
      let ready: unknown, result: unknown
      try { ready = JSON.parse(lines[0]); result = JSON.parse(lines[1]) } catch { throw unavailable() }
      if (!closed(ready, 'available,stage,subject,version') || ready.version !== 1 || ready.stage !== 'ready' || ready.available !== true
        || !closed(result, 'challenge_sha256,outcome,stage,subject,version') || result.version !== 1 || result.stage !== 'result'
        || result.challenge_sha256 !== request.challenge_sha256 || !this.subject(ready.subject, parent, peer)
        || !isDeepStrictEqual(ready.subject, result.subject) || typeof result.outcome !== 'string'
        || !['authenticated', 'denied', 'cancelled', 'expired', 'unavailable'].includes(result.outcome)) throw unavailable()
      if (result.outcome === 'unavailable') throw unavailable()
      if (result.outcome !== 'authenticated') throw denied()
      await this.host.requireCurrent(change, signal)
      this.current(change, signal)
      if (!isDeepStrictEqual(parent, this.host.inspectProcess(process.pid)) || this.host.program() !== program) throw denied()
    } catch (error) {
      if (error instanceof RuntimeRpcError) throw error
      throw unavailable()
    } finally { this.busy = false }
  }

  private current(change: Readonly<UserSandboxChange>, signal: AbortSignal): void {
    this.host.assertOwner()
    if (signal.aborted || !number(change.expires_at) || change.expires_at <= Date.now() || change.expires_at > Date.now() + 60_000) throw denied()
  }

  private subject(value: unknown, parent: WorkerProcessIdentity, peer: WorkerProcessIdentity): boolean {
    return closed(value, 'audit_session,owner_uid,parent_pid,parent_started,pid,security_session')
      && value.pid === peer.pid && value.parent_pid === parent.pid && value.parent_started === parent.started
      && value.owner_uid === Number(parent.owner) && number(value.audit_session, 0xffffffff) && value.audit_session > 0
      && value.security_session === value.audit_session
  }

  private async command(program: string, parent: WorkerProcessIdentity, request: MacUserSandboxOwnerRequest,
    change: Readonly<UserSandboxChange>, signal: AbortSignal): Promise<{ stdout: string; peer: WorkerProcessIdentity }> {
    return new Promise((resolve, reject) => {
      let completed = false, failed = false, output = '', ended = false, submitted = false
      let peer: WorkerProcessIdentity | null = null, rejected: RuntimeRpcError | undefined
      const child = execFile(program, [], { env: { PATH: '/usr/bin:/bin', LANG: 'C' }, cwd: '/',
        encoding: 'utf8', maxBuffer: 16384, timeout: Math.max(1, change.expires_at - Date.now() + 2000), killSignal: 'SIGKILL', signal },
      (error, stdout, stderr) => { completed = true; failed = !!error || Buffer.byteLength(stdout) + Buffer.byteLength(stderr) > 16384; output = stdout })
      const stop = (error: unknown) => {
        rejected = error instanceof RuntimeRpcError ? error : unavailable()
        if (!ended) child.kill('SIGKILL')
      }
      child.stdin?.on('error', () => stop(unavailable()))
      child.once('spawn', () => {
        void (async () => {
          this.current(change, signal)
          const observed = child.pid ? this.host.inspectProcess(child.pid) : null
          peer = observed ? { ...observed } : null
          if (!peer || peer.pid !== child.pid || peer.parent !== parent.pid || peer.owner !== change.owner
            || path.normalize(peer.executable) !== path.normalize(program)) throw unavailable()
          await this.host.requireCurrent(change, signal)
          if (ended) return
          this.current(change, signal)
          if (this.host.program() !== program || !isDeepStrictEqual(parent, this.host.inspectProcess(parent.pid))
            || !isDeepStrictEqual(peer, this.host.inspectProcess(peer.pid))) throw denied()
          submitted = true
          child.stdin?.end(JSON.stringify(request) + '\n')
        })().catch(stop)
      })
      // execFile's callback can precede native exit, notably on abort. Only close releases this attempt.
      child.once('close', () => {
        ended = true
        if (signal.aborted || change.expires_at <= Date.now()) reject(denied())
        else if (rejected) reject(rejected)
        else if (!completed || failed || !submitted || !peer) reject(unavailable())
        else resolve({ stdout: output, peer })
      })
    })
  }
}

export function createMacUserOwnerAuthentication(coreRoot: string,
  owner: Pick<OwnerHost, 'assertOwner' | 'requireCurrent'>, selectedOwnerProgram?: () => string | undefined): MacUserOwnerAuthentication {
  if (process.platform !== 'darwin') throw unavailable()
  const native = require('../../scripts/lib/process-identity.cjs')
  const build = require('../../scripts/lib/native-build.cjs')
  // Keep the physical original selected by the trusted startup facility, including across human verification.
  const inspect = () => {
    const file: string = build.resolveMacUserSandboxOwner(coreRoot)
    const s = fs.lstatSync(file, { bigint: true })
    if (!s.isFile() || s.nlink !== 1n || (s.mode & 0o7022n) !== 0n) throw unavailable()
    return { file, identity: [s.dev, s.ino, s.uid, s.mode, s.size, s.ctimeNs] }
  }
  const original = inspect()
  if (selectedOwnerProgram ? selectedOwnerProgram() !== original.file : !build.isSourceTree(coreRoot)) throw unavailable()
  return new MacUserOwnerAuthentication({ assertOwner: () => owner.assertOwner(),
    requireCurrent: (change, signal) => owner.requireCurrent(change, signal), inspectProcess: pid => native.inspectProcess(pid),
    program: () => {
      const current = inspect()
      if (!isDeepStrictEqual(current, original)) throw unavailable()
      return current.file
    } })
}
