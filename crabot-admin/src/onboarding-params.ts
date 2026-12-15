/**
 * Channel onboarding 参数校验与默认值规范化（protocol-admin §3.11）
 */

import type { ChannelOnboardingParamProperty, ChannelOnboardingParamsSchema } from './types.js'

export type OnboardingParamsValidationResult =
  | { ok: true; params: Record<string, unknown> | undefined }
  | { ok: false; error: string }

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function hasOwn(obj: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key)
}

function propertyLabel(prop: { title?: unknown } | undefined, key: string): string {
  return prop && typeof prop.title === 'string' && prop.title.trim() ? prop.title.trim() : key
}

function matchesScalarType(type: unknown, value: unknown): string | undefined {
  if (type === 'string' && typeof value !== 'string') return '必须是字符串'
  if (type === 'boolean' && typeof value !== 'boolean') return '必须是布尔值'
  if (type === 'number' && (typeof value !== 'number' || !Number.isFinite(value))) return '必须是有效数字'
  if (type === 'integer' && (typeof value !== 'number' || !Number.isInteger(value))) return '必须是整数'
  return undefined
}

/**
 * 对 POST /api/channels/onboard/begin 的 body.params 按 params_schema 做默认值回填与校验。
 * - 未声明 params_schema 时原样透传；
 * - 未在 properties 中声明的额外键保持透传（前向兼容）。
 */
export function validateOnboardingParams(
  schema: ChannelOnboardingParamsSchema | undefined,
  rawParams: unknown,
): OnboardingParamsValidationResult {
  if (!isPlainRecord(schema)) {
    return { ok: true, params: rawParams as Record<string, unknown> | undefined }
  }
  if (rawParams !== undefined && !isPlainRecord(rawParams)) {
    return { ok: false, error: 'params 必须是 JSON 对象' }
  }

  const normalized: Record<string, unknown> = rawParams ? { ...rawParams } : {}
  const properties: Record<string, ChannelOnboardingParamProperty> = isPlainRecord(schema.properties)
    ? schema.properties as Record<string, ChannelOnboardingParamProperty>
    : {}
  const propEntries = Object.entries(properties).filter((entry): entry is [string, ChannelOnboardingParamProperty] =>
    isPlainRecord(entry[1]),
  )

  for (const [key, prop] of propEntries) {
    if ((!hasOwn(normalized, key) || normalized[key] === undefined) && prop.default !== undefined) {
      normalized[key] = prop.default
    }
  }

  if (Array.isArray(schema.required)) {
    for (const rawKey of schema.required) {
      if (typeof rawKey !== 'string') continue
      const rawProp = hasOwn(properties, rawKey) ? properties[rawKey] : undefined
      const prop = isPlainRecord(rawProp) ? rawProp : undefined
      const label = propertyLabel(prop, rawKey)
      const val = hasOwn(normalized, rawKey) ? normalized[rawKey] : undefined
      if (val === undefined || val === null) {
        return { ok: false, error: `缺少必填参数：${label}` }
      }
      if (prop?.type === 'string' && typeof val === 'string' && val.trim().length === 0) {
        return { ok: false, error: `必填参数不能为空：${label}` }
      }
    }
  }

  for (const [key, prop] of propEntries) {
    if (!hasOwn(normalized, key) || normalized[key] === undefined) continue
    const val = normalized[key]
    const label = propertyLabel(prop, key)
    const typeError = matchesScalarType(prop.type, val)
    if (typeError) {
      return { ok: false, error: `参数 ${label} ${typeError}` }
    }
    if (Array.isArray(prop.enum) && !prop.enum.includes(val as string | number)) {
      return { ok: false, error: `参数 ${label} 取值不在允许范围内` }
    }
  }

  return { ok: true, params: normalized }
}
