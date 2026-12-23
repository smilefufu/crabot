import { describe, it } from 'node:test'
import { strict as assert } from 'node:assert'
import {
  CLAIM_PAIR_COMMANDS,
  CLAIM_COMMANDS,
  GOAL_SHOW_PREFIX,
  GOAL_CLEAR_PREFIX,
  GOAL_LIST_EXACT,
  GOAL_SHOW_BARE,
  GOAL_CLEAR_BARE,
  UNCLAIMED_HINT_TEXT,
  ALREADY_CLAIMED_HINT_TEXT,
  UNCLAIMED_HINT_TEXT_EN,
  ALREADY_CLAIMED_HINT_TEXT_EN,
  GOAL_SHOW_PREFIX_EN,
  GOAL_CLEAR_PREFIX_EN,
  GOAL_LIST_EXACT_EN,
  GOAL_SHOW_BARE_EN,
  GOAL_CLEAR_BARE_EN,
  normalizeSlash,
  parseGoalSlashCommand,
  getSlashCommandLocale,
  getUnclaimedHintText,
  getAlreadyClaimedHintText,
  isClaimCommand,
  isClaimSystemHint,
  isSlashSystemResponse,
  isLegacyUnclaimedHint,
  isLegacyAlreadyClaimedHint,
  LEGACY_UNCLAIMED_HINT_TEXT,
  LEGACY_ALREADY_CLAIMED_HINT_TEXT,
} from './slash-commands.js'

describe('CLAIM 常量', () => {
  it('CLAIM_PAIR_COMMANDS 含 /认主 与 /claim（旧英文 /pair 已废）', () => {
    assert.deepEqual([...CLAIM_PAIR_COMMANDS].sort(), ['/claim', '/认主'])
  })
  it('CLAIM_COMMANDS 含中英双语别名（旧英文 /pair /apply 已废）', () => {
    assert.deepEqual([...CLAIM_COMMANDS].sort(), ['/add-friend', '/claim', '/加好友', '/认主'])
  })
})

describe('英文 GOAL 常量与解析', () => {
  it('英文 Goal 常量形状正确', () => {
    assert.equal(GOAL_SHOW_PREFIX_EN, '/goal ')
    assert.equal(GOAL_CLEAR_PREFIX_EN, '/clear-goal ')
    assert.equal(GOAL_LIST_EXACT_EN, '/goals')
    assert.equal(GOAL_SHOW_BARE_EN, '/goal')
    assert.equal(GOAL_CLEAR_BARE_EN, '/clear-goal')
  })
  it('parseGoalSlashCommand 解析中英双语并保留语言标签', () => {
    assert.deepEqual(parseGoalSlashCommand('/目标 a3f8'), { kind: 'show', locale: 'zh-CN', input: 'a3f8', command: '/目标' })
    assert.deepEqual(parseGoalSlashCommand('/goal a3f8'), { kind: 'show', locale: 'en', input: 'a3f8', command: '/goal' })
    assert.deepEqual(parseGoalSlashCommand('/清除目标 a3f8'), { kind: 'clear', locale: 'zh-CN', input: 'a3f8', command: '/清除目标' })
    assert.deepEqual(parseGoalSlashCommand('/clear-goal a3f8'), { kind: 'clear', locale: 'en', input: 'a3f8', command: '/clear-goal' })
    assert.deepEqual(parseGoalSlashCommand('/目标列表'), { kind: 'list', locale: 'zh-CN', command: '/目标列表' })
    assert.deepEqual(parseGoalSlashCommand('/goals'), { kind: 'list', locale: 'en', command: '/goals' })
    assert.deepEqual(parseGoalSlashCommand('/目标'), { kind: 'missing_id', locale: 'zh-CN', command: '/目标' })
    assert.deepEqual(parseGoalSlashCommand('/goal'), { kind: 'missing_id', locale: 'en', command: '/goal' })
    assert.deepEqual(parseGoalSlashCommand('/清除目标'), { kind: 'missing_id', locale: 'zh-CN', command: '/清除目标' })
    assert.deepEqual(parseGoalSlashCommand('/clear-goal'), { kind: 'missing_id', locale: 'en', command: '/clear-goal' })
    assert.equal(parseGoalSlashCommand('/unknown'), null)
  })
  it('getSlashCommandLocale 按指令语言返回', () => {
    assert.equal(getSlashCommandLocale('/claim'), 'en')
    assert.equal(getSlashCommandLocale('/add-friend\u200B'), 'en')
    assert.equal(getSlashCommandLocale('/goal a3f8'), 'en')
    assert.equal(getSlashCommandLocale('/clear-goal a3f8'), 'en')
    assert.equal(getSlashCommandLocale('/goals'), 'en')
    assert.equal(getSlashCommandLocale('/认主'), 'zh-CN')
    assert.equal(getSlashCommandLocale('/目标 a3f8'), 'zh-CN')
  })
})

