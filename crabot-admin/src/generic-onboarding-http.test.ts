import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import http from 'node:http'
import { createHmac } from 'node:crypto'
import type { Onboarder, OnboarderFinishResult } from 'crabot-shared'
import AdminModule from './index.js'
import { newCredentialsFromPassword, writeCredentials } from './credentials.js'
import type { ChannelImplementation } from './types.js'

const secret = 'generic-onboarding-http-test-secret'
const token = (sub: string) => {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url')
  const payload = Buffer.from(
    JSON.stringify({ sub, e: 0, iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 3600 }),
  ).toString('base64url')
  return `${header}.${payload}.${createHmac('sha256', secret).update(`${header}.${payload}`).digest('base64url')}`
}

let server: http.Server
let base: string
let root: string
let app: any
let currentImpls: Record<string, ChannelImplementation>
let currentOnboarder: Onboarder
let createdInstance: { id: string; name: string; implementation_id: string } | undefined

const matrixImpl: ChannelImplementation = {
  id: 'channel-matrix',
  name: 'Matrix',
  type: 'installed',
  platform: 'matrix',
  version: '0.1.1',
  created_at: '2026-12-15T00:00:00.000Z',
  updated_at: '2026-12-15T00:00:00.000Z',
  onboarding_methods: [
    {
      id: 'sso_oauth',
      name: '一键企业登录授权',
      type: 'redirect',
      handler: 'dist/onboard.js',
      params_schema: {
        type: 'object',
        properties: {
          homeserver_url: { type: 'string', title: '企业 Matrix 地址' },
          display_name: { type: 'string', title: 'Bot 显示昵称', default: 'Crabot' },
        },
      },
    },
    {
      id: 'strict_setup',
      name: '严格参数入口',
      type: 'redirect',
      handler: 'dist/onboard.js',
      params_schema: {
        type: 'object',
        required: ['tenant_url'],
        properties: {
          tenant_url: { type: 'string', title: '企业域名' },
          port: { type: 'integer', title: '端口' },
          domain: { type: 'string', title: '区域', enum: ['cn', 'global'], default: 'cn' },
        },
      },
    },
    {
      id: 'legacy_no_schema',
      name: '无 schema 入口',
      type: 'pending',
      handler: 'dist/onboard.js',
    },
  ],
}

const feishuImpl: ChannelImplementation = {
  id: 'channel-feishu',
  name: 'Feishu (飞书 / Lark)',
  type: 'installed',
  platform: 'feishu',
  version: '0.1.3',
  created_at: '2026-12-15T00:00:00.000Z',
  updated_at: '2026-12-15T00:00:00.000Z',
  onboarding_methods: [
    {
      id: 'device_code_oauth',
      name: '扫码授权',
      type: 'device_code',
      handler: 'dist/onboard.js',
      params_schema: {
        type: 'object',
        properties: {
          domain: {
            type: 'string',
            title: '接入域',
            enum: ['feishu', 'lark'],
            enum_titles: ['国内（飞书 open.feishu.cn）', '国际版（Lark open.larksuite.com）'],
            default: 'feishu',
          },
        },
      },
    },
  ],
}

