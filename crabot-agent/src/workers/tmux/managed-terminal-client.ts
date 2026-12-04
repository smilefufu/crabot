import * as fs from 'node:fs/promises'
import path from 'node:path'
import { RuntimeRpcError } from 'crabot-shared'
import type { AgentWorkerTerminalCommand, AgentWorkerTerminalRequest, AgentWorkerTerminalResult } from 'crabot-shared/dist/agent-worker-terminal.js'
import { isExecutionWorkerRuntimeBinding, parseExecutionTerminalResponse, type ExecutionTerminalResponse, type ExecutionWorkerRuntimeBinding } from 'crabot-shared/dist/execution-terminal.js'
import type { PasteReadiness } from './control-monitor.js'
import type { PaneSnapshot } from './driver.js'
import { getDataRootDir } from '../../core/data-paths.js'
import { bindExecutionTaskWorkspace } from '../../engine/execution-task-workspace.js'
import { verifyPrivateNativeRuntime } from '../provision/native-runtime.js'
import type { Workspace } from '../types.js'

export type AgentWorkerTerminalRpc = (request: AgentWorkerTerminalRequest) => Promise<AgentWorkerTerminalResult>
type Start = Extract<AgentWorkerTerminalRequest, { operation: 'open' }>
type WorkerLaunch = Pick<Start, 'incarnation_id' | 'executor' | 'args' | 'env' | 'provider_hostname'> & {
  worker_id: string
  workspace: Workspace
  expected_worker_runtime?: Readonly<ExecutionWorkerRuntimeBinding>
}

export interface ManagedWorkerTerminal {
  readonly worker_runtime: Readonly<ExecutionWorkerRuntimeBinding>
  capturePane(): Promise<PaneSnapshot>
  getPasteReadiness(): Promise<PasteReadiness>
  paste(text: string): Promise<void>
  enter(): Promise<void>
  sendKeys(keys: readonly string[]): Promise<void>
  interrupt(): Promise<void>
  close(): Promise<void>
}

const unverified = () => new RuntimeRpcError('FORBIDDEN', '无法核对原 Worker 的工作区及私有运行目录。')
const unknown = () => new RuntimeRpcError('OUTCOME_UNKNOWN', '工作域终端的结果无法核验。')
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i

export async function openManagedWorkerTerminal(rpc: AgentWorkerTerminalRpc, launch: WorkerLaunch,
  verify: () => Promise<void>): Promise<ManagedWorkerTerminal> {
  await verify()
  const { worker_id, workspace, incarnation_id, executor, args, env, provider_hostname } = launch
  const uid = process.getuid?.()
  if (process.platform !== 'linux' || !uid || workspace.workspace_id !== 'default' || !workspace.runtime_root
    || workspace.runtime_root !== path.join(getDataRootDir(), 'agent', 'worker-runtime', worker_id)) throw unverified()
  const task_workspace = await bindExecutionTaskWorkspace(workspace.root, worker_id)
  await verifyPrivateNativeRuntime(workspace)
  const runtime = await fs.lstat(workspace.runtime_root, { bigint: true })
  if (!runtime.isDirectory() || (runtime.mode & 0o7777n) !== 0o700n || runtime.uid !== BigInt(uid)) throw unverified()
  const worker_runtime = Object.freeze({ device: String(runtime.dev), inode: String(runtime.ino) })
  if (!isExecutionWorkerRuntimeBinding(worker_runtime)) throw unverified()
  const expected = launch.expected_worker_runtime
  if (expected && (expected.device !== worker_runtime.device || expected.inode !== worker_runtime.inode)) throw unverified()
  await verify()
  const opened = await rpc({ operation: 'open', incarnation_id, executor, args, env, task_workspace, worker_runtime,
    ...(provider_hostname === undefined ? {} : { provider_hostname }) })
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
  const retireUnknown = (): never => {
    void close().catch(() => {})
    throw unknown()
  }
  const request = async (command: AgentWorkerTerminalCommand) => {
    if (closing) throw new RuntimeRpcError('NOT_READY', '工作域终端正在停止。')
    try { await verify() } catch (error) { await close(); throw error }
    if (closing) throw new RuntimeRpcError('NOT_READY', '工作域终端正在停止。')
    let result: AgentWorkerTerminalResult
    try { result = await rpc({ operation: 'command', terminal_id, command }) }
    catch (error) {
      // An occupied carrier did not admit this command. Transport failure can
      // occur after a write, so do not send another input on such a handle.
      if (error instanceof RuntimeRpcError && error.code === 'CAPACITY_WAIT') throw error
      return retireUnknown()
    }
    try { await verify() } catch { return retireUnknown() }
    if (closing || !result || !('reply' in result)
      || !Number.isSafeInteger(result.reply?.id) || result.reply.id < 1) return retireUnknown()
    let response: ExecutionTerminalResponse
    try {
      response = parseExecutionTerminalResponse(Buffer.from(JSON.stringify(result.reply)), { ...command, id: result.reply.id })
    } catch { return retireUnknown() }
    if (response.ok) return response.result
    if (response.error === 'NOT_READY') throw new RuntimeRpcError('NOT_READY', '本次终端操作暂不可用。')
    if (response.error === 'OUTCOME_UNKNOWN') return retireUnknown()
    void close().catch(() => {})
    throw new RuntimeRpcError('INVALID_REQUEST', '工作域终端拒绝了本次操作。')
  }

  return {
    close,
    worker_runtime,
    capturePane: async () => {
      const result = await request({ operation: 'read' })
      if (!('viewport' in result)) return retireUnknown()
      const { text, styled_text, cursor, alive } = result.viewport
      return { text, styled_text, cursor, dead: !alive, captured_at: new Date().toISOString() }
    },
    getPasteReadiness: async () => {
      const result = await request({ operation: 'readiness' })
      if (!('readiness' in result)) return retireUnknown()
      return result.readiness
    },
    paste: async text => { await request({ operation: 'paste', text }) },
    enter: async () => { await request({ operation: 'enter' }) },
    sendKeys: async keys => { await request({ operation: 'keys', keys: [...keys] }) },
    interrupt: async () => { await request({ operation: 'interrupt' }) },
  }
}
