const { assertSelectedCli } = require('./cli-location.cjs')
const fs = require('node:fs')
const path = require('node:path')

// A system marker can require managed execution, but cannot prove admission.
function requiresManagedSystemExecution(installation) {
  return installation?.scope === 'system' || process.platform === 'linux'
    && (fs.existsSync('/etc/crabot/system/instances.json') || fs.existsSync('/etc/crabot/cluster.version'))
}

/** The caller supplies its own installed program root, never a tool or configuration path. */
function selectedHostInstallation(coreRoot) {
  const installation = assertSelectedCli(coreRoot)
  const sealed = (path.basename(path.dirname(coreRoot)) === 'releases' && /^[a-f0-9]{64}$/.test(path.basename(coreRoot)))
    || fs.existsSync(path.join(coreRoot, 'core-release.json')) || fs.existsSync(path.join(coreRoot, 'core-files.json'))
  if (requiresManagedSystemExecution(installation) || !installation && sealed) {
    throw Object.assign(new Error('这项能力尚未接入系统部署的执行沙盒，当前无法使用。'), {
      code: 'CRABOT_EXECUTION_UNAVAILABLE',
    })
  }
  return installation
}

function assertHostExecutionAllowed(coreRoot) {
  selectedHostInstallation(coreRoot)
}

module.exports = { assertHostExecutionAllowed, requiresManagedSystemExecution, selectedHostInstallation }
