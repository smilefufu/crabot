import { z } from 'zod'

export const SUPPORTED_LOCALES = ['zh-CN', 'en'] as const
export const LOCALE_PREFERENCES = ['auto', 'zh-CN', 'en'] as const

export const SupportedLocaleSchema = z.enum(SUPPORTED_LOCALES)
export const LocalePreferenceSchema = z.enum(LOCALE_PREFERENCES)

export type SupportedLocale = z.infer<typeof SupportedLocaleSchema>
export type LocalePreference = z.infer<typeof LocalePreferenceSchema>

export function resolveLocale(
  preference: LocalePreference | string | null | undefined,
  systemLocale?: string | null,
): SupportedLocale {
  if (preference === 'zh-CN' || preference === 'en') return preference
  const candidate = typeof systemLocale === 'string' ? systemLocale.trim() : ''
  if (/^zh(?:$|[-_])/i.test(candidate)) return 'zh-CN'
  return 'en'
}
