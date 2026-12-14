import { realpathSync } from 'node:fs'
import { inspectInstance, identity } from './instance-runtime.mjs'
import cliLocation from './cli-location.cjs'

/** Display-only observation of the originally selected runtime. No HTTP or historical fallback. */
export async function readLocalUserSandboxStatus(dataDir, expectedGeneration, coreRoot) {
  let connection
  try {
    if (!expectedGeneration || !coreRoot) return null
    // On managed Linux, the CLI and desktop both use the Core copy selected by Root.
    const personal = process.platform === 'linux'
      ? await (await import('./linux-user-lifecycle.mjs')).installedLinuxUserLifecycle(coreRoot, dataDir) : null
    const expectedRoot = personal ? personal.protectedRoot : realpathSync(coreRoot)
    const current = inspectInstance(dataDir)
    const original = current.record
    if (current.state !== 'running' || original.control_transport !== 'pipe' || !original.mm
      || original.generation !== expectedGeneration || original.install_root !== expectedRoot) return null
    const { default: control } = await import('./runtime-control.cjs')
    connection = await control.openRuntimeControl(dataDir, { expectedGeneration, expectedServer: original.mm })
    const result = await connection.call({ target: original.mm_port, source: 'local-sandbox-status',
      method: 'get_local_user_sandbox_status', params: {} }, { timeoutMs: 1500 })
    const { isExecutionProtectionStatus } = await import('../../crabot-shared/dist/execution-protection-status.js')
    const latest = inspectInstance(dataDir)
    if (latest.state !== 'running' || latest.record.generation !== expectedGeneration || latest.record.install_root !== expectedRoot
      || !identity.sameProcess(original.mm, latest.record.mm)) return null
    return isExecutionProtectionStatus(result) && result.deployment_mode === 'user' ? result : null
  } catch { return null }
  finally { connection?.close() }
}

export async function describeInstalledUserSandbox(root, dataDir, expectedGeneration) {
  let scope
  try {
    scope = cliLocation.locateCliInstallation(root)?.scope
    if (!scope && process.platform === 'darwin') {
      const { default: mac } = await import('./mac-app-binding.cjs')
      const app = mac.macAppForCore(root)
      const bound = app && mac.readMacAppBinding()
      if (bound && bound.app_path === app && bound.data_dir === dataDir) {
        const { default: management } = await import('./desktop-management.cjs')
        if (management.requireExistingDataRoot(bound.data_dir) === dataDir) scope = 'desktop'
      }
    }
    if (!scope && process.platform === 'linux') {
      const { default: ubuntu } = await import('./ubuntu-app-binding.cjs')
      if (ubuntu.ubuntuAppForCore(root) && ubuntu.requireUbuntuAppBinding({ coreRoot: root }).data_dir === dataDir) scope = 'desktop'
    }
  } catch { return undefined }
  if (scope !== 'user' && scope !== 'desktop') return undefined
  return userSandboxStatusMessage(await readLocalUserSandboxStatus(dataDir, expectedGeneration, root))
}

const protectedStateMessage = {
  ready: '新任务已启用沙盒。',
  not_ready: '沙盒未就绪，需要沙盒的新任务暂时无法启动。请在管理后台的「执行保护」中查看原因。',
  unknown: '当前沙盒就绪状态暂时无法核验。请在管理后台的「执行保护」中查看。',
}

export function userSandboxStatusMessage(status) {
  if (!status) return '沙盒状态暂时无法核验。请在管理后台的「执行保护」中查看。'
  const { desired_policy, running_policy } = status.user_sandbox
  const summary = running_policy === 'disabled'
    ? '⚠ 沙盒已关闭。新任务直接以你的账号在本机运行。'
    : protectedStateMessage[status.state]
  if (desired_policy === running_policy) return summary
  return summary + (desired_policy === 'enabled' ? ' 已保存开启沙盒，重启 Crabot 后生效。' : ' 已保存关闭沙盒，重启 Crabot 后生效。')
}
