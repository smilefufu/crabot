import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import fsSync from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import yaml from 'js-yaml'
import { describe, expect, it } from 'vitest'
import {
  adminMsg,
  localizeBuiltinSchedule,
  localizeBuiltinSkill,
  localizeBuiltinSubAgent,
  localizeChannelImplementation,
  localizeCoreAgentImplementation,
  localizeOnboardingParamsSchema,
  localizePresetVendor,
  localizeSystemPermissionTemplate,
  parseAcceptLanguage,
  resolveRequestLocale,
  restoreBuiltinSkillDescription,
  restoreBuiltinSubAgentDescription,
} from './i18n.js'
import { BUILTIN_PRESET_VENDORS } from './preset-vendors.js'
import { validatePresetVendor } from './vendor-registry.js'
import { CORE_AGENT_DEFINITION } from './core-agent-definition.js'
import { getBuiltinSkills } from './builtin-skills.js'
import { getBuiltinSubAgents } from './builtin-subagents.js'
import { PermissionTemplateManager } from './permission-template-manager.js'
import { BUILTIN_CHANNEL_CATALOG } from './channel-catalog.js'
import { ChannelManager } from './channel-manager.js'
import { ChannelRegistryStore } from './channel-registry.js'
import { SubAgentManager } from './subagent-manager.js'
import AdminModule from './index.js'
import type { ChannelImplementation, ChannelOnboardingMethod, Schedule } from './types.js'

const CJK_RE = /[\u4e00-\u9fff]/
const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(HERE, '../..')

function fakeReq(acceptLanguage?: string | string[]): http.IncomingMessage {
  return {
    headers: acceptLanguage !== undefined ? { 'accept-language': acceptLanguage } : {},
  } as http.IncomingMessage
}

function makeMockRes() {
  let statusCode = 200
  let body = ''
  const res = {
    writeHead(code: number) {
      statusCode = code
      return res
    },
    end(chunk?: string | Buffer) {
      if (chunk !== undefined) body += chunk.toString()
      return res
    },
    get statusCode() { return statusCode },
    set statusCode(code: number) { statusCode = code },
    get json() { return JSON.parse(body) },
  }
  return res as unknown as http.ServerResponse & { statusCode: number; json: any }
}

describe('parseAcceptLanguage & resolveRequestLocale', () => {
  it('parses quality-weighted Accept-Language headers accurately', () => {
    expect(parseAcceptLanguage('en-US,en;q=0.9,zh-CN;q=0.8')).toBe('en')
    expect(parseAcceptLanguage('fr-FR;q=1.0,zh-Hans;q=0.7,en;q=0.5')).toBe('zh-CN')
    expect(parseAcceptLanguage('ja-JP,fr;q=0.8')).toBeNull()
    expect(parseAcceptLanguage(undefined)).toBeNull()
  })

  it('prefers Accept-Language over global locale', () => {
    expect(resolveRequestLocale(fakeReq('en-US'), 'zh-CN')).toBe('en')
    expect(resolveRequestLocale(fakeReq('zh-CN'), 'en')).toBe('zh-CN')
    expect(resolveRequestLocale(fakeReq('fr-FR'), 'en')).toBe('en')
    expect(resolveRequestLocale(fakeReq(undefined), 'zh-CN')).toBe('zh-CN')
  })
})

describe('PresetVendor localization & vendor.yaml i18n override', () => {
  it('localizes all built-in Chinese vendor names to English without changing order', () => {
    const localized = BUILTIN_PRESET_VENDORS.map(v => localizePresetVendor(v, 'en'))
    expect(localized.map(v => v.id)).toEqual(BUILTIN_PRESET_VENDORS.map(v => v.id))
    for (const vendor of localized) {
      expect(CJK_RE.test(vendor.name)).toBe(false)
    }
    expect(localized.find(v => v.id === 'chatgpt-subscription')?.name).toBe('ChatGPT Subscription')
    expect(localized.find(v => v.id === 'siliconflow')?.name).toBe('SiliconFlow')
    expect(localized.find(v => v.id === 'dashscope')?.name).toBe('Alibaba Cloud Bailian')
  })

  it('preserves arbitrary locale i18n keys in validatePresetVendor', () => {
    const vendor = validatePresetVendor({
      id: 'acme',
      name: '默认厂商',
      format: 'openai',
      endpoint: 'https://example.com/v1',
      i18n: { en: { name: 'Acme Vendor' }, ja: { name: 'アクメ' } },
    })
    expect(vendor?.i18n).toEqual({ en: { name: 'Acme Vendor' }, ja: { name: 'アクメ' } })
    expect(localizePresetVendor(vendor!, 'en').name).toBe('Acme Vendor')
    expect(localizePresetVendor(vendor!, 'zh-CN').name).toBe('默认厂商')
  })
})

