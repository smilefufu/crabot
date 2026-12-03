const { assertSelectedCli } = require('./cli-location.cjs')
const { existsSync } = require('node:fs')
const path = require('node:path')

/** The caller supplies its own installed program root, never a tool or configuration path. */
function assertHostExecutionAllowed(coreRoot) {
  const installation = assertSelectedCli(coreRoot)
  const sealed = (path.basename(path.dirname(coreRoot)) === 'releases' && /^[a-f0-9]{64}$/.test(path.basename(coreRoot)))
    || existsSync(path.join(coreRoot, 'core-release.json')) || existsSync(path.join(coreRoot, 'core-files.json'))
  if (installation?.scope === 'system' || !installation && sealed) {
    throw Object.assign(new Error('这项能力尚未接入系统部署的执行沙盒，当前无法使用。'), {
      code: 'CRABOT_EXECUTION_UNAVAILABLE',
    })
  }
}

module.exports = { assertHostExecutionAllowed }
