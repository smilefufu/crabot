import i18n from 'i18next'
import { initReactI18next } from 'react-i18next'
import {
  LocalePreferenceSchema,
  resolveLocale,
  type LocalePreference,
  type SupportedLocale,
} from 'crabot-client'

import zhCommon from './locales/zh-CN/common.json'
import zhNav from './locales/zh-CN/nav.json'
import zhWelcome from './locales/zh-CN/welcome.json'
import zhDesktop from './locales/zh-CN/desktop.json'
import zhChat from './locales/zh-CN/chat.json'
import zhProviders from './locales/zh-CN/providers.json'
import zhChannels from './locales/zh-CN/channels.json'
import zhMemory from './locales/zh-CN/memory.json'
import zhTasks from './locales/zh-CN/tasks.json'
import zhWorkspaces from './locales/zh-CN/workspaces.json'
import zhSettings from './locales/zh-CN/settings.json'
import zhAgents from './locales/zh-CN/agents.json'
import zhSocial from './locales/zh-CN/social.json'

import enCommon from './locales/en/common.json'
import enNav from './locales/en/nav.json'
import enWelcome from './locales/en/welcome.json'
import enDesktop from './locales/en/desktop.json'
import enChat from './locales/en/chat.json'
import enProviders from './locales/en/providers.json'
import enChannels from './locales/en/channels.json'
import enMemory from './locales/en/memory.json'
import enTasks from './locales/en/tasks.json'
import enWorkspaces from './locales/en/workspaces.json'
import enSettings from './locales/en/settings.json'
import enAgents from './locales/en/agents.json'
import enSocial from './locales/en/social.json'

export const LOCALE_STORAGE_KEY = 'crabot_locale'
export const LOCALE_USER_SET_KEY = 'crabot_locale_user_set'

export const NAMESPACES = [
  'common',
  'nav',
  'welcome',
  'desktop',
  'chat',
  'providers',
  'channels',
  'memory',
  'tasks',
  'workspaces',
  'settings',
  'agents',
  'social',
] as const

export type I18nNamespace = (typeof NAMESPACES)[number]

const resources = {
  'zh-CN': {
    common: zhCommon,
    nav: zhNav,
    welcome: zhWelcome,
    desktop: zhDesktop,
    chat: zhChat,
    providers: zhProviders,
    channels: zhChannels,
    memory: zhMemory,
    tasks: zhTasks,
    workspaces: zhWorkspaces,
    settings: zhSettings,
    agents: zhAgents,
    social: zhSocial,
  },
  en: {
    common: enCommon,
    nav: enNav,
    welcome: enWelcome,
    desktop: enDesktop,
    chat: enChat,
    providers: enProviders,
    channels: enChannels,
    memory: enMemory,
    tasks: enTasks,
    workspaces: enWorkspaces,
    settings: enSettings,
    agents: enAgents,
    social: enSocial,
  },
}

function getBrowserLocale(): string {
  if (typeof navigator === 'undefined') return ''
  return navigator.languages?.[0] || navigator.language || ''
}

export function getLocalePreference(): LocalePreference {
  try {
    const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(LOCALE_STORAGE_KEY) : null
    const parsed = LocalePreferenceSchema.safeParse(raw)
    return parsed.success ? parsed.data : 'auto'
  } catch {
    return 'auto'
  }
}

export function resolveCurrentLocale(preference: LocalePreference = getLocalePreference()): SupportedLocale {
  return resolveLocale(preference, getBrowserLocale())
}

function applyDocumentLang(locale: SupportedLocale): void {
  if (typeof document !== 'undefined') {
    document.documentElement.lang = locale
  }
}

const initialLocale = resolveCurrentLocale()
applyDocumentLang(initialLocale)

void i18n.use(initReactI18next).init({
  resources,
  lng: initialLocale,
  fallbackLng: 'en',
  defaultNS: 'common',
  ns: [...NAMESPACES],
  interpolation: { escapeValue: false },
  react: { useSuspense: false },
})

export function getCurrentLocale(): SupportedLocale {
  return i18n.language === 'zh-CN' ? 'zh-CN' : 'en'
}

export interface SetLocaleOptions {
  /** Persist preference to backend PATCH /api/model-config/global */
  persistRemote?: boolean
  /** Mark preference as explicitly chosen by user (for pre-login promotion) */
  userSelected?: boolean
  /** Sync to Electron desktop host via IPC */
  syncDesktop?: boolean
}

export async function setLocalePreference(
  preference: LocalePreference,
  options: SetLocaleOptions = {},
): Promise<SupportedLocale> {
  const valid = LocalePreferenceSchema.parse(preference)
  const resolved = resolveCurrentLocale(valid)

  if (options.persistRemote) {
    const { api } = await import('../services/api')
    await api.patch('/model-config/global', { locale: valid })
  }

  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(LOCALE_STORAGE_KEY, valid)
      if (options.userSelected) localStorage.setItem(LOCALE_USER_SET_KEY, '1')
    }
  } catch { /* ignore storage errors */ }

  applyDocumentLang(resolved)
  await i18n.changeLanguage(resolved)

  if (options.syncDesktop !== false && typeof window !== 'undefined' && window.crabotDesktop?.setLocale) {
    try { await window.crabotDesktop.setLocale(valid) } catch { /* best effort */ }
  }

  return resolved
}

export async function syncLocaleOnStartup(): Promise<void> {
  if (typeof window !== 'undefined' && window.crabotDesktop?.getLocale) {
    try {
      const desktopPref = await window.crabotDesktop.getLocale()
      const hasLocal = typeof localStorage !== 'undefined' && localStorage.getItem(LOCALE_STORAGE_KEY) !== null
      if (!hasLocal && desktopPref !== 'auto') {
        await setLocalePreference(desktopPref, { syncDesktop: false })
      }
    } catch { /* desktop bridge optional or unavailable */ }
  }
}

export async function syncLocaleAfterAuth(): Promise<void> {
  try {
    const { api } = await import('../services/api')
    const response = await api.get<{ config?: { locale?: string } }>('/model-config/global')
    const remoteParsed = LocalePreferenceSchema.safeParse(response?.config?.locale)
    const remotePref = remoteParsed.success ? remoteParsed.data : undefined
    const localPref = getLocalePreference()
    const userSetBeforeLogin = typeof localStorage !== 'undefined' && localStorage.getItem(LOCALE_USER_SET_KEY) === '1'

    if (remotePref === 'zh-CN' || remotePref === 'en') {
      await setLocalePreference(remotePref, { persistRemote: false, syncDesktop: true })
      try { localStorage.removeItem(LOCALE_USER_SET_KEY) } catch { /* ignore */ }
    } else if (userSetBeforeLogin && (localPref === 'zh-CN' || localPref === 'en')) {
      await setLocalePreference(localPref, { persistRemote: true, syncDesktop: true })
      try { localStorage.removeItem(LOCALE_USER_SET_KEY) } catch { /* ignore */ }
    }
  } catch { /* network or unauthenticated errors must not block auth */ }
}

export default i18n
