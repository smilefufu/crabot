const FALLBACK_TIMEZONE = 'Asia/Shanghai'

const validTimezoneCache = new Set<string>()

function isValidTimezone(tz: string): boolean {
  if (validTimezoneCache.has(tz)) return true
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz })
    validTimezoneCache.add(tz)
    return true
  } catch {
    return false
  }
}

export function resolveTimezone(configured?: string): string {
  const candidate = (configured && configured.trim().length > 0)
    ? configured.trim()
    : (process.env.CRABOT_DEFAULT_TIMEZONE && process.env.CRABOT_DEFAULT_TIMEZONE.trim().length > 0)
      ? process.env.CRABOT_DEFAULT_TIMEZONE.trim()
      : FALLBACK_TIMEZONE
  return isValidTimezone(candidate) ? candidate : FALLBACK_TIMEZONE
}

const WEEKDAY_ZH: Record<string, string> = {
  Sun: '周日', Mon: '周一', Tue: '周二', Wed: '周三',
  Thu: '周四', Fri: '周五', Sat: '周六',
}

const partsFormatterCache = new Map<string, Intl.DateTimeFormat>()
const offsetFormatterCache = new Map<string, Intl.DateTimeFormat>()

function getPartsFormatter(timezone: string): Intl.DateTimeFormat {
  let fmt = partsFormatterCache.get(timezone)
  if (fmt === undefined) {
    fmt = new Intl.DateTimeFormat('en-CA', {
      timeZone: timezone,
      hour12: false,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      weekday: 'short',
    })
    partsFormatterCache.set(timezone, fmt)
  }
  return fmt
}

function getOffsetFormatter(timezone: string): Intl.DateTimeFormat {
  let fmt = offsetFormatterCache.get(timezone)
  if (fmt === undefined) {
    fmt = new Intl.DateTimeFormat('en-US', { timeZone: timezone, timeZoneName: 'longOffset' })
    offsetFormatterCache.set(timezone, fmt)
  }
  return fmt
}

interface DateParts {
  year: string
  month: string
  day: string
  hour: string
  minute: string
  second: string
  weekday: string
}

function getParts(date: Date, timezone: string): DateParts {
  const out: Record<string, string> = {
    year: '', month: '', day: '', hour: '', minute: '', second: '', weekday: '',
  }
  for (const p of getPartsFormatter(timezone).formatToParts(date)) {
    if (p.type === 'literal') continue
    if (p.type === 'weekday') out.weekday = WEEKDAY_ZH[p.value] ?? ''
    else if (p.type in out) out[p.type] = p.value
  }
  return out as unknown as DateParts
}

function getOffset(date: Date, timezone: string): string {
  for (const p of getOffsetFormatter(timezone).formatToParts(date)) {
    if (p.type === 'timeZoneName') {
      const m = p.value.match(/GMT([+-]\d{2}:\d{2})?/)
      if (m) return m[1] ?? '+00:00'
    }
  }
  return '+00:00'
}

/** ISO 8601 timestamp with numeric timezone offset (e.g. `2026-12-02T14:00:00+08:00`). */
export function formatOffsetIso(date: Date, timezone: string): string {
  const p = getParts(date, timezone)
  const offset = getOffset(date, timezone)
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}${offset}`
}

function sameDate(a: DateParts, b: DateParts): boolean {
  return a.year === b.year && a.month === b.month && a.day === b.day
}

/**
 * 完整时间字符串，用于 user message 顶部建立日期/时区基准。
 * 例：`2026-04-29 周三 18:30:00 +08:00 (Asia/Shanghai)`
 */
export function formatNow(timezone: string, now: Date = new Date()): string {
  const p = getParts(now, timezone)
  const offset = getOffset(now, timezone)
  return `${p.year}-${p.month}-${p.day} ${p.weekday} ${p.hour}:${p.minute}:${p.second} ${offset} (${timezone})`
}

/**
 * 紧凑时间戳 `HH:MM:SS`，用于 tool_result 头部。
 * 跨日不显式标注——日期 / 时区基准来自 user message 顶部的 formatNow 输出，
 * LLM 通过工具调用顺序自然推断跨日切换。
 */
export function formatToolTimestamp(timezone: string, now: Date = new Date()): string {
  const p = getParts(now, timezone)
  return `${p.hour}:${p.minute}:${p.second}`
}

/**
 * Channel 消息时间戳，用于历史消息列表条目前缀。
 * 同日 `HH:MM`，跨日 `MM-DD HH:MM`，跨年 `YYYY-MM-DD HH:MM`。
 * 输入 ISO 8601 字符串（platform_timestamp）。
 */
export function formatChannelMessageTime(isoTimestamp: string, timezone: string, now: Date = new Date()): string {
  const ts = new Date(isoTimestamp)
  if (Number.isNaN(ts.getTime())) return ''
  const p = getParts(ts, timezone)
  const today = getParts(now, timezone)
  if (sameDate(p, today)) return `${p.hour}:${p.minute}`
  if (p.year === today.year) return `${p.month}-${p.day} ${p.hour}:${p.minute}`
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}`
}