beforeAll(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'crabot-generic-onboard-http-'))
  await writeCredentials(root, await newCredentialsFromPassword('fixture-password', { is_temp: false, changed_via: 'start' }))
  app = Object.create(AdminModule.prototype)
  Object.assign(app, {
    adminConfig: { data_dir: root, web_port: 0, moduleId: 'admin-test' },
    config: { moduleId: 'admin-test' },
    jwtSecret: secret,
    voiceAdmin: { handleWeb: async () => false, validateIdentity() {} },
    onboardingManager: {
      get: () => currentOnboarder,
      loadFromImplementations: vi.fn(),
    },
    friends: new Map(),
    channelIdentityIndex: new Map(),
  })
  app.channelManager = {
    prepareOnboarding: vi.fn(async (implId: string, methodId: string) => {
      const impl = currentImpls[implId]
      return impl?.onboarding_methods?.some((m) => m.id === methodId) ? impl : undefined
    }),
    getImplementation: vi.fn((implId: string) => currentImpls[implId]),
    createInstance: vi.fn(async ({ implementation_id, name }: { implementation_id: string; name: string }) => {
      createdInstance = { id: name, name, implementation_id }
      return createdInstance
    }),
  }
  app.saveData = vi.fn(async () => {
    await fs.writeFile(path.join(root, 'friends.json'), JSON.stringify([...app.friends.values()]))
  })
  server = http.createServer((req, res) => {
    void app.handleWebRequest(req, res).catch(() => {
      res.writeHead(500)
      res.end()
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`
})

beforeEach(async () => {
  vi.restoreAllMocks()
  currentImpls = {
    'channel-matrix': matrixImpl,
    'channel-feishu': feishuImpl,
  }
  createdInstance = undefined
  app.friends.clear()
  app.channelIdentityIndex.clear()
  await fs.writeFile(path.join(root, 'friends.json'), JSON.stringify([]))
  app.saveData.mockReset().mockImplementation(async () => {
    await fs.writeFile(path.join(root, 'friends.json'), JSON.stringify([...app.friends.values()]))
  })
  vi.spyOn(app, 'pushOnboardingGuide').mockResolvedValue(true)

  currentOnboarder = {
    begin: vi.fn(async () => ({ session_id: 'sess-1', ui_mode: 'redirect', verification_uri: 'https://im.vongcloud.com/sso' })),
    async *poll() { yield { type: 'success' } },
    finish: vi.fn(async (): Promise<OnboarderFinishResult> => ({
      env: {
        MATRIX_HOMESERVER_URL: 'https://im.vongcloud.com',
        MATRIX_ACCESS_TOKEN: 'secret-matrix-token',
        MATRIX_BOT_USER_ID: '@bot-alice:im.vongcloud.com',
      },
      suggested_name: 'matrix-bot-alice',
      authorized_identity: {
        platform_user_id: '@alice:im.vongcloud.com',
        platform_display_name: 'Alice',
      },
    })),
    cancel: vi.fn(),
  }
})

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()))
  await fs.rm(root, { recursive: true, force: true })
})

async function postJson(route: string, body: Record<string, unknown>, subject = 'human-admin') {
  return fetch(`${base}${route}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token(subject)}`,
    },
    body: JSON.stringify(body),
  })
}

describe('POST /api/channels/onboard/begin params_schema boundary', () => {
  it('按 params_schema 自动回填缺失默认值并允许省略可选参数', async () => {
    const resp = await postJson('/api/channels/onboard/begin', {
      implementation_id: 'channel-matrix',
      method_id: 'sso_oauth',
      params: {},
    })
    expect(resp.status).toBe(200)
    expect(currentOnboarder.begin).toHaveBeenCalledWith({ display_name: 'Crabot' })
  })

  it('校验 required / 类型 / enum，非法参数返回 400 invalid_params 且不调 onboarder.begin', async () => {
    const missing = await postJson('/api/channels/onboard/begin', {
      implementation_id: 'channel-matrix',
      method_id: 'strict_setup',
      params: {},
    })
    expect(missing.status).toBe(400)
    expect(await missing.json()).toMatchObject({ code: 'invalid_params' })

    const badInt = await postJson('/api/channels/onboard/begin', {
      implementation_id: 'channel-matrix',
      method_id: 'strict_setup',
      params: { tenant_url: 'https://im.example.com', port: 12.5 },
    })
    expect(badInt.status).toBe(400)
    expect(await badInt.json()).toMatchObject({ code: 'invalid_params' })

    const badEnum = await postJson('/api/channels/onboard/begin', {
      implementation_id: 'channel-matrix',
      method_id: 'strict_setup',
      params: { tenant_url: 'https://im.example.com', domain: 'eu' },
    })
    expect(badEnum.status).toBe(400)
    expect(await badEnum.json()).toMatchObject({ code: 'invalid_params' })

    const nonObject = await postJson('/api/channels/onboard/begin', {
      implementation_id: 'channel-matrix',
      method_id: 'sso_oauth',
      params: ['invalid'] as unknown as Record<string, unknown>,
    })
    expect(nonObject.status).toBe(400)
    expect(await nonObject.json()).toMatchObject({ code: 'invalid_params' })

    expect(currentOnboarder.begin).not.toHaveBeenCalled()
  })

  it('未声明 params_schema 时保持 params 原样透传', async () => {
    const resp = await postJson('/api/channels/onboard/begin', {
      implementation_id: 'channel-matrix',
      method_id: 'legacy_no_schema',
      params: { opaque: 42 },
    })
    expect(resp.status).toBe(200)
    expect(currentOnboarder.begin).toHaveBeenCalledWith({ opaque: 42 })
  })
})

describe('POST /api/channels/onboard/finish generic authorized_identity boundary', () => {
  it('消费 Matrix authorized_identity 自动创建 Master，立即可被 resolveFriend 命中且不泄露 env', async () => {
    const resp = await postJson('/api/channels/onboard/finish', {
      implementation_id: 'channel-matrix',
      method_id: 'sso_oauth',
      session_id: 'sess-1',
      name: 'matrix-alice',
    })
    expect(resp.status).toBe(200)
    const json = await resp.json()
    expect(json.authorized_identity).toEqual({
      platform_user_id: '@alice:im.vongcloud.com',
      platform_display_name: 'Alice',
    })
    expect(json.master_friend_id).toBeTruthy()
    expect(json.master_display_name).toBe('Alice')
    expect(JSON.stringify(json)).not.toContain('secret-matrix-token')

    const resolved = await app.handleResolveFriend({
      channel_id: 'matrix-alice',
      platform_user_id: '@alice:im.vongcloud.com',
    })
    expect(resolved.friend).toMatchObject({
      id: json.master_friend_id,
      permission: 'master',
      display_name: 'Alice',
    })
    expect(app.pushOnboardingGuide).not.toHaveBeenCalled()
  })

  it('已有 Master 且昵称非空时保留原昵称并合并新渠道 identity；若原昵称为空则回退新渠道授权昵称', async () => {
    const { friend: namedMaster } = app.handleCreateFriend({
      display_name: '原主人',
      permission: 'master',
      channel_identities: [{ channel_id: 'feishu-old', platform_user_id: 'ou_old', platform_display_name: '原主人' }],
    })
    const r1 = await (await postJson('/api/channels/onboard/finish', {
      implementation_id: 'channel-matrix',
      method_id: 'sso_oauth',
      session_id: 'sess-1',
      name: 'matrix-a',
      authorized_identity: { platform_user_id: '@forged:evil' },
    })).json()
    expect(r1).toMatchObject({ master_friend_id: namedMaster.id, master_display_name: '原主人' })
    expect(app.friends.get(namedMaster.id).channel_identities).toContainEqual({
      channel_id: 'matrix-a',
      platform_user_id: '@alice:im.vongcloud.com',
      platform_display_name: '原主人',
    })
    expect((await app.handleResolveFriend({ channel_id: 'matrix-a', platform_user_id: '@forged:evil' })).friend).toBeNull()

    // 已有 Master 但 display_name 为空时，新 channel_identity.platform_display_name 回退用新渠道授权昵称
    app.friends.clear()
    app.channelIdentityIndex.clear()
    const { friend: unnamedMaster } = app.handleCreateFriend({
      display_name: '',
      permission: 'master',
      channel_identities: [{ channel_id: 'feishu-empty', platform_user_id: 'ou_e', platform_display_name: '' }],
    })
    const r2 = await (await postJson('/api/channels/onboard/finish', {
      implementation_id: 'channel-matrix',
      method_id: 'sso_oauth',
      session_id: 'sess-2',
      name: 'matrix-b',
    })).json()
    expect(r2).toMatchObject({ master_friend_id: unnamedMaster.id, master_display_name: '' })
    expect(app.friends.get(unnamedMaster.id).channel_identities).toContainEqual({
      channel_id: 'matrix-b',
      platform_user_id: '@alice:im.vongcloud.com',
      platform_display_name: 'Alice',
    })
  })

  it('不再读取 env.FEISHU_OWNER_OPEN_ID；提供 authorized_identity 时正常认主并推送 scope_grant_url', async () => {
    vi.mocked(currentOnboarder.finish).mockResolvedValueOnce({
      env: {
        FEISHU_APP_ID: 'cli_a',
        FEISHU_APP_SECRET: 'sec_a',
        FEISHU_OWNER_OPEN_ID: 'ou_env_only',
      },
      scope_grant_url: 'https://open.feishu.cn/app/cli_a/auth?q=im:message',
    })
    const envOnly = await (await postJson('/api/channels/onboard/finish', {
      implementation_id: 'channel-feishu',
      method_id: 'device_code_oauth',
      session_id: 'sess-feishu-1',
      name: 'feishu-env-only',
    })).json()
    expect(envOnly.master_friend_id).toBeUndefined()
    expect(app.friends.size).toBe(0)
    expect(app.pushOnboardingGuide).not.toHaveBeenCalled()

    vi.mocked(currentOnboarder.finish).mockResolvedValueOnce({
      env: {
        FEISHU_APP_ID: 'cli_a',
        FEISHU_APP_SECRET: 'sec_a',
        FEISHU_OWNER_OPEN_ID: 'ou_std',
      },
      authorized_identity: { platform_user_id: 'ou_std' },
      scope_grant_url: 'https://open.feishu.cn/app/cli_a/auth?q=im:message',
    })
    const withIdentity = await (await postJson('/api/channels/onboard/finish', {
      implementation_id: 'channel-feishu',
      method_id: 'device_code_oauth',
      session_id: 'sess-feishu-2',
      name: 'feishu-std',
    })).json()
    expect(withIdentity.master_friend_id).toBeTruthy()
    expect(withIdentity.master_display_name).toBe('')
    expect(withIdentity.push_sent).toBe(true)
    expect(app.pushOnboardingGuide).toHaveBeenCalledWith(
      'feishu-std',
      'ou_std',
      'https://open.feishu.cn/app/cli_a/auth?q=im:message',
      { platformName: 'Feishu (飞书 / Lark)' },
    )
  })

  it('冲突 fail-closed（普通 Friend 防提权 / 同通道不同 Master 防覆盖）时不阻断建实例且不推引导私聊', async () => {
    vi.mocked(currentOnboarder.finish).mockResolvedValue({
      env: { MATRIX_BOT_USER_ID: '@bot:im.vongcloud.com' },
      authorized_identity: { platform_user_id: '@alice:im.vongcloud.com', platform_display_name: 'Alice' },
      scope_grant_url: 'https://im.vongcloud.com/scopes',
    })

    // 场景1：同一 (channel, platform_user_id) 已绑定普通 Friend
    const { friend: normal } = app.handleCreateFriend({
      display_name: '普通成员',
      permission: 'normal',
      channel_identities: [{ channel_id: 'matrix-conflict-1', platform_user_id: '@alice:im.vongcloud.com', platform_display_name: '普通成员' }],
    })
    const c1 = await (await postJson('/api/channels/onboard/finish', {
      implementation_id: 'channel-matrix',
      method_id: 'sso_oauth',
      session_id: 'sess-c1',
      name: 'matrix-conflict-1',
    })).json()
    expect(c1.instance.id).toBe('matrix-conflict-1')
    expect(c1.master_friend_id).toBeUndefined()
    expect(c1.push_sent).toBe(false)
    expect(app.friends.get(normal.id).permission).toBe('normal')
    expect(app.pushOnboardingGuide).not.toHaveBeenCalled()

    // 场景2：已有 Master 已同一通道绑定了不同的 platform_user_id
    app.friends.clear()
    app.channelIdentityIndex.clear()
    const { friend: existingMaster } = app.handleCreateFriend({
      display_name: '原主人',
      permission: 'master',
      channel_identities: [{ channel_id: 'matrix-conflict-2', platform_user_id: '@bob:im.vongcloud.com', platform_display_name: '原主人' }],
    })
    const c2 = await (await postJson('/api/channels/onboard/finish', {
      implementation_id: 'channel-matrix',
      method_id: 'sso_oauth',
      session_id: 'sess-c2',
      name: 'matrix-conflict-2',
    })).json()
    expect(c2.instance.id).toBe('matrix-conflict-2')
    expect(c2.master_friend_id).toBeUndefined()
    expect(c2.push_sent).toBe(false)
    expect(app.friends.get(existingMaster.id).channel_identities[0].platform_user_id).toBe('@bob:im.vongcloud.com')
    expect((await app.handleResolveFriend({ channel_id: 'matrix-conflict-2', platform_user_id: '@alice:im.vongcloud.com' })).friend).toBeNull()
    expect(app.pushOnboardingGuide).not.toHaveBeenCalled()
  })

  it('空白 platform_user_id 忽略认主且不在响应中回显', async () => {
    vi.mocked(currentOnboarder.finish).mockResolvedValueOnce({
      env: { TOKEN: 'x' },
      authorized_identity: { platform_user_id: '   ', platform_display_name: 'Blank' },
    })
    const resp = await (await postJson('/api/channels/onboard/finish', {
      implementation_id: 'channel-matrix',
      method_id: 'sso_oauth',
      session_id: 'sess-blank',
      name: 'matrix-blank',
    })).json()
    expect(resp.instance.id).toBe('matrix-blank')
    expect(resp.authorized_identity).toBeUndefined()
    expect(resp.master_friend_id).toBeUndefined()
    expect(app.friends.size).toBe(0)
  })
})
