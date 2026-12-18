import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readRegistry, allocateOffset } from '../registry.mjs'

describe('registry', () => {
  let regPath, regRoot

  beforeEach(() => {
    regRoot = mkdtempSync(join(tmpdir(), 'crabot-reg-'))
    regPath = join(regRoot, 'ports.json')
    writeFileSync(regPath, '[]')
  })

  afterEach(() => {
    rmSync(regRoot, { recursive: true, force: true })
  })

  it('空注册表 → 分配 100', async () => {
    const result = await allocateOffset(regPath, { user: 'alice', hostname: 'srv' })
    expect(result.offset).toBe(100)
    const reg = readRegistry(regPath)
    expect(reg).toHaveLength(1)
    expect(reg[0].user).toBe('alice')
    expect(reg[0].offset).toBe(100)
  })

  it('已有 100 → 分配 200', async () => {
    writeFileSync(regPath, JSON.stringify([
      { offset: 100, user: 'alice', hostname: 'srv', pid_at_init: 1, claimed_at: 'x' },
    ]))
    const result = await allocateOffset(regPath, { user: 'bob', hostname: 'srv' })
    expect(result.offset).toBe(200)
  })

  it('已有 100, 300 → 分配 200（找最小空缺）', async () => {
    writeFileSync(regPath, JSON.stringify([
      { offset: 100, user: 'a', hostname: 's', pid_at_init: 1, claimed_at: 'x' },
      { offset: 300, user: 'b', hostname: 's', pid_at_init: 1, claimed_at: 'x' },
    ]))
    const result = await allocateOffset(regPath, { user: 'c', hostname: 's' })
    expect(result.offset).toBe(200)
  })

  it('同一 user 重复申请 → 复用原 offset', async () => {
    await allocateOffset(regPath, { user: 'alice', hostname: 'srv' })
    const r2 = await allocateOffset(regPath, { user: 'alice', hostname: 'srv' })
    expect(r2.offset).toBe(100)
    expect(readRegistry(regPath)).toHaveLength(1)
  })

  it('保留前 199 份绑定，分配第 200 份且不为第 201 人写入', async () => {
    const original = Array.from({ length: 199 }, (_, i) => ({ offset: (i + 1) * 100, user: 'u' + i,
      hostname: 'srv', pid_at_init: -1, claimed_at: 'retained' }))
    writeFileSync(regPath, JSON.stringify(original))
    expect(await allocateOffset(regPath, { user: 'last', hostname: 'srv' })).toEqual({ offset: 20000, reused: false })
    expect(readRegistry(regPath).slice(0, 199)).toEqual(original)
    expect(await allocateOffset(regPath, { user: 'last', hostname: 'srv' })).toEqual({ offset: 20000, reused: true })
    await expect(allocateOffset(regPath, { user: 'overflow', hostname: 'srv' })).rejects.toThrow(/no available offset/)
    expect(readRegistry(regPath)).toHaveLength(200)
  })
})
