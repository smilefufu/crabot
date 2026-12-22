/**
 * 系统 slash 指令常量 + 谓词。
 *
 * - admin 的 handleChannelMessage 在拦截这些 slash 后完全 engine 路径处理
 *   （不放行到 agent），admin 主动发出的系统话术统一加 [系统响应 <slash>] 或 [System Response <slash>] 前缀
 * - inbound slash 字面原文透传给 worker（靠 prompt 教化不模仿）
 * - outbound 老版裸 hint（无前缀）由 context-assembler 读时兜底加前缀
 *
 * Spec: 2026-05-25-goal-slash-commands-design.md §6
 * Spec: 2026-12-22-i18n-phase2-design.md D6
 */

import type { SupportedLocale } from './locale.js'

/**
 * Slash 字面规整：裸 trim() 不去零宽 / 变体选择符，IM 与复制粘贴常在词尾带上
 * 零宽空格（U+200B）等不可见字符，导致 "/认主​" 精确匹配失败、漏到 dispatcher。
 * 这里统一去掉这些不可见字符 + NFC 归一 + trim，所有 slash 拦截判定都过这一层。
 */
// 零宽空格/连接符(200B-200D)、word joiner(2060)、BOM(FEFF)、变体选择符(FE00-FE0F)
const INVISIBLE_CHARS_RE = /[\u200B-\u200D\u2060\uFEFF\uFE00-\uFE0F]/g

export function normalizeSlash(text: string | undefined | null): string {
  if (typeof text !== 'string') return ''
  return text.replace(INVISIBLE_CHARS_RE, '').normalize('NFC').trim()
}

// === 认主类 slash（中英双语；旧英文 /pair /apply 已废） ===
export const CLAIM_PAIR_COMMANDS: ReadonlySet<string> = new Set(['/认主', '/claim'])
export const CLAIM_COMMANDS: ReadonlySet<string> = new Set(['/认主', '/加好友', '/claim', '/add-friend'])

// === Goal slash 三条（独立 prefix / 整词，无子命令） ===
export const GOAL_SHOW_PREFIX = '/目标 ' as const
export const GOAL_CLEAR_PREFIX = '/清除目标 ' as const
export const GOAL_LIST_EXACT = '/目标列表' as const
// 漏 id 的兜底字面（用户只发 /目标 或 /清除目标 时进入引导话术）
export const GOAL_SHOW_BARE = '/目标' as const
export const GOAL_CLEAR_BARE = '/清除目标' as const

// === 英文 Goal slash 等价别名 ===
export const GOAL_SHOW_PREFIX_EN = '/goal ' as const
export const GOAL_CLEAR_PREFIX_EN = '/clear-goal ' as const
export const GOAL_LIST_EXACT_EN = '/goals' as const
export const GOAL_SHOW_BARE_EN = '/goal' as const
export const GOAL_CLEAR_BARE_EN = '/clear-goal' as const

export type ParsedGoalSlashCommand =
  | { kind: 'show'; locale: SupportedLocale; input: string; command: '/目标' | '/goal' }
  | { kind: 'clear'; locale: SupportedLocale; input: string; command: '/清除目标' | '/clear-goal' }
  | { kind: 'list'; locale: SupportedLocale; command: '/目标列表' | '/goals' }
  | { kind: 'missing_id'; locale: SupportedLocale; command: '/目标' | '/清除目标' | '/goal' | '/clear-goal' }

/**
 * 解析中文或英文 Goal slash 指令；不匹配返回 null。
 */
export function parseGoalSlashCommand(body: string | undefined | null): ParsedGoalSlashCommand | null {
  const normalized = normalizeSlash(body)
  if (!normalized) return null
  if (normalized.startsWith(GOAL_SHOW_PREFIX)) {
    return { kind: 'show', locale: 'zh-CN', input: normalized.slice(GOAL_SHOW_PREFIX.length).trim(), command: '/目标' }
  }
  if (normalized.startsWith(GOAL_SHOW_PREFIX_EN)) {
    return { kind: 'show', locale: 'en', input: normalized.slice(GOAL_SHOW_PREFIX_EN.length).trim(), command: '/goal' }
  }
  if (normalized.startsWith(GOAL_CLEAR_PREFIX)) {
    return { kind: 'clear', locale: 'zh-CN', input: normalized.slice(GOAL_CLEAR_PREFIX.length).trim(), command: '/清除目标' }
  }
  if (normalized.startsWith(GOAL_CLEAR_PREFIX_EN)) {
    return { kind: 'clear', locale: 'en', input: normalized.slice(GOAL_CLEAR_PREFIX_EN.length).trim(), command: '/clear-goal' }
  }
  if (normalized === GOAL_LIST_EXACT) {
    return { kind: 'list', locale: 'zh-CN', command: '/目标列表' }
  }
  if (normalized === GOAL_LIST_EXACT_EN) {
    return { kind: 'list', locale: 'en', command: '/goals' }
  }
  if (normalized === GOAL_SHOW_BARE) {
    return { kind: 'missing_id', locale: 'zh-CN', command: '/目标' }
  }
  if (normalized === GOAL_SHOW_BARE_EN) {
    return { kind: 'missing_id', locale: 'en', command: '/goal' }
  }
  if (normalized === GOAL_CLEAR_BARE) {
    return { kind: 'missing_id', locale: 'zh-CN', command: '/清除目标' }
  }
  if (normalized === GOAL_CLEAR_BARE_EN) {
    return { kind: 'missing_id', locale: 'en', command: '/clear-goal' }
  }
  return null
}