describe('GOAL 常量', () => {
  it('GOAL_SHOW_PREFIX 有尾空格', () => {
    assert.equal(GOAL_SHOW_PREFIX, '/目标 ')
  })
  it('GOAL_CLEAR_PREFIX 有尾空格', () => {
    assert.equal(GOAL_CLEAR_PREFIX, '/清除目标 ')
  })
  it('GOAL_LIST_EXACT 无尾空格（整词匹配）', () => {
    assert.equal(GOAL_LIST_EXACT, '/目标列表')
  })
  it('BARE 形态用于漏 id 兜底', () => {
    assert.equal(GOAL_SHOW_BARE, '/目标')
    assert.equal(GOAL_CLEAR_BARE, '/清除目标')
  })
})

describe('hint 文本', () => {
  it('UNCLAIMED_HINT_TEXT 带 [系统响应 /认主] 前缀', () => {
    assert.ok(UNCLAIMED_HINT_TEXT.startsWith('[系统响应 /认主]\n'))
  })
  it('UNCLAIMED_HINT_TEXT 不含废除的英文 slash', () => {
    assert.ok(!UNCLAIMED_HINT_TEXT.includes('/pair'))
    assert.ok(!UNCLAIMED_HINT_TEXT.includes('/apply'))
  })
  it('UNCLAIMED_HINT_TEXT 提到 /认主', () => {
    assert.ok(UNCLAIMED_HINT_TEXT.includes('/认主'))
  })
  it('ALREADY_CLAIMED_HINT_TEXT 带 [系统响应 /认主] 前缀', () => {
    assert.ok(ALREADY_CLAIMED_HINT_TEXT.startsWith('[系统响应 /认主]\n'))
  })
  it('ALREADY_CLAIMED_HINT_TEXT 提到 /认主 和 /加好友', () => {
    assert.ok(ALREADY_CLAIMED_HINT_TEXT.includes('/认主'))
    assert.ok(ALREADY_CLAIMED_HINT_TEXT.includes('/加好友'))
  })
  it('英文 hint 文本带 [System Response /claim] 前缀且按 locale 选择', () => {
    assert.ok(UNCLAIMED_HINT_TEXT_EN.startsWith('[System Response /claim]\n'))
    assert.ok(UNCLAIMED_HINT_TEXT_EN.includes('/claim'))
    assert.ok(ALREADY_CLAIMED_HINT_TEXT_EN.startsWith('[System Response /claim]\n'))
    assert.ok(ALREADY_CLAIMED_HINT_TEXT_EN.includes('/add-friend'))
    assert.equal(getUnclaimedHintText('en'), UNCLAIMED_HINT_TEXT_EN)
    assert.equal(getUnclaimedHintText('zh-CN'), UNCLAIMED_HINT_TEXT)
    assert.equal(getAlreadyClaimedHintText('en'), ALREADY_CLAIMED_HINT_TEXT_EN)
    assert.equal(getAlreadyClaimedHintText('zh-CN'), ALREADY_CLAIMED_HINT_TEXT)
  })
})