/**
 * 相对时间渲染。用于短期记忆等需要让 LLM 直观感知 recency 的场景。
 * - <60s: "<1 分钟前"
 * - <60min: "X 分钟前"
 * - <24h: "X 小时前"
 * - 跨日：fallback 到 `MM-DD HH:MM`
 */
export function formatRelativeTime(isoTimestamp: string, timezone: string, now: Date = new Date()): string {
  const ts = new Date(isoTimestamp)
  if (Number.isNaN(ts.getTime())) return ''
  const ageMs = now.getTime() - ts.getTime()
  if (ageMs < 0) return formatChannelMessageTime(isoTimestamp, timezone, now)
  const ageSec = Math.floor(ageMs / 1000)
  if (ageSec < 60) return '<1 分钟前'
  const ageMin = Math.floor(ageSec / 60)
  if (ageMin < 60) return `${ageMin} 分钟前`
  const ageHour = Math.floor(ageMin / 60)
  if (ageHour < 24) return `${ageHour} 小时前`
  return formatChannelMessageTime(isoTimestamp, timezone, now)
}

/**
 * 任务创建时间渲染。同日 `HH:MM`，跨日 `MM-DD HH:MM`。
 * 输入毫秒时间戳。
 */
export function formatTaskCreatedAt(epochMs: number, timezone: string, now: Date = new Date()): string {
  const ts = new Date(epochMs)
  if (Number.isNaN(ts.getTime())) return ''
  const p = getParts(ts, timezone)
  const today = getParts(now, timezone)
  if (sameDate(p, today)) return `${p.hour}:${p.minute}`
  return `${p.month}-${p.day} ${p.hour}:${p.minute}`
}

/**
 * 给 tool_result 内容加上 `[HH:MM:SS]\n` 时间戳头部。
 * Front loop 和 Engine tool-orchestration 共用，确保格式一致。
 */
export function stampToolResult(content: string, timezone: string, now: Date = new Date()): string {
  return `[${formatToolTimestamp(timezone, now)}]\n${content}`
}

/**
 * 已过时长的中文紧凑格式化 "1小时23分" / "5分12秒" / "32秒"。
 * 用于 worker trigger prompt 的活跃任务 live 段渲染（"已 23分5秒"）。
 */
export function formatElapsedMs(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '?'
  const sec = Math.floor(ms / 1000)
  if (sec < 60) return `${sec}秒`
  const min = Math.floor(sec / 60)
  if (min < 60) return `${min}分${sec % 60}秒`
  const hr = Math.floor(min / 60)
  return `${hr}小时${min % 60}分`
}

/**
 * 把毫秒数渲染成紧凑的 "1h23m45s" / "5m12s" / "32s" 字符串。
 * agent-handler bg-notification、list-entities-tool 表格共用。
 */
export function formatRuntimeMs(ms: number): string {
  const totalSecs = Math.max(0, Math.floor(ms / 1000))
  if (totalSecs < 60) return `${totalSecs}s`
  const mins = Math.floor(totalSecs / 60)
  const secs = totalSecs % 60
  if (mins < 60) return `${mins}m${secs}s`
  const hours = Math.floor(mins / 60)
  const remainMins = mins % 60
  return `${hours}h${remainMins}m${secs}s`
}

