import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createInstanceRuntime, recordMmProcess, readInstanceRuntime } from '../instance-runtime.mjs'

// Parser input only; actual deployment capacity is qualified separately.
const budget = (memory_bytes, pids) => ({ memory_bytes, pids, nano_cpus: 1000000000 })
const wire = { connections: 16, connectionsPerUid: 4, inFlight: 8, inFlightPerUid: 2, inFlightPerConnection: 2,
  frameBytes: 65536, pendingBytes: 131072, requestMs: 90000, idleMs: 120000, requestsPerSecond: 100, requestsPerUidSecond: 20 }
const profile = { version: 1, arch: 'arm64', image: 'sha256:' + 'a'.repeat(64), capacity: { memory_bytes: 1024, pids: 200 },
  platform: budget(2048, 400), infrastructure: budget(768, 120), helpers: budget(128, 32), work_parent: budget(768, 128),
  core_budget: budget(256, 64), work_baseline: { memory_bytes: 32, pids: 2 }, work_slots_per_instance: 2,
  sandbox_infrastructure: budget(128, 16), services: { control: budget(128, 24), anchor: budget(32, 4), engine: budget(256, 32),
    server: budget(128, 24), uplink: budget(32, 4) }, helper_budget: { ...budget(64, 8), nano_cpus: 500000000, timeout_ms: 30000 }, helper_concurrency: 2,
  slots_max_bytes: 32768, core_wait_ms: 90000, state_limits: { database_bytes: 1048576, journal_bytes: 2097152, record_bytes: 32768,
    records: 256, transaction_bytes: 131072, transaction_records: 32, cache_bytes: 65536, busy_ms: 100 },
  admission: { total: 4, per_instance: 2, wait_ms: 1000 },
  wire: { control: { ...wire, inFlightPerUid: 3, inFlightPerConnection: 3 }, startup: { ...wire } },
  workload: { work: { ...budget(512, 64), nano_cpus: 500000000 }, auxiliary: { ...budget(128, 16), nano_cpus: 500000000 }, runtime_bytes: 64 } }

for (const [registered, managed, material = 'valid'] of [[false, false], [true, false], ['delayed', false], [true, true],
  [true, true, 'missing'], [true, true, 'invalid']]) test('actual MM entry checks registration and avoids host venv preparation in managed mode: ' + registered + '/' + managed
    + (material === 'valid' ? '' : '/' + material), { timeout: 12_000 }, async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'crabot-mm-bootstrap-'))), data = join(root, 'data'), marker = join(root, 'would-write-data')
  mkdirSync(data); mkdirSync(join(root, 'crabot-core'))
  if (managed && material !== 'missing') writeFileSync(join(root, 'execution-profile.json'), JSON.stringify(material === 'valid' ? profile : {}))
  const entry = fileURLToPath(new URL('../../../crabot-core/dist/main.js', import.meta.url)), preload = join(root, 'preload.cjs')
  // Execute the real compiled entry, but replace the business MM and venv writer.
  // No modules, listeners, models or actual business MM run on this live host.
  writeFileSync(preload, `const Module=require('node:module'),fs=require('node:fs');const load=Module._load;Module._load=function(request,parent,...rest){if(parent?.filename===${JSON.stringify(entry)}){if(${managed}&&request==='../../scripts/lib/system-execution-control.mjs')return{verifyManagedSystemCoreStartup:async()=>({owner:{instance_id:'a'.repeat(64),runtime_id:'b'.repeat(64)}})};if(request==='./index.js')return Object.assign(class{async start(){process.exit(0)}async stop(){}},{resolvePersonalExecutionReadyCheck:()=>undefined});if(request==='./agent-venv.js')return{ensureAgentVenv(){fs.writeFileSync(process.env.TEST_MARKER,'initialized');return null}}}return load.call(this,request,parent,...rest)}`)
  const record = createInstanceRuntime({ root, dataDir: data, mmPort: 19000 })
  const child = spawn(process.execPath, ['--require', preload, entry], { cwd: join(root, 'crabot-core'), env: { ...process.env,
    DATA_DIR: data, CRABOT_INSTANCE_GENERATION: record.generation, CRABOT_PRODUCT_REQUIRED: '0', CRABOT_DEV: 'false',
    CRABOT_PORT_OFFSET: '0', CRABOT_ORPHAN_RECOVERY_INTERACTIVE: '0', TEST_MARKER: marker }, stdio: ['ignore', 'ignore', 'pipe'] })
  const exited = once(child, 'exit'); let output = ''
  child.stderr.on('data', bytes => { output = (output + bytes).slice(-4096) })
  t.after(async () => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); await exited; rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }) })
  await once(child, 'spawn')
  if (registered === 'delayed') {
    await new Promise(resolve => setTimeout(resolve, 150))
    assert.equal(existsSync(marker), false, 'A live parent is not a substitute for the exact MM registration')
  }
  if (registered) recordMmProcess(data, record.generation, child.pid)
  const [code] = await exited
  assert.equal(existsSync(marker), !!registered && !managed, output)
  assert.equal(code, registered && (!managed || material === 'valid') ? 0 : 1, output)
  if (managed && material !== 'valid') assert.match(output, /profile/)
  assert.equal(readInstanceRuntime(data).generation, record.generation)
})
