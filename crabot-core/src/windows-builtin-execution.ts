import { createHash, randomUUID } from 'node:crypto'
import { win32 } from 'node:path'
import { Readable, Writable } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'
import {
  isAgentBuiltinShellDomain, type AgentBuiltinShellDomain,
  type AgentMcpRequest, type ExecutionTaskWorkspaceBinding, type WorkerProcessIdentity
} from 'crabot-shared'
import type { NativeAgentBuiltinShellBackend } from './execution-agent-builtin-shell-broker.js'
import type { AgentMcpByteChannel, AgentMcpPreparation } from './execution-agent-mcp-broker.js'
import type { ManagedScraplingDesktopPreparation } from './execution-agent-mcp-factory.js'
import type { ExecutionResourceVector } from './execution-resource-types.js'

type OpenGit = Extract<AgentMcpRequest, { operation: 'open' }>
type WorkIds = Readonly<{ domain_id: string; execution_id: string }>
export type WindowsBuiltinWorkReference = WorkIds & ({ readonly kind: 'git' } | {
  readonly kind: 'bash'; readonly task_workspace: Readonly<ExecutionTaskWorkspaceBinding>; readonly source_sha256: string; readonly stdin_bytes: number
})
export type WindowsBuiltinStopProof = Readonly<{ state: 'not_created' } | {
  state: 'stopped'; active_processes: 0; process: Readonly<WorkerProcessIdentity>; exit_code: number
}>

/** The original installation owns object identities, preparation policies and actual resource settlement. */
export interface WindowsBuiltinOriginals {
  bind(original: WindowsBuiltinWorkReference, signal: AbortSignal, verifyCurrent: () => void): Promise<void>
  settleOriginal(original: WindowsBuiltinWorkReference, proof: WindowsBuiltinStopProof): Promise<boolean>
  reconcileOriginal(domain: Readonly<AgentBuiltinShellDomain>, current: () => void): Promise<boolean>
}
interface OriginalWork {
  start(signal: AbortSignal): Promise<AgentMcpByteChannel>
  observe(): { state: string; active_processes: number; process: WorkerProcessIdentity | null; exit_code: number | null }
  cancel(): void
  close(): void
}
interface WindowsWorkOwner {
  prepareStdio(original: WindowsBuiltinWorkReference, signal: AbortSignal): Promise<OriginalWork>
  failedPreparation?(original: WindowsBuiltinWorkReference, error: unknown): { state: 'not_created' } | { state: 'unknown'; work: OriginalWork } | undefined
}

const refuse = (code = 'NOT_READY') => Object.assign(new Error('Windows protected work is unavailable or its original exit remains unconfirmed'), { code })
const closeMs = 45000

class WindowsBuiltinAttempt {
  readonly channel: Promise<AgentMcpByteChannel>
  private readonly revoked = new AbortController()
  private work?: OriginalWork
  private pipes?: AgentMcpByteChannel
  private bound = false
  private originalKnown = true
  private preparationDone = false
  private stopRequested = false
  private cancelSent = false
  private stopProof?: WindowsBuiltinStopProof
  private closed = false
  private checking?: Promise<boolean>

  constructor(readonly ref: WindowsBuiltinWorkReference, private originals: WindowsBuiltinOriginals,
    owner: WindowsWorkOwner, parent: AbortSignal, private current: () => void) {
    const signal = AbortSignal.any([parent, this.revoked.signal])
    this.channel = Promise.resolve().then(async () => {
      this.check(signal)
      this.bound = true
      await originals.bind(ref, signal, () => this.check(signal))
      this.check(signal)
      try { this.work = await owner.prepareStdio(ref, signal) }
      catch (error) {
        this.originalKnown = false
        const failure = owner.failedPreparation?.(ref, error)
        if (failure?.state === 'unknown') this.work = failure.work
        this.originalKnown = !!this.work || failure?.state === 'not_created'
        throw error
      }
      this.check(signal)
      const pipes = await this.work.start(signal)
      this.pipes = pipes
      this.check(signal)
      await pipes.assertCurrent()
      this.check(signal)
      return pipes
    }).finally(() => {
      this.preparationDone = true
      if (this.stopRequested) this.cancelOriginal()
    })
    void this.channel.catch(() => {})
  }

