/**
 * Admin 后端国际化解析与只读响应投影工具（protocol-admin v0.5.31 / i18n Phase 2）。
 *
 * 原则：
 * - 统一按 Accept-Language -> GlobalModelConfig.locale -> detectSystemLocale() -> 'zh-CN' 解析语言
 * - 所有投影函数均为纯函数，不修改输入对象或落盘数据
 * - 仅在存储文本仍等于内置默认中文值时进行英文投影，保留用户自定义修改
 * - 不翻译内部 LLM Prompt（SKILL.md / Subagent prompt 字段 / Schedule task_template.description）
 */

import type { IncomingMessage } from 'node:http'
import {
  detectSystemLocale,
  resolveLocale,
  type LocalePreference,
  type SupportedLocale,
} from 'crabot-shared'
import { BUILTIN_SKILL_IDS } from './builtin-skills.js'
import { BUILTIN_SUBAGENT_IDS } from './builtin-subagents.js'
import type { ChannelCatalogItem } from './channel-catalog.js'
import type { SkillRegistryEntry } from './mcp-skill-manager.js'
import type {
  AgentImplementation,
  ChannelImplementation,
  ChannelLocalizedText,
  ChannelOnboardingMethod,
  ChannelOnboardingParamProperty,
  ChannelOnboardingParamsSchema,
  ChannelPluginCatalogEntry,
  ChannelSchemaPropertyI18n,
  LocalizedTextMap,
  PermissionTemplate,
  PresetVendor,
  Schedule,
  SubAgentRegistryEntry,
} from './types.js'

/**
 * 解析 HTTP Accept-Language 请求头，仅映射支持语言（en* -> 'en'，zh* -> 'zh-CN'）。
 * 缺失或无匹配项时返回 null，交由全局设置与系统语言回退。
 */
export function parseAcceptLanguage(header: string | string[] | undefined): SupportedLocale | null {
  const raw = Array.isArray(header) ? header.join(',') : header
  if (typeof raw !== 'string' || !raw.trim()) return null

  const candidates = raw
    .split(',')
    .map((part, index) => {
      const [tagRaw, ...params] = part.trim().split(';')
      const tag = tagRaw?.trim().toLowerCase() ?? ''
      let q = 1
      for (const param of params) {
        const match = param.trim().match(/^q=([0-9]*\.?[0-9]+)$/i)
        if (match) {
          const parsed = Number(match[1])
          if (Number.isFinite(parsed)) q = parsed
        }
      }
      return { tag, q, index }
    })
    .filter(item => item.tag.length > 0 && item.q > 0)
    .sort((a, b) => (b.q !== a.q ? b.q - a.q : a.index - b.index))

  for (const item of candidates) {
    if (item.tag === 'en' || item.tag.startsWith('en-')) return 'en'
    if (item.tag === 'zh' || item.tag.startsWith('zh-')) return 'zh-CN'
  }
  return null
}

/** 解析全局配置的最终有效语言。 */
export function resolveEffectiveGlobalLocale(globalLocale?: LocalePreference | null): SupportedLocale {
  return resolveLocale(globalLocale, detectSystemLocale())
}