describe('Core Agent & builtin assets read-only projection', () => {
  it('localizes Core Agent model_roles and extra_schema to English', () => {
    const en = localizeCoreAgentImplementation(CORE_AGENT_DEFINITION, 'en')
    for (const role of en.model_roles) {
      expect(CJK_RE.test(role.description)).toBe(false)
    }
    for (const field of en.extra_schema ?? []) {
      expect(CJK_RE.test(field.title)).toBe(false)
      expect(CJK_RE.test(field.description ?? '')).toBe(false)
      for (const opt of field.options ?? []) {
        expect(CJK_RE.test(opt.label)).toBe(false)
      }
    }
    // Source constant must remain untouched
    expect(CJK_RE.test(CORE_AGENT_DEFINITION.model_roles[0].description)).toBe(true)
  })

  it('localizes builtin skill descriptions without touching customized entries', () => {
    const skills = getBuiltinSkills()
    for (const skill of skills) {
      const en = localizeBuiltinSkill(skill, 'en')
      expect(CJK_RE.test(en.description)).toBe(false)
      expect(CJK_RE.test(skill.description)).toBe(true)
    }
    const customized = { ...skills[0], description: '自定义技能说明' }
    expect(localizeBuiltinSkill(customized, 'en').description).toBe('自定义技能说明')
  })

  it('localizes builtin subagent descriptions without mutating internal prompts', () => {
    const subagents = getBuiltinSubAgents()
    for (const agent of subagents) {
      const en = localizeBuiltinSubAgent(agent, 'en')
      expect(CJK_RE.test(en.description)).toBe(false)
      expect(en.when_to_use).toBe(agent.when_to_use)
      expect(en.role).toBe(agent.role)
      expect(en.workflow).toBe(agent.workflow)
      expect(en.deliverables).toBe(agent.deliverables)
    }
    const customized = { ...subagents[0], description: '我的自定义规划专家' }
    expect(localizeBuiltinSubAgent(customized, 'en').description).toBe('我的自定义规划专家')
  })

  it('localizes system permission templates independently and preserves user edits', () => {
    const manager = new PermissionTemplateManager()
    manager.initSystemTemplates()
    for (const tpl of manager.toArray()) {
      const en = localizeSystemPermissionTemplate(tpl, 'en')
      expect(CJK_RE.test(en.name)).toBe(false)
      expect(CJK_RE.test(en.description ?? '')).toBe(false)
    }
    const customized = {
      ...manager.toArray()[0],
      name: '我的主控权限',
    }
    const projected = localizeSystemPermissionTemplate(customized, 'en')
    expect(projected.name).toBe('我的主控权限')
    expect(CJK_RE.test(projected.description ?? '')).toBe(false)
  })

  it('localizes builtin schedule display fields while keeping task_template.description untouched', () => {
    const schedule: Schedule = {
      id: 'sched-1' as Schedule['id'],
      name: '每日反思',
      description: '每天凌晨 2 点自动执行反思，分析前一天任务执行情况，提炼经验写入长期记忆。',
      is_builtin: true,
      enabled: true,
      trigger: { type: 'cron', cron: '0 2 * * *' } as Schedule['trigger'],
      task_template: {
        type: 'daily_reflection',
        title: '每日反思 — {{date}}',
        description: '这是主控直接执行的内部 Prompt，不可被翻译。',
        priority: 'low',
        tags: ['daily_reflection', 'builtin'],
      },
      created_at: '2026-01-01T00:00:00.000Z',
      updated_at: '2026-01-01T00:00:00.000Z',
    } as Schedule
    const en = localizeBuiltinSchedule(schedule, 'en')
    expect(en.name).toBe('Daily Reflection')
    expect(CJK_RE.test(en.description ?? '')).toBe(false)
    expect(en.task_template?.description).toBe(schedule.task_template?.description)
  })
})

