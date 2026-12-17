import { createHash, randomUUID } from 'node:crypto'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { BUILTIN_FILE_INPUT_BYTES, BUILTIN_FILE_OUTPUT_BYTES, WORKSPACE_GIT_OUTPUT_BYTES, decodeAgentMcpBytes,
  type AgentBuiltinFileRequest, type AgentBuiltinFileResult } from 'crabot-shared'
import { bindExecutionTaskWorkspace } from './execution-task-workspace.js'
import { sleep } from './retry-utils.js'
import type { LocalHostRequest } from './tools/local-host-protocol.js'

export interface ManagedFileToolAccess {
  worker_id: string
  incarnation_id?: string
  authorize: () => Promise<boolean>
  rpc: (request: AgentBuiltinFileRequest) => Promise<AgentBuiltinFileResult>
}

type Completion = { stdout: string; cleanupUnknown: boolean } | { error: string }
const aborted = { error: '文件操作已取消。' }
const pending = { error: '文件操作结果或沙盒清理尚未确认。请先查看文件状态和管理后台的执行保护诊断。' }

export async function executeManagedFileTool(original: LocalHostRequest, access: ManagedFileToolAccess,
  signal?: AbortSignal): Promise<Completion> {
  if (signal?.aborted) return aborted
  const cwd = original.context.cwd
  const field = original.operation === 'glob' || original.operation === 'grep' ? 'path' : 'file_path'
  const target = original.input[field]
  if (original.operation === 'skill' || typeof target !== 'string' || !path.isAbsolute(target)) {
    return { error: '当前受管文件操作的路径无法核验。' }
  }
  const relative = path.relative(cwd, target)
  if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) {
    return { error: '此文件不在当前任务的工作目录内。' }
  }
  const input_json = JSON.stringify({
    ...original,
    input: { ...original.input, [field]: path.posix.join('/workspace', relative),
      ...(original.operation === 'grep' ? { calling_cwd: '/workspace' } : {}) },
    context: { ...original.context, cwd: '/workspace', display_cwd: cwd },
  }) + '\n'
  return dispatchFileRequest(cwd, input_json, access, signal)
}

export async function executeManagedGitCheck(cwd: string, original: { head?: string | null },
  access: ManagedFileToolAccess, signal?: AbortSignal): Promise<Completion> {
  return dispatchFileRequest(cwd, JSON.stringify(original) + '\n', access, signal, 'workspace_git')
}

async function dispatchFileRequest(cwd: string, input_json: string, access: ManagedFileToolAccess,
  signal?: AbortSignal, inspection?: 'workspace_git'): Promise<Completion> {
  const limit = inspection ? WORKSPACE_GIT_OUTPUT_BYTES : BUILTIN_FILE_OUTPUT_BYTES
  const size = Buffer.byteLength(input_json)
  if (size > BUILTIN_FILE_INPUT_BYTES) return { error: '本次文件工具请求超过 64 KiB，请缩小本次读取或写入范围。' }
  let binding: Awaited<ReturnType<typeof bindExecutionTaskWorkspace>>
  try { binding = await bindExecutionTaskWorkspace(cwd, access.worker_id) }
  catch { return { error: '当前任务的工作目录无法核验，请在管理后台检查该实例的工作区。' } }
  if (signal?.aborted) return aborted

  const attempt_id = randomUUID()
  const rpc = access.rpc
  const incarnation = access.incarnation_id ? { incarnation_id: access.incarnation_id } : {}
  let dispatched = false
  let closing: Promise<AgentBuiltinFileResult | undefined> | undefined
  const stop = () => closing ??= rpc({ operation: 'cancel', attempt_id }).catch(() => undefined)
  const onAbort = () => { void stop() }
  try {
    const preparing = rpc({ operation: 'prepare', attempt_id, task_workspace: binding, stdin_bytes: size,
      ...(inspection ? { inspection } : incarnation),
      input_sha256: createHash('sha256').update(input_json).digest('hex') })
    signal?.addEventListener('abort', onAbort, { once: true })
    if (signal?.aborted) onAbort()
    const prepared = await preparing
    if (!('prepared' in prepared) || !prepared.prepared) throw new Error('NOT_READY')
    if (signal?.aborted) { await stop(); return aborted }
    const current = await bindExecutionTaskWorkspace(cwd, access.worker_id).catch(() => null)
    if (!isDeepStrictEqual(current, binding)) {
      await stop()
      return { error: '当前任务的工作目录已变化，本次操作未执行。' }
    }
    if (signal?.aborted) { await stop(); return aborted }
    if (!await access.authorize().catch(() => false)) {
      await stop()
      return { error: '当前任务的文件授权已变化，本次操作未执行。' }
    }
    if (signal?.aborted) { await stop(); return aborted }
    dispatched = true
    const started = await rpc({ operation: 'start', attempt_id, input_json })
    if (!('started' in started) || !started.started) throw new Error('OUTCOME_UNKNOWN')
    const chunks: Buffer[] = []
    let offset = 0
    for (;;) {
      if (signal?.aborted) { await stop(); return pending }
      const result = await rpc({ operation: 'read', attempt_id, offset })
      if (!('output' in result) || !result.output) throw new Error('OUTCOME_UNKNOWN')
      const output = result.output
      const bytes = decodeAgentMcpBytes(output.data_base64)
      if (output.next_offset !== offset + bytes.length || output.next_offset > limit
        || !['running', 'exited', 'outcome_unknown'].includes(output.outcome)
        || !['pending', 'complete', 'unknown', 'retained'].includes(output.cleanup)
        || output.cleanup === 'retained' && (output.outcome !== 'exited' || output.exit_code !== 0)) throw new Error('OUTCOME_UNKNOWN')
      offset = output.next_offset
      if (bytes.length) chunks.push(bytes)
      if (output.outcome !== 'running' && output.cleanup !== 'pending') {
        if (output.outcome === 'exited' && output.exit_code === 0) {
          if (inspection) {
            const after = await bindExecutionTaskWorkspace(cwd, access.worker_id).catch(() => null)
            if (!isDeepStrictEqual(after, binding) || !await access.authorize().catch(() => false)
              || signal?.aborted || output.cleanup === 'retained') return pending
          }
          return { stdout: Buffer.concat(chunks, offset).toString('utf8'), cleanupUnknown: output.cleanup === 'unknown' }
        }
        return pending
      }
      if (!bytes.length) await sleep(250)
    }
  } catch (error) {
    await stop()
    if (dispatched) return pending
    if (signal?.aborted) return aborted
    const code = (error as { code?: string } | null)?.code
    if (code === 'CAPACITY_WAIT') return { error: '当前执行额度不足，请等正在运行的任务释放额度后重试。' }
    return { error: '文件工作域未就绪，请在管理后台查看执行保护诊断。' }
  } finally {
    signal?.removeEventListener('abort', onAbort)
  }
}
