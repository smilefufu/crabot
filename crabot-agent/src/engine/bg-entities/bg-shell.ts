import { finishToolResources, toolScopeForChild, stopResourceScope, resourceFailure, type ToolResourceResult } from '../tool-resource-scope.js'
/**
 * spawnPersistentShell — detached child_process spawn with disk log + BgEntityRegistry.
 *
 * Spec: crabot-docs/superpowers/specs/2026-05-01-long-running-agent-design.md §6.1
 * Plan: crabot-docs/superpowers/plans/2026-05-01-long-running-agent-plan-2.md  Task 4
 */

import { execFile, type SpawnOptions, type ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import { promisify } from 'node:util'
import { pipeline } from 'node:stream/promises'
import { getBgEntitiesLogsDir } from '../../core/data-paths.js'
import { buildChildEnv } from '../../core/runtime-env.js'
import { resolveBashPath, BASH_NOT_FOUND_MESSAGE } from '../../utils/resolve-bash-path.js'
import type { BgEntityOwner, BgShellRegistryRecord } from './types.js'
import { runManagedShellWithGrace } from './managed-bash.js'
import type { BgEntityRegistry } from './registry.js'
import { emitInstantSpan, type BgEntityTraceContext } from './trace.js'
import { launchHostProcess, terminateHostProcessTree } from '../host-process.js'
import { sleep } from '../retry-utils.js'
import {
  buildWindowsMsysMetadataSnippet,
  msysPgidFileForLog,
  readMsysPgidFileQuiet,
  terminateWindowsMsysShellTree,
  type BgShellKillTarget,
} from './msys-process-tree.js'
import {
  BG_SHELL_MAX_ACTIVE_PER_OWNER,
  matchesBgShellOwnerScope,
} from './bg-shell-governance.js'

const execFileAsync = promisify(execFile)
const INLINE_TEE_DRAIN_TIMEOUT_SECONDS = 0.5

/**
 * 退出结算/注册的原子写重试：Windows 上 rename 覆盖目标可能返回 EPERM/EBUSY，
 * 单次失败即放弃会丢掉终态与退出通知。预算内指数退避；耗尽后照常抛错。
 */
const SETTLEMENT_RETRY_BUDGET_MS = 30_000
const SETTLEMENT_RETRY_BASE_MS = 25
const SETTLEMENT_RETRY_MAX_DELAY_MS = 2_000

async function registryWriteWithRetry<T>(write: () => Promise<T>): Promise<T> {
  const deadline = Date.now() + SETTLEMENT_RETRY_BUDGET_MS
  let delay = SETTLEMENT_RETRY_BASE_MS
  for (;;) {
    try {
      return await write()
    } catch (error) {
      if (Date.now() + delay > deadline) throw error
      await sleep(delay)
      delay = Math.min(delay * 2, SETTLEMENT_RETRY_MAX_DELAY_MS)
    }
  }
}

/**
 * Spawn `bash -c <command>` with the cross-platform defaults bg-shell needs:
 * detached on POSIX (so the process group survives parent exit; lets us
 * SIGTERM the whole tree by negative pid); attached on Windows (no process
 * groups, and `detached: true` would pop a console window). Caller-supplied
 * `extraOpts` override the defaults via spread order.
 *
 * Throws BASH_NOT_FOUND_MESSAGE when bash cannot be located.
 */
function spawnBash(command: string, extraOpts: SpawnOptions = {}): ChildProcess {
  const bashPath = resolveBashPath()
  if (bashPath === null) {
    throw new Error(BASH_NOT_FOUND_MESSAGE)
  }
  return launchHostProcess({
    argv: [bashPath, '-c', command],
    ...(typeof extraOpts.cwd === 'string' ? { cwd: extraOpts.cwd } : {}),
    ...(extraOpts.stdio ? { stdio: extraOpts.stdio } : {}),
    env: buildChildEnv(extraOpts.env as Record<string, string | undefined> | undefined),
    detached: extraOpts.detached ?? process.platform !== 'win32',
  })
}

/** POSIX 单引号转义：把任意字符串安全包成 bash 单引号字面量。 */
function shSingleQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`
}

/**
 * 给命令包一层 exitcode sentinel：用户命令跑完后把退出码写到 `<exitcodeFile>`，再以同样
 * 退出码退出（保持 child.on('exit') 的码不变）。
 *
 * 目的：detached 进程的退出码只有父进程能 reap；agent 重启后新进程不是父进程、拿不到码。
 * 把码落盘后，任何进程（含重启后的新 agent）都能读 sentinel 得到真实成败，而非只能判活/死。
 * sentinel 不存在 = 进程还在跑或被强杀（未走到写盘那步）。
 */
export function wrapCommandWithExitSentinel(
  command: string,
  exitcodeFile: string,
  msysPgidFile?: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const msysPrefix = platform === 'win32' && msysPgidFile
    ? buildWindowsMsysMetadataSnippet(msysPgidFile, shSingleQuote)
    : ''
  return (
    msysPrefix +
    `(\n${command}\n)\n` +
    `__crabot_ec=$?\n` +
    `printf '%s' "$__crabot_ec" > ${shSingleQuote(exitcodeFile)} 2>/dev/null\n` +
    `exit $__crabot_ec`
  )
}

/** 由 shell entity 的 log_file 路径推导其 exitcode sentinel 路径（`.log` → `.exitcode`）。 */
export function exitcodeFileForLog(logFile: string): string {
  return logFile.replace(/\.log$/, '.exitcode')
}

export function stdoutFileForLog(logFile: string): string {
  return logFile.replace(/\.log$/, '.stdout')
}

export function stderrFileForLog(logFile: string): string {
  return logFile.replace(/\.log$/, '.stderr')
}

export function stdoutFifoForLog(logFile: string): string {
  return logFile.replace(/\.log$/, '.stdout.fifo')
}

export function stderrFifoForLog(logFile: string): string {
  return logFile.replace(/\.log$/, '.stderr.fifo')
}

export function wrapCommandWithInlineStreamCapture(
  command: string,
  exitcodeFile: string,
  stdoutFile: string,
  stderrFile: string,
  stdoutFifo: string,
  stderrFifo: string,
  platform: NodeJS.Platform = process.platform,
  msysPgidFile?: string,
): string {
  const tailPidFlag = platform === 'win32' ? '--pid=$$ ' : ''
  const msysPrefix = platform === 'win32' && msysPgidFile
    ? buildWindowsMsysMetadataSnippet(msysPgidFile, shSingleQuote)
    : ''
  return (
    msysPrefix +
    `rm -f ${shSingleQuote(stdoutFifo)} ${shSingleQuote(stderrFifo)}\n` +
    `: > ${shSingleQuote(stdoutFile)}\n` +
    `: > ${shSingleQuote(stderrFile)}\n` +
    `tail -n +1 -f ${tailPidFlag}${shSingleQuote(stdoutFile)} &\n` +
    `__crabot_stdout_tail=$!\n` +
    `tail -n +1 -f ${tailPidFlag}${shSingleQuote(stderrFile)} >&2 &\n` +
    `__crabot_stderr_tail=$!\n` +
    `__crabot_drain_tails() {\n` +
    `  local __timer\n` +
    `  ( sleep ${INLINE_TEE_DRAIN_TIMEOUT_SECONDS}; kill "$__crabot_stdout_tail" "$__crabot_stderr_tail" 2>/dev/null; sleep 0.2; kill -9 "$__crabot_stdout_tail" "$__crabot_stderr_tail" 2>/dev/null ) &\n` +
    `  __timer=$!\n` +
    `  wait "$__crabot_stdout_tail" 2>/dev/null\n` +
    `  wait "$__crabot_stderr_tail" 2>/dev/null\n` +
    `  kill "$__timer" 2>/dev/null\n` +
    `  wait "$__timer" 2>/dev/null\n` +
    `  return 0\n` +
    `}\n` +
    `cleanup() {\n` +
    `  kill "$__crabot_stdout_tail" "$__crabot_stderr_tail" 2>/dev/null\n` +
    `  kill -9 "$__crabot_stdout_tail" "$__crabot_stderr_tail" 2>/dev/null\n` +
    `  rm -f ${shSingleQuote(stdoutFifo)} ${shSingleQuote(stderrFifo)}\n` +
    `}\n` +
    `trap cleanup EXIT\n` +
    // Isolate user shell options, traps and jobs from the capture/exit-code wrapper.
    `(\n${command}\n` +
    `) > ${shSingleQuote(stdoutFile)} 2> ${shSingleQuote(stderrFile)}\n` +
    `__crabot_ec=$?\n` +
    `__crabot_drain_tails\n` +
    `trap - EXIT\n` +
    `rm -f ${shSingleQuote(stdoutFifo)} ${shSingleQuote(stderrFifo)}\n` +
    `printf '%s' "$__crabot_ec" > ${shSingleQuote(exitcodeFile)} 2>/dev/null\n` +
    `exit $__crabot_ec`
  )
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export interface SpawnPersistentShellOpts {
  readonly command: string
  readonly owner: BgEntityOwner
  readonly spawned_by_task_id: string
  readonly registry: BgEntityRegistry
  readonly traceContext?: BgEntityTraceContext
  /** 子进程工作目录。subprocess 启动后锁死；调用方需 snapshot 当前 cwd 传入。 */
  readonly cwd: string
  /**
   * Async exit hook — 进程 exit 后、registry update 完成后调用。
   * 用于推送 push notification（worker 把它接到 enqueueBgNotification）。
   * 抛错只 log 不影响其他逻辑。
   */
  readonly onExit?: (info: {
    entity_id: string
    command: string
    status: 'completed' | 'failed' | 'killed'
    exit_code: number
    runtime_ms: number
    spawned_at: string
    terminated_reason?: string
  }) => void
}

/**
 * Spawn `command` in a detached bash process, pipe stdout+stderr to a disk
 * log file, register the entity in `registry`, and return immediately.
 *
 * Returns entity_id (format: `shell_<12 hex chars>`).
 */
export async function spawnPersistentShell(opts: SpawnPersistentShellOpts): Promise<string> {
  return opts.registry.runExecutionAdmission(() => startPersistentShell(opts))
}

async function startPersistentShell(opts: SpawnPersistentShellOpts): Promise<string> {
  const spawnedAtMs = Date.now()
  const entity_id = `shell_${randomBytes(6).toString('hex')}`
  const logsDir = getBgEntitiesLogsDir()

  await fs.promises.mkdir(logsDir, { recursive: true })

  const logFile = path.join(logsDir, `${entity_id}.log`)
  const exitcodeFile = exitcodeFileForLog(logFile)
  const msysPgidFile = msysPgidFileForLog(logFile)
  // Git Bash cannot write an inherited append-only Windows handle. The random
  // per-shell log is new; exclusive creation also preserves any existing file.
  const logFd = await fs.promises.open(logFile, process.platform === 'win32' ? 'wx' : 'a')

  // `registeredPromise` resolves after registry.register() succeeds, ensuring
  // that exit/error handlers don't call registry.update() before the record exists.
  // Create it BEFORE spawn so error handler (attached synchronously below) can
  // reference it without TDZ issues.
  let resolveRegistered!: () => void
  const registeredPromise = new Promise<void>((resolve) => {
    resolveRegistered = resolve
  })

  let child: ChildProcess
  try {
    child = spawnBash(wrapCommandWithExitSentinel(opts.command, exitcodeFile, msysPgidFile), {
      stdio: ['ignore', logFd.fd, logFd.fd],
      cwd: opts.cwd,
    })
  } catch (error) {
    await logFd.close()
    await unlinkQuiet(msysPgidFile)
    throw error
  }

  // CRITICAL: 'error' listener MUST attach BEFORE any await. Node emits spawn
  // failures (ENOENT etc.) asynchronously on next tick. If any await runs
  // between spawn() and on('error'), the error fires unhandled → uncaughtException
  // → main.ts handler kills the whole agent. Past incidents: see fatal.log
  // history of `Error: spawn bash ENOENT` with `onErrorNT` in stack.
  child.on('error', (err) => {
    console.error('[bg-shell] child process error:', err)
    void registeredPromise
      .then(() =>
        registryWriteWithRetry(() => opts.registry.update(entity_id, {
          status: 'failed',
          exit_code: -1,
          ended_at: new Date().toISOString(),
        } as Partial<BgShellRegistryRecord>)),
      )
      .catch(() => {
        // swallow — nothing we can do
      })
  })

  // Close our copy of the fd — child holds its own reference via stdio inheritance.
  if (!child.pid) {
    await logFd.close()
    throw new Error('[bg-shell] Failed to spawn child process: no pid returned')
  }

  // Attach exit listener — exit only fires for processes that successfully
  // spawned, so the timing isn't as tight as error.
  child.on('exit', (code) => {
    const exitCode = code ?? -1
    const exitedAt = Date.now()
    const runtimeMs = exitedAt - spawnedAtMs
    void registeredPromise
      .then(async () => {
        const resources = await finishToolResources(child)
        const failure = resourceFailure(resources)
        if (failure) await fs.promises.appendFile(logFile, `\n${failure}\n`)
        const observedStatus: 'completed' | 'failed' = exitCode === 0 && !failure ? 'completed' : 'failed'
        const updated = await registryWriteWithRetry(() => opts.registry.update(entity_id, {
          status: observedStatus,
          ...(resources ? { resource_result: resources } : {}),
          exit_code: exitCode,
          ended_at: new Date(exitedAt).toISOString(),
        } as Partial<BgShellRegistryRecord>))
        const finalStatus: 'completed' | 'failed' | 'killed' =
          updated?.type === 'shell' && updated.status === 'killed' ? 'killed' : observedStatus
        const finalExitCode = updated?.type === 'shell' ? updated.exit_code ?? exitCode : exitCode
        const terminatedReason = updated?.type === 'shell' ? updated.terminated_reason : undefined
        if (opts.traceContext) {
          emitInstantSpan(opts.traceContext, 'bg_entity_exit', {
            entity_id,
            type: 'shell',
            status: finalStatus,
            exit_code: finalExitCode,
            runtime_ms: runtimeMs,
          }, finalStatus === 'completed' ? 'completed' : 'failed')
        }
        // terminal status 与 pending receipt 已由 registry.update 原子落盘后，才触发投递。
        if (opts.onExit) {
          try {
            opts.onExit({
              entity_id,
              command: opts.command,
              status: finalStatus,
              exit_code: finalExitCode,
              runtime_ms: runtimeMs,
              spawned_at: now,
              ...(terminatedReason ? { terminated_reason: terminatedReason } : {}),
            })
          } catch (err) {
            console.error(`[bg-shell] onExit callback failed for ${entity_id}:`, err)
          }
        }
        await unlinkQuiet(msysPgidFile)
      })
      .catch((err: unknown) => {
        console.error(`[bg-shell] exit registry update failed for ${entity_id}:`, err)
      })
  })

  // Unref so the host process event loop can exit without waiting for the child.
  child.unref()

  await logFd.close()
  const processStartedAt = await readProcStartTime(child.pid)
  const msysMeta = process.platform === 'win32' ? await readMsysPgidFileQuiet(msysPgidFile) : null
  const now = new Date(spawnedAtMs).toISOString()

  const record: BgShellRegistryRecord = {
    entity_id,
    type: 'shell',
    ...(toolScopeForChild(child) ? { resource_scope: toolScopeForChild(child) } : {}),
    status: 'running',
    command: opts.command,
    log_file: logFile,
    pid: child.pid,
    // Linux/macOS: detached=true → pgid === pid. Windows: no process groups,
    // pgid is the pid itself (taskkill /T uses the pid as the tree root).
    pgid: child.pid,
    ...(msysMeta ? { msys_pgid: msysMeta.msysPgid, msys_root_winpid: msysMeta.msysRootWinpid } : {}),
    process_started_at: processStartedAt,
    owner: opts.owner,
    spawned_by_task_id: opts.spawned_by_task_id,
    spawned_at: now,
    exit_code: null,
    ended_at: null,
    last_activity_at: now,
  }

  try {
    await registryWriteWithRetry(() => opts.registry.register(record))
    opts.registry.trackShellProcess(record, child)
  } finally {
    // Unblock the exit/error handlers even when registration ultimately fails,
    // so a lost registration cannot leave them awaiting forever.
    resolveRegistered()
  }

  return entity_id
}

// ---------------------------------------------------------------------------
// runShellWithGrace — 统一前台/后台 shell 执行原语
// ---------------------------------------------------------------------------

export interface RunShellWithGraceOpts {
  readonly command: string
  readonly cwd: string
  readonly owner: BgEntityOwner
  readonly spawned_by_task_id: string
  readonly registry: BgEntityRegistry
  readonly traceContext?: BgEntityTraceContext
  /** 前台宽限期（ms）。期内退出 → inline 返回；超期仍在跑 → 转后台（注册 bgRegistry）。 */
  readonly gracePeriodMs: number
  readonly abortSignal?: AbortSignal
  /** 同 owner 活跃后台 shell 熔断上限（默认 10）；10s 内短命令不受阻，第 11 个超宽限期拟转后台时强杀。 */
  readonly maxActivePerOwner?: number
  /** 成功转后台并入账后触发（供注册 3m/30m governance watchdog）。 */
  readonly onShellPromoted?: (record: BgShellRegistryRecord) => void
  /**
   * 转后台后子进程退出时回调（worker 接它做唤醒 + 通知）。
   * 仅 promotion 路径触发；宽限期内退出走 inline 返回、不触发。
   */
  readonly onShellExit?: (info: {
    entity_id: string
    command: string
    status: 'completed' | 'failed' | 'killed'
    exit_code: number
    runtime_ms: number
    spawned_at: string
    terminated_reason?: string
  }) => void
}

export type RunShellWithGraceResult =
  | { kind: 'inline'; exitCode: number; status: 'completed' | 'failed'; stdout: string; stderr: string; resources?: ToolResourceResult }
  | { kind: 'background'; entity_id: string; activeShells: BgShellRegistryRecord[]; limit: number }
  | { kind: 'limit_exceeded'; limit: number; activeShells: BgShellRegistryRecord[] }
  | { kind: 'aborted'; resources?: ToolResourceResult }
  | { kind: 'spawn_error'; message: string }
  | { kind: 'execution_unknown'; message: string; stdout: string; stderr: string }

async function unlinkQuiet(file: string): Promise<void> {
  try {
    await fs.promises.unlink(file)
  } catch {
    /* 文件不存在 / 已删 — 忽略 */
  }
}

async function readFileQuiet(file: string): Promise<string> {
  try {
    return await fs.promises.readFile(file, 'utf8')
  } catch {
    return ''
  }
}

async function retainMissingBackgroundOutput(logFile: string, stdoutFile: string, stderrFile: string): Promise<void> {
  const [log, stdout, stderr] = await Promise.all([logFile, stdoutFile, stderrFile].map(file => fs.promises.stat(file)))
  if (log.size >= stdout.size + stderr.size) return
  // The polling tails may exit before their final read. Their stream order cannot be reconstructed;
  // retain labelled snapshots, including possible overlap, rather than silently discard known output.
  await fs.promises.appendFile(logFile, '\n[capture recovery: complete stream snapshots; may overlap preceding output]\n')
  for (const [label, file] of [['stdout', stdoutFile], ['stderr', stderrFile]]) {
    await fs.promises.appendFile(logFile, `[${label}]\n`)
    await pipeline(fs.createReadStream(file), fs.createWriteStream(logFile, { flags: 'a' }))
    await fs.promises.appendFile(logFile, '\n')
  }
}

/**
 * 统一 shell 执行：命令从 spawn 起就 OS 直写磁盘日志（detached + sentinel），前台宽限
 * `gracePeriodMs`。
 * - 宽限期内退出：读完整 stdout/stderr capture inline 同步返回（kind='inline'），删临时文件，**不入 bgRegistry**。
 * - 超过宽限期仍在跑：注册进 bgRegistry（kind='background'），命令**不中断**；其后退出经
 *   onShellExit push 唤醒挂起的 worker。
 * - 期间 abort：kill + 清文件，返回 kind='aborted'。
 *
 * 「spawn 即直写盘」是 re-adopt 的物理前提（父进程死后子进程仍能继续写文件）；故任何命令
 * 都按可转后台对待。registeredPromise 门控解决「转后台瞬间退出但记录尚未注册」的竞态。
 */
export async function runShellWithGrace(opts: RunShellWithGraceOpts): Promise<RunShellWithGraceResult> {
  try {
    const managed = opts.registry.managedShellRpc()
    return await opts.registry.runExecutionAdmission(() => managed ? runManagedShellWithGrace(opts, managed) : startShellWithGrace(opts))
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== 'WORKSPACE_MAINTENANCE') throw error
    return { kind: 'spawn_error', message: error instanceof Error ? error.message : String(error) }
  }
}

async function startShellWithGrace(opts: RunShellWithGraceOpts): Promise<RunShellWithGraceResult> {
  const entity_id = `shell_${randomBytes(6).toString('hex')}`
  const logsDir = getBgEntitiesLogsDir()
  await fs.promises.mkdir(logsDir, { recursive: true })
  const logFile = path.join(logsDir, `${entity_id}.log`)
  const exitcodeFile = exitcodeFileForLog(logFile)
  const stdoutFile = stdoutFileForLog(logFile)
  const stderrFile = stderrFileForLog(logFile)
  const stdoutFifo = stdoutFifoForLog(logFile)
  const stderrFifo = stderrFifoForLog(logFile)
  const msysPgidFile = msysPgidFileForLog(logFile)

  const spawnedAtMs = Date.now()
  const now = new Date(spawnedAtMs).toISOString()

  let backgrounded = false
  let rejectedAtGrace = false
  let resolveRegistered!: () => void
  const registeredPromise = new Promise<void>((resolve) => {
    resolveRegistered = resolve
  })

  type Outcome =
    | { kind: 'exit'; exitCode: number; resources?: ToolResourceResult }
    | { kind: 'grace' }
    | { kind: 'abort' }
    | { kind: 'spawnerr'; message: string }
  let resolveRace!: (o: Outcome) => void
  const racePromise = new Promise<Outcome>((resolve) => {
    resolveRace = resolve
  })

  const graceTimer = setTimeout(() => {
    backgrounded = true
    resolveRace({ kind: 'grace' })
  }, opts.gracePeriodMs)
  graceTimer.unref?.()

  const onAbort = (): void => resolveRace({ kind: 'abort' })
  if (opts.abortSignal) {
    if (opts.abortSignal.aborted) resolveRace({ kind: 'abort' })
    else opts.abortSignal.addEventListener('abort', onAbort, { once: true })
  }
  const cleanupListeners = (): void => {
    clearTimeout(graceTimer)
    if (opts.abortSignal) opts.abortSignal.removeEventListener('abort', onAbort)
  }

  let logFd: Awaited<ReturnType<typeof fs.promises.open>>
  try {
    logFd = await fs.promises.open(logFile, 'a')
  } catch (err) {
    cleanupListeners()
    return { kind: 'spawn_error', message: err instanceof Error ? err.message : String(err) }
  }

  let child: ChildProcess
  try {
    child = spawnBash(
      wrapCommandWithInlineStreamCapture(
        opts.command,
        exitcodeFile,
        stdoutFile,
        stderrFile,
        stdoutFifo,
        stderrFifo,
        process.platform,
        msysPgidFile,
      ),
      {
        stdio: ['ignore', logFd.fd, logFd.fd],
        cwd: opts.cwd,
      },
    )
  } catch (err) {
    cleanupListeners()
    try {
      await logFd.close()
    } catch {
      /* best effort */
    }
    await unlinkQuiet(logFile)
    await unlinkQuiet(exitcodeFile)
    await unlinkQuiet(stdoutFile)
    await unlinkQuiet(stderrFile)
    await unlinkQuiet(stdoutFifo)
    await unlinkQuiet(stderrFifo)
    await unlinkQuiet(msysPgidFile)
    return { kind: 'spawn_error', message: err instanceof Error ? err.message : String(err) }
  }

  let promotedExitHandled = false
  const handlePromotedExit = async (exitCode: number): Promise<void> => {
    if (promotedExitHandled) return
    promotedExitHandled = true
    const exitedAt = Date.now()
    const runtimeMs = exitedAt - spawnedAtMs
    await registeredPromise
    if (rejectedAtGrace) return
    let outputRetained = false
    try {
      const resources = await finishToolResources(child)
      await retainMissingBackgroundOutput(logFile, stdoutFile, stderrFile)
      outputRetained = true
      const failure = resourceFailure(resources)
      if (failure) await fs.promises.appendFile(logFile, `\n${failure}\n`)
      const observedStatus: 'completed' | 'failed' = exitCode === 0 && !failure ? 'completed' : 'failed'
      const updated = await registryWriteWithRetry(() => opts.registry.update(entity_id, {
        status: observedStatus,
        ...(resources ? { resource_result: resources } : {}),
        exit_code: exitCode,
        ended_at: new Date(exitedAt).toISOString(),
      } as Partial<BgShellRegistryRecord>))
      const finalStatus: 'completed' | 'failed' | 'killed' =
        updated?.type === 'shell' && updated.status === 'killed' ? 'killed' : observedStatus
      const finalExitCode = updated?.type === 'shell' ? updated.exit_code ?? exitCode : exitCode
      const terminatedReason = updated?.type === 'shell' ? updated.terminated_reason : undefined
      if (opts.traceContext) {
        emitInstantSpan(opts.traceContext, 'bg_entity_exit', {
          entity_id,
          type: 'shell',
          status: finalStatus,
          exit_code: finalExitCode,
          runtime_ms: runtimeMs,
        }, finalStatus === 'completed' ? 'completed' : 'failed')
      }
      if (opts.onShellExit) {
        try {
          opts.onShellExit({
            entity_id,
            command: opts.command,
            status: finalStatus,
            exit_code: finalExitCode,
            runtime_ms: runtimeMs,
            spawned_at: now,
            ...(terminatedReason ? { terminated_reason: terminatedReason } : {}),
          })
        } catch (err) {
          console.error(`[bg-shell] onShellExit callback failed for ${entity_id}:`, err)
        }
      }
    } finally {
      if (outputRetained) {
        await unlinkQuiet(stdoutFile)
        await unlinkQuiet(stderrFile)
        await unlinkQuiet(stdoutFifo)
        await unlinkQuiet(stderrFifo)
      }
      await unlinkQuiet(msysPgidFile)
    }
  }

  // 'error' 必须在任何 await 前挂（spawn 失败异步派发，漏挂 → uncaughtException 杀进程）。
  child.on('error', (err) => {
    const message = err instanceof Error ? err.message : String(err)
    if (backgrounded) {
      void handlePromotedExit(-1).catch((error: unknown) => {
        console.error(`[bg-shell] promoted-error registry update failed for ${entity_id}:`, error)
      })
    } else {
      resolveRace({ kind: 'spawnerr', message })
    }
  })

  child.on('exit', (code) => {
    const exitCode = code ?? -1
    if (!backgrounded) {
      void finishToolResources(child).then(resources => resolveRace({ kind: 'exit', exitCode, ...(resources ? { resources } : {}) }))
      return
    }
    // promotion 后退出：等注册完成 → 原子更新 terminal+pending → span + onShellExit
    void handlePromotedExit(exitCode).catch((err: unknown) => {
      console.error(`[bg-shell] promoted-exit registry update failed for ${entity_id}:`, err)
    })
  })

  child.unref()
  await logFd.close()

  const outcome = await racePromise
  cleanupListeners()

  if (outcome.kind === 'abort') {
    const scope = toolScopeForChild(child)
    const resources = scope ? await stopResourceScope(scope) : undefined
    if (!scope && child.pid) {
      killShellTree({ pid: child.pid, pgid: child.pid, log_file: logFile })
    }
    if (resources?.cleanup === 'unknown') return { kind: 'aborted', resources } // Retain logs for the unconfirmed execution.
    await unlinkQuiet(logFile)
    await unlinkQuiet(exitcodeFile)
    await unlinkQuiet(stdoutFile)
    await unlinkQuiet(stderrFile)
    await unlinkQuiet(stdoutFifo)
    await unlinkQuiet(stderrFifo)
    await unlinkQuiet(msysPgidFile)
    return { kind: 'aborted', ...(resources ? { resources } : {}) }
  }

  if (outcome.kind === 'spawnerr') {
    await unlinkQuiet(logFile)
    await unlinkQuiet(exitcodeFile)
    await unlinkQuiet(stdoutFile)
    await unlinkQuiet(stderrFile)
    await unlinkQuiet(stdoutFifo)
    await unlinkQuiet(stderrFifo)
    await unlinkQuiet(msysPgidFile)
    return { kind: 'spawn_error', message: outcome.message }
  }

  if (outcome.kind === 'exit') {
    // 宽限期内退出：读分流 stdout/stderr 内联返回，combined log 仅供后台路径使用。
    const stdout = await readFileQuiet(stdoutFile)
    const stderr = await readFileQuiet(stderrFile)
    await unlinkQuiet(logFile)
    await unlinkQuiet(exitcodeFile)
    await unlinkQuiet(stdoutFile)
    await unlinkQuiet(stderrFile)
    await unlinkQuiet(stdoutFifo)
    await unlinkQuiet(stderrFifo)
    await unlinkQuiet(msysPgidFile)
    const status: 'completed' | 'failed' = outcome.exitCode === 0 && !resourceFailure(outcome.resources) ? 'completed' : 'failed'
    return { kind: 'inline', exitCode: outcome.exitCode, status, stdout, stderr, ...(outcome.resources ? { resources: outcome.resources } : {}) }
  }

  // outcome.kind === 'grace'：转后台 → 检查活跃熔断上限后注册 bgRegistry（命令不中断）。
  if (!child.pid) {
    await unlinkQuiet(logFile)
    await unlinkQuiet(exitcodeFile)
    await unlinkQuiet(stdoutFile)
    await unlinkQuiet(stderrFile)
    await unlinkQuiet(stdoutFifo)
    await unlinkQuiet(stderrFifo)
    await unlinkQuiet(msysPgidFile)
    return { kind: 'spawn_error', message: 'no pid after grace' }
  }
  const processStartedAt = await readProcStartTime(child.pid)
  const msysMeta = process.platform === 'win32' ? await readMsysPgidFileQuiet(msysPgidFile) : null
  const limit = opts.maxActivePerOwner ?? BG_SHELL_MAX_ACTIVE_PER_OWNER
  const record: BgShellRegistryRecord = {
    entity_id,
    type: 'shell',
    ...(toolScopeForChild(child) ? { resource_scope: toolScopeForChild(child) } : {}),
    status: 'running',
    command: opts.command,
    log_file: logFile,
    pid: child.pid,
    pgid: child.pid,
    ...(msysMeta ? { msys_pgid: msysMeta.msysPgid, msys_root_winpid: msysMeta.msysRootWinpid } : {}),
    process_started_at: processStartedAt,
    owner: opts.owner,
    spawned_by_task_id: opts.spawned_by_task_id,
    spawned_at: now,
    exit_code: null,
    ended_at: null,
    last_activity_at: now,
  }
  const reg = await opts.registry.registerShellIfBelowLimit(
    record,
    (existing) => matchesBgShellOwnerScope(existing, opts.owner, opts.spawned_by_task_id),
    limit,
  )
  if (!reg.registered) {
    rejectedAtGrace = true
    resolveRegistered()
    const scope = toolScopeForChild(child)
    if (scope) {
      await stopResourceScope(scope).catch(() => undefined)
    } else {
      killShellTree({
        pid: child.pid,
        pgid: child.pid,
        log_file: logFile,
        ...(msysMeta ? { msys_pgid: msysMeta.msysPgid, msys_root_winpid: msysMeta.msysRootWinpid } : {}),
      })
    }
    await unlinkQuiet(logFile)
    await unlinkQuiet(exitcodeFile)
    await unlinkQuiet(stdoutFile)
    await unlinkQuiet(stderrFile)
    await unlinkQuiet(stdoutFifo)
    await unlinkQuiet(stderrFifo)
    await unlinkQuiet(msysPgidFile)
    return { kind: 'limit_exceeded', limit, activeShells: reg.activeShells }
  }
  opts.registry.trackShellProcess(record, child)
  resolveRegistered()
  try {
    opts.onShellPromoted?.(record)
  } catch (err) {
    console.error(`[bg-shell] onShellPromoted callback failed for ${entity_id}:`, err)
  }
  return { kind: 'background', entity_id, activeShells: reg.activeShells, limit }
}

// ---------------------------------------------------------------------------
// Private helpers
// ---------------------------------------------------------------------------

/**
 * Read the actual start time of `pid` via `ps -o lstart=`，返回稳定的进程启动时间（ISO）。
 *
 * **必须强制 `LC_ALL=C`**：否则在中文等 locale 下 `ps -o lstart=` 输出本地化日期
 * （如 `一  6月/29 06:50:35 2026`），`new Date()` 解析失败 → 退化为 wall-clock now。
 * 那会毁掉 isShellAlive 的防-PID-复用校验：spawn 时记 now1、跨重启重读得 now2（相差宕机时长）
 * → |now1-now2| 远超 5s 窗口 → **活进程被误判为死、re-adopt 失效**（生产实测踩到）。
 * 强制 C locale 后 `ps` 输出英文日期（`Mon Jun 29 ...`）可解析，拿到真实稳定的启动时间，跨重启可比对。
 *
 * 仅在 ps 不可用（进程已退出、Windows）等真正失败时才退化为 now——此时 isShellAlive 已先用
 * `kill(pid,0)` 判出死/活，不依赖这里的时间。
 */
export async function readProcStartTime(pid: number): Promise<string> {
  return (await readProcStartTimeStrict(pid)) ?? new Date().toISOString()
}

/**
 * 真实进程启动时间；`ps -o lstart` 不可用（Windows Cygwin ps、无 procps 的精简镜像）或解析
 * 失败时返回 null，表示无法核实。判活方不得把“无法核实”当成“已死”。
 */
export async function readProcStartTimeStrict(pid: number): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync('ps', ['-o', 'lstart=', '-p', String(pid)], {
      env: buildChildEnv({ LC_ALL: 'C' }),
      windowsHide: true,
    })
    const trimmed = stdout.trim()
    if (!trimmed) throw new Error('empty ps output')
    const ms = Date.parse(trimmed)
    if (Number.isNaN(ms)) throw new Error(`unparseable ps lstart: ${trimmed}`)
    return new Date(ms).toISOString()
  } catch {
    return null
  }
}

/**
 * Cross-platform shell process tree termination.
 *
 * POSIX: SIGTERM → 3s grace → SIGKILL the process group (negative pid).
 * Windows: `taskkill /F /T /PID <pid>` — single forceful call kills the whole
 *   child tree (no SIGTERM/SIGKILL distinction; no process groups on Windows).
 *
 * Both forms swallow "already dead" errors silently.
 */
export function killShellTree(target: number | BgShellKillTarget): void {
  if (typeof target === 'number') {
    terminateHostProcessTree(target, 3000)
    return
  }
  if (process.platform === 'win32') {
    void terminateWindowsMsysShellTree(target).catch(() => {
      terminateHostProcessTree(target.pid, 3000)
    })
    return
  }
  terminateHostProcessTree(target.pgid, 3000)
}
