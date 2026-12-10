import fs from 'node:fs/promises'
import path from 'node:path'
import { parse, stringify } from 'smol-toml'
import { RuntimeRpcError } from 'crabot-shared'
import { CODEX_ADMIN_PROVIDER_KEY_ENV, managedProviderHostname } from 'crabot-shared/dist/agent-worker-terminal.js'
import { isExecutionWorkerRuntimeBinding, type ExecutionWorkerRuntimeBinding } from 'crabot-shared/dist/execution-terminal.js'
import { getAgentDataDir } from '../../core/data-paths.js'
import { bindExecutionTaskWorkspace } from '../../engine/execution-task-workspace.js'
import { verifyPrivateNativeRuntime } from '../provision/native-runtime.js'
import { openManagedNativeFile, withManagedNativeDirectory } from '../provision/managed-native-files.js'
import { writeSensitiveFileAtomic } from '../provision/materialize.js'
import type { SpawnSpec } from '../types.js'

const connectionUnavailable = () => new RuntimeRpcError('NOT_READY', '受管 Codex 需要管理后台配置的 Responses Provider 和可核验的 HTTPS 地址。')
const runtimeUnavailable = () => new RuntimeRpcError('NOT_READY', '无法准备受管 Codex 的原私有配置。请在管理后台查看运行目录。')
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i
const isMissing = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT'
const table = (value: unknown): Record<string, unknown> => value && typeof value === 'object' && !Array.isArray(value)
  ? value as Record<string, unknown> : {}

export async function prepareManagedCodexConfiguration(spec: Pick<SpawnSpec, 'worker_id' | 'incarnation_id' | 'workspace' | 'connection_env'>,
  expected?: Readonly<ExecutionWorkerRuntimeBinding>) {
  const { worker_id, incarnation_id, workspace, connection_env } = spec
  const agentData = getAgentDataDir()
  const root = workspace.runtime_root
  if (!incarnation_id || !uuid.test(incarnation_id) || !worker_id.startsWith('w-') || !uuid.test(worker_id.slice(2))
    || workspace.workspace_id !== 'default' || root !== path.join(agentData, 'worker-runtime', worker_id)) throw runtimeUnavailable()
  const connectionHome = path.join(agentData, 'worker-impls', 'runtime', worker_id)
  const credential = connection_env?.[CODEX_ADMIN_PROVIDER_KEY_ENV]
  if (connection_env?.CODEX_HOME !== connectionHome || !credential?.trim() || /[\u0000-\u001f\u007f]/u.test(credential)) throw connectionUnavailable()

  let config: Record<string, unknown>
  try {
    const original = await fs.lstat(connectionHome, { bigint: true })
    const binding = { device: String(original.dev), inode: String(original.ino) }
    if (!isExecutionWorkerRuntimeBinding(binding)) throw connectionUnavailable()
    const file = await openManagedNativeFile(connectionHome, binding, path.join(connectionHome, 'config.toml'))
    try {
      const bytes = Buffer.alloc(32 * 1024 + 1)
      const { bytesRead } = await file.read(bytes, 0, bytes.length, 0)
      if (bytesRead === bytes.length || bytesRead !== (await file.stat()).size) throw connectionUnavailable()
      config = parse(bytes.subarray(0, bytesRead).toString('utf8'))
    } finally {
      await file.close()
    }
  } catch {
    throw connectionUnavailable()
  }
  const provider = table(table(config.model_providers)['crabot-admin'])
  if (config.model_provider !== 'crabot-admin' || typeof config.model !== 'string' || !config.model.trim()
    || provider.name !== 'crabot-admin'
    || provider.wire_api !== 'responses' || provider.env_key !== CODEX_ADMIN_PROVIDER_KEY_ENV
    || typeof provider.base_url !== 'string') throw connectionUnavailable()
  const base_url = provider.base_url, model = config.model
  const hostname = managedProviderHostname(base_url)
  if (!hostname) throw connectionUnavailable()

  const home = path.join(root, '.codex')
  let binding
  try {
    await bindExecutionTaskWorkspace(workspace.root, worker_id)
    await verifyPrivateNativeRuntime(workspace)
    const original = await fs.lstat(root, { bigint: true })
    binding = Object.freeze({ device: String(original.dev), inode: String(original.ino) })
    if (!isExecutionWorkerRuntimeBinding(binding)) throw runtimeUnavailable()
    if (expected && (expected.device !== binding.device || expected.inode !== binding.inode)) throw runtimeUnavailable()
    await withManagedNativeDirectory(root, binding, root, async directory => {
      try { await fs.mkdir(path.join(directory, '.codex'), { mode: 0o700 }) }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error }
    })
    await withManagedNativeDirectory(root, binding, home, async directory => {
      const hostCredential = await fs.lstat(path.join(directory, 'auth.json')).catch(error => {
        if (!isMissing(error)) throw error
        return undefined
      })
      if (hostCredential) throw runtimeUnavailable()
      const contents = stringify({
        model_provider: 'crabot-admin',
        model,
        model_providers: { 'crabot-admin': {
          name: 'crabot-admin', wire_api: 'responses', base_url, env_key: CODEX_ADMIN_PROVIDER_KEY_ENV,
        } },
        projects: { '/workspace': { trust_level: 'untrusted' } },
      })
      await writeSensitiveFileAtomic(path.join(directory, 'config.toml'), contents)
    })
  } catch {
    throw runtimeUnavailable()
  }
  return {
    home, binding, hostname,
    env: { [CODEX_ADMIN_PROVIDER_KEY_ENV]: credential },
    args: ['--sandbox', 'workspace-write', '--ask-for-approval', 'on-request',
      '-c', 'approvals_reviewer="auto_review"', '-c', 'sandbox_workspace_write.network_access=true'],
  }
}