  private check(signal: AbortSignal): void {
    signal.throwIfAborted()
    this.current()
  }
  revokeInput(): void {
    this.revoked.abort()
    this.pipes?.stdin.destroy()
  }
  private cancelOriginal(): void {
    if (!this.work || this.cancelSent || this.stopProof || this.closed) return
    this.cancelSent = true
    try { this.work.cancel() } catch { /* The original tree can still be observed. */ }
  }
  observeStopped(): Promise<boolean> {
    if (this.closed) return Promise.resolve(true)
    if (!this.preparationDone || !this.originalKnown) return Promise.resolve(false)
    return this.checking ??= this.settle().catch(() => false).finally(() => { this.checking = undefined })
  }
  private async settle(): Promise<boolean> {
    if (this.work) {
      if (!this.stopProof) {
        const result = this.work.observe()
        const { process, exit_code } = result
        // Before MXC is bound the native owner may only have observed its short-lived launcher.
        if (result.state !== 'stopped' || result.active_processes !== 0 || !process || exit_code === null
          || win32.basename(process.executable).toLowerCase() !== 'wxc-exec.exe') return false
        this.stopProof = Object.freeze({ state: 'stopped', active_processes: 0, exit_code, process: Object.freeze({ ...process }) })
      }
      // Closing the original Job and its pinned materials may require another attempt.
      this.work.close()
      this.work = undefined
    }
    this.stopProof ??= Object.freeze({ state: 'not_created' })
    if (this.bound && await this.originals.settleOriginal(this.ref, this.stopProof) !== true) return false
    this.closed = true
    return true
  }
  async stop(): Promise<void> {
    if (this.closed) return
    this.stopRequested = true
    this.revokeInput()
    this.cancelOriginal()
    const deadline = Date.now() + closeMs
    // Stop is issued at most once. A later recovery may observe without stopping any replacement.
    while (!this.preparationDone || this.work && !this.stopProof && this.work.observe().state !== 'stopped') {
      if (Date.now() >= deadline) throw refuse('OUTCOME_UNKNOWN')
      await delay(50)
    }
    if (!await this.observeStopped()) throw refuse('OUTCOME_UNKNOWN')
  }
  async waitForOriginalExit(): Promise<number | null> {
    const deadline = Date.now() + closeMs
    while (!this.revoked.signal.aborted) {
      if (this.stopProof?.state === 'stopped') return this.stopProof.exit_code
      if (!this.work) break
      const result = this.work.observe()
      if (result.exit_code !== null) return result.exit_code
      if (Date.now() >= deadline) throw refuse('OUTCOME_UNKNOWN')
      await delay(50, undefined, { signal: this.revoked.signal })
    }
    return null
  }
}

function windowsBashStreams(input: Extract<WindowsBuiltinWorkReference, { kind: 'bash' }>, attempt: WindowsBuiltinAttempt, raw: AgentMcpByteChannel,
  verify: () => void, close: () => Promise<void>) {
  let offered = false, exitCode: number | null = null, awaitingExit: Promise<number | null> | undefined
  const assertCurrent = async () => {
    verify()
    await raw.assertCurrent()
    verify()
  }
  const stdin = new Writable({
    write(data: Buffer, _encoding, done) {
      const source = Buffer.from(data)
      void (async () => {
        await assertCurrent()
        if (offered || source.length !== input.stdin_bytes || createHash('sha256').update(source).digest('hex') !== input.source_sha256) throw refuse('INVALID_PARAMS')
        offered = true
        // The original packaged Bash reads one complete source from its own stdin. EOF releases that read.
        await new Promise<void>((resolve, reject) => raw.stdin.end(source, (error?: Error | null) => error ? reject(error) : resolve()))
      })().then(() => done(), done)
    }
  })
  stdin.on('error', () => {})
  const output = (original: Readable) => Readable.from((async function*() {
    for await (const chunk of original) yield chunk
    if (offered) exitCode = await (awaitingExit ??= attempt.waitForOriginalExit())
  })(), { objectMode: false })
  const stdout = output(raw.stdout), stderr = output(raw.stderr)
  for (const stream of [stdout, stderr]) stream.on('error', () => {})
  return {
    domainId: attempt.ref.domain_id, stdin, stdout, stderr, get exitCode() { return exitCode },
    assertCurrent,
    revokeInput: () => { stdin.destroy(); attempt.revokeInput() }, close
  }
}

