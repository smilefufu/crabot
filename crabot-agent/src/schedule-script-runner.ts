import { execFile, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { isAgentScheduleScriptDomain, isAgentScheduleScriptOutcome, type AgentScheduleScriptDomain, type AgentScheduleScriptOutcome,
  type AgentScheduleScriptRequest, type AgentScheduleScriptResult } from 'crabot-shared'

import { buildChildEnv } from './core/runtime-env.js'
import type { TraceStore } from './core/trace-store.js'
import { runHostProcess, terminateHostProcessTreeAndWait, type HostProcessOutcome } from './engine/host-process.js'
import { toolScopeForChild, finishResourceScope, type ToolResourceScope } from './engine/tool-resource-scope.js'
import { BASH_NOT_FOUND_MESSAGE, resolveBashPath } from './utils/resolve-bash-path.js'
import { buildScrubbedChildEnv } from './workers/connections/secret-env.js'

const OUTPUT_LIMIT_BYTES = 1024 * 1024
const DELIVERY_TAIL_BYTES = 50_000
const MANAGED_SETTLEMENT_DELAY_MS = 90_000
const SCHEDULE_LAUNCHER_ARG = '--crabot-schedule-launcher'
const SCHEDULE_LAUNCHER_NONCE = /--crabot-schedule-launcher=([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i

// The outer Node process keeps the nonce visible while forwarding stdin/stdout/stderr to Bash.
const SCHEDULE_SCRIPT_LAUNCHER_SOURCE = [
  "const { spawn } = require('node:child_process')",
  `const launcherArg = ${JSON.stringify(SCHEDULE_LAUNCHER_ARG)}`,
  'const args = process.argv.slice(1)',
  "const nonceArg = args.find((arg) => arg.startsWith(launcherArg + '='))",
  'const bash = args[args.length - 1]',
  'if (!nonceArg || !bash) process.exit(64)',
  "const child = spawn(bash, ['--noprofile', '--norc', '-s'], { cwd: process.cwd(), stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })",
  'process.stdin.pipe(child.stdin)',
  'child.stdout.pipe(process.stdout)',
  'child.stderr.pipe(process.stderr)',
  "const signals = ['SIGTERM', 'SIGINT', 'SIGHUP', 'SIGQUIT']",
  'let forwarding = false',
  "for (const signal of signals) process.on(signal, () => { if (forwarding) return; forwarding = true; try { child.kill(signal) } catch {} })",
  "child.stdin.on('error', () => {})",
  "child.once('error', () => { for (const signal of signals) process.removeAllListeners(signal); process.exit(127) })",
  "child.once('exit', (code, signal) => { for (const current of signals) process.removeAllListeners(current); if (signal) { try { process.kill(process.pid, signal) } catch { process.exit(128) } } else process.exit(code === null ? 1 : code) })",
].join(';')

export type ScheduleScriptDeliverCondition = 'always' | 'non_empty' | 'on_error'
export type ScheduleScriptDeliverySkipReason = 'empty_output' | 'succeeded_on_error'

export interface ScheduleScriptRun {
  scheduleId: string
  triggerId: string
  scheduleName: string
  source: string
  sourceSha256: string
  timeoutSeconds: number
  deliverResult: boolean
  deliverCondition?: ScheduleScriptDeliverCondition
  targetSession: { channel_id: string; session_id: string; type: 'private' | 'group' }
  creatorFriendId?: string
  isBuiltin?: boolean
}

export interface ScheduleScriptDelivery extends ScheduleScriptRun {
  startedAt: string
  endedAt: string
  outcome: 'succeeded' | 'failed' | 'interrupted'
  exitCode?: number
  signal?: string
  stdoutBytes: number
  stderrBytes: number
  outputTail: string
}

interface ScheduleScriptActiveMarker {
  schema_version: 1
  schedule_id: string
  trigger_id: string
  source_sha256: string
  pid: number
  process_start_identity: string
  resource_scope?: ToolResourceScope
  created_at: string
}

interface ManagedScheduleScriptActiveMarker {
  schema_version: 2
  schedule_id: string
  trigger_id: string
  source_sha256: string
  domain: AgentScheduleScriptDomain
  created_at: string
}

type ScriptMarker = ScheduleScriptActiveMarker | ManagedScheduleScriptActiveMarker
type ManagedScript = (request: AgentScheduleScriptRequest, timeoutMs: number) => Promise<AgentScheduleScriptResult>
interface PendingManagedSettlement {
  marker: ManagedScheduleScriptActiveMarker
  markerPath: string
  timer: ReturnType<typeof setTimeout>
  checking?: Promise<void>
}
type ScheduleProcessOutcome = Omit<HostProcessOutcome, 'kind'> & { kind: HostProcessOutcome['kind'] | 'outcome_unknown' }

export interface ScheduleScriptRunnerDeps {
  traceStore: TraceStore
  moduleId: string
  markerDir: string
  cwd: string
  deliver: (result: ScheduleScriptDelivery) => Promise<void>
  runProcess?: typeof runHostProcess
  readProcessIdentity?: (pid: number) => Promise<string>
  terminateProcess?: (pid: number) => Promise<void>
  managedScript?: () => ManagedScript | undefined
}

function execText(file: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(file, args, { encoding: 'utf8', env: buildChildEnv({ LC_ALL: 'C' }), windowsHide: true }, (error, stdout) => {
      if (error) reject(error)
      else resolve(stdout)
    })
  })
}

export function parseScheduleScriptLauncherNonce(commandLine: string): string {
  const match = commandLine.match(SCHEDULE_LAUNCHER_NONCE)
  if (!match) throw new Error('schedule script launcher nonce unavailable')
  return match[1]
}

async function readProcessCommandLine(pid: number): Promise<string> {
  return process.platform === 'win32'
    ? await execText('powershell.exe', [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `(Get-CimInstance Win32_Process -Filter 'ProcessId = ${pid}' -ErrorAction Stop).CommandLine`,
      ])
    : await execText('ps', ['-ww', '-o', 'args=', '-p', String(pid)])
}

const WINDOWS_FILETIME_TO_DOTNET_TICKS = 504_911_232_000_000_000n

interface NativeProcessIdentity {
  inspectProcess: (pid: number) => { started?: string } | null
  inspectProcessArguments: (pid: number) => string[]
}

function readWindowsNativeProcessStartIdentity(pid: number): string {
  const native = require(path.join(__dirname, '../../scripts/lib/process-identity.cjs')) as NativeProcessIdentity
  const info = native.inspectProcess(pid)
  if (!info?.started || !/^\d+$/.test(info.started)) throw new Error('process identity unavailable')
  const startIdentity = (BigInt(info.started) + WINDOWS_FILETIME_TO_DOTNET_TICKS).toString()
  const args = native.inspectProcessArguments(pid)
  const launcherArg = args.find((arg) => arg.startsWith(`${SCHEDULE_LAUNCHER_ARG}=`))
  const nonce = parseScheduleScriptLauncherNonce(launcherArg ?? '')
  return `${startIdentity}|nonce=${nonce}`
}

/** Fail-closed process identity used only for Schedule marker admission and recovery. */
export async function readProcessStartIdentity(pid: number): Promise<string> {
  if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error('process identity unavailable')
  if (process.platform === 'win32' && process.arch === 'arm64') {
    return readWindowsNativeProcessStartIdentity(pid)
  }
  const [startOutput, commandLine] = await Promise.all([
    process.platform === 'win32'
      ? execText('powershell.exe', [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          `(Get-Process -Id ${pid} -ErrorAction Stop).StartTime.ToUniversalTime().Ticks`,
        ])
      : execText('ps', ['-ww', '-o', 'lstart=', '-p', String(pid)]),
    readProcessCommandLine(pid),
  ])
  const startIdentity = startOutput.trim()
  if (!startIdentity) throw new Error('process identity unavailable')
  const nonce = parseScheduleScriptLauncherNonce(commandLine)
  return `${startIdentity}|nonce=${nonce}`
}

function appendTail(current: Buffer, chunk: Buffer): Buffer {
  const combined = Buffer.concat([current, chunk])
  if (combined.length <= DELIVERY_TAIL_BYTES) return combined
  let start = combined.length - DELIVERY_TAIL_BYTES
  while (start < combined.length && (combined[start] & 0xc0) === 0x80) start += 1
  return combined.subarray(start)
}

function evaluateDelivery(
  deliverResult: boolean,
  deliverCondition: ScheduleScriptDeliverCondition | undefined,
  outcomeStatus: 'succeeded' | 'failed' | 'interrupted',
  stdoutHasNonWhitespace: boolean,
): { shouldDeliver: boolean; skipReason?: ScheduleScriptDeliverySkipReason } {
  if (!deliverResult) return { shouldDeliver: false }
  const condition = deliverCondition ?? 'always'
  if (condition === 'always') return { shouldDeliver: true }
  if (outcomeStatus !== 'succeeded') return { shouldDeliver: true }
  if (condition === 'on_error') return { shouldDeliver: false, skipReason: 'succeeded_on_error' }
  return stdoutHasNonWhitespace ? { shouldDeliver: true } : { shouldDeliver: false, skipReason: 'empty_output' }
}

function classifyOutcome(outcome: ScheduleProcessOutcome): {
  status: 'succeeded' | 'failed' | 'interrupted'
  failureKind?: 'spawn_error' | 'nonzero_exit' | 'signal' | 'timeout' | 'output_limit' | 'aborted' | 'resource_limit' | 'outcome_unknown'
} {
  if (outcome.kind === 'outcome_unknown') return { status: 'failed', failureKind: 'outcome_unknown' }
  if (outcome.kind === 'aborted') return { status: 'interrupted', failureKind: 'aborted' }
  if (outcome.kind === 'spawn_error') return { status: 'failed', failureKind: 'spawn_error' }
  if (outcome.kind === 'timed_out') return { status: 'failed', failureKind: 'timeout' }
  if (outcome.kind === 'output_limit') return { status: 'failed', failureKind: 'output_limit' }
  if (outcome.kind === 'resource_limit') return { status: 'failed', failureKind: 'resource_limit' }
  if (outcome.signal) return { status: 'failed', failureKind: 'signal' }
  if (outcome.exitCode !== 0) return { status: 'failed', failureKind: 'nonzero_exit' }
  return { status: 'succeeded' }
}

function markerName(triggerId: string): string {
  return `${encodeURIComponent(triggerId)}.json`
}

function isMarker(value: unknown): value is ScriptMarker {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const marker = value as Partial<ScriptMarker>
  if (typeof marker.schedule_id !== 'string' || typeof marker.trigger_id !== 'string'
    || typeof marker.source_sha256 !== 'string' || typeof marker.created_at !== 'string') return false
  if (marker.schema_version === 2) return /^[0-9a-f]{64}$/.test(marker.source_sha256)
    && isAgentScheduleScriptDomain(marker.domain)
  return marker.schema_version === 1 && typeof marker.pid === 'number' && typeof marker.process_start_identity === 'string'
}

export class ScheduleScriptRunner {
  private readonly active = new Map<string, { abort: AbortController; completion: Promise<void> }>()
  private readonly unresolvedManagedSchedules = new Set<string>()
  private readonly pendingManagedSettlements = new Map<string, PendingManagedSettlement>()
  private readonly admissions = new Map<string, Promise<void>>()
  private closing = false

  constructor(private readonly deps: ScheduleScriptRunnerDeps) {}

  admit(run: ScheduleScriptRun, authorizeManagedInput?: () => Promise<void>): Promise<void> {
    const previous = this.admissions.get(run.triggerId)
    if (previous) return previous
    const admission = this.admitOnce(run, authorizeManagedInput)
    this.admissions.set(run.triggerId, admission)
    return admission
  }

  private async admitOnce(run: ScheduleScriptRun, authorizeManagedInput?: () => Promise<void>): Promise<void> {
    if (this.closing) throw new Error('Schedule script runner is closing')
    if (this.pendingManagedSettlements.has(run.scheduleId)) {
      await this.recheckManagedSettlement(run.scheduleId)
      if (this.closing) throw new Error('Schedule script runner is closing')
    }
    const trace = this.deps.traceStore.startTrace({
      module_id: this.deps.moduleId,
      trigger: {
        type: 'schedule',
        source: run.scheduleId,
        summary: `${run.scheduleName}; trigger=${run.triggerId}; sha256=${run.sourceSha256}`,
      },
    })
    const startedAt = new Date().toISOString()
    const executionSpan = this.deps.traceStore.startSpan(trace.trace_id, {
      type: 'schedule_script_execution',
      details: {
        schedule_id: run.scheduleId,
        trigger_id: run.triggerId,
        source_sha256: run.sourceSha256,
        started_at: startedAt,
        stdout_bytes: 0,
        stderr_bytes: 0,
      },
    })

    const unresolved = this.unresolvedManagedSchedules.has(run.scheduleId)
    if (this.active.has(run.scheduleId) || unresolved) {
      const endedAt = new Date().toISOString()
      this.deps.traceStore.endSpan(trace.trace_id, executionSpan.span_id, 'completed', {
        outcome: 'skipped',
        ended_at: endedAt,
      })
      this.deps.traceStore.endTrace(trace.trace_id, 'completed', {
        summary: unresolved ? 'Schedule script skipped: original work domain cleanup unconfirmed' : 'Schedule script skipped: already running',
      })
      return
    }

    let managed: ManagedScript | undefined
    let selectionError: string | undefined
    try {
      managed = this.deps.managedScript?.()
    } catch {
      selectionError = 'Schedule script execution protection is unavailable'
    }
    const bash = managed || selectionError ? null : resolveBashPath()
    if (!managed && !bash) {
      this.deps.traceStore.endSpan(trace.trace_id, executionSpan.span_id, 'failed', {
        outcome: 'failed',
        ended_at: new Date().toISOString(),
        failure_kind: 'spawn_error',
      })
      this.deps.traceStore.endTrace(trace.trace_id, 'failed', { summary: 'Schedule script failed to start' })
      throw new Error(selectionError ?? BASH_NOT_FOUND_MESSAGE)
    }

    const abort = new AbortController()
    let outputTail: Buffer<ArrayBufferLike> = Buffer.alloc(0)
    const stdoutDecoder = new TextDecoder('utf-8')
    let stdoutHasNonWhitespace = false
    let sawStdoutChunk = false
    let markerPath: string | undefined
    let managedMarker: ManagedScheduleScriptActiveMarker | undefined
    let admissionSettled = false
    let admissionAccepted = false
    let resolveAdmission!: () => void
    let rejectAdmission!: (error: Error) => void
    const admission = new Promise<void>((resolve, reject) => {
      resolveAdmission = resolve
      rejectAdmission = reject
    })
    const settleAdmission = (error?: Error): void => {
      if (admissionSettled) return
      admissionSettled = true
      if (error) rejectAdmission(error)
      else resolveAdmission()
    }

    let resourceCleanupUnknown = false
    const nonce = randomUUID()
    const sourceAdmitted = () => {
      admissionAccepted = true
      settleAdmission()
    }
    const processRun: Promise<ScheduleProcessOutcome> = managed
      ? this.runManaged(managed, run, abort.signal, async (domain) => {
        managedMarker = {
          schema_version: 2,
          schedule_id: run.scheduleId,
          trigger_id: run.triggerId,
          source_sha256: run.sourceSha256,
          domain,
          created_at: new Date().toISOString(),
        }
        markerPath = await this.writeMarker(managedMarker)
        resourceCleanupUnknown = true
        try {
          await authorizeManagedInput?.()
        } catch (error) {
          settleAdmission(error instanceof Error ? error : new Error('Schedule script authorization unavailable'))
          throw error
        }
        if (abort.signal.aborted) throw new Error('Schedule script admission cancelled')
        sourceAdmitted()
      }, outcome => {
        outputTail = Buffer.from(outcome.output_tail, 'utf8')
        stdoutHasNonWhitespace = outcome.stdout_has_non_whitespace
        resourceCleanupUnknown = outcome.cleanup !== 'complete'
      }) : (this.deps.runProcess ?? runHostProcess)({
      argv: [
        process.execPath,
        '-e',
        SCHEDULE_SCRIPT_LAUNCHER_SOURCE,
        '--',
        `${SCHEDULE_LAUNCHER_ARG}=${nonce}`,
        bash!,
      ],
      cwd: this.deps.cwd,
      env: buildScrubbedChildEnv(),
      stdin: run.source,
      abortSignal: abort.signal,
      limits: {
        timeoutMs: run.timeoutSeconds * 1000,
        stdoutBytes: OUTPUT_LIMIT_BYTES,
        stderrBytes: OUTPUT_LIMIT_BYTES,
      },
      onStdoutChunk: (chunk) => {
        sawStdoutChunk = true
        outputTail = appendTail(outputTail, chunk)
        if (!stdoutHasNonWhitespace && /\S/.test(stdoutDecoder.decode(chunk, { stream: true }))) {
          stdoutHasNonWhitespace = true
        }
      },
      onStderrChunk: (chunk) => { outputTail = appendTail(outputTail, chunk) },
      beforeStdin: async (child: ChildProcess) => {
        try {
          if (child.pid === undefined) throw new Error('Schedule script child has no pid')
          const identity = await (this.deps.readProcessIdentity ?? readProcessStartIdentity)(child.pid)
          markerPath = await this.writeMarker({
            schema_version: 1,
            schedule_id: run.scheduleId,
            trigger_id: run.triggerId,
            source_sha256: run.sourceSha256,
            pid: child.pid,
            process_start_identity: identity,
            ...(toolScopeForChild(child) ? { resource_scope: toolScopeForChild(child) } : {}),
            created_at: new Date().toISOString(),
          })
          sourceAdmitted()
        } catch {
          settleAdmission(new Error('Schedule script admission failed'))
          throw new Error('Schedule script admission failed')
        }
      },
    })

    const completion = processRun.then(async (outcome) => {
      resourceCleanupUnknown ||= outcome.resources?.cleanup === 'unknown'
      if (!admissionSettled) settleAdmission(new Error('Schedule script admission failed'))
      if (!stdoutHasNonWhitespace) {
        if (sawStdoutChunk) {
          if (/\S/.test(stdoutDecoder.decode())) stdoutHasNonWhitespace = true
        } else if (outcome.stdoutBytes > 0 && /\S/.test(outcome.stdout)) {
          stdoutHasNonWhitespace = true
        }
      }
      const endedAt = new Date().toISOString()
      const classified = classifyOutcome(outcome)
      const deliveryDecision = evaluateDelivery(
        run.deliverResult,
        run.deliverCondition,
        classified.status,
        stdoutHasNonWhitespace,
      )
      const willDeliver = admissionAccepted && deliveryDecision.shouldDeliver
      this.deps.traceStore.endSpan(trace.trace_id, executionSpan.span_id, classified.status === 'succeeded' ? 'completed' : 'failed', {
        outcome: classified.status,
        ended_at: endedAt,
        ...(outcome.exitCode === null ? {} : { exit_code: outcome.exitCode }),
        ...(outcome.signal ? { signal: outcome.signal } : {}),
        ...(classified.failureKind ? { failure_kind: classified.failureKind } : {}),
        ...(outcome.resources ? { resource_result: outcome.resources } : {}),
        stdout_bytes: outcome.stdoutBytes,
        stderr_bytes: outcome.stderrBytes,
        ...(admissionAccepted && deliveryDecision.skipReason ? { delivery_skipped: deliveryDecision.skipReason } : {}),
        ...(willDeliver ? { output_tail: outputTail.toString('utf8') } : {}),
      })

      const deliverySpan = willDeliver
        ? this.deps.traceStore.startSpan(trace.trace_id, {
            type: 'schedule_result_delivery',
            details: {
              schedule_id: run.scheduleId,
              trigger_id: run.triggerId,
              target_session: run.targetSession,
            },
          })
        : undefined
      const traceStatus = classified.status === 'succeeded' ? 'completed' : 'failed'
      const traceSummary = `Schedule script ${classified.status}`
      this.deps.traceStore.endTrace(trace.trace_id, traceStatus, { summary: traceSummary })

      if (deliverySpan) {
        try {
          await this.deps.deliver({
            ...run,
            startedAt,
            endedAt,
            outcome: classified.status,
            ...(outcome.exitCode === null ? {} : { exitCode: outcome.exitCode }),
            ...(outcome.signal ? { signal: outcome.signal } : {}),
            stdoutBytes: outcome.stdoutBytes,
            stderrBytes: outcome.stderrBytes,
            outputTail: outputTail.toString('utf8'),
          })
          this.deps.traceStore.endSpan(trace.trace_id, deliverySpan.span_id, 'completed', { outcome: 'delivered' })
        } catch {
          this.deps.traceStore.endSpan(trace.trace_id, deliverySpan.span_id, 'failed', {
            outcome: 'failed',
            error: 'Schedule result delivery failed',
          })
        }
        this.deps.traceStore.appendTraceOutcome(trace.trace_id, { summary: traceSummary })
      }
    }).finally(async () => {
      if (!resourceCleanupUnknown) this.active.delete(run.scheduleId)
      else if (managed) {
        this.unresolvedManagedSchedules.add(run.scheduleId)
        if (managedMarker && markerPath && !this.closing) {
          this.deferManagedSettlement(managedMarker, markerPath)
        }
      }
      if (markerPath && !resourceCleanupUnknown) {
        await fs.unlink(markerPath).catch(() => {
          console.warn(`[ScheduleScriptRunner] failed to remove active marker for trigger ${run.triggerId}`)
        })
      }
    })
    this.active.set(run.scheduleId, { abort, completion })
    void completion.catch((error) => {
      if (!admissionSettled) settleAdmission(new Error('Schedule script admission failed'))
      console.error(`[ScheduleScriptRunner] execution settlement failed for trigger ${run.triggerId}:`, error)
    })
    return admission
  }

  private deferManagedSettlement(marker: ManagedScheduleScriptActiveMarker, markerPath: string): void {
    const id = marker.schedule_id
    const timer = setTimeout(() => { void this.recheckManagedSettlement(id) }, MANAGED_SETTLEMENT_DELAY_MS)
    timer.unref()
    this.pendingManagedSettlements.set(id, { marker, markerPath, timer })
  }

  private async recheckManagedSettlement(id: string): Promise<void> {
    const pending = this.pendingManagedSettlements.get(id)
    if (!pending || this.closing) return
    if (pending.checking) return pending.checking

    const original = JSON.stringify(pending.marker) + '\n'
    const sameMarker = async () => {
      const contents = await fs.readFile(pending.markerPath, 'utf8')
      return !this.closing && this.pendingManagedSettlements.get(id) === pending && contents === original
    }
    pending.checking = (async () => {
      if (!await sameMarker() || this.closing) return
      const result = await this.deps.managedScript?.()?.({ operation: 'reconcile', domain: pending.marker.domain }, 55000)
      if (!result || !('stopped' in result) || result.stopped !== true || !await sameMarker() || this.closing) return
      await fs.unlink(pending.markerPath)
      clearTimeout(pending.timer)
      this.pendingManagedSettlements.delete(id)
      this.unresolvedManagedSchedules.delete(id)
      this.active.delete(id)
    })().catch(() => { /* Preserve the marker and the overlap guard until a later verified observation. */ })
      .finally(() => { pending.checking = undefined })
    return pending.checking
  }

  private async runManaged(managed: ManagedScript, run: ScheduleScriptRun, signal: AbortSignal,
    onPrepared: (domain: AgentScheduleScriptDomain) => Promise<void>, onOutcome: (outcome: AgentScheduleScriptOutcome) => void): Promise<ScheduleProcessOutcome> {
    const preparation_id = randomUUID()
    let cancelled = false
    const cancel = () => {
      if (cancelled) return
      cancelled = true
      void managed({ operation: 'cancel', preparation_id }, 5000).catch(() => {})
    }
    let submitted = false, finished = false
    signal.addEventListener('abort', cancel, { once: true })
    try {
      if (signal.aborted) throw new Error('Schedule script admission cancelled')
      const prepared = await managed({ operation: 'prepare', preparation_id, source_sha256: run.sourceSha256,
        stdin_bytes: Buffer.byteLength(run.source, 'utf8'), timeout_seconds: run.timeoutSeconds }, 95000)
      if (!('prepared' in prepared) || prepared.prepared !== true || !isAgentScheduleScriptDomain(prepared.domain)) {
        throw new Error('Original schedule script domain is unavailable')
      }
      if (signal.aborted) throw new Error('Schedule script admission cancelled')
      await onPrepared(prepared.domain)
      if (signal.aborted) throw new Error('Schedule script admission cancelled')
      submitted = true
      const result = await managed({ operation: 'run', handle_id: prepared.handle_id, source: run.source }, run.timeoutSeconds * 1000 + 55000)
      if (!('outcome' in result) || !isAgentScheduleScriptOutcome(result.outcome)) throw new Error('Managed schedule script result is unavailable')
      const outcome = result.outcome
      onOutcome(outcome)
      finished = true
      return { kind: outcome.kind, exitCode: outcome.exit_code, signal: null, stdout: '', stderr: '',
        stdoutBytes: outcome.stdout_bytes, stderrBytes: outcome.stderr_bytes }
    } catch {
      return { kind: signal.aborted ? 'aborted' : submitted ? 'outcome_unknown' : 'spawn_error', exitCode: null, signal: null, stdout: '', stderr: '',
        stdoutBytes: 0, stderrBytes: 0 }
    } finally {
      signal.removeEventListener('abort', cancel)
      if (!finished) cancel()
    }
  }

  async recover(): Promise<void> {
    await fs.mkdir(this.deps.markerDir, { recursive: true, mode: 0o700 })
    const files = (await fs.readdir(this.deps.markerDir)).filter((file) => file.endsWith('.json'))
    for (const file of files) {
      const markerPath = path.join(this.deps.markerDir, file)
      let marker: ScriptMarker
      try {
        const parsed: unknown = JSON.parse(await fs.readFile(markerPath, 'utf8'))
        if (!isMarker(parsed)) throw new Error('invalid marker')
        marker = parsed
      } catch {
        console.warn('[ScheduleScriptRunner] ignored invalid active marker')
        continue
      }

      const trace = this.deps.traceStore.getTraces(1000, 0).traces.find((candidate) =>
        candidate.spans.some((span) => span.type === 'schedule_script_execution'
          && (span.details as { trigger_id?: string }).trigger_id === marker.trigger_id),
      )
      const executionSpan = trace?.spans.find((span) => span.type === 'schedule_script_execution')
      const deliverySpan = trace?.spans.find((span) => span.type === 'schedule_result_delivery' && span.status === 'running')

      if (marker.schema_version === 2) {
        let stopped = false
        try {
          const status = await this.deps.managedScript?.()?.({ operation: 'reconcile', domain: marker.domain }, 55000)
          stopped = !!status && 'stopped' in status && status.stopped === true
        } catch { /* Retain the original marker and stop accepting this schedule. */ }
        if (!stopped) {
          this.unresolvedManagedSchedules.add(marker.schedule_id)
          continue
        }
      } else if (!executionSpan || executionSpan.status === 'running') {
        if (marker.resource_scope !== undefined) {
          const result = await finishResourceScope(marker.resource_scope, null, null)
          if (result.cleanup !== 'complete') {
            console.warn(`[ScheduleScriptRunner] resource cleanup unknown for trigger ${marker.trigger_id}; marker retained`)
            continue
          }
        } else try {
          const actual = await (this.deps.readProcessIdentity ?? readProcessStartIdentity)(marker.pid)
          if (actual === marker.process_start_identity) {
            await (this.deps.terminateProcess ?? terminateHostProcessTreeAndWait)(marker.pid)
          } else {
            console.warn(`[ScheduleScriptRunner] process identity mismatch for trigger ${marker.trigger_id}; pid not signalled`)
          }
        } catch {
          // Missing process or unavailable identity is never a reason to signal an unverified PID.
          console.warn(`[ScheduleScriptRunner] process identity unavailable for trigger ${marker.trigger_id}; pid not signalled`)
        }
      }

      if (trace && executionSpan?.status === 'running') {
        this.deps.traceStore.endSpan(trace.trace_id, executionSpan.span_id, 'failed', {
          outcome: 'interrupted',
          ended_at: new Date().toISOString(),
          failure_kind: 'recovery',
        })
      }
      if (trace && deliverySpan) {
        this.deps.traceStore.endSpan(trace.trace_id, deliverySpan.span_id, 'failed', {
          outcome: 'interrupted',
          error: 'Schedule result delivery interrupted by Agent restart',
        })
      }
      if (trace) {
        this.deps.traceStore.appendTraceOutcome(trace.trace_id, {
          summary: executionSpan?.status === 'completed' ? (trace.outcome?.summary ?? 'Schedule script completed') : 'Schedule script interrupted',
        })
      } else {
        const recovered = this.deps.traceStore.startTrace({
          module_id: this.deps.moduleId,
          trigger: {
            type: 'schedule',
            source: marker.schedule_id,
            summary: `${marker.schedule_id}; trigger=${marker.trigger_id}; sha256=${marker.source_sha256}`,
          },
        })
        const span = this.deps.traceStore.startSpan(recovered.trace_id, {
          type: 'schedule_script_execution',
          details: {
            schedule_id: marker.schedule_id,
            trigger_id: marker.trigger_id,
            source_sha256: marker.source_sha256,
            outcome: 'interrupted',
            started_at: marker.created_at,
            ended_at: new Date().toISOString(),
            failure_kind: 'recovery',
            stdout_bytes: 0,
            stderr_bytes: 0,
          },
        })
        this.deps.traceStore.endSpan(recovered.trace_id, span.span_id, 'failed')
        this.deps.traceStore.endTrace(recovered.trace_id, 'failed', { summary: 'Schedule script interrupted' })
      }
      await fs.unlink(markerPath)
    }
  }

  async stop(): Promise<void> {
    this.closing = true
    for (const pending of this.pendingManagedSettlements.values()) clearTimeout(pending.timer)
    this.pendingManagedSettlements.clear()
    const active = [...this.active.values()]
    for (const item of active) item.abort.abort()
    await Promise.allSettled(active.map((item) => item.completion))
  }

  private async writeMarker(marker: ScriptMarker): Promise<string> {
    await fs.mkdir(this.deps.markerDir, { recursive: true, mode: 0o700 })
    const target = path.join(this.deps.markerDir, markerName(marker.trigger_id))
    const temporary = `${target}.${process.pid}.${randomUUID()}.tmp`
    const body = `${JSON.stringify(marker)}\n`
    try {
      if (marker.schema_version === 2) {
        const file = await fs.open(temporary, 'wx', 0o600)
        try { await file.writeFile(body); await file.sync() } finally { await file.close() }
        await fs.link(temporary, target)
        await fs.unlink(temporary)
        if (process.platform !== 'win32') {
          const directory = await fs.open(this.deps.markerDir, 'r')
          try { await directory.sync() } finally { await directory.close() }
        }
      } else {
        await fs.writeFile(temporary, body, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
        await fs.rename(temporary, target)
        await fs.chmod(target, 0o600)
      }
    } catch (error) {
      await fs.unlink(temporary).catch(() => {})
      throw error
    }
    return target
  }
}
