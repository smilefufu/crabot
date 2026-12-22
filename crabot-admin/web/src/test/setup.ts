import '@testing-library/jest-dom/vitest'
import { beforeEach, afterEach } from 'vitest'
import { cleanup } from '@testing-library/react'
import i18n, { LOCALE_STORAGE_KEY } from '../i18n'

beforeEach(async () => {
  try { localStorage.setItem(LOCALE_STORAGE_KEY, 'zh-CN') } catch { /* ignore */ }
  await i18n.changeLanguage('zh-CN')
})

afterEach(() => {
  cleanup()
})
