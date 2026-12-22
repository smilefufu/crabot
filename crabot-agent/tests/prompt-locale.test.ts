import { describe, expect, it } from 'vitest'
import { assembleManagerSystemPrompt, buildLanguagePolicy } from '../src/manager/prompt.js'

describe('Manager system prompt language policy', () => {
  it('follows user input language for regular chats with English fallback', () => {
    const prompt = assembleManagerSystemPrompt({
      managerKey: 'admin-web::admin-chat',
      isSystemThread: false,
      locale: 'en',
    })
    expect(prompt).toContain('## 输出语言 / Output Language')
    expect(prompt).toContain('跟随用户当前消息所用语言')
    expect(prompt).toContain('**English**')
    // Core Chinese identity prompt stays single-source and untranslated
    expect(prompt).toContain('你是 Crabot 主控')
  })

  it('uses Simplified Chinese fallback for regular chats when locale is zh-CN', () => {
    const policy = buildLanguagePolicy('zh-CN', false, false)
    expect(policy).toContain('**简体中文**')
  })

  it('uses configured locale directly for system threads and daily reflection', () => {
    const sysEn = assembleManagerSystemPrompt({
      managerKey: 'admin-web::system-tasks',
      isSystemThread: true,
      locale: 'en',
    })
    expect(sysEn).toContain('**English**')
    expect(sysEn).toContain('无当轮人类输入的系统任务/主动消息场景')

    const refZh = assembleManagerSystemPrompt({
      managerKey: 'admin-web::system-tasks',
      isSystemThread: true,
      isBuiltinDailyReflection: true,
      locale: 'zh-CN',
    })
    expect(refZh).toContain('**简体中文**')
  })
})
