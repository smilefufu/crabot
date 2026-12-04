import * as fs from 'node:fs/promises'
import path from 'node:path'
import { RuntimeRpcError } from 'crabot-shared'
import type { AgentWorkerTerminalCommand, AgentWorkerTerminalRequest, AgentWorkerTerminalResult } from 'crabot-shared/dist/agent-worker-terminal.js'
import { isExecutionWorkerRuntimeBinding, type ExecutionTerminalResponse } from 'crabot-shared/dist/execution-terminal.js'
import { getDataRootDir } from '../../core/data-paths.js'
import { bindExecutionTaskWorkspace } from '../../engine/execution-task-workspace.js'
import { verifyPrivateNativeRuntime } from '../provision/native-runtime.js'
import type { Workspace } from '../types.js'

export type AgentWorkerTerminalRpc = (request: AgentWorkerTerminalRequest) => Promise<AgentWorkerTerminalResult>
type Start = Extract<AgentWorkerTerminalRequest, { operation: 'open' }>
type WorkerLaunch = Pick<Start, 'incarnation_id' | 'executor' | 'args' | 'env'> & {
  worker_id: string
  workspace: Workspace
}

export interface ManagedWorkerTerminal {
  request(command: AgentWorkerTerminalCommand): Promise<ExecutionTerminalResponse>
  close(): Promise<void>
}

const unverified = () => new RuntimeRpcError('FORBIDDEN', '无法核对原 Worker 的工作区及私有运行目录。')
const unknown = () => new RuntimeRpcError('OUTCOME_UNKNOWN', '工作域终端的结果无法核验。')
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i

export async function openManagedWorkerTerminal(rpc: AgentWorkerTerminalRpc, launch: WorkerLaunch,
  verify: () => Promise<void>): Promise<ManagedWorkerTerminal> {
  await verify()
  const { worker_id, workspace, incarnation_id, executor, args, env } = launch
  const uid = process.getuid?.()
  if (process.platform !== 'linux' || !uid || workspace.workspace_id !== 'default' || !workspace.runtime_root
    || workspace.runtime_root !== path.join(getDataRootDir(), 'agent', 'worker-runtime', worker_id)) throw unverified()
  const task_workspace = await bindExecutionTaskWorkspace(workspace.root, worker_id)
  await verifyPrivateNativeRuntime(workspace)
  const runtime = await fs.lstat(workspace.runtime_root, { bigint: true })
  if (!runtime.isDirectory() || (runtime.mode & 0o7777n) !== 0o700n || runtime.uid !== BigInt(uid)) throw unverified()
  const worker_runtime = { device: String(runtime.dev), inode: String(runtime.ino) }
  if (!isExecutionWorkerRuntimeBinding(worker_runtime)) throw unverified()
  await verify()
  const opened = await rpc({ operation: 'open', incarnation_id, executor, args, env, task_workspace, worker_runtime })
  if (!opened || !('terminal_id' in opened) || typeof opened.terminal_id !== 'string' || !uuid.test(opened.terminal_id)) throw unknown()
  const terminal_id = opened.terminal_id
  let closing: Promise<void> | undefined
  const close = (): Promise<void> => {
    closing ??= Promise.resolve().then(() => rpc({ operation: 'close', terminal_id })).then(result => {
      if (!result || !('stopped' in result) || result.stopped !== true) throw unknown()
    })
    return closing
  }
  try { await verify() } catch (error) { await close(); throw error }
  return {
    close,
    request: async command => {
      if (closing) throw new RuntimeRpcError('NOT_READY', '工作域终端正在停止。')
      try { await verify() } catch (error) { await close(); throw error }
      if (closing) throw new RuntimeRpcError('NOT_READY', '工作域终端正在停止。')
      const result = await rpc({ operation: 'command', terminal_id, command })
      if (!result || !('reply' in result)) throw unknown()
      try { await verify() } catch { await close().catch(() => {}); throw unknown() }
      if (closing) throw unknown()
      return result.reply
    },
  }
}
