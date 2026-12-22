import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  isLocalePreference,
  isSupportedLocale,
  resolveLocale,
  SUPPORTED_LOCALES,
  LOCALE_PREFERENCES,
} from './locale.js'

describe('locale helpers', () => {
  it('exports supported locales and preferences', () => {
    assert.deepEqual([...SUPPORTED_LOCALES], ['zh-CN', 'en'])
    assert.deepEqual([...LOCALE_PREFERENCES], ['auto', 'zh-CN', 'en'])
  })

  it('validates supported locales and preferences', () => {
    assert.equal(isSupportedLocale('zh-CN'), true)
    assert.equal(isSupportedLocale('en'), true)
    assert.equal(isSupportedLocale('auto'), false)
    assert.equal(isSupportedLocale('fr'), false)

    assert.equal(isLocalePreference('auto'), true)
    assert.equal(isLocalePreference('zh-CN'), true)
    assert.equal(isLocalePreference('en'), true)
    assert.equal(isLocalePreference('fr'), false)
    assert.equal(isLocalePreference(undefined), false)
  })

  it('returns explicit preference directly', () => {
    assert.equal(resolveLocale('zh-CN', 'en-US'), 'zh-CN')
    assert.equal(resolveLocale('en', 'zh-CN'), 'en')
  })

  it('resolves auto and unset preferences from system locale', () => {
    assert.equal(resolveLocale('auto', 'zh'), 'zh-CN')
    assert.equal(resolveLocale('auto', 'zh-CN'), 'zh-CN')
    assert.equal(resolveLocale('auto', 'zh-TW'), 'zh-CN')
    assert.equal(resolveLocale('auto', 'zh-Hans-CN'), 'zh-CN')
    assert.equal(resolveLocale(undefined, 'zh_CN.UTF-8'), 'zh-CN')
    assert.equal(resolveLocale(null, 'en-US'), 'en')
    assert.equal(resolveLocale('auto', 'ja-JP'), 'en')
    assert.equal(resolveLocale('auto', 'C'), 'en')
    assert.equal(resolveLocale('auto', 'POSIX'), 'en')
    assert.equal(resolveLocale('auto', ''), 'en')
    assert.equal(resolveLocale('invalid', 'zh-CN'), 'zh-CN')
  })
})