/**
 * 推断 slash 指令对应的响应语言：英文指令回 'en'，其余回 'zh-CN'。
 */
export function getSlashCommandLocale(text: string | undefined | null): SupportedLocale {
  const normalized = normalizeSlash(text)
  if (
    normalized === '/claim' ||
    normalized === '/add-friend' ||
    normalized === GOAL_SHOW_BARE_EN ||
    normalized.startsWith(GOAL_SHOW_PREFIX_EN) ||
    normalized === GOAL_CLEAR_BARE_EN ||
    normalized.startsWith(GOAL_CLEAR_PREFIX_EN) ||
    normalized === GOAL_LIST_EXACT_EN
  ) {
    return 'en'
  }
  return 'zh-CN'
}

// === 系统响应前缀（admin 主动发出 outbound 话术统一前缀） ===
const SYSTEM_RESPONSE_PREFIX = '[系统响应 '
const SYSTEM_RESPONSE_PREFIX_EN = '[System Response '

export function isSlashSystemResponse(text: string | undefined | null): boolean {
  if (typeof text !== 'string') return false
  const trimmed = text.trimStart()
  return trimmed.startsWith(SYSTEM_RESPONSE_PREFIX) || trimmed.startsWith(SYSTEM_RESPONSE_PREFIX_EN)
}

// === 老版裸 hint 字面（用于 context-assembler 老消息兜底） ===
export const LEGACY_UNCLAIMED_HINT_TEXT =
  '渠道未认主，请输入"/认主"，然后到 crabot 后台 对话对象->申请队列 中进行审批创建 Master 后方可正常对话。'

export const LEGACY_ALREADY_CLAIMED_HINT_TEXT =
  '当前渠道已认主，无需重复发送 /认主、/pair、/apply。'

export function isLegacyUnclaimedHint(text: string | undefined | null): boolean {
  if (typeof text !== 'string') return false
  return text === LEGACY_UNCLAIMED_HINT_TEXT
}

export function isLegacyAlreadyClaimedHint(text: string | undefined | null): boolean {
  if (typeof text !== 'string') return false
  return text === LEGACY_ALREADY_CLAIMED_HINT_TEXT
}

// === 新版 hint 文本（中文带 [系统响应 /认主] 前缀；英文带 [System Response /claim] 前缀） ===
export const UNCLAIMED_HINT_TEXT =
  `[系统响应 /认主]\n渠道未认主，请输入"/认主"，然后到 crabot 后台 对话对象->申请队列 中进行审批创建 Master 后方可正常对话。`

export const ALREADY_CLAIMED_HINT_TEXT =
  `[系统响应 /认主]\n当前渠道已认主，无需重复发送 /认主、/加好友。`

export const UNCLAIMED_HINT_TEXT_EN =
  `[System Response /claim]\nThis channel is not claimed yet. Send "/claim", then approve the Master request in CRABOT Admin under Contacts -> Requests to start chatting.`

export const ALREADY_CLAIMED_HINT_TEXT_EN =
  `[System Response /claim]\nThis channel is already claimed. No need to send /claim or /add-friend again.`

export function getUnclaimedHintText(locale: SupportedLocale): string {
  return locale === 'en' ? UNCLAIMED_HINT_TEXT_EN : UNCLAIMED_HINT_TEXT
}

export function getAlreadyClaimedHintText(locale: SupportedLocale): string {
  return locale === 'en' ? ALREADY_CLAIMED_HINT_TEXT_EN : ALREADY_CLAIMED_HINT_TEXT
}

// === 老式谓词，保留旧名转调（避免现有 import 大改） ===
export function isClaimCommand(text: string | undefined | null): boolean {
  if (typeof text !== 'string') return false
  return CLAIM_COMMANDS.has(normalizeSlash(text))
}

const SYSTEM_HINT_TEXTS: ReadonlySet<string> = new Set([
  UNCLAIMED_HINT_TEXT,
  ALREADY_CLAIMED_HINT_TEXT,
  UNCLAIMED_HINT_TEXT_EN,
  ALREADY_CLAIMED_HINT_TEXT_EN,
  LEGACY_UNCLAIMED_HINT_TEXT,
  LEGACY_ALREADY_CLAIMED_HINT_TEXT,
])

export function isClaimSystemHint(text: string | undefined | null): boolean {
  if (typeof text !== 'string') return false
  return SYSTEM_HINT_TEXTS.has(text)
}
