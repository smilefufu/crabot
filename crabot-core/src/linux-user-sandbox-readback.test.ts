import fs from 'node:fs'
import { createHash } from 'node:crypto'
import { afterEach, expect, it, vi } from 'vitest'
import { isExecutionProtectionStatus } from 'crabot-shared/dist/execution-protection-status.js'
import { unpreparedUserSandbox } from './user-sandbox-startup.js'

const connect = vi.hoisted(() => vi.fn())
vi.mock('./execution-control-client.js', () => ({ connectExecutionControl: connect }))
afterEach(() => { vi.restoreAllMocks(); connect.mockReset() })

function fixture() {
  const data = '/home/test/data', id = 'a'.repeat(64), root = '/opt/crabot-user-sandbox'
  const coreRoot = root + '/releases/' + id
  const cli = require('../../scripts/lib/cli-location.cjs'), native = require('../../scripts/lib/process-identity.cjs')
  vi.spyOn(process, 'platform', 'get').mockReturnValue('linux')
  vi.spyOn(process, 'getuid').mockReturnValue(1000)
  vi.spyOn(process, 'geteuid').mockReturnValue(1000)
  const selected = vi.spyOn(cli, 'assertSelectedCli').mockReturnValue({ root, id, coreRoot, scope: 'user' })
  vi.spyOn(cli, 'readCoreVersion').mockReturnValue('1.2.3')
  const boot = 'abcd0000-0000-4000-8000-000000000001'
  const peer = { pid: process.pid, parent: process.ppid, owner: '1000', started: 'start', executable: coreRoot + '/node' }
  vi.spyOn(native, 'inspectProcess').mockReturnValue(peer)
  const readFile = fs.readFileSync
  vi.spyOn(fs, 'readFileSync').mockImplementation(((name: string, ...args: unknown[]) =>
    name === '/proc/sys/kernel/random/boot_id' ? boot + '\n' : Reflect.apply(readFile, fs, [name, ...args])) as typeof fs.readFileSync)
  const hash = (...parts: string[]) => createHash('sha256').update(parts.join('\0')).digest('hex')
  const runtime = { instance_id: hash('1000', data), runtime_id: hash(boot, '1000', String(peer.pid), 'start') }
  const setting = { installation_id: '11111111-1111-4111-8111-111111111111', owner: '1000', running_policy: 'enabled',
    desired_policy: 'disabled', settings_revision: 3 }
  const status = { owner: runtime, state: 'not_ready', reason_codes: ['BACKEND_UNAVAILABLE'] }
  const call = vi.fn(async ({ method }) => method === 'read_user_sandbox_setting' ? { runtime, setting } : status)
  const close = vi.fn()
  connect.mockResolvedValue({ call, close })
  const protection = unpreparedUserSandbox(coreRoot, data)!
  return { protection, runtime, setting, status, call, close, selected }
}

const test = it.skipIf(process.platform === 'win32')
test('paces each fresh personal readiness check before opening Root and leaves capacity for work', async () => {
  const f = fixture()
  f.status.state = 'ready'; f.status.reason_codes = []
  const work = (await f.protection.bindProtectedWork!())!
  const opened: number[] = []
  vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] })
  try {
    connect.mockImplementation(async () => {
      opened.push(performance.now())
      return { call: f.call, close: f.close }
    })
    const burst = Promise.allSettled(Array.from({ length: 8 }, () => work.assertReady()))
    await vi.advanceTimersByTimeAsync(600)
    const results = await burst
    expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(4)
    expect(opened).toEqual([0, 200, 400, 600])
    for (const r of results) if (r.status === 'rejected') expect(r.reason.code).toBe('SERVICE_UNAVAILABLE')
    const verify = work.assertReady()
    const refused = expect(verify).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' })
    await vi.advanceTimersByTimeAsync(199)
    expect(opened).toHaveLength(4)
    f.status.state = 'unknown'
    await vi.advanceTimersByTimeAsync(1)
    await refused
    expect(opened).toHaveLength(5)
    expect(f.call.mock.calls.map(([r]) => r.method)).toEqual(['read_user_sandbox_setting',
      ...Array(5).fill(['read_user_sandbox_setting', 'get_status']).flat()])
    expect(f.close).toHaveBeenCalledTimes(6)
  } finally { vi.useRealTimers() }
})

test('binds protected work to this Core and checks the current policy and backend again at each admission', async () => {
  const f = fixture()
  f.setting.settings_revision = 0
  f.setting.desired_policy = 'enabled'
  const work = await f.protection.bindProtectedWork!()
  expect(work!.owner).toEqual(f.runtime)
  expect(f.call.mock.calls).toEqual([[{ method: 'read_user_sandbox_setting' }]])
  await expect(work!.assertReady()).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' })
  await expect(work!.observe()).resolves.toMatchObject({ state: 'not_ready', reason_codes: ['BACKEND_UNAVAILABLE'] })
  f.status.state = 'ready'; f.status.reason_codes = []
  f.setting.settings_revision++
  f.setting.desired_policy = 'disabled'
  await expect(work!.observe()).resolves.toMatchObject({ deployment_mode: 'user', state: 'ready', reason_codes: [],
    user_sandbox: { running_policy: 'enabled', desired_policy: 'disabled' } })
  f.call.mockClear()
  await expect(work!.assertReady()).resolves.toBeUndefined()
  f.status.state = 'not_ready'; f.status.reason_codes = ['PRIOR_RUNTIME_UNSETTLED']
  await expect(work!.assertReady()).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' })
  expect(f.call.mock.calls.map(([r]) => r.method)).toEqual(['read_user_sandbox_setting', 'get_status',
    'read_user_sandbox_setting', 'get_status'])
  expect(f.close).toHaveBeenCalledTimes(6)
})

