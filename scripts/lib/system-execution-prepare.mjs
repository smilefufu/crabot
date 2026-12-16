// Employee maintenance and conversion stay behind this explicit system-mode adapter.
import { prepareExecutionPlatformForInstallation, recoverExecutionPlatformForInstallation } from './execution-platform-prepare.mjs'

export { parseExecutionInstallUnitFacts, executionInstallObjectCounts, executionHostCpuCount,
  waitForExecutionServiceVerification, waitForExecutionControlPublication, assertExecutionHostReserve,
  assertInitialExecutionHost, assertSystemWorkspaceMountSupport, handoffSystemExecutionPlatform as handoffInstalledExecutionPlatform,
  prepareConvertedSystemExecutionPlatform as prepareConvertedExecutionPlatform } from './execution-platform-prepare.mjs'

function systemInstallation(installed) {
  if (installed?.deployment_mode !== undefined && installed.deployment_mode !== 'system') {
    throw Object.assign(new Error('固定 system 准备入口无法核验。'), { code: 'CRABOT_EXECUTION_INSTALL_UNVERIFIED' })
  }
  return { ...installed, deployment_mode: 'system' }
}
export async function prepareInstalledExecutionPlatform(root, installed) {
  return prepareExecutionPlatformForInstallation(root, systemInstallation(installed))
}
export async function recoverInstalledExecutionPlatform(root, installed, recoverInstances) {
  return recoverExecutionPlatformForInstallation(root, systemInstallation(installed), recoverInstances)
}
