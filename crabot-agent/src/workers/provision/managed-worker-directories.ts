import fs from 'node:fs/promises'
import path from 'node:path'
import { RuntimeRpcError } from 'crabot-shared'
import { isExecutionWorkerRuntimeBinding, type ExecutionWorkerRuntimeBinding } from 'crabot-shared/dist/execution-terminal.js'
import { getDataRootDir } from '../../core/data-paths.js'
import { bindExecutionTaskWorkspace } from '../../engine/execution-task-workspace.js'
import { verifyPrivateNativeRuntime } from './native-runtime.js'
import type { Workspace } from '../types.js'

const unverified = () => new RuntimeRpcError('FORBIDDEN', '无法核对原 Worker 的工作区及私有运行目录。')

/** Directory identities only; task authority and Root's independent mount proof remain with their owners. */
export async function bindManagedWorkerDirectories(worker_id: string, workspace: Workspace,
  expected?: Readonly<ExecutionWorkerRuntimeBinding>) {
  const uid = process.getuid?.()
  if (process.platform !== 'linux' || !uid || workspace.workspace_id !== 'default' || !workspace.runtime_root
    || workspace.runtime_root !== path.join(getDataRootDir(), 'agent', 'worker-runtime', worker_id)) throw unverified()
  const task_workspace = await bindExecutionTaskWorkspace(workspace.root, worker_id)
  await verifyPrivateNativeRuntime(workspace)
  const runtime = await fs.lstat(workspace.runtime_root, { bigint: true })
  if (!runtime.isDirectory() || (runtime.mode & 0o7777n) !== 0o700n || runtime.uid !== BigInt(uid)) throw unverified()
  const worker_runtime = Object.freeze({ device: String(runtime.dev), inode: String(runtime.ino) })
  if (!isExecutionWorkerRuntimeBinding(worker_runtime)) throw unverified()
  if (expected && (expected.device !== worker_runtime.device || expected.inode !== worker_runtime.inode)) throw unverified()
  return { task_workspace, worker_runtime }
}
