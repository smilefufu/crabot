// A local test child, never a Crabot instance. No modules, models or production data.
import { createServer } from 'node:http'
import { writeFileSync, existsSync } from 'node:fs'
// A failed fixture setup must not leave its fake HTTP server holding test pipes.
process.once('disconnect', () => { void finish() })
let privateControl, mmLockFile, releaseMmLock
async function finish() {
  await privateControl?.close()
  if (mmLockFile) releaseMmLock?.(mmLockFile)
  process.exit(0)
}
let stopping = false
function stop() {
  if (stopping) return
  stopping = true
  writeFileSync(process.env.TEST_MARKER, 'graceful')
  const delay = Number(process.env.TEST_STOP_DELAY || 100)
  console.log('FIXTURE_SHUTDOWN ' + JSON.stringify({ delay_ms: delay }))
  setTimeout(() => { void finish() }, delay)
}
process.on('message', message => {
  if (message?.type === 'crabot-shutdown' && message.generation === process.env.CRABOT_INSTANCE_GENERATION) stop()
})
createServer((request, response) => {
  let body = ''
  request.on('data', chunk => { body += chunk })
  request.on('end', () => {
    // Admin Web has no GET /health endpoint; an unbuilt source UI returns 404.
    if (request.method === 'GET' && request.url === '/health') {
      response.writeHead(404).end('Web UI not found')
    } else if (request.method === 'GET' && request.url === '/api/auth/me') {
      if (process.env.TEST_DISABLE_AUTH_ME === '1') { response.writeHead(503).end('{}'); return }
      response.writeHead(401, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: 'Unauthorized' }))
    } else if (request.url === '/shutdown') {
      const input = JSON.parse(body)
      const valid = input.params?.expected_generation === process.env.CRABOT_INSTANCE_GENERATION
      response.writeHead(valid ? 200 : 409).end(JSON.stringify({ success: valid }))
      if (valid) stop()
    } else if (request.url === '/list_modules') {
      if (process.env.TEST_MODULES_UNAVAILABLE && existsSync(process.env.TEST_MODULES_UNAVAILABLE)) { response.writeHead(503).end('{}'); return }
      response.end(JSON.stringify({ success: true, data: { modules: [{ module_id: 'admin-web', status: process.env.TEST_ADMIN_STATUS || 'running', port: 23456 }] } }))
    } else response.end(JSON.stringify({ success: true, data: { status: process.env.TEST_HEALTH_STATUS || 'healthy' } }))
  })
}).listen(Number(process.env.TEST_PORT), '127.0.0.1', () => { if (!process.env.TEST_RUNTIME_CONTROL) writeFileSync(process.env.TEST_READY, 'ready') })

if (process.env.TEST_RUNTIME_CONTROL) {
  const { verifyManagedMmStartup } = await import(new URL('./mm-startup.cjs', process.env.TEST_RUNTIME_CONTROL))
  verifyManagedMmStartup({root:process.env.TEST_CORE_ROOT,dataDir:process.env.TEST_DATA_DIR,generation:process.env.CRABOT_INSTANCE_GENERATION})
  if (process.env.TEST_DATA_DIR && process.env.CRABOT_INSTANCE_GENERATION) {
    const runtimeRecord = (await import(new URL('./instance-runtime-record.cjs', process.env.TEST_RUNTIME_CONTROL))).default
    releaseMmLock = runtimeRecord.releaseInstanceLock
    mmLockFile = runtimeRecord.acquireInstanceLock(process.env.TEST_DATA_DIR, 'mm', process.env.CRABOT_INSTANCE_GENERATION)
    process.once('exit', () => releaseMmLock(mmLockFile))
  }
  const { startRuntimeControl } = await import(process.env.TEST_RUNTIME_CONTROL)
  privateControl = await startRuntimeControl({ dataDir: process.env.TEST_DATA_DIR, root: process.env.TEST_CORE_ROOT, target: Number(process.env.TEST_PORT), dispatch(call) {
    if (call.method === 'health') return { status: process.env.TEST_HEALTH_STATUS || 'healthy' }
    if (call.method === 'list_modules') {
      if (process.env.TEST_MODULES_UNAVAILABLE && existsSync(process.env.TEST_MODULES_UNAVAILABLE)) throw new Error('Unavailable')
      return { modules: [{ module_id: 'admin-web', status: process.env.TEST_ADMIN_STATUS || 'running', port: 23456 }] }
    }
    if (call.method === 'shutdown' && call.params.expected_generation === process.env.CRABOT_INSTANCE_GENERATION) { stop(); return {} }
    throw new Error('Unknown fixture call')
  } })
  writeFileSync(process.env.TEST_READY, 'ready')
}
