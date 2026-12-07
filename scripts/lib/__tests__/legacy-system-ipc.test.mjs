import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import { tmpdir, userInfo } from 'node:os'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import identity from '../process-identity.cjs'
import { withVerifiedLegacySystemIpc } from '../legacy-system-ipc.mjs'
import { discoverLegacySystemDeployment } from '../legacy-system-runtime.mjs'
import { stopFencedLegacySystemInstance } from '../legacy-system-stop.mjs'

const options = { skip: process.platform === 'win32' || process.getuid() === 0, timeout: 15000 }

async function fixture(t) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'crabot-preview-ipc-')))
  const dataDir = path.join(root, 'custom data'), audit = path.join(root, 'rpc.jsonl')
  const main = path.join(root, 'crabot-core/dist/main.js'), supervisor = path.join(root, 'scripts/supervisor.mjs')
  for (const dir of [path.dirname(main), path.dirname(supervisor), path.join(root, 'crabot-agent'), path.join(dataDir, 'agent')]) {
    await fs.mkdir(dir, { recursive: true, mode: 0o700 })
  }
  const release = { version: 'v2026.12.4.1', installRoot: root, code_fingerprint: 'a'.repeat(64) }
  const generation = randomUUID(), account = { uid: process.getuid(), user: userInfo().username, data_binding: 'unverified',
    manifest_fingerprint: 'b'.repeat(64), code_fingerprint: release.code_fingerprint, install_root: root, port_offset: 100 }
  const env = { DATA_DIR: dataDir, CRABOT_INSTANCE_GENERATION: generation, FIXTURE_OTHER: 'synthetic-unrelated-value' }

  // Use real parent/child argv, a private runtime socket and an isolated fixture dispatcher.
  const runtime = fileURLToPath(new URL('../runtime-control.cjs', import.meta.url))
  await fs.writeFile(main, `
    const fs = require('node:fs')
    const control = require(${JSON.stringify(runtime)})
    process.once('message', async () => {
      const server = await control.startRuntimeControl({
        dataDir: process.env.DATA_DIR, root: ${JSON.stringify(root)}, target: 19100,
        dispatch({method, params}) {
          fs.appendFileSync(${JSON.stringify(audit)}, JSON.stringify({method, params}) + '\\n')
          if (method === 'get_module_definition') return { definition: { module_id: 'crabot-agent',
            cwd: ${JSON.stringify(path.join(root, 'crabot-agent'))}, env: { DATA_DIR: process.env.DATA_DIR,
              CRABOT_AGENT_DATA_DIR: process.env.DATA_DIR + '/agent', CRABOT_PORT_OFFSET: '100' } } }
          if (method !== 'shutdown' || params.expected_generation !== process.env.CRABOT_INSTANCE_GENERATION) throw Error('unexpected fixture request')
          setTimeout(async () => { await server.close(); process.exit(0) }, 40)
          return {}
        },
      })
      process.send({ ready: true })
    })
  `)
  await fs.writeFile(supervisor, `
    import { spawn } from 'node:child_process'
    import { createInstanceRuntime, recordMmProcess, clearInstanceRuntime } from ${JSON.stringify(new URL('../instance-runtime.mjs', import.meta.url).href)}
    const dataDir = process.env.DATA_DIR, generation = process.env.CRABOT_INSTANCE_GENERATION
    createInstanceRuntime({ dataDir, generation, root: ${JSON.stringify(root)}, mmPort: 19100 })
    const child = spawn(process.execPath, [${JSON.stringify(main)}], { env: process.env, stdio: ['ignore', 'ignore', 'inherit', 'ipc'] })
    child.on('message', message => { if (process.connected) process.send(message) })
    child.on('exit', code => { clearInstanceRuntime(dataDir, generation); process.exit(code ?? 1) })
    process.on('message', () => child.kill())
    recordMmProcess(dataDir, generation, child.pid)
    child.send('fixture-ready')
  `)
  const controller = spawn(process.execPath, [supervisor], { env, stdio: ['ignore', 'ignore', 'inherit', 'ipc'] })
  t.after(async () => {
    if (controller.exitCode === null && controller.signalCode === null) {
      const exit = once(controller, 'exit', { signal: AbortSignal.timeout(5000) })
      if (controller.connected) controller.send('fixture-cleanup')
      await exit
    }
    await fs.rm(root, { recursive: true, force: true })
  })
  assert.equal((await once(controller, 'message', { signal: AbortSignal.timeout(5000) }))[0].ready, true)
  const context = { release, port_offset_hint: 100 }, recordPath = path.join(dataDir, 'instance-runtime.json')
  const launch = Buffer.from(Object.entries(env).map(([key, value]) => key + '=' + value + '\0').join(''))
  const bind = (root, use, choices) => withVerifiedLegacySystemIpc(root, use, { ...choices, readEnvironment: () => launch })
  // Linux uses the actual /proc launch environment. macOS exercises the exact
  // parser and verified kernel peer with the same synthetic launch bytes.
  const runtimeOptions = { observeAccount: async () => account, ...(process.platform === 'linux' ? {} : { observeProcesses: bind }) }
  const calls = async () => (await fs.readFile(audit, 'utf8').catch(error => {
    if (error.code === 'ENOENT') return ''
    throw error
  })).trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
  return { root, dataDir, generation, context, controller, recordPath, launch, runtimeOptions, calls }
}

