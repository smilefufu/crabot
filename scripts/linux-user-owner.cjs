// The Root service independently verifies the process and its login session.
// This ordinary user process only holds the original bus connection until EOF.
'use strict'

if (process.platform !== 'linux' || process.argv.length !== 2 || process.execArgv.length
  || !process.getuid() || process.getuid() !== process.geteuid() || process.stdin.isTTY) process.exit(1)

try {
  const subject = require('../crabot-native/build/Release/crabot-owner-subject.node')
  const handle = subject.open()
  const finish = code => {
    try { subject.close(handle) } catch { code = 1 }
    process.exit(code)
  }
  const fail = () => finish(1)
  process.stdout.once('error', fail)
  process.stdin.once('error', fail)
  process.stdin.once('data', fail)
  process.stdin.once('end', () => finish(0))
  setTimeout(fail, 60_000)
  process.stdout.write(JSON.stringify(subject.describe(handle)) + '\n')
} catch {
  process.exit(1)
}
