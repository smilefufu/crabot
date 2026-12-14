import { describe, expect, it } from 'vitest'
import {
  decideCompaction,
  managerPolicyForWindow,
  type CompactionPolicy,
} from '../../src/manager/compaction'
import { MANAGER_SUMMARY_RECALL_HINT } from '../../src/engine/context-manager.js'
import { assembleManagerSystemPrompt } from '../../src/manager/prompt.js'

const POLICY: CompactionPolicy = {
  keepRecent: 3,
  hardCapTokens: 500,
}

describe('decideCompaction', () => {
  it.each([0, 499, 500])('keeps a complete request of %i tokens within the hard cap unchanged', (mainRequestTokens) => {
    expect(decideCompaction({ policy: POLICY, mainRequestTokens })).toEqual({ kind: 'none' })
  })

  it('returns force_hot when the complete request exceeds the hard cap', () => {
    expect(decideCompaction({ policy: POLICY, mainRequestTokens: 501 })).toEqual({ kind: 'force_hot' })
  })
})

describe('managerPolicyForWindow', () => {
  it('derives hardCap from the active model window and preserves keepRecent', () => {
    const result = managerPolicyForWindow(POLICY, 128_000)

    expect(result).toEqual({ ...POLICY, hardCapTokens: 102_400 })
    expect(managerPolicyForWindow(POLICY, 1_000_000).hardCapTokens).toBe(800_000)
  })

  it('keeps the configured fallback when context_window is absent', () => {
    expect(managerPolicyForWindow(POLICY, undefined)).toBe(POLICY)
  })
})

describe('thread compaction recall & manager group prompt rules', () => {
  it('MANAGER_SUMMARY_RECALL_HINT includes get_history(thread_id=...) recall guidance', () => {
    expect(MANAGER_SUMMARY_RECALL_HINT).toContain('get_history(thread_id=...)')
  })

  it('assembleManagerSystemPrompt includes group thread delivery and worker thread reuse rules', () => {
    const prompt = assembleManagerSystemPrompt({
      managerKey: 'feishu::oc_group_1',
      isSystemThread: false,
      isGroup: true,
    })
    expect(prompt).toContain('thread_id')
    expect(prompt).toContain('不同 thread_id（含主聊天与不同话题之间）禁止复用同一执行器')
    expect(prompt).toContain('已参与 Thread（话题）内未 @ 你的跟帖同样只在向你追问或需要你接话时回应，成员互聊默认沉默')
    expect(prompt).toContain('send_message 传相同 thread_id（系统不自动继承）')
  })
})
