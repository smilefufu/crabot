import { RuntimeRpcError } from 'crabot-shared'
import type { GetLocalUserSandboxStatusResult } from 'crabot-shared/dist/execution-protection-status.js'
import type { macGuestWorkClient } from './macos-user-guest-work-client.js'

const limits = Object.freeze({ inFlight: 4, frameBytes: 65536, pendingBytes: 131080, requestMs: 45000 })
const unavailable = () => new RuntimeRpcError('SERVICE_UNAVAILABLE', '无法核实当前私有虚拟机的执行保护，请到管理后台查看原因。')

/** The original physical owner supplies this function only for its own live session. */
export async function bindMacUserVmCoreWork(open: ReturnType<typeof macGuestWorkClient>, version: string | null) {
  const first = await open(limits)
  first.client.close()
  if (first.status.state !== 'ready') return
  const owner = Object.freeze({ ...first.status.owner })
  const read = async () => {
    const { client, status } = await open(limits)
    client.close()
    return status
  }
  return {
    owner,
    // Existing observation and cleanup still need the original client when readiness changes.
    connectAgentDomain: async () => (await open(limits)).client,
    async assertReady(): Promise<void> {
      if ((await read().catch(() => undefined))?.state !== 'ready') throw unavailable()
    },
    async observe(): Promise<NonNullable<GetLocalUserSandboxStatusResult>> {
      const { state, reason_codes } = await read()
      return { deployment_mode: 'user', state, reason_codes, observed_at: new Date().toISOString(), core_version: version,
        user_sandbox: { platform: 'darwin', running_policy: 'enabled', desired_policy: 'enabled', settings_revision: 0, owner_verification: 'unavailable' } }
    },
  }
}
