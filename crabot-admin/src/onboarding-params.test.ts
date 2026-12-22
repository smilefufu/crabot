import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import yaml from 'js-yaml'
import { describe, it, expect } from 'vitest'
import { validateOnboardingParams } from './onboarding-params.js'
import type { ChannelOnboardingMethod, ChannelOnboardingParamsSchema } from './types.js'

describe('validateOnboardingParams', () => {
  it('未声明 params_schema 时原样透传 params', () => {
    const raw = { custom_flag: true, nested: [1, 2] }
    expect(validateOnboardingParams(undefined, raw)).toEqual({ ok: true, params: raw })
    expect(validateOnboardingParams(undefined, undefined)).toEqual({ ok: true, params: undefined })
  })

  it('声明 params_schema 时拒绝非普通对象（数组/基础类型/null）', () => {
    const schema: ChannelOnboardingParamsSchema = { type: 'object', properties: {} }
    expect(validateOnboardingParams(schema, ['a']).ok).toBe(false)
    expect(validateOnboardingParams(schema, 'str').ok).toBe(false)
    expect(validateOnboardingParams(schema, 123).ok).toBe(false)
    expect(validateOnboardingParams(schema, null).ok).toBe(false)
  })

  it('自动回填缺失或 undefined 的 default，同时允许保留未在 properties 中声明的扩展键', () => {
    const schema: ChannelOnboardingParamsSchema = {
      type: 'object',
      properties: {
        homeserver_url: { type: 'string', title: '企业 Matrix 地址' },
        display_name: { type: 'string', title: 'Bot 显示昵称', default: 'Crabot' },
        auto_join: { type: 'boolean', title: '自动进群', default: true },
      },
    }
    const r = validateOnboardingParams(schema, { display_name: undefined, extra_hint: 'v1' })
    expect(r).toEqual({
      ok: true,
      params: {
        display_name: 'Crabot',
        auto_join: true,
        extra_hint: 'v1',
      },
    })
  })

  it('校验 required（缺失、null、string 纯空白均拒绝）', () => {
    const schema: ChannelOnboardingParamsSchema = {
      type: 'object',
      required: ['homeserver_url', 'tenant'],
      properties: {
        homeserver_url: { type: 'string', title: '服务器地址' },
        tenant: { type: 'string', default: 'default-tenant' },
      },
    }
    const missing = validateOnboardingParams(schema, {})
    expect(missing.ok).toBe(false)
    if (!missing.ok) expect(missing.error).toContain('服务器地址')

    const blank = validateOnboardingParams(schema, { homeserver_url: '   ' })
    expect(blank.ok).toBe(false)
    if (!blank.ok) expect(blank.error).toContain('服务器地址')

    // tenant 由 default 补齐后可通过 required 检查
    expect(validateOnboardingParams(schema, { homeserver_url: 'https://im.vongcloud.com' })).toEqual({
      ok: true,
      params: { homeserver_url: 'https://im.vongcloud.com', tenant: 'default-tenant' },
    })
  })

  it('不会把 Object.prototype 属性名误判为已传入参数', () => {
    const schema: ChannelOnboardingParamsSchema = {
      type: 'object',
      required: ['toString'],
      properties: {
        toString: { type: 'string', title: '标记' },
      },
    }
    const r = validateOnboardingParams(schema, {})
    expect(r.ok).toBe(false)
  })

  it('严格校验 string / boolean / number / integer 与 enum', () => {
    const schema: ChannelOnboardingParamsSchema = {
      type: 'object',
      properties: {
        domain: { type: 'string', title: '接入域', enum: ['feishu', 'lark'], default: 'feishu' },
        use_tls: { type: 'boolean', title: 'TLS' },
        port: { type: 'integer', title: '端口' },
        weight: { type: 'number', title: '权重' },
      },
    }
    expect(validateOnboardingParams(schema, { domain: 'lark', use_tls: true, port: 443, weight: 0.5 })).toEqual({
      ok: true,
      params: { domain: 'lark', use_tls: true, port: 443, weight: 0.5 },
    })
    expect(validateOnboardingParams(schema, { domain: 'other' }).ok).toBe(false)
    expect(validateOnboardingParams(schema, { use_tls: 'true' }).ok).toBe(false)
    expect(validateOnboardingParams(schema, { port: 443.5 }).ok).toBe(false)
    expect(validateOnboardingParams(schema, { weight: Number.NaN }).ok).toBe(false)
  })

  it('兼容 feishu manifest fixture 声明的 params_schema', () => {
    const here = path.dirname(fileURLToPath(import.meta.url))
    const manifestPath = path.resolve(here, '../tests/fixtures/channel-manifests/feishu.yaml')
    const manifest = yaml.load(fs.readFileSync(manifestPath, 'utf8')) as {
      onboarding_methods?: ChannelOnboardingMethod[]
    }
    const method = manifest.onboarding_methods?.find((m) => m.id === 'device_code_oauth')
    expect(method?.params_schema).toBeDefined()
    expect(validateOnboardingParams(method?.params_schema, {})).toEqual({
      ok: true,
      params: { domain: 'feishu' },
    })
    expect(validateOnboardingParams(method?.params_schema, { domain: 'lark' })).toEqual({
      ok: true,
      params: { domain: 'lark' },
    })
    expect(validateOnboardingParams(method?.params_schema, { domain: 'invalid' }).ok).toBe(false)
  })

  it('locale=en 时返回英文校验错误', () => {
    const schema: ChannelOnboardingParamsSchema = {
      type: 'object',
      required: ['domain'],
      properties: {
        domain: { type: 'string', title: 'Service Region', enum: ['feishu', 'lark'] },
        port: { type: 'integer', title: 'Port' },
      },
    }
    const missing = validateOnboardingParams(schema, {}, 'en')
    expect(missing).toEqual({ ok: false, error: 'Missing required parameter: Service Region' })
    const blank = validateOnboardingParams(schema, { domain: '  ' }, 'en')
    expect(blank).toEqual({ ok: false, error: 'Required parameter cannot be empty: Service Region' })
    const badEnum = validateOnboardingParams(schema, { domain: 'other' }, 'en')
    expect(badEnum).toEqual({ ok: false, error: 'Parameter Service Region value is not in the allowed range' })
    const badInt = validateOnboardingParams(schema, { domain: 'feishu', port: 1.5 }, 'en')
    expect(badInt).toEqual({ ok: false, error: 'Parameter Port must be an integer' })
    const badObj = validateOnboardingParams(schema, [], 'en')
    expect(badObj).toEqual({ ok: false, error: 'params must be a JSON object' })
  })
})
