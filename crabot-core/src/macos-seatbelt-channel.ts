import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { PassThrough, Writable } from 'node:stream'
import type { Duplex } from 'node:stream'
import { isDeepStrictEqual } from 'node:util'
import type { AgentBuiltinShellRequest, WorkerProcessIdentity } from 'crabot-shared'
import type { AgentBuiltinShellChannel, NativeAgentBuiltinShellBackend } from './execution-agent-builtin-shell-broker.js'
import type { ExecutionResourceCommitment } from './execution-resource-types.js'
import { readMacSeatbeltReceipt, type MacSeatbeltFileIdentity, type MacSeatbeltPrepared } from './macos-seatbelt-receipt.js'
import type { MacSeatbeltWorkLedger } from './macos-seatbelt-work-ledger.js'

type Prepare = Extract<AgentBuiltinShellRequest, { operation: 'prepare' }>
/** Produced only by the selected instance's locked resource owner. The original receipt FD is transferred once. */
export interface MacSeatbeltShellAdmission {
  programs: { coreRoot: string; python: string; assertCurrent(): void }
  privateDirectory: string
  workspace: string
  domainId: string
  binding: string
  receipt: { fd: number; identity: MacSeatbeltFileIdentity }
  resources: ExecutionResourceCommitment['resources'] & { nano_cpus: number }
  limits: { cpu_seconds: number; file_bytes: number; file_descriptors: number; timeout_ms: number }
  assertCurrent(): Promise<void>
  confirmPrepared(prepared: MacSeatbeltPrepared): void
  recordSourceOffer(): void
  beforeLaunchFailed?(): void
  recheckEndedWork?(): void
  settlement: Pick<MacSeatbeltWorkLedger, 'confirmWorkStopped' | 'requireWorkspace'>
}

const unavailable = () => Object.assign(Error('原生 Bash 的执行或退出事实无法核实。'), { code: 'OUTCOME_UNKNOWN' })

type ShellLedger = Pick<MacSeatbeltWorkLedger, 'requireWorkspace' | 'reserve' | 'commit' | 'createReceipt' | 'recordSourceOffer' | 'confirmWorkStopped' | 'channelEnded'>
type ShellInstallation = {
  selected: { assertCurrent(): void }
  programs: MacSeatbeltShellAdmission['programs']
  budget: { work: MacSeatbeltShellAdmission['resources']; shell: MacSeatbeltShellAdmission['limits'] }
}

/** Only the original, already qualified installation can supply the existing ledger and work limits. */
export function createMacSeatbeltShellBackend(installed: ShellInstallation, ledger: ShellLedger, privateDirectory: string,
  recheckEndedWork?: () => void): NativeAgentBuiltinShellBackend {
  const { selected, programs, budget } = installed
  return {
    async open(request, executionId, current, workAllowed, signal) {
      const verify = () => { current(); workAllowed(); signal.throwIfAborted(); selected.assertCurrent() }
      verify()
      if (executionId !== 'builtin-shell-' + request.attempt_id) throw Object.assign(Error('Invalid original shell'), { code: 'FORBIDDEN' })
      const workspace = await ledger.requireWorkspace(request.task_workspace)
      verify()
      programs.assertCurrent()
      const { memory_bytes, pids } = budget.work
      const reserved = ledger.reserve(executionId, { memory_bytes, pids })
      if (reserved.status !== 'reserved') throw Object.assign(Error('Mac work capacity unavailable'), { code: 'CAPACITY_WAIT' })
      const committed = ledger.commit(reserved.commitment)
      const { original, receipt, beforeLaunchFailed } = ledger.createReceipt(committed.commitment_id)
      return openMacSeatbeltShell({ programs, privateDirectory, workspace, domainId: original.domain_id, binding: original.binding,
        receipt, beforeLaunchFailed, resources: { ...committed.resources, nano_cpus: budget.work.nano_cpus }, limits: budget.shell,
        async assertCurrent() { selected.assertCurrent() },
        confirmPrepared(prepared) {
          const actual = readMacSeatbeltReceipt(privateDirectory, original.domain_id, original.binding, original.receipt, process.pid, true)
          if (!isDeepStrictEqual(actual.prepared, prepared) || actual.dispatched || actual.terminal) throw unavailable()
        },
        recordSourceOffer() { ledger.recordSourceOffer(original) },
        recheckEndedWork() { if (ledger.channelEnded(original.commitment_id)) recheckEndedWork?.() },
        settlement: ledger }, request, current, workAllowed, signal)
    },
    async confirmStopped(domain, current) {
      current()
      const stopped = ledger.confirmWorkStopped(domain)
      current()
      return stopped
    },
  }
}

