import { RuntimeRpcError } from 'crabot-shared'
import type { ExecutionControlReasonCode, GetLocalUserSandboxStatusResult } from 'crabot-shared/dist/execution-protection-status.js'

/** Installed user instances keep management available while no trusted backend has been prepared. */
export function unpreparedUserSandbox(coreRoot: string) {
  const { assertSelectedCli, readCoreVersion } = require('../../scripts/lib/cli-location.cjs')
  const installation = assertSelectedCli(coreRoot)
  const platform = process.platform
  if ((installation?.scope !== 'user' && installation?.scope !== 'desktop')
    || (platform !== 'linux' && platform !== 'darwin' && platform !== 'win32')) return undefined

  const reasons: ExecutionControlReasonCode[] = platform === 'win32'
    ? require('../../scripts/lib/windows-execution-owner.cjs').unpreparedWindowsExecutionReasons()
    : ['PROFILE_UNQUALIFIED']
  let version: string | null = null
  try { version = readCoreVersion(coreRoot) } catch { /* The current version may be unavailable in diagnostics. */ }
  return {
    async assertReady(): Promise<void> {
      throw new RuntimeRpcError('SERVICE_UNAVAILABLE', '默认沙盒暂未就绪，请使用管理后台查看本机的修复说明。')
    },
    async observe(): Promise<NonNullable<GetLocalUserSandboxStatusResult>> {
      return {
        deployment_mode: 'user', state: 'not_ready', reason_codes: [...reasons],
        core_version: version, observed_at: new Date().toISOString(),
        user_sandbox: {
          platform, desired_policy: 'enabled', running_policy: 'enabled', settings_revision: 0, owner_verification: 'unavailable',
        },
      }
    },
  }
}