export function createWindowsBuiltinExecution(root: string, work: ExecutionResourceVector, owner: WindowsWorkOwner, originals: WindowsBuiltinOriginals) {
  if (!owner || typeof owner.prepareStdio !== 'function' || !originals || typeof originals.bind !== 'function'
    || typeof originals.settleOriginal !== 'function' || typeof originals.reconcileOriginal !== 'function') throw refuse()
  if (!/^[a-z]:\\/i.test(root) || win32.normalize(root) !== root || !Number.isSafeInteger(work.pids) || work.pids <= 0
    || !Number.isSafeInteger(work.memory_bytes) || work.memory_bytes <= 0) throw refuse()
  const callConcurrency = work.memory_bytes >= 1024 ** 3 && work.pids >= 128 ? 2 : 1
  const gitMain = win32.join(root, 'crabot-mcp-tools', 'dist', 'git', 'main.js')
  const shells = new Map<string, WindowsBuiltinAttempt>()
  function beginMcp(request: OpenGit, signal: AbortSignal, desktop?: ManagedScraplingDesktopPreparation, verifyCurrent?: () => void): AgentMcpPreparation {
    if (typeof verifyCurrent !== 'function') throw refuse()
    if (desktop || request.server_name !== 'git' || request.command !== 'node' || request.args.length !== 1 || request.args[0] !== gitMain
      || Object.keys(request.env).length !== 0) throw refuse('FORBIDDEN')
    const original = Object.freeze({ kind: 'git' as const, domain_id: randomUUID(), execution_id: 'mcp-' + randomUUID() })
    const attempt = new WindowsBuiltinAttempt(original, originals, owner, signal, verifyCurrent)
    return {
      call_concurrency: callConcurrency, channel: attempt.channel,
      revokeInput: () => attempt.revokeInput(), stop: () => attempt.stop(), observeStopped: () => attempt.observeStopped()
    }
  }
  const shell: NativeAgentBuiltinShellBackend = {
    async open(request, executionId, current, workAllowed, signal) {
      const verify = () => { current(); workAllowed(); signal.throwIfAborted() }
      verify()
      if (executionId !== 'builtin-shell-' + request.attempt_id) throw refuse('FORBIDDEN')
      if (shells.size >= 32) throw refuse('CAPACITY_WAIT')
      const original = Object.freeze({
        kind: 'bash' as const, domain_id: randomUUID(), execution_id: executionId,
        task_workspace: Object.freeze({ ...request.task_workspace }), source_sha256: request.source_sha256, stdin_bytes: request.stdin_bytes
      })
      const attempt = new WindowsBuiltinAttempt(original, originals, owner, signal, verify)
      shells.set(original.domain_id, attempt)
      const close = async () => {
        await attempt.stop()
        shells.delete(original.domain_id)
      }
      try {
        const channel = await attempt.channel
        verify()
        return windowsBashStreams(original, attempt, channel, verify, close)
      } catch (error) {
        void close().catch(() => {})
        throw error
      }
    },
    async confirmStopped(domain, current) {
      try {
        current()
        if (!isAgentBuiltinShellDomain(domain)) return false
        const attempt = shells.get(domain.domain_id)
        if (attempt) {
          if (attempt.ref.execution_id !== domain.execution_id) return false
          await attempt.stop()
          current()
          shells.delete(domain.domain_id)
          return true
        }
        const settled = await originals.reconcileOriginal(Object.freeze({ ...domain }), current)
        current()
        return settled === true
      } catch { return false }
    },
  }
  return { beginMcp, shell }
}
