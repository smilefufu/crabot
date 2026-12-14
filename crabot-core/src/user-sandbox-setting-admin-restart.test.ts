import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { pathToFileURL } from 'node:url'
import { expect, it, vi } from 'vitest'
import type { UserSandboxChange } from 'crabot-shared/dist/user-sandbox-setting.js'
import ModuleManager from './index.js'
import { LinuxUserSandboxSettingAuthority } from './user-sandbox-setting-authority.js'

it.skipIf(process.platform === 'win32')('requires a fresh confirmation after the original Admin exits during the native prompt', async () => {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'crabot-setting-restart-')))
  const script = path.join(directory, 'admin.mjs')
  const shared = pathToFileURL(require.resolve('crabot-shared')).href
  fs.writeFileSync(script, `
    import { RpcClient, getProcessRpcPeer } from ${JSON.stringify(shared)}
    import { createHash, randomUUID } from 'node:crypto'
    const rpc = new RpcClient()
    const bearer = 'synthetic-owner-session', human = createHash('sha256').update(bearer).digest('hex')
    const call = params => rpc.callModuleManagerSensitive('admin_user_sandbox_setting', params, 'admin-web',
      { authorizationBearer: bearer, timeoutMs: 10000 })
    let change
    getProcessRpcPeer().handle(async ({ method, params, source, metadata }) => {
      if (method === 'shutdown') { setImmediate(() => process.exit(0)); return {} }
      if (method === 'verify_user_sandbox_human') {
        if (source !== 'module-manager' || metadata?.authorizationBearer !== bearer
          || params.challenge_id && params.challenge_id !== change?.challenge_id) throw Error('stale fixture session')
        return { verified:true, human_session:human }
      }
      if (method === 'fixture_new_change') {
        const before = await call({ action:'read' })
        change = { installation_id:before.installation_id, owner:before.owner, admin_runtime_id:process.env.CRABOT_MODULE_RUNTIME_ID,
          human_session:human, challenge_id:randomUUID(), expires_at:Date.now()+10000,
          desired_policy:'disabled', expected_revision:before.settings_revision }
        return change
      }
      if (method === 'fixture_setting') return call(params)
      throw Error('unknown fixture method')
    })
    await rpc.callModuleManager('register', { module_id:'admin-web', module_type:'admin', version:'1.0.0',
      protocol_version:'3.4.0', port:Number(process.env.Crabot_PORT), subscriptions:[] }, 'admin-web')
  `)

  const binding = { installation_id: randomUUID(), machine_id: 'a'.repeat(32), owner_uid: process.getuid!(), data_dir: directory }
  let firstSignal: AbortSignal | undefined, finishFirst!: () => void
  const originalPrompt = new Promise<void>(resolve => { finishFirst = resolve })
  const authenticateOwner = vi.fn(async (_change: Readonly<UserSandboxChange>, signal: AbortSignal) => {
    if (!firstSignal) { firstSignal = signal; await originalPrompt }
  })
  const manager = new ModuleManager({ port: 19999, health_check_interval: 3600, shutdown_timeout: 1, modules: [{
    module_id: 'admin-web', module_type: 'admin', entry: `"${process.execPath}" "${script}"`, cwd: directory,
    auto_start: true, auto_restart: false, start_priority: 1,
  }] }, directory, {
    transport: 'ipc',
    observeUserSandboxProtection: async () => ({ deployment_mode: 'user', state: 'not_ready', reason_codes: ['PROFILE_UNQUALIFIED'],
      observed_at: new Date().toISOString(), core_version: '1.0.0', user_sandbox: { platform: 'linux', desired_policy: 'enabled',
        running_policy: 'enabled', settings_revision: 0, owner_verification: 'available' } }),
    createUserSandboxSettingAuthority: requireCurrent => new LinuxUserSandboxSettingAuthority(directory, binding, 'enabled', {
      assertOwner() {}, requireCurrent, authenticateOwner,
    }),
  })
  const { callRuntimeControl } = require('../../scripts/lib/runtime-control.cjs')
  const { authAddress } = require('../../scripts/lib/local-auth-transport.cjs')
  const socketDirectory = path.dirname(authAddress(directory, undefined, 'runtime'))
  const call = (target: number, method: string, params: unknown) =>
    callRuntimeControl(directory, { target, method, params, source: 'fixture' }, { timeoutMs: 10000 })
  const runningAdmin = (oldPid?: number) => vi.waitFor(async () => {
    const admin = await call(19999, 'get_module', { module_id: 'admin-web' })
    expect(admin.status).toBe('running')
    expect(admin.pid).toBeGreaterThan(1)
    expect(admin.pid).not.toBe(oldPid)
    return admin
  }, { timeout: 5000 })

  try {
    await manager.start()
    const first = await runningAdmin()
    const oldChange = await call(first.port, 'fixture_new_change', {})
    const original = call(first.port, 'fixture_setting', { action: 'confirm_disable', change: oldChange }).then(
      () => 'unexpected confirmation', (error: { code: string }) => error.code,
    )
    await vi.waitFor(() => expect(firstSignal).toBeDefined())
    await call(19999, 'restart_module', { module_id: 'admin-web' })
    const second = await runningAdmin(first.pid)
    expect(await original).toBe('SERVICE_UNAVAILABLE')
    expect(firstSignal?.aborted).toBe(true)
    const invoke = (params: unknown) => call(second.port, 'fixture_setting', params)
    const next = await call(second.port, 'fixture_new_change', {})
    expect(next.admin_runtime_id).not.toBe(oldChange.admin_runtime_id)
    await expect(invoke({ action: 'confirm_disable', change: oldChange })).rejects.toMatchObject({ code: 'FORBIDDEN' })
    await expect(invoke({ action: 'confirm_disable', change: next })).rejects.toMatchObject({ code: 'NOT_READY' })
    expect(authenticateOwner).toHaveBeenCalledTimes(1)
    await expect(invoke({ action: 'read' })).resolves.toMatchObject({ desired_policy: 'enabled', settings_revision: 0 })
    finishFirst()
    const fresh = await call(second.port, 'fixture_new_change', {})
    const confirmation = await invoke({ action: 'confirm_disable', change: fresh })
    await expect(invoke({ action: 'save', change: fresh, confirmation })).resolves.toMatchObject({
      desired_policy: 'disabled', running_policy: 'enabled', settings_revision: 1,
    })
    expect(authenticateOwner).toHaveBeenCalledTimes(2)
    const saved = JSON.parse(fs.readFileSync(path.join(directory, 'user-sandbox-setting.json'), 'utf8'))
    expect(saved.last_challenge_id).toBe(fresh.challenge_id)
    expect(saved.settings_revision).toBe(1)
  } finally {
    finishFirst()
    try { await manager.stop() } finally {
      fs.rmdirSync(socketDirectory)
      fs.rmSync(directory, { recursive: true, force: true })
    }
  }
}, 20000)
