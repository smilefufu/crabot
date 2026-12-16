import type { MacUserVmPhysicalOwner } from './macos-user-vm-physical-owner.js'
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

  let originalVmReason: ExecutionControlReasonCode | undefined = 'PROFILE_UNQUALIFIED'
  let originalVmObservedAt: string | undefined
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
  const windowsObservedAt = windowsReasons ? new Date().toISOString() : undefined
  let version: string | null = null
  try { version = readCoreVersion(coreRoot) } catch { /* The current version may be unavailable in diagnostics. */ }
  const linux = platform === 'linux' && installation?.scope === 'user' && installation.root === '/opt/crabot-user-sandbox' && dataDir
    ? linuxUserSandboxReadback(coreRoot, dataDir, version) : undefined
  let originalOwner: MacUserVmPhysicalOwner | undefined
  let checking: Promise<void> | undefined
  let closing = false
  const recoverMac = async () => {
    originalVmReason = undefined
    originalVmObservedAt = undefined
    try {
      const { retainMacUserVmForCore } = await import('./macos-user-vm-startup.js')
      const { owner, reason } = await retainMacUserVmForCore(coreRoot, dataDir!)
      if (closing) await owner?.closeForCore()
      else originalOwner = owner
      originalVmReason = reason ?? 'PROFILE_UNQUALIFIED'
    } catch { originalVmReason = 'CONTROL_UNVERIFIED' }
    originalVmObservedAt = new Date().toISOString()
  }
  return {
    bindProtectedWork: linux?.bindProtectedWork,
    createUserSandboxSettingAuthority: linux?.createUserSandboxSettingAuthority,
    recoverOriginalVm: platform === 'darwin' && dataDir ? () => checking ??= recoverMac() : undefined,
    bindMacProtectedWork: platform === 'darwin' && dataDir ? async () => {
      const open = !closing && originalOwner?.currentWork()
      if (!open) return
      // A ready guest cannot authorize tools that the selected Agent still routes to the host.
      const host = require('../../scripts/lib/system-host-execution.cjs')
      if (host.requiresManagedWork(coreRoot) !== true) return
      try { host.assertHostExecutionAllowed(coreRoot); return } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'CRABOT_EXECUTION_UNAVAILABLE') throw error
      }
      const { bindMacUserVmCoreWork } = await import('./macos-user-vm-core-work.js')
      return bindMacUserVmCoreWork(open, version)
    } : undefined,
    closeMacUserVm: platform === 'darwin' && dataDir ? async () => {
      closing = true
      await originalOwner?.closeForCore()
    } : undefined,
    async assertReady(): Promise<void> {
      throw new RuntimeRpcError('SERVICE_UNAVAILABLE', '默认沙盒暂未就绪，请使用管理后台查看本机的修复说明。')
    },
    async observe(): Promise<NonNullable<GetLocalUserSandboxStatusResult>> {
      if (linux) return linux.observe()
      const currentBindingFailure = bindingFailure()
      const currentReason = currentBindingFailure ?? originalVmReason
      const observedAt = windowsObservedAt ?? (currentBindingFailure ? undefined : originalVmObservedAt)
      const reasons = currentReason ? [currentReason] : []
      return {
        deployment_mode: 'user', state: currentReason ? 'not_ready' : 'unknown',
        reason_codes: windowsReasons ? [...windowsReasons] : reasons,
        core_version: version, observed_at: observedAt ?? new Date().toISOString(),
        user_sandbox: {
          platform, desired_policy: 'enabled', running_policy: 'enabled', settings_revision: 0, owner_verification: 'unavailable',
        },
      }
    },
  }
}
