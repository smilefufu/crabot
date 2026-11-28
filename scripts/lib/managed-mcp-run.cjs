'use strict'

const path = require('node:path')
const { constants } = require('node:os')
const { spawn } = require('node:child_process')
const { prepareManagedMcp } = require('./managed-mcp-prepare.cjs')
const { validateManagedMcp } = require('./managed-mcp-config.cjs')

// This entry is executed only inside the original MCP work domain, never by Admin.
async function runManagedMcp(root, dataDir, argv, dependencies = {}) {
  const [id, managed_runtime, command, ...args] = argv
  const config = { id, managed_runtime, command, args }
  validateManagedMcp(config)
  if (!managed_runtime || typeof id !== 'string' || !id) throw new Error('Invalid managed MCP launch')
  const prepared = (dependencies.prepare ?? prepareManagedMcp)(root, dataDir, config)
  const child = (dependencies.spawn ?? spawn)(prepared.command, [...prepared.args, ...args], {
    cwd: '/workspace', env: { ...process.env, ...prepared.env }, stdio: 'inherit',
  })
  return new Promise((resolve, reject) => {
    const interrupt = () => child.kill('SIGINT'), terminate = () => child.kill('SIGTERM')
    process.on('SIGINT', interrupt);process.on('SIGTERM', terminate)
    const finish = () => { process.off('SIGINT', interrupt);process.off('SIGTERM', terminate) }
    child.once('error', error => { finish();reject(error) })
    child.once('exit', (code, signal) => { finish();resolve(signal ? 128 + (constants.signals[signal] ?? 1) : code ?? 1) })
  })
}

module.exports = { runManagedMcp }
if (require.main === module) {
  runManagedMcp(path.resolve(__dirname, '../..'), '/workspace/.crabot-mcp', process.argv.slice(2))
    .then(code => { process.exitCode = code })
    .catch(() => { process.stderr.write('CRABOT_MCP_ENV_PREPARE_FAILED\n');process.exitCode = 1 })
}
