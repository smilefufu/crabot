import { readFileSync, writeFileSync, renameSync, mkdirSync, rmSync } from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { LocalePreferenceSchema, resolveLocale, type LocalePreference, type SupportedLocale } from 'crabot-client'

export class DesktopLocaleStore {
  private preference: LocalePreference = 'auto'
  private readonly filePath: string

  constructor(
    private readonly profileDir: string,
    private readonly systemLocale: () => string = () => Intl.DateTimeFormat().resolvedOptions().locale || '',
  ) {
    this.filePath = path.join(profileDir, 'locale.json')
    this.preference = this.read()
  }

  private read(): LocalePreference {
    try {
      const parsed = JSON.parse(readFileSync(this.filePath, 'utf-8')) as { preference?: unknown }
      const checked = LocalePreferenceSchema.safeParse(parsed?.preference)
      return checked.success ? checked.data : 'auto'
    } catch {
      return 'auto'
    }
  }

  getPreference(): LocalePreference {
    return this.preference
  }

  setPreference(value: unknown): LocalePreference {
    const next = LocalePreferenceSchema.parse(value)
    this.preference = next
    mkdirSync(this.profileDir, { recursive: true })
    const temporary = `${this.filePath}.tmp-${randomUUID()}`
    let created = false
    try {
      writeFileSync(temporary, JSON.stringify({ preference: next }, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
      created = true
      renameSync(temporary, this.filePath)
    } catch (error) {
      if (created) {
        try { rmSync(temporary, { force: true }) } catch { /* best-effort cleanup */ }
      }
      throw error
    }
    return next
  }

  getEffectiveLocale(): SupportedLocale {
    return resolveLocale(this.preference, this.systemLocale())
  }
}
