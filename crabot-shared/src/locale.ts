export const SUPPORTED_LOCALES = ['zh-CN', 'en'] as const
export type SupportedLocale = (typeof SUPPORTED_LOCALES)[number]

export const LOCALE_PREFERENCES = ['auto', 'zh-CN', 'en'] as const
export type LocalePreference = (typeof LOCALE_PREFERENCES)[number]

export function isSupportedLocale(value: unknown): value is SupportedLocale {
  return value === 'zh-CN' || value === 'en'
}

export function isLocalePreference(value: unknown): value is LocalePreference {
  return value === 'auto' || value === 'zh-CN' || value === 'en'
}

export function resolveLocale(
  preference: LocalePreference | string | null | undefined,
  systemLocale?: string | null,
): SupportedLocale {
  if (preference === 'zh-CN' || preference === 'en') return preference
  const candidate = typeof systemLocale === 'string' ? systemLocale.trim() : ''
  if (/^zh(?:$|[-_])/i.test(candidate)) return 'zh-CN'
  return 'en'
}

export function detectSystemLocale(): string {
  const envLocale = process.env.LC_ALL || process.env.LC_MESSAGES || process.env.LANG
  if (envLocale && envLocale.trim() && !/^(?:C|POSIX)(?:\.|$)/i.test(envLocale.trim())) {
    return envLocale.trim()
  }
  try {
    return Intl.DateTimeFormat().resolvedOptions().locale || ''
  } catch {
    return ''
  }
}
