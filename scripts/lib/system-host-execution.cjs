const cliLocation = require('./cli-location.cjs')
const fs = require('node:fs')
const path = require('node:path')

// A system marker can require managed execution, but cannot prove admission.
function requiresManagedSystemExecution(installation) {
  return installation?.scope === 'system' || process.platform === 'linux'
    && (fs.existsSync('/etc/crabot/system/instances.json') || fs.existsSync('/etc/crabot/cluster.version'))
}

const personalRoot = '/opt/crabot-user-sandbox'
const personalReleases = path.join(personalRoot, 'releases')
const desktopPlatform = () => process.platform === 'darwin' || process.platform === 'win32'
const personalUnavailable = () => Object.assign(new Error(desktopPlatform()
  ? `此 ${process.platform === 'win32' ? 'Windows' : 'Mac'} 个人安装的工具需要原生沙盒，请在管理后台核对执行保护。`
  : '此 Linux 个人安装的工具需要受管执行保护，请在管理后台重新核验。'), {
  code: 'CRABOT_EXECUTION_UNAVAILABLE',
})

function hasReleaseLayout(coreRoot) {
  return path.basename(path.dirname(coreRoot)) === 'releases' && /^[a-f0-9]{64}$/.test(path.basename(coreRoot))
    || fs.existsSync(path.join(coreRoot, 'core-release.json')) || fs.existsSync(path.join(coreRoot, 'core-files.json'))
}

function requiresManagedPersonalWork(coreRoot, installation) {
  if (desktopPlatform()) {
    const selected = installation === undefined ? cliLocation.assertSelectedCli(coreRoot) : installation
    if (selected) return selected.scope === 'user' || selected.scope === 'desktop'
    const canonical = fs.realpathSync(coreRoot)
    if (process.platform === 'darwin' && require('./mac-app-binding.cjs').macAppPathForCore(canonical)) return true
    if (hasReleaseLayout(canonical)) throw personalUnavailable()
    return false
  }
  if (process.platform !== 'linux') return false
  // A missing selection in the reserved location must never select a host tool.
  if (path.dirname(coreRoot) !== personalReleases) {
    const canonical = installation?.coreRoot ?? fs.realpathSync(coreRoot)
    if (path.dirname(canonical) !== personalReleases) return false
  }
  const selected = installation === undefined ? cliLocation.assertSelectedCli(coreRoot) : installation
  if (!selected?.selected || selected.scope !== 'user' || selected.root !== personalRoot) throw personalUnavailable()
  return true
}

function requiresManagedWork(coreRoot) {
  const installation = cliLocation.assertSelectedCli(coreRoot)
  return requiresManagedSystemExecution(installation) || requiresManagedPersonalWork(coreRoot, installation)
}

/** The caller supplies its own installed program root, never a tool or configuration path. */
function selectedHostInstallation(coreRoot) {
  const installation = cliLocation.assertSelectedCli(coreRoot)
  if (!installation && desktopPlatform() && hasReleaseLayout(coreRoot)) throw personalUnavailable()
  if (requiresManagedSystemExecution(installation) || !installation && hasReleaseLayout(coreRoot)) {
    throw Object.assign(new Error('这项能力尚未接入系统部署的执行沙盒，当前无法使用。'), {
      code: 'CRABOT_EXECUTION_UNAVAILABLE',
    })
  }
  return installation
}

function assertHostExecutionAllowed(coreRoot) {
  const installation = selectedHostInstallation(coreRoot)
  if (requiresManagedPersonalWork(coreRoot, installation)) throw personalUnavailable()
}

module.exports = { assertHostExecutionAllowed, requiresManagedSystemExecution, requiresManagedWork, requiresManagedPersonalWork, selectedHostInstallation }
