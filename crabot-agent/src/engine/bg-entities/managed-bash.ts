import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { isAgentBuiltinShellDomain, type AgentBuiltinShellOutput, type ExecutionTaskWorkspaceBinding } from 'crabot-shared'
import { getBgEntitiesLogsDir } from '../../core/data-paths.js'
import { bindExecutionTaskWorkspace } from '../execution-task-workspace.js'
import { sleep } from '../retry-utils.js'
import type { RunShellWithGraceOpts, RunShellWithGraceResult } from './bg-shell.js'
import { BG_SHELL_MAX_ACTIVE_PER_OWNER, matchesBgShellOwnerScope } from './bg-shell-governance.js'
import type { ManagedBuiltinShellRpc } from './registry.js'
import type { BgShellRegistryRecord } from './types.js'

const streamLimit = 1024 * 1024
const unknownMessage = '受管 Bash 的命令结果或进程清理尚未确认，请在管理后台检查执行保护状态。'
const workspaceMessage = '当前工作区的受管 Bash 绑定无法核验，请在管理后台检查该实例的工作区。'
const capacityMessage = '当前执行额度不足，请等待原工作结束后重试。'

type Output = { stdout: Buffer[]; stderr: Buffer[] }
type Conclusion = { output: AgentBuiltinShellOutput; inline: Output }

async function collectOutput(
  rpc: ManagedBuiltinShellRpc,
  attempt_id: string,
  file: Awaited<ReturnType<typeof fs.open>>,
  retainInline: () => boolean,
  signal: AbortSignal,
): Promise<Conclusion | undefined> {
  let offset = 0
  const counts = { stdout: 0, stderr: 0 }
  const inline: Output = { stdout: [], stderr: [] }
  while (!signal.aborted) {
    const response = await rpc({ operation: 'read', attempt_id, offset })
    if (signal.aborted) return undefined
    if (!response || !('output' in response)) throw new Error(unknownMessage)
    const output = response.output
    if (!output || !Array.isArray(output.chunks) || output.chunks.length > 2
      || !['running', 'exited', 'aborted', 'output_limit', 'outcome_unknown'].includes(output.outcome)
      || !['pending', 'complete', 'unknown'].includes(output.cleanup)
      || (output.exit_code !== null && !Number.isSafeInteger(output.exit_code))) throw new Error(unknownMessage)
    let received = 0
    for (const chunk of output.chunks) {
      if (!chunk || !['stdout', 'stderr'].includes(chunk.stream) || typeof chunk.data_base64 !== 'string'
        || chunk.data_base64.length > 43692) throw new Error(unknownMessage)
      const bytes = Buffer.from(chunk.data_base64, 'base64')
      if (!bytes.length || bytes.toString('base64') !== chunk.data_base64) throw new Error(unknownMessage)
      received += bytes.length
      counts[chunk.stream] += bytes.length
      if (received > 32768 || counts[chunk.stream] > streamLimit) throw new Error(unknownMessage)
      await file.writeFile(bytes)
      if (retainInline()) inline[chunk.stream].push(bytes)
    }
    offset += received
    if (output.next_offset !== offset) throw new Error(unknownMessage)
    if (output.outcome !== 'running' && output.cleanup !== 'pending') return { output, inline }
    if (!received) await sleep(250, signal)
  }
}

function resultText(conclusion: Conclusion): Pick<Extract<RunShellWithGraceResult, { kind: 'inline' }>, 'stdout' | 'stderr'> {
  return {
    stdout: Buffer.concat(conclusion.inline.stdout).toString('utf8'),
    stderr: Buffer.concat(conclusion.inline.stderr).toString('utf8'),
  }
}

