import { RuntimeRpcError } from 'crabot-shared'
import { linuxUserSandboxReadback } from './linux-user-sandbox-readback.js'
import type { ExecutionControlReasonCode, GetLocalUserSandboxStatusResult } from 'crabot-shared/dist/execution-protection-status.js'

/** Installed user instances keep management available while no trusted backend has been prepared. */
export function unpreparedUserSandbox(coreRoot: string, dataDir?: string) {
  const { assertSelectedCli, readCoreVersion } = require('../../scripts/lib/cli-location.cjs')
  const installation = assertSelectedCli(coreRoot)
  const platform = process.platform
  if (platform !== 'linux' && platform !== 'darwin' && platform !== 'win32') return undefined
  const mac = platform === 'darwin' && require('../../scripts/lib/mac-app-binding.cjs')
  const app = !installation && mac && mac.macAppPathForCore(coreRoot)
  const ubuntu = !installation && platform === 'linux' && require('../../scripts/lib/ubuntu-app-binding.cjs')
  const deb = ubuntu && ubuntu.ubuntuAppForCore(coreRoot)
  if (!app && !deb && installation?.scope !== 'user' && installation?.scope !== 'desktop') return undefined

  function bindingFailure(): ExecutionControlReasonCode | undefined {
    if (deb) {
      try {
        if (ubuntu.ubuntuAppForCore(coreRoot) !== deb || ubuntu.requireUbuntuAppBinding({ coreRoot }).data_dir !== dataDir) return 'CONTROL_UNVERIFIED'
      } catch { return 'CONTROL_UNVERIFIED' }
    }
    if (app) {
      try {
        const bound = mac.readMacAppBinding()
        const { requireExistingDataRoot } = require('../../scripts/lib/desktop-management.cjs')
        if (mac.macAppForCore(coreRoot) !== app || bound?.app_path !== app
          || requireExistingDataRoot(bound.data_dir) !== dataDir) return 'CONTROL_UNVERIFIED'
      } catch { return 'CONTROL_UNVERIFIED' }
    }
  }

  const windowsReasons: ExecutionControlReasonCode[] | undefined = platform === 'win32'
    ? require('../../scripts/lib/windows-execution-owner.cjs').unpreparedWindowsExecutionReasons()
    : undefined
  const macReason: ExecutionControlReasonCode | undefined = platform === 'darwin'
    ? require('../../scripts/lib/macos-seatbelt-material.cjs').unpreparedMacReason(coreRoot, installation?.id)
    : undefined
  const nativeObservedAt = windowsReasons || macReason ? new Date().toISOString() : undefined
  let version: string | null = null
  try { version = readCoreVersion(coreRoot) } catch { /* The current version may be unavailable in diagnostics. */ }
  const linux = platform === 'linux' && installation?.scope === 'user' && installation.root === '/opt/crabot-user-sandbox' && dataDir
    ? linuxUserSandboxReadback(coreRoot, dataDir, version) : undefined
  return {
    bindProtectedWork: linux?.bindProtectedWork,
    createUserSandboxSettingAuthority: linux?.createUserSandboxSettingAuthority,
    async assertReady(): Promise<void> {
      throw new RuntimeRpcError('SERVICE_UNAVAILABLE', '默认沙盒暂未就绪，请使用管理后台查看本机的修复说明。')
    },
    async observe(): Promise<NonNullable<GetLocalUserSandboxStatusResult>> {
      if (linux) return linux.observe()
      let currentBindingFailure = bindingFailure()
      if (platform === 'darwin' && installation?.scope === 'user' && dataDir !== undefined
        && !await require('../../scripts/lib/macos-seatbelt-material.cjs').hasCurrentMacCliData(coreRoot, installation, dataDir)) {
        currentBindingFailure = 'CONTROL_UNVERIFIED'
      }
      const reasons: ExecutionControlReasonCode[] = windowsReasons ? [...windowsReasons] : [currentBindingFailure ?? macReason ?? 'PROFILE_UNQUALIFIED']
      return {
        deployment_mode: 'user', state: 'not_ready', reason_codes: reasons,
        core_version: version, observed_at: currentBindingFailure ? new Date().toISOString() : nativeObservedAt ?? new Date().toISOString(),
        user_sandbox: {
          platform, desired_policy: 'enabled', running_policy: 'enabled', settings_revision: 0, owner_verification: 'unavailable',
        },
      }
    },
  }
}
