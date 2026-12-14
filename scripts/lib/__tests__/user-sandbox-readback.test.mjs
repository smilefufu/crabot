import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { createInstanceRuntime, recordMmProcess } from '../instance-runtime.mjs'
import { readLocalUserSandboxStatus, userSandboxStatusMessage } from '../user-sandbox-readback.mjs'

const release = resolve(fileURLToPath(new URL('../../..', import.meta.url)))
const off = {
  deployment_mode: 'user', core_version: '1.2.3', observed_at: '2026-12-04T00:00:00.000Z',
  state: 'not_ready', reason_codes: [], user_sandbox: {
    platform: process.platform, running_policy: 'disabled', desired_policy: 'enabled', settings_revision: 9,
    owner_verification: 'available',
  },
}

test('the same-owner readback follows only the original registered process generation', { timeout: 10_000 }, async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'crabot-sandbox-status-'))
  t.after(() => rm(dataDir, { recursive: true, force: true }))
  const mmPort = 19992
  const record = createInstanceRuntime({ dataDir, root: release, mmPort })
  const source = `
    const { startRuntimeControl } = require(${JSON.stringify(join(release, 'scripts/lib/runtime-control.cjs'))})
    process.once('message', async () => {
      const server = await startRuntimeControl({
        dataDir: ${JSON.stringify(dataDir)}, root: ${JSON.stringify(release)}, target: ${mmPort},
        dispatch(call) {
          if (call.method !== 'get_local_user_sandbox_status' || Object.keys(call.params).length !== 0) throw new Error('Unexpected read')
          return ${JSON.stringify(off)}
        },
      })
      process.on('disconnect', async () => { await server.close() })
      process.send('ready')
    })
  `
  const child = spawn(process.execPath, ['--input-type=commonjs', '-e', source], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] })
  const exited = once(child, 'exit')
  try {
    await once(child, 'spawn')
    recordMmProcess(dataDir, record.generation, child.pid)
    const ready = once(child, 'message', { signal: AbortSignal.timeout(3000) })
    child.send('start')
    const [message] = await ready
    assert.equal(message, 'ready')
    assert.deepEqual(await readLocalUserSandboxStatus(dataDir, record.generation, release), off)
    assert.equal(await readLocalUserSandboxStatus(dataDir, record.generation, join(release, 'scripts')), null)
    assert.equal(await readLocalUserSandboxStatus(dataDir, 'not-the-original-generation', release), null)
    child.disconnect()
    assert.deepEqual(await exited, [0, null])
    assert.equal(await readLocalUserSandboxStatus(dataDir, record.generation, release), null)
  } finally {
    if (child.connected) child.disconnect()
    if (child.exitCode === null && child.signalCode === null) child.kill()
    await exited.catch(() => {})
  }
})

test('human status only reports a verified stop and preserves an unreadable runtime for repair', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'crabot-sandbox-status-'))
  t.after(() => rm(dataDir, { recursive: true, force: true }))
  function status(...args) {
    const result = spawnSync(process.execPath, [join(release, 'scripts/status.mjs'), ...args], {
      env: { ...process.env, DATA_DIR: dataDir, HOME: dataDir, USERPROFILE: dataDir, CRABOT_PORT_OFFSET: '0' },
      encoding: 'utf8', timeout: 10_000,
    })
    assert.equal(result.status, 0, result.stderr)
    return result.stdout
  }
  assert.match(status(), /Modules: instance not running/)
  createInstanceRuntime({ dataDir, root: release, mmPort: 19992 })
  assert.match(status(), /正在启动.*沙盒状态暂时无法核验/)
  const file = join(dataDir, 'instance-runtime.json')
  await writeFile(file, '{')
  const display = status()
  assert.match(display, /无法核验实例.*沙盒.*crabot status/)
  assert.doesNotMatch(display, /instance not running|已启用沙盒|沙盒已关闭/)
  const json = JSON.parse(status('--json'))
  assert.equal(json.running, false)
  assert.equal(json.modules, null)
  assert.equal(await readFile(file, 'utf8'), '{')
})

test('distinguishes the active opt-out, preference awaiting restart and a failed check', () => {
  assert.match(userSandboxStatusMessage(off), /^⚠ 沙盒已关闭。.*已保存开启沙盒/)
  const pending = { ...off, state: 'ready',
    user_sandbox: { ...off.user_sandbox, running_policy: 'enabled', desired_policy: 'disabled' } }
  assert.match(userSandboxStatusMessage(pending), /^新任务已启用沙盒。.*已保存关闭沙盒/)
  assert.match(userSandboxStatusMessage(null), /^沙盒状态暂时无法核验/)
  assert.match(userSandboxStatusMessage({ ...off, user_sandbox: { ...off.user_sandbox, running_policy: 'enabled' } }), /^沙盒未就绪/)
})
