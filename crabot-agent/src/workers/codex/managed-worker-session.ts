import { RuntimeRpcError } from 'crabot-shared'
import { CODEX_ADMIN_PROVIDER_KEY_ENV } from 'crabot-shared/dist/agent-worker-terminal.js'
import { isManagedCodexId } from 'crabot-shared/dist/managed-codex-session.js'
import type { ExecutionWorkerRuntimeBinding } from 'crabot-shared/dist/execution-terminal.js'
import { bindManagedWorkerDirectories } from '../provision/managed-worker-directories.js'
import type { SpawnSpec } from '../types.js'
import { prepareManagedCodexConfiguration } from './managed-configuration.js'
import { openManagedCodexSession, type AgentManagedCodexRpc, type ManagedCodexSession } from './managed-session-client.js'

type Launch = Pick<SpawnSpec, 'worker_id' | 'incarnation_id' | 'workspace' | 'connection_env'>
export interface ManagedCodexWorkerSession extends ManagedCodexSession {
  readonly worker_runtime: Readonly<ExecutionWorkerRuntimeBinding>
}

/** Prepares the original private files; executable, environment scope and sandbox policy stay fixed in Core/Work. */
export async function openManagedCodexWorkerSession(rpc: AgentManagedCodexRpc, spec: Launch,
  verify: () => Promise<void>): Promise<ManagedCodexWorkerSession> {
  const launch = { worker_id: spec.worker_id, incarnation_id: spec.incarnation_id,
    workspace: { ...spec.workspace }, connection_env: { ...spec.connection_env } }
  const { worker_id, incarnation_id, workspace } = launch
  if (!isManagedCodexId(incarnation_id)) throw new RuntimeRpcError('INVALID_PARAMS', '原 Codex 化身无法核验。')
  await verify()
  const original = await bindManagedWorkerDirectories(worker_id, workspace)
  await verify()
  const prepared = await prepareManagedCodexConfiguration(launch, original.worker_runtime)
  const current = async () => {
    await verify()
    const now = await bindManagedWorkerDirectories(worker_id, workspace, original.worker_runtime)
    if (now.task_workspace.layout !== original.task_workspace.layout || now.task_workspace.device !== original.task_workspace.device
      || now.task_workspace.inode !== original.task_workspace.inode) {
      throw new RuntimeRpcError('FORBIDDEN', '原任务目录已变化，请核对原任务和执行保护状态。')
    }
  }
  const session = await openManagedCodexSession(rpc, { operation: 'open', incarnation_id,
    task_workspace: original.task_workspace, worker_runtime: original.worker_runtime,
    provider_hostname: prepared.hostname, provider_key: prepared.env[CODEX_ADMIN_PROVIDER_KEY_ENV] }, current)
  return { ...session, worker_runtime: original.worker_runtime }
}