/** 解析单次 HTTP 请求语言：Accept-Language -> GlobalModelConfig.locale -> detectSystemLocale() -> 'zh-CN'。 */
export function resolveRequestLocale(
  req?: IncomingMessage,
  globalLocale?: LocalePreference | null,
): SupportedLocale {
  const fromHeader = parseAcceptLanguage(req?.headers?.['accept-language'])
  if (fromHeader) return fromHeader
  if (globalLocale === 'zh-CN' || globalLocale === 'en') return globalLocale
  const systemLocale = detectSystemLocale()
  if (!systemLocale) return 'zh-CN'
  return resolveLocale(globalLocale, systemLocale)
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function pickLocalizedText(
  i18n: LocalizedTextMap<ChannelLocalizedText> | undefined,
  locale: SupportedLocale,
): ChannelLocalizedText | undefined {
  if (!i18n) return undefined
  const direct = i18n[locale]
  if (direct) return direct
  return undefined
}

function pickLocalizedSchemaProp(
  i18n: LocalizedTextMap<ChannelSchemaPropertyI18n> | undefined,
  locale: SupportedLocale,
): ChannelSchemaPropertyI18n | undefined {
  if (!i18n) return undefined
  return i18n[locale]
}

// ============================================================================
// PresetVendor 只读投影
// ============================================================================

export function localizePresetVendor(vendor: PresetVendor, locale: SupportedLocale): PresetVendor {
  const overrideName = vendor.i18n?.[locale]?.name
  if (!overrideName) return vendor
  return { ...vendor, name: overrideName }
}

// ============================================================================
// Core Agent Definition 只读投影
// ============================================================================

const CORE_MODEL_ROLE_EN: Readonly<Record<string, string>> = {
  powerful: 'Powerful model for primary workers, complex reasoning, planning, and Manager loop decisions',
  cost_effective: 'Cost-effective model for routine execution, summaries, lightweight calls, and vision digestion',
}

interface ExtraSchemaTranslation {
  title: string
  description: string
  options?: Readonly<Record<string, string>>
}

const CORE_EXTRA_SCHEMA_EN: Readonly<Record<string, ExtraSchemaTranslation>> = {
  progress_report_master_private: {
    title: 'Master Private Chat Updates',
    description: 'How progress updates are reported in private chats with the Master',
    options: { silent: 'Silent', text_forward: 'Text Forward', digest: 'Periodic Digest' },
  },
  progress_report_other_private: {
    title: 'Other Private Chat Updates',
    description: 'How progress updates are reported in private chats with other contacts',
    options: { silent: 'Silent', text_forward: 'Text Forward', digest: 'Periodic Digest' },
  },
  progress_report_group: {
    title: 'Group Chat Updates',
    description: 'How progress updates are reported in group chats',
    options: { silent: 'Silent', text_forward: 'Text Forward', digest: 'Periodic Digest' },
  },
  progress_digest_interval_seconds: {
    title: 'Digest Interval (seconds)',
    description: 'Reporting interval when using periodic digest mode',
  },
  progress_digest_mode: {
    title: 'Digest Mode',
    description: 'llm: generate summary with an LLM; extract: extract key sentences directly',
    options: { llm: 'LLM Summary', extract: 'Extract Key Sentences' },
  },
  group_attention_min_ms: {
    title: 'Min Group Check Interval (ms)',
    description: 'Minimum interval before checking a group chat again after replying',
  },
  group_attention_max_ms: {
    title: 'Max Group Check Interval (ms)',
    description: 'Upper bound on the group chat check interval',
  },
  goal_mode_enabled: {
    title: 'Objective Mode',
    description: 'When enabled, Workers can commit to a task objective audited on completion; when disabled, tasks finish without audit',
  },
}

export function localizeCoreAgentImplementation(
  impl: AgentImplementation,
  locale: SupportedLocale,
): AgentImplementation {
  if (locale !== 'en') return impl
  return {
    ...impl,
    model_roles: impl.model_roles.map(role => {
      const enDesc = CORE_MODEL_ROLE_EN[role.key]
      return enDesc ? { ...role, description: enDesc } : role
    }),
    extra_schema: impl.extra_schema?.map(field => {
      const tr = CORE_EXTRA_SCHEMA_EN[field.key]
      if (!tr) return field
      return {
        ...field,
        title: tr.title,
        description: tr.description,
        ...(field.options && tr.options
          ? {
              options: field.options.map(opt => {
                const label = tr.options?.[String(opt.value)]
                return label ? { ...opt, label } : opt
              }),
            }
          : {}),
      }
    }),
  }
}

// ============================================================================
// 内置 Skills / Subagents / Permission Templates / Schedules 只读投影
// ============================================================================

const BUILTIN_SKILL_DESC_MAP: Readonly<Record<string, { zh: string; en: string }>> = {
  [BUILTIN_SKILL_IDS.writingPlans]: {
    zh: 'planner 输出 plan 的标准（含自检流程）；用于 code_planner 的核心行为规范',
    en: 'Standard for planner output plans (including self-check); core workflow for code_planner',
  },
  [BUILTIN_SKILL_IDS.systematicDebugging]: {
    zh: '调试时找根因而非随机 fix；用于 code_writer 在测试失败时的策略',
    en: 'Find root causes instead of applying random fixes; test-failure debugging strategy for code_writer',
  },
  [BUILTIN_SKILL_IDS.verificationBeforeCompletion]: {
    zh: '完成前核对当前改动和结论范围内的验证证据；用于 code_writer 防"假完成"',
    en: 'Verify evidence covering current changes and conclusions before finishing; prevents premature completion',
  },
  [BUILTIN_SKILL_IDS.harnessWrappedReport]: {
    zh: '按需读取 Harness 模型 Token 用量与协作画像自我认知，生成交互式视觉年度报告、阶段卡片或定时简报',
    en: 'Generate on-demand interactive Harness token usage & persona Wrapped reports, recap cards, or scheduled digests',
  },
}

export function localizeBuiltinSkill<T extends Pick<SkillRegistryEntry, 'id' | 'description' | 'is_builtin'>>(
  entry: T,
  locale: SupportedLocale,
): T {
  if (locale !== 'en' || !entry.is_builtin) return entry
  const mapping = BUILTIN_SKILL_DESC_MAP[entry.id]
  if (!mapping || entry.description !== mapping.zh) return entry
  return { ...entry, description: mapping.en }
}

/**
 * 更新内置 Skill 前的反投影：若存储条目仍为默认中文描述，且请求体原样回传了英文投影串，
 * 则还原为默认中文种子，避免 HTTP 语言投影被误写回磁盘。
 */
export function restoreBuiltinSkillDescription<T extends { description?: string }>(
  existing: Pick<SkillRegistryEntry, 'id' | 'is_builtin' | 'description'> | undefined,
  params: T,
): T {
  if (!existing?.is_builtin) return params
  const mapping = BUILTIN_SKILL_DESC_MAP[existing.id]
  if (!mapping || existing.description !== mapping.zh || params.description !== mapping.en) return params
  return { ...params, description: mapping.zh }
}

const BUILTIN_SUBAGENT_DESC_MAP: Readonly<Record<string, { zh: string; en: string }>> = {
  [BUILTIN_SUBAGENT_IDS.codePlanner]: {
    zh: '代码改动规划专家：分析需求 + 输出详细 plan 到 markdown 文件',
    en: 'Code planning specialist: analyzes requirements and writes a detailed Markdown plan',
  },
  [BUILTIN_SUBAGENT_IDS.codeWriter]: {
    zh: '代码编写专家：读 plan 文件，按 task 执行（用 cost_effective 模型）',
    en: 'Code implementation specialist: follows a plan file task by task (uses cost_effective model)',
  },
  [BUILTIN_SUBAGENT_IDS.researchCollector]: {
    zh: '通用调查员：批量消化 raw 信息（web / 本地文件 / shell 输出 / 图片）→ 提炼 ≤2K tokens 精炼结论',
    en: 'General research collector: digests raw web, file, shell, and image inputs into concise conclusions (<=2K tokens)',
  },
  [BUILTIN_SUBAGENT_IDS.goalAuditor]: {
    zh: '目标审计员（系统专用）：对照 task.goal 验证 final 交付，pass/fail 二元判决',
    en: 'Objective auditor (system-only): verifies final delivery against task.goal with a binary pass/fail verdict',
  },
  [BUILTIN_SUBAGENT_IDS.taskReviewer]: {
    zh: '默认 task 审查员：一次性审 spec_compliance 与 code_quality',
    en: 'Default task reviewer: reviews both spec compliance and code quality in one pass',
  },
  [BUILTIN_SUBAGENT_IDS.specReviewer]: {
    zh: 'spec 专项审查员：默认 reviewer 不够时，对照 task 规范验证实施代码不少做、不多做',
    en: 'Spec compliance specialist: verifies implementation matches the task spec with no omissions or scope creep',
  },
  [BUILTIN_SUBAGENT_IDS.codeQualityReviewer]: {
    zh: '代码质量专项审查员：默认 reviewer 不够时，审命名 / 错误处理 / 死代码 / 风格对齐 / 测试覆盖',
    en: 'Code quality specialist: checks naming, error handling, dead code, style alignment, and test coverage',
  },
}

export function localizeBuiltinSubAgent<T extends Pick<SubAgentRegistryEntry, 'id' | 'description' | 'is_builtin'>>(
  entry: T,
  locale: SupportedLocale,
): T {
  if (locale !== 'en' || !entry.is_builtin) return entry
  const mapping = BUILTIN_SUBAGENT_DESC_MAP[entry.id]
  if (!mapping || entry.description !== mapping.zh) return entry
  return { ...entry, description: mapping.en }
}

/**
 * 更新内置 SubAgent 前的反投影：若存储条目仍为默认中文描述，且请求体原样回传了英文投影串，
 * 则还原为默认中文种子，避免英文投影作为 override 写入 subagents.json 并污染 delegate_task 描述。
 */
export function restoreBuiltinSubAgentDescription<T extends { description?: string }>(
  existing: Pick<SubAgentRegistryEntry, 'id' | 'is_builtin' | 'description'> | undefined,
  params: T,
): T {
  if (!existing?.is_builtin) return params
  const mapping = BUILTIN_SUBAGENT_DESC_MAP[existing.id]
  if (!mapping || existing.description !== mapping.zh || params.description !== mapping.en) return params
  return { ...params, description: mapping.zh }
}

const SYSTEM_PERMISSION_TEMPLATE_MAP: Readonly<Record<string, { nameZh: string; nameEn: string; descZh: string; descEn: string }>> = {
  master_private: {
    nameZh: 'Master 私聊',
    nameEn: 'Master Private Chat',
    descZh: 'Master 用户私聊的权限配置',
    descEn: 'Permissions for private chats with the Master user',
  },
  group_default: {
    nameZh: '群聊默认',
    nameEn: 'Group Default',
    descZh: '群聊的默认权限配置（仅开放记忆和消息）',
    descEn: 'Default permissions for group chats (memory and messaging only)',
  },
  minimal: {
    nameZh: '最低权限',
    nameEn: 'Minimal',
    descZh: '最低权限配置',
    descEn: 'Minimal permission set',
  },
  standard: {
    nameZh: '普通权限',
    nameEn: 'Standard',
    descZh: '普通用户的权限配置',
    descEn: 'Standard permissions for regular users',
  },
  group_scheduler: {
    nameZh: '群聊排程',
    nameEn: 'Group Scheduler',
    descZh: '群聊场景下允许群成员通过 LLM 审核创建简单定时任务（如提醒）',
    descEn: 'Allows group members to create simple scheduled tasks (such as reminders) after LLM review',
  },
}

export function localizeSystemPermissionTemplate<T extends Pick<PermissionTemplate, 'id' | 'name' | 'description' | 'is_system'>>(
  template: T,
  locale: SupportedLocale,
): T {
  if (locale !== 'en' || !template.is_system) return template
  const mapping = SYSTEM_PERMISSION_TEMPLATE_MAP[template.id]
  if (!mapping) return template
  const nextName = template.name === mapping.nameZh ? mapping.nameEn : template.name
  const nextDesc = template.description === mapping.descZh ? mapping.descEn : template.description
  if (nextName === template.name && nextDesc === template.description) return template
  return { ...template, name: nextName, description: nextDesc }
}

const BUILTIN_SCHEDULE_MAP: Readonly<Record<string, { nameZh: string; nameEn: string; descZh: string; descEn: string }>> = {
  daily_reflection: {
    nameZh: '每日反思',
    nameEn: 'Daily Reflection',
    descZh: '每天凌晨 2 点自动执行反思，分析前一天任务执行情况，提炼经验写入长期记忆。',
    descEn: 'Runs automatically at 02:00 daily to review the previous day’s execution and save lessons to long-term memory.',
  },
  memory_maintenance: {
    nameZh: '记忆维护',
    nameEn: 'Memory Maintenance',
    descZh: '每天凌晨 4 点跑 memory.run_maintenance(scope=all)，做观察期到期检查 / stale 老化 / trash 清理。',
    descEn: 'Runs memory.run_maintenance(scope=all) at 04:00 daily for observation expiry checks, staleness aging, and trash cleanup.',
  },
}

export function localizeBuiltinSchedule<T extends Pick<Schedule, 'name' | 'description' | 'is_builtin' | 'task_template'>>(
  schedule: T,
  locale: SupportedLocale,
): T {
  if (locale !== 'en' || !schedule.is_builtin) return schedule
  const taskType = schedule.task_template?.type
  if (typeof taskType !== 'string') return schedule
  const mapping = BUILTIN_SCHEDULE_MAP[taskType]
  if (!mapping) return schedule
  const nextName = schedule.name === mapping.nameZh ? mapping.nameEn : schedule.name
  const nextDesc = schedule.description === mapping.descZh ? mapping.descEn : schedule.description
  if (nextName === schedule.name && nextDesc === schedule.description) return schedule
  // Never mutate task_template.description (internal LLM prompt).
  return { ...schedule, name: nextName, description: nextDesc }
}

/**
 * 更新内置 Schedule 前的反投影：若存储条目仍为默认中文名称/描述，且请求体回传了对应的英文投影串，
 * 则还原为默认中文种子，避免英文投影落盘并污染 schedule_name / {{schedule_name}}。
 */
export function restoreBuiltinScheduleFields<T extends { name?: string; description?: string }>(
  existing: Pick<Schedule, 'name' | 'description' | 'is_builtin' | 'task_template'> | undefined,
  params: T,
): T {
  if (!existing?.is_builtin) return params
  const taskType = existing.task_template?.type
  if (typeof taskType !== 'string') return params
  const mapping = BUILTIN_SCHEDULE_MAP[taskType]
  if (!mapping) return params
  const nextName =
    params.name !== undefined && existing.name === mapping.nameZh && params.name === mapping.nameEn
      ? mapping.nameZh
      : params.name
  const nextDesc =
    params.description !== undefined && existing.description === mapping.descZh && params.description === mapping.descEn
      ? mapping.descZh
      : params.description
  if (nextName === params.name && nextDesc === params.description) return params
  return {
    ...params,
    ...(nextName !== params.name ? { name: nextName } : {}),
    ...(nextDesc !== params.description ? { description: nextDesc } : {}),
  }
}

// ============================================================================
// Channel Catalog / Onboarding / Manifest 只读投影
// ============================================================================

export function localizeChannelCatalogItem(
  item: ChannelCatalogItem,
  locale: SupportedLocale,
): { name: string; description?: string } {
  const tr = pickLocalizedText(item.i18n, locale)
  return {
    name: tr?.name ?? item.name,
    ...(tr?.description !== undefined || item.description !== undefined
      ? { description: tr?.description ?? item.description }
      : {}),
  }
}

export function localizeChannelCatalogEntry(
  entry: ChannelPluginCatalogEntry,
  locale: SupportedLocale,
  i18n?: LocalizedTextMap<ChannelLocalizedText>,
): ChannelPluginCatalogEntry {
  const tr = pickLocalizedText(i18n, locale)
  if (!tr) return entry
  return {
    ...entry,
    ...(tr.name !== undefined ? { name: tr.name } : {}),
    ...(tr.description !== undefined ? { description: tr.description } : {}),
  }
}

function localizeSchemaProperty(
  prop: Record<string, unknown>,
  locale: SupportedLocale,
): Record<string, unknown> {
  const rawI18n = isPlainObject(prop.i18n) ? (prop.i18n as LocalizedTextMap<ChannelSchemaPropertyI18n>) : undefined
  const tr = pickLocalizedSchemaProp(rawI18n, locale)
  if (!tr) return prop
  return {
    ...prop,
    ...(typeof tr.title === 'string' ? { title: tr.title } : {}),
    ...(typeof tr.description === 'string' ? { description: tr.description } : {}),
    ...(Array.isArray(tr.enum_titles) ? { enum_titles: [...tr.enum_titles] } : {}),
  }
}

export function localizeOnboardingParamsSchema(
  schema: ChannelOnboardingParamsSchema | undefined,
  locale: SupportedLocale,
): ChannelOnboardingParamsSchema | undefined {
  if (!schema || !isPlainObject(schema.properties)) return schema
  let changed = false
  const nextProperties: Record<string, ChannelOnboardingParamProperty> = {}
  for (const [key, prop] of Object.entries(schema.properties)) {
    if (!isPlainObject(prop)) {
      nextProperties[key] = prop
      continue
    }
    const localized = localizeSchemaProperty(prop as unknown as Record<string, unknown>, locale)
    if (localized !== (prop as unknown as Record<string, unknown>)) changed = true
    nextProperties[key] = localized as unknown as ChannelOnboardingParamProperty
  }
  if (!changed) return schema
  return { ...schema, properties: nextProperties }
}

function localizeOnboardingMethod(
  method: ChannelOnboardingMethod,
  locale: SupportedLocale,
): ChannelOnboardingMethod {
  const tr = pickLocalizedText(method.i18n, locale)
  const paramsSchema = localizeOnboardingParamsSchema(method.params_schema, locale)
  if (!tr && paramsSchema === method.params_schema) return method
  return {
    ...method,
    ...(typeof tr?.name === 'string' ? { name: tr.name } : {}),
    ...(typeof tr?.description === 'string' ? { description: tr.description } : {}),
    ...(paramsSchema !== undefined ? { params_schema: paramsSchema } : {}),
  }
}

function localizeConfigSchema(
  schema: Record<string, unknown> | undefined,
  locale: SupportedLocale,
): Record<string, unknown> | undefined {
  if (!schema || !isPlainObject(schema.properties)) return schema
  let changed = false
  const nextProperties: Record<string, unknown> = {}
  for (const [key, prop] of Object.entries(schema.properties)) {
    if (!isPlainObject(prop)) {
      nextProperties[key] = prop
      continue
    }
    const localized = localizeSchemaProperty(prop, locale)
    if (localized !== prop) changed = true
    nextProperties[key] = localized
  }
  if (!changed) return schema
  return { ...schema, properties: nextProperties }
}

export function localizeChannelImplementation(
  impl: ChannelImplementation,
  locale: SupportedLocale,
): ChannelImplementation {
  const tr = pickLocalizedText(impl.i18n, locale)
  const configSchema = localizeConfigSchema(impl.config_schema, locale)
  const onboardingMethods = impl.onboarding_methods?.map(method => localizeOnboardingMethod(method, locale))
  const methodsChanged = onboardingMethods
    ? onboardingMethods.some((method, index) => method !== impl.onboarding_methods?.[index])
    : false
  if (!tr?.name && configSchema === impl.config_schema && !methodsChanged) return impl
  return {
    ...impl,
    ...(typeof tr?.name === 'string' ? { name: tr.name } : {}),
    ...(configSchema !== undefined ? { config_schema: configSchema } : {}),
    ...(onboardingMethods !== undefined ? { onboarding_methods: onboardingMethods } : {}),
  }
}

// ============================================================================
// Admin 高频用户可见文案字典（错误码 / RPC code 始终保持不变）
// ============================================================================

export type AdminMessageKey =
  | 'config.missingLlm'
  | 'config.warningProviderMissing'
  | 'config.warningMemoryUnconfigured'
  | 'config.warningMemoryUnreachable'
  | 'channel.pluginOpConflict'
  | 'channel.registryRefreshFailed'
  | 'channel.registryRefreshFallback'
  | 'channel.installNoCompatibleVersion'
  | 'channel.installIncomplete'
  | 'channel.installFailed'
  | 'channel.updateNoStableVersion'
  | 'channel.updateCheckFailed'
  | 'channel.updateCheckGenericFailed'
  | 'channel.notInstalled'
  | 'channel.unknownPlugin'
  | 'channel.upgradeCheckFailed'
  | 'channel.upgradeDownloadFailed'
  | 'channel.upgradeVerifyFailed'
  | 'channel.upgradeReloadFailed'
  | 'channel.upgradeFailed'
  | 'channel.rollbackUnavailable'
  | 'channel.rollbackRevoked'
  | 'channel.rollbackMissingDir'
  | 'channel.rollbackReloadFailed'
  | 'channel.rollbackFailed'
  | 'channel.forceMustBeBoolean'
  | 'channel.invalidImplementationId'
  | 'auth.humanAdminRequired'
  | 'auth.serverNotInitialized'
  | 'auth.invalidPassword'
  | 'auth.passwordTooShort'
  | 'auth.internalTokenCannotChangePassword'
  | 'auth.concurrentPasswordConfigured'
  | 'skill.noPreviousVersion'
  | 'onboarding.paramsMustBeObject'
  | 'onboarding.missingRequiredParam'
  | 'onboarding.emptyRequiredParam'
  | 'onboarding.paramTypeMismatch'
  | 'onboarding.paramOutOfRange'
  | 'onboarding.type.string'
  | 'onboarding.type.boolean'
  | 'onboarding.type.number'
  | 'onboarding.type.integer'

const ADMIN_MESSAGES: Record<AdminMessageKey, Record<SupportedLocale, string>> = {
  'config.missingLlm': {
    'zh-CN': '全局 LLM 模型未配置',
    en: 'Default LLM model is not configured',
  },
  'config.warningProviderMissing': {
    'zh-CN': 'LLM Provider {providerId} 不存在',
    en: 'LLM Provider {providerId} does not exist',
  },
  'config.warningMemoryUnconfigured': {
    'zh-CN': 'Memory 模块未配置',
    en: 'Memory module is not configured',
  },
  'config.warningMemoryUnreachable': {
    'zh-CN': 'Memory 模块不可达',
    en: 'Memory module is unreachable',
  },
  'channel.pluginOpConflict': {
    'zh-CN': '该插件正在执行安装、升级或回滚操作，请稍后再试',
    en: 'This plugin is currently installing, upgrading, or rolling back. Please try again later.',
  },
  'channel.registryRefreshFailed': {
    'zh-CN': '刷新官方渠道目录失败，请检查国内 npm 源及网络后重试；已保留本地目录缓存。',
    en: 'Failed to refresh the official channel registry. Check your npm registry and network, then try again. The local cache was kept.',
  },
  'channel.registryRefreshFallback': {
    'zh-CN': '刷新官方渠道目录失败，已继续使用本地目录检查更新。',
    en: 'Failed to refresh the official channel registry; continuing update checks with the local cached catalog.',
  },
  'channel.installNoCompatibleVersion': {
    'zh-CN': '未找到兼容当前主程序的插件版本，请检查国内 npm 源或升级主程序',
    en: 'No plugin version compatible with this host was found. Check your npm registry or upgrade CRABOT.',
  },
  'channel.installIncomplete': {
    'zh-CN': '插件安装不完整，请重试',
    en: 'Plugin installation is incomplete. Please try again.',
  },
  'channel.installFailed': {
    'zh-CN': '插件安装失败，请检查国内 npm 源及网络后重试；缓存和原有版本已保留。',
    en: 'Plugin installation failed. Check your npm registry and network, then try again. Cached data and the previous version were kept.',
  },
  'channel.updateNoStableVersion': {
    'zh-CN': '未找到兼容当前主程序的稳定版本',
    en: 'No stable version compatible with this host was found',
  },
  'channel.updateCheckFailed': {
    'zh-CN': '检查更新失败，请检查国内 npm 源及网络后重试',
    en: 'Failed to check for updates. Check your npm registry and network, then try again.',
  },
  'channel.updateCheckGenericFailed': {
    'zh-CN': '检查插件更新失败，请稍后重试。',
    en: 'Failed to check plugin updates. Please try again later.',
  },
  'channel.notInstalled': {
    'zh-CN': '请先在模块页安装此 Channel 插件',
    en: 'Install this Channel plugin on the Modules page first.',
  },
  'channel.unknownPlugin': {
    'zh-CN': '未知 Channel 插件',
    en: 'Unknown Channel plugin',
  },
  'channel.upgradeCheckFailed': {
    'zh-CN': '检查更新失败，请检查国内 npm 源及网络后重试；原有版本已保留。',
    en: 'Failed to check for updates. Check your npm registry and network, then try again. The current version was kept.',
  },
  'channel.upgradeDownloadFailed': {
    'zh-CN': '新版插件下载或核验失败，现有运行实例未受影响。',
    en: 'Failed to download or verify the new plugin version. Running instances were not affected.',
  },
  'channel.upgradeVerifyFailed': {
    'zh-CN': '新版插件核验失败，已保留原版本。',
    en: 'Failed to verify the new plugin version. The previous version was kept.',
  },
  'channel.upgradeReloadFailed': {
    'zh-CN': '插件授权入口重载失败，已保留原版本。',
    en: 'Failed to reload the plugin onboarding handler. The previous version was kept.',
  },
  'channel.upgradeFailed': {
    'zh-CN': '插件升级失败，原有版本已保留，请检查日志后重试。',
    en: 'Plugin upgrade failed. The previous version was kept; check logs and try again.',
  },
  'channel.rollbackUnavailable': {
    'zh-CN': '当前没有可用的上一版本可回滚',
    en: 'No previous plugin version is available for rollback.',
  },
  'channel.rollbackRevoked': {
    'zh-CN': '上一版本已被安全吊销，无法回滚',
    en: 'The previous version has been revoked for security reasons and cannot be rolled back.',
  },
  'channel.rollbackMissingDir': {
    'zh-CN': '上一版本目录缺失或未通过完整性校验，无法回滚',
    en: 'The previous version directory is missing or failed integrity verification.',
  },
  'channel.rollbackReloadFailed': {
    'zh-CN': '回滚版本授权入口重载失败，已维持当前版本。',
    en: 'Failed to reload the rolled-back onboarding handler. The current version was kept.',
  },
  'channel.rollbackFailed': {
    'zh-CN': '插件回滚失败，请检查日志后重试。',
    en: 'Plugin rollback failed. Check logs and try again.',
  },
  'channel.forceMustBeBoolean': {
    'zh-CN': 'force 必须为布尔值',
    en: 'force must be a boolean',
  },
  'channel.invalidImplementationId': {
    'zh-CN': 'implementation_id 无效',
    en: 'Invalid implementation_id',
  },
  'auth.humanAdminRequired': {
    'zh-CN': '需要人类管理员凭据',
    en: 'Human Admin credential required',
  },
  'auth.serverNotInitialized': {
    'zh-CN': '管理员密码尚未配置，请先在终端运行一次 `crabot start`。',
    en: 'Admin password not configured. Run `crabot start` once on the terminal.',
  },
  'auth.invalidPassword': {
    'zh-CN': '密码错误',
    en: 'Invalid password',
  },
  'auth.passwordTooShort': {
    'zh-CN': '新密码至少需要 4 个字符。',
    en: 'New password must be at least 4 characters.',
  },
  'auth.internalTokenCannotChangePassword': {
    'zh-CN': '内部令牌无法修改管理员密码。',
    en: 'internal-token cannot change human password',
  },
  'auth.concurrentPasswordConfigured': {
    'zh-CN': '浏览器密码已被并发配置，请刷新后再修改。',
    en: 'Browser password was configured concurrently; refresh before changing it',
  },
  'skill.noPreviousVersion': {
    'zh-CN': '没有上一版',
    en: 'No previous version available',
  },
  'onboarding.paramsMustBeObject': {
    'zh-CN': 'params 必须是 JSON 对象',
    en: 'params must be a JSON object',
  },
  'onboarding.missingRequiredParam': {
    'zh-CN': '缺少必填参数：{label}',
    en: 'Missing required parameter: {label}',
  },
  'onboarding.emptyRequiredParam': {
    'zh-CN': '必填参数不能为空：{label}',
    en: 'Required parameter cannot be empty: {label}',
  },
  'onboarding.paramTypeMismatch': {
    'zh-CN': '参数 {label} {typeError}',
    en: 'Parameter {label} {typeError}',
  },
  'onboarding.paramOutOfRange': {
    'zh-CN': '参数 {label} 取值不在允许范围内',
    en: 'Parameter {label} value is not in the allowed range',
  },
  'onboarding.type.string': {
    'zh-CN': '必须是字符串',
    en: 'must be a string',
  },
  'onboarding.type.boolean': {
    'zh-CN': '必须是布尔值',
    en: 'must be a boolean',
  },
  'onboarding.type.number': {
    'zh-CN': '必须是有效数字',
    en: 'must be a valid number',
  },
  'onboarding.type.integer': {
    'zh-CN': '必须是整数',
    en: 'must be an integer',
  },
}

export function adminMsg(
  locale: SupportedLocale,
  key: AdminMessageKey,
  params?: Record<string, string | number>,
): string {
  const template = ADMIN_MESSAGES[key][locale]
  if (!params) return template
  return template.replace(/\{(\w+)\}/g, (_match, name: string) =>
    Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : `{${name}}`,
  )
}