export async function runManagedShellWithGrace(opts: RunShellWithGraceOpts, rpc: ManagedBuiltinShellRpc): Promise<RunShellWithGraceResult> {
  if (opts.abortSignal?.aborted) return { kind: 'aborted' }
  if (!opts.command.length) return { kind: 'inline', exitCode: 0, status: 'completed', stdout: '', stderr: '' }
  const size = Buffer.byteLength(opts.command)
  if (size > 65536 || opts.command.includes('\0')) return { kind: 'spawn_error', message: '受管 Bash 命令需在 64 KiB 以内且不含空字节。' }
  let binding: ExecutionTaskWorkspaceBinding
  try { binding = await bindExecutionTaskWorkspace(opts.cwd, opts.owner.worker_id) }
  catch { return { kind: 'spawn_error', message: workspaceMessage } }
  if (opts.abortSignal?.aborted) return { kind: 'aborted' }

  const attempt_id = randomUUID()
  const entity_id = 'shell_' + attempt_id
  const directory = getBgEntitiesLogsDir()
  await fs.mkdir(directory, { recursive: true, mode: 0o700 })
  const log_file = path.join(directory, entity_id + '.log')
  const log = await fs.open(log_file, 'wx', 0o600)
  const requestedAt = Date.now()
  let record: Extract<BgShellRegistryRecord, { managed_domain: object }> | undefined
  let dispatchEntered = false
  let detached = false
  let registered = false
  let grace: NodeJS.Timeout | undefined
  let stopping: Promise<boolean> | undefined
  const stop = () => stopping ??= rpc({ operation: 'cancel', attempt_id }).then(
    result => !!result && 'stopped' in result && result.stopped === true, () => false)
  const onAbort = () => { void stop() }
  const cleanupConfirmed = async (conclusion?: Conclusion): Promise<boolean> => {
    if (conclusion?.output.cleanup === 'complete') return true
    return stopping ? await stopping : false
  }
  const untrack = opts.registry.trackManagedShell(entity_id, stop)
  const retainUnknown = async () => {
    if (!record) return
    await opts.registry.register({ ...record, managed_cleanup_unknown: true })
    registered = true
  }
  const dispose = async () => {
    untrack()
    await log.close()
    if (!registered) await fs.unlink(log_file).catch(() => {})
  }

  let collecting: Promise<Conclusion | undefined> | undefined
  const outputReader = new AbortController()
  try {
    if (opts.abortSignal?.aborted) return { kind: 'aborted' }
    const preparing = rpc({ operation: 'prepare', attempt_id, task_workspace: binding,
      source_sha256: createHash('sha256').update(opts.command).digest('hex'), stdin_bytes: size })
    opts.abortSignal?.addEventListener('abort', onAbort, { once: true })
    if (opts.abortSignal?.aborted) onAbort()
    const prepared = await preparing
    if (!prepared || !('prepared' in prepared) || prepared.prepared !== true || !isAgentBuiltinShellDomain(prepared.domain)
      || prepared.domain.execution_id !== 'builtin-shell-' + attempt_id) throw new Error(unknownMessage)
    record = { entity_id, type: 'shell', status: 'running', command: opts.command, log_file, owner: opts.owner,
      managed_domain: prepared.domain, spawned_by_task_id: opts.spawned_by_task_id, spawned_at: new Date(requestedAt).toISOString(),
      exit_code: null, ended_at: null, last_activity_at: new Date(requestedAt).toISOString() }
    if (opts.abortSignal?.aborted) {
      if (!await stop()) await retainUnknown()
      return { kind: 'aborted' }
    }
    // Count an entered dispatch as possibly effective even if its response is lost.
    dispatchEntered = true
    const accepted = await rpc({ operation: 'start', attempt_id, source: opts.command })
    if (!accepted || !('started' in accepted) || accepted.started !== true) throw new Error(unknownMessage)
    collecting = collectOutput(rpc, attempt_id, log, () => !detached, outputReader.signal).catch(async () => {
      if (!outputReader.signal.aborted) await stop()
      return undefined
    })
    const graceExpired = new Promise<null>(resolve => { grace = setTimeout(() => resolve(null), opts.gracePeriodMs);grace.unref?.() })
    const complete = await Promise.race([collecting, graceExpired])
    if (complete === null && !opts.abortSignal?.aborted) {
      const limit = opts.maxActivePerOwner ?? BG_SHELL_MAX_ACTIVE_PER_OWNER
      const admission = await opts.registry.registerShellIfBelowLimit(record,
        existing => matchesBgShellOwnerScope(existing, opts.owner, opts.spawned_by_task_id), limit)
      if (!admission.registered) {
        outputReader.abort()
        const stopped = await stop()
        await collecting
        if (stopped) return { kind: 'limit_exceeded', limit, activeShells: admission.activeShells }
        await retainUnknown()
        return { kind: 'execution_unknown', message: unknownMessage + ' 原后台实体为 ' + entity_id + '。', stdout: '', stderr: '' }
      }
      registered = true
      detached = true
      try {
        opts.onShellPromoted?.(record)
      } catch (error) {
        console.error('[managed-bash] shell promotion callback failed:', error)
      }
      void collecting.then(async conclusion => {
        if (!await cleanupConfirmed(conclusion)) {
          await opts.registry.update(entity_id, { managed_cleanup_unknown: true })
          return
        }
        const status = conclusion?.output.outcome === 'exited' && conclusion.output.exit_code === 0 ? 'completed' : 'failed'
        const ended = await opts.registry.update(entity_id, { status, exit_code: conclusion?.output.exit_code ?? -1,
          ended_at: new Date().toISOString(), managed_cleanup_unknown: undefined })
        if (ended?.type === 'shell' && ended.status !== 'running' && ended.status !== 'stalled') {
          opts.onShellExit?.({ entity_id, command: opts.command, status: ended.status, exit_code: ended.exit_code ?? -1,
            runtime_ms: Date.now() - requestedAt, spawned_at: ended.spawned_at,
            ...(ended.terminated_reason ? { terminated_reason: ended.terminated_reason } : {}) })
        }
      }).finally(dispose).catch(() => {})
      return { kind: 'background', entity_id, limit, activeShells: admission.activeShells }
    }
    const settled = complete ?? await collecting
    if (settled?.output.outcome === 'exited' && settled.output.cleanup === 'complete' && settled.output.exit_code !== null) {
      return { kind: 'inline', exitCode: settled.output.exit_code,
        status: settled.output.exit_code === 0 ? 'completed' : 'failed', ...resultText(settled) }
    }
    if (!await cleanupConfirmed(settled)) await retainUnknown()
    const detail = settled?.output.outcome === 'output_limit' ? '受管 Bash 的单路输出超过 1 MiB。' : unknownMessage
    return { kind: 'execution_unknown', message: registered ? detail + ' 原后台实体为 ' + entity_id + '。' : detail,
      ...(settled ? resultText(settled) : { stdout: '', stderr: '' }) }
  } catch (error) {
    outputReader.abort()
    if (record && !await stop() && !registered) await retainUnknown().catch(() => {})
    if (collecting) await collecting
    const code = (error as { code?: string } | null)?.code
    if (dispatchEntered) return { kind: 'execution_unknown', message: unknownMessage, stdout: '', stderr: '' }
    return { kind: 'spawn_error', message: code === 'CAPACITY_WAIT' ? capacityMessage : unknownMessage }
  } finally {
    clearTimeout(grace)
    opts.abortSignal?.removeEventListener('abort', onAbort)
    if (!detached) await dispose().catch(() => {})
  }
}
