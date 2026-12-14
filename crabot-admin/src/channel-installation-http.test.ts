import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import { createHmac } from 'node:crypto'
import AdminModule from './index.js'
import { ChannelManager } from './channel-manager.js'
import { OnboardingManager } from './onboarding-manager.js'
import { newCredentialsFromPassword, writeCredentials } from './credentials.js'
import { installTestChannel } from '../tests/helpers/installed-channel.js'
const secret = 'synthetic-channel-install-secret'
function token(sub: string) {
  const header = Buffer.from('{"alg":"HS256","typ":"JWT"}').toString('base64url')
  const payload = Buffer.from(JSON.stringify({ sub, e: 0, iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 600 })).toString('base64url')
  return `${header}.${payload}.${createHmac('sha256', secret).update(`${header}.${payload}`).digest('base64url')}`
}
let root: string, app: any, manager: ChannelManager, server: http.Server, base: string
beforeAll(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'channel-install-http-'))
  await writeCredentials(root, await newCredentialsFromPassword('synthetic-password', { is_temp: false, changed_via: 'start' }))
  manager = new ChannelManager(root, { registerModuleDefinition: vi.fn() } as any)
  await manager.initialize()
  app = Object.create(AdminModule.prototype)
  Object.assign(app, { adminConfig: { data_dir: root, web_port: 0 }, jwtSecret: secret, channelManager: manager,
    voiceAdmin: { handleWeb: async () => false }, onboardingManager: new OnboardingManager(),
    authorizeAgentCliRequest: async () => ({}) })
  server = http.createServer((req, res) => { void app.handleWebRequest(req, res).catch(() => { res.writeHead(500); res.end('{}') }) })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`
})
afterAll(async () => { await app.onboardingManager.shutdown(); await new Promise<void>(resolve => server.close(() => resolve())); await fs.rm(root, { recursive: true, force: true }) })
async function request(endpoint: string, method = 'GET', sub = 'admin', body?: unknown) {
  const response = await fetch(base + endpoint, { method, headers: { ...(sub ? { Authorization: `Bearer ${token(sub)}` } : {}), 'Content-Type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
  return { status: response.status, body: await response.json() as any }
}
describe('real Channel installation HTTP boundary', () => {
  it('rejects missing, internal and Agent credentials before installation', async () => {
    const install = vi.spyOn(manager, 'installPlugin')
    expect((await request('/api/channel-plugins', 'GET', '')).status).toBe(401)
    for (const subject of ['internal', 'agent-cli']) {
      expect((await request('/api/channel-plugins', 'GET', subject)).status).toBe(403)
      expect((await request('/api/channel-plugins/channel-feishu/install', 'POST', subject, {})).status).toBe(403)
    }
    expect(install).not.toHaveBeenCalled()
    install.mockRestore()
  })
  it('blocks direct create, detail and onboarding requests until installation, without downloading', async () => {
    expect((await request('/api/channel-implementations')).body.items).toEqual([])
    expect((await request('/api/channel-implementations/channel-feishu')).status).toBe(409)
    const create = await request('/api/channel-instances', 'POST', 'admin', { implementation_id: 'channel-feishu', name: 'blocked' })
    expect(create).toMatchObject({ status: 409, body: { code: 'CHANNEL_NOT_INSTALLED' } })
    const begin = await request('/api/channels/onboard/begin', 'POST', 'admin', { implementation_id: 'channel-feishu', method_id: 'device_code_oauth' })
    expect(begin).toMatchObject({ status: 409, body: { code: 'CHANNEL_NOT_INSTALLED' } })
    expect(manager.listInstances().items).toEqual([])
    expect((await request('/api/channel-plugins')).body.items.filter((item: any) => item.installed)).toEqual([])
  })
  it('exposes the plugin only after successful installation, without creating an account', async () => {
    const install = vi.spyOn(manager, 'installPlugin').mockImplementation(async id => {
      expect(id).toBe('channel-feishu')
      await installTestChannel(root, 'feishu')
      return manager.requireInstalled(id)
    })
    expect((await request('/api/channel-plugins/channel-feishu/install', 'POST', 'admin', {})).status).toBe(200)
    expect((await request('/api/channel-implementations')).body.items.map((item: any) => item.id)).toEqual(['channel-feishu'])
    expect(manager.listInstances().items).toEqual([])
    expect(app.onboardingManager.get('channel-feishu', 'device_code_oauth')).toBeDefined()
    install.mockRestore()
  })

  it('enforces human-admin auth and exact HTTP status codes for check-updates, upgrade, rollback, and install conflicts', async () => {
    const check = vi.spyOn(manager, 'checkPluginUpdates')
    const upgrade = vi.spyOn(manager, 'upgradePlugin')
    const rollback = vi.spyOn(manager, 'rollbackPlugin')

    for (const ep of ['/api/channel-plugins/check-updates', '/api/channel-plugins/channel-feishu/upgrade', '/api/channel-plugins/channel-feishu/rollback']) {
      expect((await request(ep, 'POST', '', {})).status).toBe(401)
      expect((await request(ep, 'POST', 'internal', {})).status).toBe(403)
      expect((await request(ep, 'POST', 'agent-cli', {})).status).toBe(403)
    }
    expect(check).not.toHaveBeenCalled()
    expect(upgrade).not.toHaveBeenCalled()
    expect(rollback).not.toHaveBeenCalled()

    // Invalid / unknown check-updates vs success + force flag validation
    expect(await request('/api/channel-plugins/check-updates', 'POST', 'admin', { implementation_id: '  ' })).toMatchObject({
      status: 400,
      body: { code: 'INVALID_PARAMS' },
    })
    expect(await request('/api/channel-plugins/check-updates', 'POST', 'admin', { force: 'nope' })).toMatchObject({
      status: 400,
      body: { code: 'INVALID_PARAMS' },
    })
    check.mockResolvedValueOnce({ items: [{ implementation_id: 'channel-feishu', package_name: 'crabot-channel-feishu', installed_version: '0.1.1', latest_compatible_version: '0.1.4', update_available: true }] })
    expect(await request('/api/channel-plugins/check-updates', 'POST', 'admin', { force: false })).toMatchObject({
      status: 200,
      body: { items: [expect.objectContaining({ update_available: true, latest_compatible_version: '0.1.4' })] },
    })
    expect(check).toHaveBeenCalledWith(undefined, { force: false })
    check.mockRestore()

    // Unknown channel 404
    expect(await request('/api/channel-plugins/check-updates', 'POST', 'admin', { implementation_id: 'channel-unknown' })).toMatchObject({ status: 404, body: { code: 'NOT_FOUND' } })
    expect(await request('/api/channel-plugins/channel-unknown/upgrade', 'POST', 'admin', {})).toMatchObject({ status: 404, body: { code: 'NOT_FOUND' } })
    expect(await request('/api/channel-plugins/channel-unknown/rollback', 'POST', 'admin', {})).toMatchObject({ status: 404, body: { code: 'NOT_FOUND' } })

    // Upgrade 409/503/200 & sanitization of non-RpcError
    const { RpcError } = await import('crabot-shared')
    upgrade.mockRejectedValueOnce(new RpcError('CHANNEL_NOT_INSTALLED', 'not installed'))
    expect(await request('/api/channel-plugins/channel-slack/upgrade', 'POST', 'admin', {})).toMatchObject({ status: 409, body: { code: 'CHANNEL_NOT_INSTALLED' } })
    upgrade.mockRejectedValueOnce(new RpcError('CHANNEL_UPGRADE_CONFLICT', 'busy'))
    expect(await request('/api/channel-plugins/channel-feishu/upgrade', 'POST', 'admin', {})).toMatchObject({ status: 409, body: { code: 'CHANNEL_UPGRADE_CONFLICT' } })
    upgrade.mockRejectedValueOnce(new RpcError('CHANNEL_UPGRADE_ROLLED_BACK', 'rolled back cleanly'))
    expect(await request('/api/channel-plugins/channel-feishu/upgrade', 'POST', 'admin', {})).toMatchObject({ status: 503, body: { code: 'CHANNEL_UPGRADE_ROLLED_BACK', error: 'rolled back cleanly' } })
    upgrade.mockRejectedValueOnce(new Error('raw-secret-path /tmp/secret'))
    const rawErr = await request('/api/channel-plugins/channel-feishu/upgrade', 'POST', 'admin', {})
    expect(rawErr.status).toBe(503)
    expect(rawErr.body.code).toBe('CHANNEL_UPGRADE_FAILED')
    expect(rawErr.body.error).not.toContain('raw-secret-path')
    const upgradedImpl = { ...manager.requireInstalled('channel-feishu'), version: '0.1.4' }
    upgrade.mockResolvedValueOnce({ implementation: upgradedImpl, previous_version: '0.1.1', restarted_instances: ['fs-1'] })
    expect(await request('/api/channel-plugins/channel-feishu/upgrade', 'POST', 'admin', {})).toMatchObject({
      status: 200,
      body: { previous_version: '0.1.1', restarted_instances: ['fs-1'], implementation: { version: '0.1.4' } },
    })
    upgrade.mockRestore()

    // Rollback 409/503/200
    rollback.mockRejectedValueOnce(new RpcError('CHANNEL_ROLLBACK_UNAVAILABLE', 'none'))
    expect(await request('/api/channel-plugins/channel-feishu/rollback', 'POST', 'admin', {})).toMatchObject({ status: 409, body: { code: 'CHANNEL_ROLLBACK_UNAVAILABLE' } })
    rollback.mockRejectedValueOnce(new RpcError('CHANNEL_UPGRADE_FAILED', 'restart failed'))
    expect(await request('/api/channel-plugins/channel-feishu/rollback', 'POST', 'admin', {})).toMatchObject({ status: 503, body: { code: 'CHANNEL_UPGRADE_FAILED' } })
    rollback.mockResolvedValueOnce({ implementation: manager.requireInstalled('channel-feishu'), previous_version: '0.1.4', restarted_instances: ['fs-1'] })
    expect(await request('/api/channel-plugins/channel-feishu/rollback', 'POST', 'admin', {})).toMatchObject({
      status: 200,
      body: { previous_version: '0.1.4', restarted_instances: ['fs-1'] },
    })
    rollback.mockRestore()

    // Install concurrent conflict 409
    const install = vi.spyOn(manager, 'installPlugin').mockRejectedValueOnce(new RpcError('CHANNEL_UPGRADE_CONFLICT', 'busy'))
    expect(await request('/api/channel-plugins/channel-feishu/install', 'POST', 'admin', {})).toMatchObject({ status: 409, body: { code: 'CHANNEL_UPGRADE_CONFLICT' } })
    install.mockRestore()
  })

  it('enforces human-admin auth, 200 payload, and sanitized 503 for POST /api/channel-plugins/refresh-catalog', async () => {
    const refresh = vi.spyOn(manager, 'refreshCatalog')
    expect((await request('/api/channel-plugins/refresh-catalog', 'POST', '', {})).status).toBe(401)
    expect((await request('/api/channel-plugins/refresh-catalog', 'POST', 'internal', {})).status).toBe(403)
    expect((await request('/api/channel-plugins/refresh-catalog', 'POST', 'agent-cli', {})).status).toBe(403)
    expect(refresh).not.toHaveBeenCalled()

    const listRes = await request('/api/channel-plugins', 'GET', 'admin')
    expect(listRes.status).toBe(200)
    expect(listRes.body.items[0]).toMatchObject({
      description: expect.any(String),
      experimental: expect.any(Boolean),
    })

    expect(await request('/api/channel-plugins/refresh-catalog', 'POST', 'admin', { force: 'yes' })).toMatchObject({
      status: 400,
      body: { code: 'INVALID_PARAMS' },
    })
    refresh.mockResolvedValueOnce({
      items: [{
        implementation_id: 'channel-matrix',
        name: 'Matrix',
        platform: 'matrix',
        package_name: 'crabot-channel-matrix',
        version: '0.1.0',
        installed: false,
        description: 'Matrix 渠道',
        experimental: false,
      }],
      registry_serial: 2,
      refreshed_at: '2026-12-13T06:00:00.000Z',
    })
    expect(await request('/api/channel-plugins/refresh-catalog', 'POST', 'admin', { force: false })).toMatchObject({
      status: 200,
      body: {
        registry_serial: 2,
        refreshed_at: '2026-12-13T06:00:00.000Z',
        items: [expect.objectContaining({ implementation_id: 'channel-matrix', description: 'Matrix 渠道', experimental: false })],
      },
    })
    expect(refresh).toHaveBeenCalledWith({ force: false })

    refresh.mockRejectedValueOnce(new Error('raw-internal-registry-leak /tmp/secret'))
    const errRes = await request('/api/channel-plugins/refresh-catalog', 'POST', 'admin', {})
    expect(errRes.status).toBe(503)
    expect(errRes.body.code).toBe('CHANNEL_REGISTRY_REFRESH_FAILED')
    expect(errRes.body.error).not.toContain('raw-internal-registry-leak')
    refresh.mockRestore()
  })
})
