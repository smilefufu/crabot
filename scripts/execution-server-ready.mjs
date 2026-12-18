// Fixed read-only readiness probe. The installer enters the verified private network before launching it.
import { ExecutionOpenSandboxClient } from '../crabot-core/dist/execution-opensandbox-client.js'
import { assertExecutionManagementListener } from '../crabot-core/dist/execution-linux-network.js'
import { PrivateExecutionJournal } from '../crabot-core/dist/private-execution-journal.js'

const [pidText, windowText] = process.argv.slice(2)
const pid = Number(pidText), window = Number(windowText), port = 18011
const deadline = performance.now() + window

try {
  if (process.platform !== 'linux' || process.getuid?.() !== 0 || process.geteuid?.() !== 0 || process.argv.length !== 4
    || !/^[1-9][0-9]{0,9}$/.test(pidText ?? '') || pid < 2 || pid > 2147483647
    || !/^[1-9][0-9]{0,4}$/.test(windowText ?? '') || window > 90000) throw new Error('unverified invocation')
  for (;;) {
    try { assertExecutionManagementListener(pid, port);break }
    catch (error) {
      if (error?.reason !== 'SERVER_LISTENER_MISSING' || performance.now() + 100 >= deadline) throw error
      await new Promise(resolve => setTimeout(resolve, 100))
    }
  }
  const key = new PrivateExecutionJournal('/var/lib/crabot-execution', 'platform-key.json', 1024).initial
  if (Object.keys(key).sort().join(',') !== 'api_key,version' || key.version !== 1 || !/^[a-f0-9]{64}$/.test(key.api_key))
    throw new Error('unverified platform key')
  const timeoutMs = Math.floor(Math.min(5000, deadline - performance.now()))
  if (timeoutMs < 1) throw new Error('management readiness timed out')
  const client = new ExecutionOpenSandboxClient({ port, apiKey: key.api_key,
    engineSocket: '/run/crabot-execution-engine/engine.sock', timeoutMs, maxResponseBytes: 65536, maxRequests: 1 })
  try {
    await client.verifyManagement()
    assertExecutionManagementListener(pid, port)
  } finally { client.close() }
} catch {
  process.exitCode = 1
}
