import fs from 'node:fs/promises'
import path from 'node:path'
import { isExecutionTaskWorkspaceBinding, type ExecutionTaskWorkspaceBinding } from 'crabot-shared'
import { WorkspaceCatalog } from 'crabot-shared/dist/workspace-catalog.js'
import { installedPersonalExecutionPlatform } from './execution-protection.js'
import { getDataRootDir } from '../core/data-paths.js'

/** The Agent supplies only the Worker directory identity. The execution owner independently verifies its scope. */
export async function bindExecutionTaskWorkspace(cwd: string, worker_id?: string): Promise<ExecutionTaskWorkspaceBinding> {
  const invalid = () => new Error('TASK_WORKSPACE_UNVERIFIED')
  if (!worker_id) throw invalid()
  const data = getDataRootDir()
  const coreRoot = path.resolve(__dirname, '../../..')
  const { isDevelopmentTree } = require('../../../scripts/lib/development-environment.mjs')
  const installedMac = process.platform === 'darwin' && installedPersonalExecutionPlatform() === 'darwin' && !isDevelopmentTree(coreRoot)
  let root = path.join(data, 'workspaces')
  if (installedMac) {
    if (path.basename(cwd) !== worker_id) throw invalid()
    try {
      const catalog = new WorkspaceCatalog({
        dataRoot: data,
        storageRoot: process.env.WORKER_WORKSPACES_DIR || undefined,
        files: require('../../../scripts/lib/process-identity.cjs'),
      })
      root = path.dirname((await catalog.get('default')).root)
    } catch {
      throw invalid()
    }
  }
  const modern = path.join(root, 'default', 'tasks', worker_id)
  if (cwd !== modern && cwd !== path.join(root, worker_id)) throw invalid()
  if (installedMac && await fs.realpath(cwd) !== cwd) throw invalid()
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
