const cliLocation = require('./cli-location.cjs')
const fs = require('node:fs')
const path = require('node:path')

// A system marker can require managed execution, but cannot prove admission.
function requiresManagedSystemExecution(installation) {
  return installation?.scope === 'system' || process.platform === 'linux'
    && (fs.existsSync('/etc/crabot/system/instances.json') || fs.existsSync('/etc/crabot/cluster.version'))
}

function unavailable() {
  return Object.assign(new Error('无法核验当前个人安装，请从原安装检查程序和数据位置后重试。'), {
    code: 'CRABOT_EXECUTION_UNAVAILABLE',
  })
}

function hasReleaseLayout(coreRoot) {
  return path.basename(path.dirname(coreRoot)) === 'releases' && /^[a-f0-9]{64}$/.test(path.basename(coreRoot))
    || fs.existsSync(path.join(coreRoot, 'core-release.json')) || fs.existsSync(path.join(coreRoot, 'core-files.json'))
}

// A detached release is never a source checkout. App and DEB carry a separate desktop binding.
function selectedPersonalProgram(coreRoot, installation, dataDir) {
  if (installation) {
    if (installation.selected !== true || !['user', 'desktop'].includes(installation.scope)) throw unavailable()
    return installation
  }
  if (path.basename(path.dirname(coreRoot)) === 'releases' && hasReleaseLayout(coreRoot)) throw unavailable()
  const root = fs.realpathSync(coreRoot)
  if (process.platform === 'darwin') {
    const mac = require('./mac-app-binding.cjs')
    const app = mac.macAppPathForCore(root)
    if (app) {
      const bound = mac.readMacAppBinding()
      if (mac.macAppForCore(root) !== app || bound?.app_path !== app
        || require('./desktop-management.cjs').requireExistingDataRoot(bound.data_dir) !== dataDir) throw unavailable()
      return bound
    }
  }
  if (process.platform === 'linux') {
    const ubuntu = require('./ubuntu-app-binding.cjs')
    if (ubuntu.ubuntuAppForCore(root)) {
      const bound = ubuntu.requireUbuntuAppBinding({ coreRoot: root })
      if (bound.data_dir !== dataDir) throw unavailable()
      return bound
    }
  }
  if (hasReleaseLayout(root)) throw unavailable()
  return null
}

function requiresManagedWork(coreRoot) {
  const installation = cliLocation.assertSelectedCli(coreRoot)
  if (requiresManagedSystemExecution(installation)) return true
  selectedPersonalProgram(coreRoot, installation, process.env.DATA_DIR)
  return false
}

/** The caller supplies its own installed program root, never a tool or configuration path. */
function selectedHostInstallation(coreRoot, dataDir = process.env.DATA_DIR) {
  const installation = cliLocation.assertSelectedCli(coreRoot)
  if (requiresManagedSystemExecution(installation)) {
    throw Object.assign(new Error('这项能力尚未接入系统部署的执行沙盒，当前无法使用。'), {
      code: 'CRABOT_EXECUTION_UNAVAILABLE',
    })
  }
  return selectedPersonalProgram(coreRoot, installation, dataDir)
}

function assertHostExecutionAllowed(coreRoot, dataDir) {
  selectedHostInstallation(coreRoot, dataDir)
}

module.exports = { assertHostExecutionAllowed, requiresManagedSystemExecution, requiresManagedWork, selectedHostInstallation }
