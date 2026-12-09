// The fixed native entry selects the installation and removes caller environment and descriptors.
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { verifySystemExecutionInstallation } from './lib/system-execution-installation.mjs'
import { executionBootDiagnostic } from './lib/execution-install-diagnostics.mjs'

const root = path.resolve(fileURLToPath(new URL('../', import.meta.url)))
try {
  if (process.platform !== 'linux' || process.getuid?.() !== 0 || process.geteuid?.() !== 0 || process.argv.length !== 2) throw new Error('unverified invocation')
  const installed = await verifySystemExecutionInstallation(root)
  if (process.execPath !== installed.programs.node) throw new Error('unverified interpreter')
  // The compiled Core requires ESM dependencies loaded by preparation; finish that graph first.
  const { recoverInstalledExecutionPlatform } = await import('./lib/system-execution-prepare.mjs')
  const { installedBootInstances } = await import('../crabot-core/dist/execution-installed-boot-instances.js')
  await recoverInstalledExecutionPlatform(root, installed, installedBootInstances)
} catch (error) {
  console.error(executionBootDiagnostic(error))
  process.exitCode = 1
}