describe('Channel catalog, registry i18n merge, and all 6 official manifests', () => {
  it('has English name and description for all 6 built-in catalog items', () => {
    expect(BUILTIN_CHANNEL_CATALOG).toHaveLength(6)
    for (const item of BUILTIN_CHANNEL_CATALOG) {
      expect(item.i18n?.en?.name).toBeTruthy()
      expect(item.i18n?.en?.description).toBeTruthy()
      expect(CJK_RE.test(item.i18n!.en!.name!)).toBe(false)
      expect(CJK_RE.test(item.i18n!.en!.description!)).toBe(false)
    }
  })

  it('projects all 6 in-repo crabot-module.yaml manifests cleanly to English with zero CJK in UI fields', () => {
    const channels = ['feishu', 'slack', 'telegram', 'dingtalk', 'wechat', 'voice']
    for (const platform of channels) {
      const manifestPath = path.join(REPO_ROOT, `crabot-channel-${platform}`, 'crabot-module.yaml')
      const manifest = yaml.load(fsSync.readFileSync(manifestPath, 'utf8')) as {
        module_id: string
        name: string
        description?: string
        version: string
        i18n?: ChannelImplementation['i18n']
        config_schema?: Record<string, unknown>
        onboarding_methods?: ChannelOnboardingMethod[]
      }
      const impl: ChannelImplementation = {
        id: manifest.module_id,
        name: manifest.name,
        i18n: manifest.i18n,
        platform,
        type: 'installed',
        version: manifest.version,
        config_schema: manifest.config_schema,
        onboarding_methods: manifest.onboarding_methods,
        created_at: '2026-01-01T00:00:00.000Z',
        updated_at: '2026-01-01T00:00:00.000Z',
      }
      const en = localizeChannelImplementation(impl, 'en')
      expect(CJK_RE.test(en.name)).toBe(false)
      expect(CJK_RE.test(en.i18n?.en?.description ?? '')).toBe(false)

      const props = (en.config_schema?.properties ?? {}) as Record<string, Record<string, unknown>>
      for (const [key, prop] of Object.entries(props)) {
        if (typeof prop.title === 'string') expect(CJK_RE.test(prop.title), `${platform}.${key}.title`).toBe(false)
        if (typeof prop.description === 'string') expect(CJK_RE.test(prop.description), `${platform}.${key}.description`).toBe(false)
        if (Array.isArray(prop.enum_titles)) {
          for (const t of prop.enum_titles) {
            expect(CJK_RE.test(String(t)), `${platform}.${key}.enum_titles`).toBe(false)
          }
        }
      }

      for (const method of en.onboarding_methods ?? []) {
        expect(CJK_RE.test(method.name), `${platform}.${method.id}.name`).toBe(false)
        expect(CJK_RE.test(method.description ?? ''), `${platform}.${method.id}.description`).toBe(false)
        const pProps = method.params_schema?.properties ?? {}
        for (const [pKey, pProp] of Object.entries(pProps)) {
          if (typeof pProp.title === 'string') expect(CJK_RE.test(pProp.title), `${platform}.${method.id}.${pKey}.title`).toBe(false)
          if (typeof pProp.description === 'string') expect(CJK_RE.test(pProp.description), `${platform}.${method.id}.${pKey}.description`).toBe(false)
          if (Array.isArray(pProp.enum_titles)) {
            for (const t of pProp.enum_titles) {
              expect(CJK_RE.test(String(t)), `${platform}.${method.id}.${pKey}.enum_titles`).toBe(false)
            }
          }
        }
      }
    }
  })

  it('inherits builtin i18n when signed registry omits i18n and merges custom overrides', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'crabot-registry-i18n-'))
    try {
      const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519')
      const pubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString()
      const payload = {
        schema_version: 1,
        serial: 1,
        published_at: '2026-12-22T00:00:00.000Z',
        channels: [
          {
            implementation_id: 'channel-feishu',
            platform: 'feishu',
            name: '飞书 / Lark',
            package_name: 'crabot-channel-feishu',
            baseline_version: '0.1.1',
            compatible_range: '>=0.1.1 <0.2.0',
            host_api: 1,
          },
          {
            implementation_id: 'channel-matrix',
            platform: 'matrix',
            name: 'Matrix 矩阵',
            package_name: 'crabot-channel-matrix',
            baseline_version: '0.1.2',
            compatible_range: '>=0.1.2 <0.2.0',
            host_api: 1,
            i18n: { en: { name: 'Matrix', description: 'Connect via Matrix homeserver' } },
          },
        ],
      }
      const payloadBytes = Buffer.from(JSON.stringify(payload), 'utf8')
      const signature = crypto.sign(null, payloadBytes, privateKey).toString('base64')
      await fs.writeFile(
        path.join(dir, 'registry-manifest.json'),
        JSON.stringify({
          schema_version: 1,
          refreshed_at: '2026-12-22T00:00:00.000Z',
          registry_version: '1.0.0',
          envelope: {
            schema_version: 1,
            key_id: 'test-key',
            payload_base64: payloadBytes.toString('base64'),
            signature,
          },
        }),
        'utf8',
      )
      const store = new ChannelRegistryStore(dir, { publicKeys: { 'test-key': pubPem } })
      const catalog = store.getEffectiveCatalogSync()
      const feishu = catalog.items.find(i => i.implementation_id === 'channel-feishu')
      const matrix = catalog.items.find(i => i.implementation_id === 'channel-matrix')
      expect(feishu?.i18n?.en?.name).toBe('Feishu / Lark')
      expect(matrix?.i18n?.en?.name).toBe('Matrix')
      expect(matrix?.i18n?.en?.description).toBe('Connect via Matrix homeserver')
    } finally {
      await fs.rm(dir, { recursive: true, force: true })
    }
  })

  it('gracefully leaves legacy manifests without i18n unchanged', () => {
    const legacy: ChannelImplementation = {
      id: 'channel-custom',
      name: '自定义渠道',
      platform: 'custom',
      type: 'installed',
      version: '0.1.0',
      config_schema: { type: 'object', properties: { TOKEN: { type: 'string', title: '令牌' } } },
      created_at: '2026-01-01T00:00:00.000Z',
      updated_at: '2026-01-01T00:00:00.000Z',
    }
    expect(localizeChannelImplementation(legacy, 'en')).toBe(legacy)
    expect(localizeOnboardingParamsSchema(undefined, 'en')).toBeUndefined()
  })
})

