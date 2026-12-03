import fs from 'node:fs/promises'
import path from 'node:path'
import { isExecutionTaskWorkspaceBinding, type ExecutionTaskWorkspaceBinding } from 'crabot-shared'
import { getDataRootDir } from '../core/data-paths.js'

/** The Agent supplies only the current Worker directory identity. Root independently derives the mount. */
export async function bindExecutionTaskWorkspace(cwd: string, worker_id?: string): Promise<ExecutionTaskWorkspaceBinding> {
  const invalid = () => new Error('TASK_WORKSPACE_UNVERIFIED')
  if (!worker_id) throw invalid()
  const root = path.join(getDataRootDir(), 'workspaces')
  const modern = path.join(root, 'default', 'tasks', worker_id)
  if (cwd !== modern && cwd !== path.join(root, worker_id)) throw invalid()
  const stats = await fs.lstat(cwd, { bigint: true })
  const binding = {
    layout: cwd === modern ? 'default_task' : 'legacy_task',
    worker_id,
    device: stats.dev.toString(),
    inode: stats.ino.toString(),
  }
  if (!stats.isDirectory() || !isExecutionTaskWorkspaceBinding(binding)) throw invalid()
  return binding
}