test.each(['disabled', 'installation', 'unknown', 'wrong-owner', 'connection', 'selection'])(
  'does not allow protected work after %s and never starts an alternative command', async problem => {
    const f = fixture()
    f.status.state = 'ready'; f.status.reason_codes = []
    const work = await f.protection.bindProtectedWork!()
    if (problem === 'disabled') f.setting.running_policy = 'disabled'
    if (problem === 'installation') f.setting.installation_id = '88888888-8888-4888-8888-888888888888'
    if (problem === 'unknown') f.status.state = 'unknown'
    if (problem === 'wrong-owner') f.status.owner = { ...f.runtime, runtime_id: 'c'.repeat(64) }
    if (problem === 'connection') f.call.mockRejectedValue(new Error('private socket'))
    if (problem === 'selection') f.selected.mockImplementation(() => { throw new Error('private path') })
    await expect(work!.assertReady()).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' })
    if (problem === 'unknown') await expect(work!.observe()).resolves.toMatchObject({ state: 'unknown', reason_codes: [] })
    else await expect(work!.observe()).rejects.toMatchObject({ code: 'NOT_READY' })
    expect(f.call.mock.calls.every(([r]) => ['get_status', 'read_user_sandbox_setting'].includes(r.method))).toBe(true)
    expect(f.close).toHaveBeenCalledTimes(connect.mock.calls.length)
  })

test('a disabled running generation has no OpenSandbox work even if re-enable is pending', async () => {
  const f = fixture()
  f.setting.running_policy = 'disabled'
  f.setting.desired_policy = 'enabled'
  await expect(f.protection.bindProtectedWork!()).resolves.toBeUndefined()
  expect(f.call.mock.calls).toEqual([[{ method: 'read_user_sandbox_setting' }]])
  await expect(f.protection.assertReady()).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' })
})

test('only advertises a verified owner facility for this installation, never work eligibility', async () => {
  const f = fixture()
  const result = { setting: f.setting, runtime: f.runtime, owner_verification: 'available' }
  f.call.mockResolvedValueOnce(result)
  await expect(f.protection.observe()).resolves.toMatchObject({ state: 'not_ready', user_sandbox: { owner_verification: 'available' } })
  for (const extra of [{ owner_verification: true }, { owner_verification: 'approved' }, { receipt: 'forged' }]) {
    f.call.mockResolvedValueOnce({ ...result, ...extra })
    await expect(f.protection.observe()).rejects.toHaveProperty('code', 'NOT_READY')
  }
  await expect(f.protection.assertReady()).rejects.toHaveProperty('code', 'SERVICE_UNAVAILABLE')
})
test('shows the saved preference and running policy separately on a backend outage, without leaking identifiers', async () => {
  const f = fixture()
  expect(await f.protection.observe()).toEqual({ core_version: '1.2.3', deployment_mode: 'user', state: 'not_ready',
    reason_codes: ['BACKEND_UNAVAILABLE'], observed_at: expect.any(String), user_sandbox: { platform: 'linux',
      desired_policy: 'disabled', running_policy: 'enabled', settings_revision: 3, owner_verification: 'unavailable' } })
  expect(f.close).toHaveBeenCalledTimes(1)
  f.status.state = 'ready'; f.status.reason_codes = []
  await expect(f.protection.assertReady()).rejects.toThrow()
  await expect(f.protection.observe()).resolves.toMatchObject({ state: 'not_ready', reason_codes: ['PROFILE_UNQUALIFIED'] })
  const authority = f.protection.createUserSandboxSettingAuthority!(() => Promise.resolve())
  f.call.mockClear()
  expect(await authority.read()).toEqual(f.setting)
  expect(f.call.mock.calls).toEqual([[{ method: 'read_user_sandbox_setting' }]])
  expect(f.close).toHaveBeenCalledTimes(3)
})

test('reports the disabled runtime in the public format even while the work backend is still unavailable', async () => {
  const f = fixture()
  f.setting.running_policy = 'disabled'
  f.setting.desired_policy = 'enabled'
  const status = await f.protection.observe()
  expect(f.call.mock.calls).toEqual([[{ method: 'read_user_sandbox_setting' }]])
  expect(isExecutionProtectionStatus(status)).toBe(true)
  expect(status).toMatchObject({ state: 'not_ready', reason_codes: [],
    user_sandbox: { desired_policy: 'enabled', running_policy: 'disabled', settings_revision: 3 } })
  await expect(f.protection.assertReady()).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' })
})

test.each(['uid', 'runtime', 'instance', 'reply', 'zero', 'unreachable', 'changed', 'status'])(
  'refuses an unverified %s without guessing default enabled', async problem => {
    const f = fixture()
    if (problem === 'uid') f.setting.owner = '1001'
    if (problem === 'runtime') f.runtime.runtime_id = '1'.repeat(64)
    if (problem === 'instance') f.runtime.instance_id = 'f'.repeat(64)
    if (problem === 'reply') Object.assign(f.setting, { other: 'private' })
    if (problem === 'zero') f.setting.settings_revision = 0
    if (problem === 'unreachable') f.call.mockRejectedValueOnce(new Error('private path'))
    if (problem === 'changed') f.selected.mockImplementation(() => { throw new Error('private location') })
    if (problem === 'status') f.status.owner = { ...f.runtime, runtime_id: 'b'.repeat(64) }
    await expect(f.protection.observe()).rejects.toMatchObject({ code: 'NOT_READY', message: expect.not.stringContaining('private') })
    expect(f.close).toHaveBeenCalledTimes(connect.mock.calls.length)
  },
)
