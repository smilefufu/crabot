// Run in a short-lived process so validation never pins a target Windows DLL.
const assert = require('node:assert/strict')
const path = require('node:path')
const native = require(path.join(process.argv[2], 'crabot-native.node'))
for (const name of ['inspectProcess', 'listProcessIds', 'listChildProcessIds', 'isProcessExited',
  'terminateProcessGeneration', 'tryFileLock', 'releaseFileLock', 'inspectProcessArguments', 'listListeningTcpPorts']) {
  assert.equal(typeof native[name], 'function', 'Native API missing: ' + name)
}
const self = native.inspectProcess(process.pid)
assert.equal(self.pid, process.pid)
assert.ok(self.owner && self.started && self.executable)
if (process.platform === 'linux') {
  const subject = require(path.join(process.argv[2], 'crabot-owner-subject.node'))
  for (const name of ['open', 'describe', 'close']) assert.equal(typeof subject[name], 'function', 'Owner subject API missing: ' + name)
  assert.throws(() => subject.describe({}), { code: 'CRABOT_OWNER_SUBJECT' })
  assert.throws(() => subject.close({}), { code: 'CRABOT_OWNER_SUBJECT' })
}
if (process.platform === 'darwin') {
  const { spawnSync } = require('node:child_process')
  const result = spawnSync(path.join(process.argv[2], 'crabot-user-sandbox-owner'), ['--probe'], {
    env: { PATH: '/usr/bin:/bin' }, encoding: 'utf8', timeout: 10000, killSignal: 'SIGKILL', maxBuffer: 8192,
  })
  assert.equal(result.status, 0, 'Owner authentication helper probe failed')
  const ready = JSON.parse(result.stdout)
  assert.equal(ready.stage, 'ready')
  assert.equal(ready.version, 1)
  assert.equal(ready.subject.parent_pid, process.pid)
  assert.equal(ready.subject.parent_started, self.started)
  assert.equal(ready.subject.owner_uid, Number(self.owner))
}
