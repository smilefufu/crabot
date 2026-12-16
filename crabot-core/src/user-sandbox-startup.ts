import { RuntimeRpcError } from 'crabot-shared'
import type { CreateUserSandboxSettingAuthority } from './user-sandbox-setting-channel.js'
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
  let macReason: ExecutionControlReasonCode | undefined = platform === 'darwin'
    ? require('../../scripts/lib/macos-seatbelt-material.cjs').unpreparedMacReason(coreRoot, installation?.id)
    : undefined
  let nativeObservedAt = windowsReasons || macReason ? new Date().toISOString() : undefined
  const winBuild = platform === 'win32' && /^10\.0\.(\d+)(?:\.\d+)?$/.exec(require('node:os').release())
  const unavailableSetting = () => new RuntimeRpcError('NOT_READY', '无法核验原安装的 Windows 沙盒设置，请修复后重试。')
  // Selection precedes the single-instance check. Only an admitted Core can open the writer.
  let closed = false
  let closeWriter: (() => void) | undefined
  const openWindows = () => import('./windows-user-sandbox-installation.js').then(module => {
    if (closed || !dataDir) return
    const owner = module.windowsUserSandboxForCore(coreRoot, dataDir, 'enabled')
    closeWriter = owner.close
    return owner
  }).catch(() => undefined)
  let selected: ReturnType<typeof openWindows> | undefined
  const windows = winBuild && Number(winBuild[1]) >= 22000 && installation?.scope === 'desktop' && dataDir
    ? () => selected ??= openWindows() : undefined
  const createWindowsSetting: CreateUserSandboxSettingAuthority | undefined = windows && (verify => {
    const writer = windows().then(local => local?.createUserSandboxSettingAuthority(verify))
    const current = async () => { const bound = await writer; if (!bound) throw unavailableSetting(); return bound }
    return {
      read: async () => (await current()).read(),
      confirmDisable: async (change, signal) => (await current()).confirmDisable(change, signal),
      save: async (change, receipt, signal) => (await current()).save(change, receipt, signal),
    }
  })
  let version: string | null = null
  try { version = readCoreVersion(coreRoot) } catch { /* The current version may be unavailable in diagnostics. */ }
  const linux = platform === 'linux' && installation?.scope === 'user' && installation.root === '/opt/crabot-user-sandbox' && dataDir
    ? linuxUserSandboxReadback(coreRoot, dataDir, version) : undefined
  return {
    bindProtectedWork: linux?.bindProtectedWork,
    // Only the admitted managed Core may bind its original installation. A
    // successful read alone never changes PROFILE_UNQUALIFIED to ready.
    bindWindowsInstallation: windowsReasons && dataDir ? async (generation: string) => {
      try {
        return await require('../../scripts/lib/windows-execution-material.cjs')
          .readWindowsWorkInstallation({ coreRoot, dataDir, installation, generation })
      } catch {
        if (!windowsReasons.includes('BACKEND_UNAVAILABLE')) windowsReasons.push('BACKEND_UNAVAILABLE')
        return undefined
      }
    } : undefined,
    createUserSandboxSettingAuthority: linux?.createUserSandboxSettingAuthority ?? createWindowsSetting,
    closeWindowsUserSandboxSetting: windows ? () => {
      if (closed) return
      closed = true
      closeWriter?.()
    } : undefined,
    bindMacInstallation: macReason && dataDir ? async (generation: string) => {
      try {
        const installed = await require('../../scripts/lib/macos-seatbelt-material.cjs')
          .readMacWorkInstallation(coreRoot, dataDir, generation)
        if (!installed) return undefined
        macReason = 'CONTROL_UNVERIFIED'
        nativeObservedAt = new Date().toISOString()
        return installed
      } catch {
        macReason = 'CONTROL_UNVERIFIED'
        nativeObservedAt = new Date().toISOString()
        return undefined
      }
    } : undefined,
    async assertReady(): Promise<void> {
      throw new RuntimeRpcError('SERVICE_UNAVAILABLE', '默认沙盒暂未就绪，请使用管理后台查看本机的修复说明。')
    },
    async observe(): Promise<NonNullable<GetLocalUserSandboxStatusResult>> {
      if (linux) return linux.observe()
      if (windows) {
        const owner = await windows()
        if (!owner || closed) throw unavailableSetting()
        return { deployment_mode: 'user', state: 'not_ready', reason_codes: [...windowsReasons!], core_version: version,
          observed_at: owner.observedAt, user_sandbox: await owner.observe() }
      }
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
