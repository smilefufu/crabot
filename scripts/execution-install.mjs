// Fixed native Root entry: no native/third-party import before complete installation verification.
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { verifySystemExecutionInstallation } from './lib/system-execution-installation.mjs'
import { executionInstallDiagnostic } from './lib/execution-install-diagnostics.mjs'

const root = path.resolve(fileURLToPath(new URL('../', import.meta.url)))
try {
  if (process.platform !== 'linux' || process.getuid?.() !== 0 || process.geteuid?.() !== 0 || process.argv.length !== 2) throw new Error('unverified invocation')
  const installed = await verifySystemExecutionInstallation(root)
  if (process.execPath !== installed.programs.node) throw new Error('unverified interpreter')
  const { prepareInstalledExecutionPlatform } = await import('./lib/system-execution-prepare.mjs')
  await prepareInstalledExecutionPlatform(root, installed)
} catch (error) {
  console.error(executionInstallDiagnostic(error, root))
  process.exitCode = 1
}