describe('isClaimCommand（保留旧名）', () => {
  it('识别中英文 slash', () => {
    assert.equal(isClaimCommand('/认主'), true)
    assert.equal(isClaimCommand('/加好友'), true)
    assert.equal(isClaimCommand('/claim'), true)
    assert.equal(isClaimCommand('/add-friend'), true)
  })
  it('不再识别废除的英文 slash', () => {
    assert.equal(isClaimCommand('/pair'), false)
    assert.equal(isClaimCommand('/apply'), false)
  })
  it('trim 后匹配', () => {
    assert.equal(isClaimCommand('  /认主  '), true)
  })
  it('尾部带零宽字符仍匹配（IM/复制粘贴常见，裸 trim 去不掉）', () => {
    assert.equal(isClaimCommand("/认主\u200B"), true)       // 尾零宽空格
    assert.equal(isClaimCommand("/认主\uFEFF"), true)       // 尾 BOM
    assert.equal(isClaimCommand("\u2060/加好友\u200D"), true) // 首尾 word joiner + ZWJ
  })
  it('非字符串安全', () => {
    assert.equal(isClaimCommand(null), false)
    assert.equal(isClaimCommand(undefined), false)
  })
})

describe('normalizeSlash', () => {
  it('去掉零宽 / 变体选择符 + trim', () => {
    assert.equal(normalizeSlash("/认主\u200B"), "/认主")
    assert.equal(normalizeSlash("\uFEFF/认主\u200D"), "/认主")
    assert.equal(normalizeSlash("  /目标 a3f8\u2060  "), "/目标 a3f8")
  })
  it('NFC 归一', () => {
    // 'é' 组合形式 (e + U+0301) → NFC 单码点
    assert.equal(normalizeSlash("e\u0301"), "\u00E9")
  })
  it('非字符串安全', () => {
    assert.equal(normalizeSlash(null), '')
    assert.equal(normalizeSlash(undefined), '')
  })
})

describe('isSlashSystemResponse', () => {
  it('识别 [系统响应 ...] 与 [System Response ...] 开头', () => {
    assert.equal(isSlashSystemResponse('[系统响应 /认主]\n...'), true)
    assert.equal(isSlashSystemResponse('[系统响应 /清除目标 a3f8]\n已清除...'), true)
    assert.equal(isSlashSystemResponse('[系统响应 /目标列表]\n...'), true)
    assert.equal(isSlashSystemResponse('[System Response /claim]\n...'), true)
    assert.equal(isSlashSystemResponse('[System Response /goals]\n...'), true)
  })
  it('忽略前导空白', () => {
    assert.equal(isSlashSystemResponse('  [系统响应 /认主]'), true)
    assert.equal(isSlashSystemResponse('  [System Response /claim]'), true)
  })
  it('不匹配相似但不同的前缀', () => {
    assert.equal(isSlashSystemResponse('系统响应 /认主'), false)
    assert.equal(isSlashSystemResponse('System Response /claim'), false)
    assert.equal(isSlashSystemResponse('[系统]'), false)
  })
})

describe('isClaimSystemHint（保留旧名，识别新前缀 + 老裸字符串）', () => {
  it('识别新版中英文 hint', () => {
    assert.equal(isClaimSystemHint(UNCLAIMED_HINT_TEXT), true)
    assert.equal(isClaimSystemHint(ALREADY_CLAIMED_HINT_TEXT), true)
    assert.equal(isClaimSystemHint(UNCLAIMED_HINT_TEXT_EN), true)
    assert.equal(isClaimSystemHint(ALREADY_CLAIMED_HINT_TEXT_EN), true)
  })
  it('识别老版裸 hint 字符串', () => {
    assert.equal(isClaimSystemHint(LEGACY_UNCLAIMED_HINT_TEXT), true)
    assert.equal(isClaimSystemHint(LEGACY_ALREADY_CLAIMED_HINT_TEXT), true)
  })
  it('不匹配普通文本', () => {
    assert.equal(isClaimSystemHint('hello'), false)
  })
})

describe('isLegacyUnclaimedHint / isLegacyAlreadyClaimedHint', () => {
  it('仅识别老版裸字符串，不识别新版带前缀', () => {
    assert.equal(isLegacyUnclaimedHint(LEGACY_UNCLAIMED_HINT_TEXT), true)
    assert.equal(isLegacyUnclaimedHint(UNCLAIMED_HINT_TEXT), false)
    assert.equal(isLegacyAlreadyClaimedHint(LEGACY_ALREADY_CLAIMED_HINT_TEXT), true)
    assert.equal(isLegacyAlreadyClaimedHint(ALREADY_CLAIMED_HINT_TEXT), false)
  })
})