describe('Admin HTTP handlers & /api/config/status localization', () => {
  it('retains LLM keyword in English config status missing message', () => {
    expect(adminMsg('en', 'config.missingLlm')).toContain('LLM')
    expect(CJK_RE.test(adminMsg('en', 'config.missingLlm'))).toBe(false)
  })

  it('returns localized responses from /api/config/status, /api/preset-vendors, /api/agent-implementations', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'crabot-admin-i18n-http-'))
    try {
      const admin = new AdminModule(
        { moduleId: 'admin-web', moduleType: 'admin', version: '1', protocolVersion: '1', port: 0, subscriptions: [] },
        { web_port: 0, data_dir: dir },
      )
      await admin['modelProviderManager'].initialize()
      ;(admin as any).checkMemoryStatus = async () => ({ configured: false })

      const statusEn = makeMockRes()
      await (admin as any).handleGetConfigStatusApi(fakeReq('en-US'), statusEn)
      expect(statusEn.statusCode).toBe(200)
      expect(statusEn.json.missing[0]).toContain('LLM')
      expect(CJK_RE.test(statusEn.json.missing[0])).toBe(false)
      expect(CJK_RE.test(statusEn.json.warnings[0])).toBe(false)

      const statusZh = makeMockRes()
      await (admin as any).handleGetConfigStatusApi(fakeReq('zh-CN'), statusZh)
      expect(statusZh.json.missing[0]).toBe('全局 LLM 模型未配置')

      const vendorsEn = makeMockRes()
      await (admin as any).handleListPresetVendorsApi(fakeReq('en'), vendorsEn)
      expect(vendorsEn.json.items.some((v: any) => CJK_RE.test(v.name))).toBe(false)

      const implsEn = makeMockRes()
      await (admin as any).handleListImplementationsApi(fakeReq('en'), implsEn, new URL('http://localhost/api/agent-implementations'))
      expect(implsEn.json.items).toHaveLength(1)
      expect(CJK_RE.test(implsEn.json.items[0].model_roles[0].description)).toBe(false)
      expect(CJK_RE.test(implsEn.json.items[0].extra_schema[0].title)).toBe(false)

      // Skills / Subagents / Schedules HTTP projection
      const skillSeeds = getBuiltinSkills()
      ;(admin as any).skillManager = {
        list: () => skillSeeds,
        toRestEntries: async (list: typeof skillSeeds) => list,
      }
      const skillsEn = makeMockRes()
      await (admin as any).handleListSkillsApi(fakeReq('en'), skillsEn)
      expect(skillsEn.json).toHaveLength(skillSeeds.length)
      for (const s of skillsEn.json) expect(CJK_RE.test(s.description)).toBe(false)

      const subagentSeeds = getBuiltinSubAgents()
      ;(admin as any).subAgentManager = { list: () => subagentSeeds }
      const subagentsEn = makeMockRes()
      await (admin as any).handleListSubAgentsApi(fakeReq('en'), subagentsEn)
      expect(subagentsEn.json).toHaveLength(subagentSeeds.length)
      for (const a of subagentsEn.json) expect(CJK_RE.test(a.description)).toBe(false)
      expect(subagentsEn.json[0].role).toBe(subagentSeeds[0].role)

      const dailySchedule: Schedule = {
        id: 'sched-daily' as Schedule['id'],
        name: '每日反思',
        description: '每天凌晨 2 点自动执行反思，分析前一天任务执行情况，提炼经验写入长期记忆。',
        is_builtin: true,
        enabled: true,
        trigger: { type: 'cron', cron: '0 2 * * *' } as Schedule['trigger'],
        task_template: {
          type: 'daily_reflection',
          title: '每日反思 — {{date}}',
          description: '内部执行 Prompt，保持单源。',
          priority: 'low',
          tags: ['daily_reflection', 'builtin'],
        },
        created_at: '2026-01-01T00:00:00.000Z',
        updated_at: '2026-01-01T00:00:00.000Z',
      } as Schedule
      ;(admin as any).listSchedules = async () => ({
        items: [dailySchedule],
        pagination: { page: 1, page_size: 50, total_items: 1, total_pages: 1 },
      })
      const schedsEn = makeMockRes()
      await (admin as any).handleListSchedulesApi(fakeReq('en'), schedsEn, new URL('http://localhost/api/schedules'))
      expect(schedsEn.json.items[0].name).toBe('Daily Reflection')
      expect(CJK_RE.test(schedsEn.json.items[0].description)).toBe(false)
      expect(schedsEn.json.items[0].task_template.description).toBe('内部执行 Prompt，保持单源。')
    } finally {
      await fs.rm(dir, { recursive: true, force: true })
    }
  })

  it('localizes listPlugins and caches checkPluginUpdates per locale without cross-locale poisoning', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'crabot-cm-i18n-'))
    try {
      let fetchCalls = 0
      const fakeFetch: typeof globalThis.fetch = async (input) => {
        fetchCalls += 1
        const url = String(input)
        if (url.includes('@crabot%2Fchannel-registry')) {
          return new Response(JSON.stringify({ error: 'offline' }), { status: 503 })
        }
        return new Response(JSON.stringify({
          versions: {
            '0.1.3': {
              crabot: { host_api: 1 },
              dist: { tarball: 'https://registry.npmmirror.com/pkg.tgz', integrity: 'sha512-x' },
            },
          },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } })
      }
      const cm = new ChannelManager(dir, {} as any, {
        fetch: fakeFetch,
        registry: 'https://registry.npmmirror.com',
        now: () => 1_000_000,
      })

      const pluginsEn = await cm.listPlugins('en')
      const pluginsZh = await cm.listPlugins('zh-CN')
      expect(pluginsEn.items.some(i => CJK_RE.test(i.name))).toBe(false)
      expect(pluginsEn.items.some(i => CJK_RE.test(i.description ?? ''))).toBe(false)
      expect(pluginsZh.items.find(i => i.implementation_id === 'channel-feishu')?.name).toBe('飞书 / Lark')

      // Mock refreshCatalog success so update check result is cacheable
      ;(cm as any).refreshCatalog = async () => ({ items: pluginsEn.items, registry_serial: 1, refreshed_at: new Date(1_000_000).toISOString() })
      const firstEn = await cm.checkPluginUpdates(undefined, { force: false, locale: 'en' })
      const callsAfterFirstEn = fetchCalls
      const secondEn = await cm.checkPluginUpdates(undefined, { force: false, locale: 'en' })
      expect(fetchCalls).toBe(callsAfterFirstEn)
      expect(secondEn).toEqual(firstEn)

      // Different locale uses its own cache entry
      const firstZh = await cm.checkPluginUpdates(undefined, { force: false, locale: 'zh-CN' })
      expect(fetchCalls).toBeGreaterThan(callsAfterFirstEn)
      const callsAfterFirstZh = fetchCalls
      const secondZh = await cm.checkPluginUpdates(undefined, { force: false, locale: 'zh-CN' })
      expect(fetchCalls).toBe(callsAfterFirstZh)
      expect(secondZh).toEqual(firstZh)
    } finally {
      await fs.rm(dir, { recursive: true, force: true })
    }
  })

  it('prevents English projection write-back on builtin SubAgent and Skill updates while allowing real custom overrides', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'crabot-admin-i18n-writeback-'))
    try {
      const admin = new AdminModule(
        { moduleId: 'admin-web', moduleType: 'admin', version: '1', protocolVersion: '1', port: 0, subscriptions: [] },
        { web_port: 0, data_dir: dir },
      )
      await admin['modelProviderManager'].initialize()

      const defaults = getBuiltinSubAgents()
      const subAgentManager = new SubAgentManager(dir, getBuiltinSubAgents)
      await subAgentManager.initialize()
      await subAgentManager.seedBuiltin(defaults)
      ;(admin as any).subAgentManager = subAgentManager

      const target = defaults[0]
      const projectedEn = localizeBuiltinSubAgent(target, 'en')
      expect(projectedEn.description).not.toBe(target.description)

      // 1. Echoing projected English description while toggling enabled must NOT persist a description override
      ;(admin as any).readJsonBody = async () => ({
        description: projectedEn.description,
        enabled: false,
      })
      const updateEnRes = makeMockRes()
      await (admin as any).handleUpdateSubAgentApi(fakeReq('en'), updateEnRes, target.id)
      expect(updateEnRes.statusCode).toBe(200)
      expect(updateEnRes.json.description).toBe(projectedEn.description)
      expect(updateEnRes.json.enabled).toBe(false)
      expect(subAgentManager.get(target.id)?.description).toBe(target.description)

      const storedAfterEn = JSON.parse(await fs.readFile(path.join(dir, 'subagents.json'), 'utf8'))
      const storedEntryAfterEn = storedAfterEn.entries.find((e: any) => e.id === target.id)
      expect(storedEntryAfterEn.enabled).toBe(false)
      expect('description' in storedEntryAfterEn).toBe(false)

      // 2. Submitting a genuine custom description MUST be persisted as a user override
      ;(admin as any).readJsonBody = async () => ({
        description: 'Custom planner description',
      })
      const customRes = makeMockRes()
      await (admin as any).handleUpdateSubAgentApi(fakeReq('en'), customRes, target.id)
      expect(customRes.statusCode).toBe(200)
      expect(customRes.json.description).toBe('Custom planner description')
      expect(subAgentManager.get(target.id)?.description).toBe('Custom planner description')

      const storedAfterCustom = JSON.parse(await fs.readFile(path.join(dir, 'subagents.json'), 'utf8'))
      const storedEntryAfterCustom = storedAfterCustom.entries.find((e: any) => e.id === target.id)
      expect(storedEntryAfterCustom.description).toBe('Custom planner description')

      // 3. Same inverse-projection guard for builtin Skills via handleUpdateSkillApi
      const skillDefault = getBuiltinSkills()[0]
      const skillEn = localizeBuiltinSkill(skillDefault, 'en')
      let currentSkill = { ...skillDefault }
      const receivedSkillUpdates: any[] = []
      ;(admin as any).skillManager = {
        get: (id: string) => (id === skillDefault.id ? currentSkill : undefined),
        update: async (_id: string, params: any) => {
          receivedSkillUpdates.push(params)
          currentSkill = { ...currentSkill, ...params }
          return currentSkill
        },
        toRestEntry: async (entry: typeof currentSkill) => entry,
      }
      ;(admin as any).readJsonBody = async () => ({
        description: skillEn.description,
        enabled: false,
      })
      const skillUpdateEnRes = makeMockRes()
      await (admin as any).handleUpdateSkillApi(fakeReq('en'), skillUpdateEnRes, skillDefault.id)
      expect(skillUpdateEnRes.statusCode).toBe(200)
      expect(skillUpdateEnRes.json.description).toBe(skillEn.description)
      expect(receivedSkillUpdates[0].description).toBe(skillDefault.description)
      expect(currentSkill.description).toBe(skillDefault.description)

      // Custom Skill description still persists
      ;(admin as any).readJsonBody = async () => ({ description: 'My custom skill summary' })
      const skillCustomRes = makeMockRes()
      await (admin as any).handleUpdateSkillApi(fakeReq('en'), skillCustomRes, skillDefault.id)
      expect(skillCustomRes.statusCode).toBe(200)
      expect(skillCustomRes.json.description).toBe('My custom skill summary')
      expect(currentSkill.description).toBe('My custom skill summary')

      // Direct pure helper checks for edge cases
      expect(restoreBuiltinSubAgentDescription(undefined, { description: 'x' })).toEqual({ description: 'x' })
      expect(restoreBuiltinSkillDescription(undefined, { description: 'x' })).toEqual({ description: 'x' })
    } finally {
      await fs.rm(dir, { recursive: true, force: true })
    }
  })
})