const wire = (bytes: Buffer) => {
  const frame = Buffer.allocUnsafe(4 + bytes.length)
  frame.writeUInt32BE(bytes.length); bytes.copy(frame, 4)
  return frame
}
function sameBirth(expected: MacSeatbeltPrepared['owner'], actual: WorkerProcessIdentity | null): boolean {
  return !!actual && actual.pid === expected.pid && actual.started === expected.started
    && actual.owner === String(expected.uid) && actual.parent === expected.parent
}

export async function openMacSeatbeltShell(admission: MacSeatbeltShellAdmission, request: Prepare,
  current: () => void, workAllowed: () => void, signal: AbortSignal): Promise<AgentBuiltinShellChannel> {
  const { receipt, domainId, binding, privateDirectory, programs } = admission
  const { coreRoot, python } = programs
  const helper = path.join(coreRoot, 'scripts/lib/macos_seatbelt_custodian.py')
  const verifyWork = async () => {
    current(); workAllowed()
    if (signal.aborted) throw unavailable()
    await admission.assertCurrent()
    if (await admission.settlement.requireWorkspace(request.task_workspace) !== admission.workspace) throw unavailable()
    current(); workAllowed()
    if (signal.aborted) throw unavailable()
    programs.assertCurrent()
  }
  const child = await (async () => {
    let launchEntered = false
    try {
      await verifyWork()
      if (process.platform !== 'darwin' || !process.getuid?.() || process.geteuid?.() !== process.getuid()
        || fs.realpathSync(helper) !== helper || fs.realpathSync(python) !== python || !python.startsWith(coreRoot + path.sep)
        || !fs.realpathSync(process.execPath).startsWith(coreRoot + path.sep)) throw unavailable()
      if (signal.aborted) throw unavailable()
      launchEntered = true
      return spawn(python, ['-I', '-S', '-B', helper], { cwd: admission.workspace, env: { LANG: 'C', PATH: '/usr/bin:/bin' },
        stdio: ['ignore', 'pipe', 'pipe', 'pipe', receipt.fd] })
    } finally {
      fs.closeSync(receipt.fd)
      if (!launchEntered) admission.beforeLaunchFailed?.()
    }
  })().catch(error => {
    admission.recheckEndedWork?.()
    throw error
  })
  const original = child.stdio[3] as Duplex, stdout = new PassThrough(), stderr = new PassThrough()
  const read = (durable = false) => readMacSeatbeltReceipt(privateDirectory, domainId, binding, receipt.identity, process.pid, durable)
  let prepared: MacSeatbeltPrepared | undefined, sourceOffered = false, exitCode: number | null = null
  let revoked = false
  const revoke = () => { revoked = true; original.destroy() }
  signal.addEventListener('abort', revoke, { once: true })
  if (signal.aborted) revoke()
  // Drain both original pipes concurrently, with stream backpressure. EOF is published after checking the receipt.
  child.stdout!.pipe(stdout, { end: false }); child.stderr!.pipe(stderr, { end: false })
  original.on('error', revoke)
  const completed = new Promise<void>(resolve => {
    child.once('error', revoke)
    child.once('close', (status, signalCode) => {
      try {
        const result = read()
        if (status === 0 && signalCode === null && sourceOffered && prepared && isDeepStrictEqual(result.prepared, prepared)
          && result.dispatched && result.terminal?.output_complete) exitCode = result.terminal.exit_code
      } catch { /* Keep the outcome unknown. The owner independently confirms resource cleanup. */ }
      signal.removeEventListener('abort', revoke)
      stdout.end(); stderr.end(); resolve()
    })
  })
  const stdin = new Writable({ write(bytes: Buffer, _encoding, done) {
    void verifyWork().then(() => {
      if (!prepared || sourceOffered || revoked || !Buffer.isBuffer(bytes) || bytes.length !== request.stdin_bytes) throw unavailable()
      admission.recordSourceOffer()
      sourceOffered = true
      original.write(wire(bytes), done)
    }).catch(done)
  } })
  stdin.on('error', revoke)
  let closing: Promise<void> | undefined
  const close = () => closing ??= (async () => {
    revoke(); stdin.destroy()
    // A cancelled reader may never drain its output. Do not let it hold the original controller open.
    stdout.resume(); stderr.resume()
    let timer: NodeJS.Timeout | undefined
    try {
      // Same bounded close window as the managed shell. A late exit can be reconciled by the original owner.
      await Promise.race([completed, new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(unavailable()), 45000)
      })])
    } catch (error) {
      void completed.then(() => admission.recheckEndedWork?.())
      throw error
    } finally { clearTimeout(timer) }
    if (!admission.settlement.confirmWorkStopped({ domain_id: domainId, execution_id: 'builtin-shell-' + request.attempt_id })) {
      admission.recheckEndedWork?.()
      throw unavailable()
    }
  })()
  try {
    const message = await new Promise<Buffer>((resolve, reject) => {
      const storage = Buffer.alloc(4100)
      let used = 0
      const fail = () => { detach(); reject(unavailable()) }
      const data = (chunk: Buffer) => {
        if (!Buffer.isBuffer(chunk) || used + chunk.length > storage.length) return fail()
        chunk.copy(storage, used); used += chunk.length
        if (used < 4) return
        const length = storage.readUInt32BE()
        if (!length || length > 4096 || used > 4 + length) return fail()
        if (used === 4 + length) { detach(); resolve(storage.subarray(4, used)) }
      }
      const timer = setTimeout(fail, Math.min(45000, admission.limits.timeout_ms))
      const detach = () => {
        clearTimeout(timer); original.off('data', data); original.off('close', fail); original.off('end', fail); child.off('error', fail)
      }
      original.on('data', data); original.once('close', fail); original.once('end', fail); child.once('error', fail)
      original.write(wire(Buffer.from(JSON.stringify({ binding, workspace: admission.workspace, private: privateDirectory,
        workspace_device: request.task_workspace.device, workspace_inode: request.task_workspace.inode,
        receipt_device: receipt.identity.device, receipt_inode: receipt.identity.inode,
        source_sha256: request.source_sha256, stdin_bytes: request.stdin_bytes,
        cpu_seconds: admission.limits.cpu_seconds, file_bytes: admission.limits.file_bytes,
        file_descriptors: admission.limits.file_descriptors, timeout_ms: admission.limits.timeout_ms,
        memory_bytes: admission.resources.memory_bytes, pids: admission.resources.pids, nano_cpus: admission.resources.nano_cpus }))), error => { if (error) fail() })
    })
    await verifyWork()
    const snapshot = read(true)
    const p = snapshot.prepared
    const native = require(require('../../scripts/lib/native-build.cjs').resolveNative(coreRoot))
    if (!p || revoked || snapshot.dispatched || snapshot.terminal || p.owner.pid !== child.pid
      || !isDeepStrictEqual(JSON.parse(message.toString('utf8')), p)
      || !sameBirth(p.owner, native.inspectProcess(p.owner.pid)) || !sameBirth(p.root, native.inspectProcess(p.root.pid))) throw unavailable()
    admission.confirmPrepared(p)
    prepared = p
    return { domainId, stdin, stdout, stderr, get exitCode() { return exitCode }, assertCurrent: verifyWork, revokeInput: revoke, close }
  } catch (error) {
    try { await close() } catch { throw unavailable() }
    throw error
  }
}
