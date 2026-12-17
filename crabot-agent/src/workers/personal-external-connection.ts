import { RuntimeRpcError } from 'crabot-shared'
import type { CLIWorkerImplId } from './types.js'

type Snapshot = { revision: number; statuses: readonly {
  impl: string; enabled: boolean; installed: boolean; ready: boolean
  connection_mode?: string; policy_revision?: number; connection_revision?: string
}[] }

const denied = () => new RuntimeRpcError('FORBIDDEN', '无法核实本次外部工具的连接或配置版本。')

/** Called only after the original claim's permission read. No connection is returned to the Harness. */
export async function verifyPersonalWorkerConnection(
  impl: CLIWorkerImplId, snapshot: () => Snapshot | undefined,
  resolve: (revision: number) => Promise<{ policy_revision: number; connection_revision: string }>,
): Promise<void> {
  const selected = () => {
    const current = snapshot(), status = current?.statuses.find(s => s.impl === impl)
    if (!current || !Number.isSafeInteger(current.revision) || current.revision < 1 || !status?.enabled || !status.installed
      || !status.ready || status.policy_revision !== current.revision
      || typeof status.connection_revision !== 'string' || !status.connection_revision) throw denied()
    return { revision: current.revision, mode: status.connection_mode, connection: status.connection_revision }
  }
  const original = selected()
  if (original.mode === 'existing_host' || original.mode === 'native_account') return
  if (original.mode !== 'admin_provider') throw denied()
  const answer = await resolve(original.revision)
  const current = selected()
  if (current.mode !== original.mode || current.revision !== original.revision || current.connection !== original.connection
    || answer?.policy_revision !== original.revision || answer.connection_revision !== original.connection) throw denied()
}