test('original preview IPC preserves a custom directory and stops only the observed generation', options, async t => {
  const f = await fixture(t)
  t.mock.method(identity, 'listListeningTcpPorts', () => assert.fail('preview IPC must not inspect TCP listeners'))
  const observed = await discoverLegacySystemDeployment(f.context, f.runtimeOptions)
  assert.equal(observed.data_dir, f.dataDir)
  assert.equal(observed.controller.pid, f.controller.pid)
  assert.equal(observed.mm.parent, f.controller.pid)
  assert.doesNotMatch(JSON.stringify(observed), /synthetic-unrelated-value/)
  assert.deepEqual(await stopFencedLegacySystemInstance(f.context, { expected: observed, runtimeOptions: f.runtimeOptions, timeoutMs: 5000 }),
    { state: 'stopped', request_acknowledged: true })
  assert.deepEqual((await f.calls()).map(call => call.method), ['get_module_definition', 'get_module_definition', 'shutdown'])
  assert.deepEqual((await f.calls()).at(-1).params, { expected_generation: f.generation })
})

test('ambiguous launch bytes and a mismatched original runtime record stop before querying IPC', options, async t => {
  const f = await fixture(t), use = () => assert.fail('must establish the original preview binding first')
  for (const bytes of [Buffer.concat([f.launch, Buffer.from('DATA_DIR=/duplicate\0')]), Buffer.from('FIXTURE_OTHER=synthetic-unrelated-value\0'),
    Buffer.from('DATA_DIR=/example\0CRABOT_INSTANCE_GENERATION=invalid\0'), f.launch.subarray(0, -1), Buffer.alloc(6 * 1024 * 1024 + 1)]) {
    await assert.rejects(withVerifiedLegacySystemIpc(f.root, use, { mmPort: 19100, readEnvironment: () => bytes }),
      { code: 'CRABOT_LEGACY_SYSTEM_IPC_LAUNCH' })
  }
  const record = JSON.parse(await fs.readFile(f.recordPath, 'utf8'))
  for (const change of [{ generation: randomUUID() }, { install_root: '/fixture-other-install' }, { mm_port: 19101 },
    { controller: { ...record.controller, started: 'fixture-stale' } }]) {
    await fs.writeFile(f.recordPath, JSON.stringify({ ...record, ...change }))
    await assert.rejects(withVerifiedLegacySystemIpc(f.root, use, { mmPort: 19100, readEnvironment: () => f.launch }),
      { code: 'CRABOT_LEGACY_SYSTEM_IPC_RECORD' })
  }
  assert.deepEqual(await f.calls(), [])
})
