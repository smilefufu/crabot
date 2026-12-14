import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { executionInstallSteps, type ExecutionPlatformInstallRecord } from './execution-platform-install.js'
import { prepareLinuxUserBaseAnchor, readLinuxUserBaseAnchor } from './linux-user-execution-base-anchor.js'

const binding = { core_id: 'a'.repeat(64), profile_sha256: 'b'.repeat(64), boot_id: '520793df-b400-4797-a920-c65f49d9545e' }
const anchor = { pid: 42, parent: 1, owner: '0', executable: '/usr/bin/sleep', started: binding.boot_id + '\n:123',
  invocation_id: 'c'.repeat(32), cgroup_inode: '321', boot_id: binding.boot_id }
const directories: string[] = []
afterEach(() => { for (const d of directories.splice(0)) fs.rmSync(d, { recursive: true, force: true }) })
function fixture() {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'crabot-user-base-anchor-')))
  directories.push(dir)
  const file = path.join(dir, 'user-base.json')
  const original: ExecutionPlatformInstallRecord = { version: 1, operation_id: '654762ec-eaa1-4eac-a581-a872fa451d44',
    binding: { ...binding }, phase: 'preparing', steps: executionInstallSteps.slice(0, 9).map(step => ({ step, status: 'completed', facts: { inode: '123' } })) }
  const driver = { assertIdle: vi.fn(async () => {}), start: vi.fn(async () => {
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).anchor).toEqual({ status: 'dispatching' })
    return { ...anchor }
  }), observe: vi.fn(async () => ({ ...anchor })) }
  return { file, original, driver, prepare: () => prepareLinuxUserBaseAnchor(file, () => structuredClone(original), binding, driver, () => {}) }
}
describe.skipIf(!process.getuid)('original personal base anchor under the platform writer', () => {
  it('reads only a completed private receipt bound to the same original prefix, boot and operation', async () => {
    const f = fixture()
    const read = () => readLinuxUserBaseAnchor(f.file, () => f.original, binding, () => {})
    expect(read()).toBeNull()
    await f.prepare()
    const bytes = fs.readFileSync(f.file)
    expect(read()).toEqual(anchor)
    f.original.steps.push({ step: 'security_policy', status: 'dispatching' })
    expect(read()).toEqual(anchor)
    f.original.operation_id = '154762ec-eaa1-4eac-a581-a872fa451d44'
    expect(read).toThrow()
    expect(fs.readFileSync(f.file)).toEqual(bytes)
    expect(f.driver.start).toHaveBeenCalledTimes(1)
  })
  it('never qualifies a missing original, interrupted dispatch or changed anchor for the Root reader', async () => {
    const f = fixture()
    f.driver.start.mockRejectedValueOnce(new Error('unknown'))
    await expect(f.prepare()).rejects.toThrow()
    expect(() => readLinuxUserBaseAnchor(f.file, () => f.original, binding, () => {})).toThrow()
    const g = fixture()
    await g.prepare()
    expect(() => readLinuxUserBaseAnchor(g.file, () => null, binding, () => {})).toThrow()
    g.original.steps.push({ step: 'security_policy', status: 'completed', facts: { inode: '33' } },
      { step: 'anchor', status: 'completed', facts: { ...anchor, pid: 99 } })
    expect(() => readLinuxUserBaseAnchor(g.file, () => g.original, binding, () => {})).toThrow()
  })
  it('starts once after durable intent, survives new writers and independent later backend failure', async () => {
    const f = fixture()
    expect(await f.prepare()).toEqual(anchor)
    const before = fs.readFileSync(f.file)
    f.original.steps.push({ step: 'security_policy', status: 'dispatching' })
    expect(await f.prepare()).toEqual(anchor)
    expect(f.driver.start).toHaveBeenCalledTimes(1)
    expect(fs.readFileSync(f.file)).toEqual(before)
    expect(f.original.phase).toBe('preparing')
  })
  it('adopts only the exact completed anchor from an existing full installation', async () => {
    const f = fixture()
    f.original.steps.push({ step: 'security_policy', status: 'completed', facts: { hash: 'c'.repeat(64) } },
      { step: 'anchor', status: 'completed', facts: { ...anchor } })
    expect(await f.prepare()).toEqual(anchor)
    expect(f.driver.start).not.toHaveBeenCalled()
    expect(f.driver.assertIdle).not.toHaveBeenCalled()
  })
  it('preserves a lost start result and refuses a second dispatch or a substitute birth', async () => {
    const f = fixture()
    f.driver.start.mockRejectedValueOnce(new Error('lost reply'))
    await expect(f.prepare()).rejects.toThrow('lost reply')
    const before = fs.readFileSync(f.file)
    await expect(f.prepare()).rejects.toMatchObject({ install_reason: 'user_base_anchor_unknown' })
    expect(f.driver.start).toHaveBeenCalledTimes(1)
    expect(fs.readFileSync(f.file)).toEqual(before)
  })
  it('a changed original receipt, anchor, release or boot cannot take over the base record', async () => {
    const f = fixture()
    await f.prepare()
    const before = fs.readFileSync(f.file)
    f.driver.observe.mockResolvedValueOnce({ ...anchor, pid: 43 })
    await expect(f.prepare()).rejects.toThrow()
    f.original.steps[0].facts = { inode: '987' }
    await expect(f.prepare()).rejects.toThrow()
    f.original.steps[0].facts = { inode: '123' }
    f.original.binding = { ...binding, core_id: 'e'.repeat(64) }
    await expect(f.prepare()).rejects.toThrow()
    f.original.binding = { ...binding, boot_id: '154762ec-eaa1-4eac-a581-a872fa451d44' }
    await expect(f.prepare()).rejects.toThrow()
    expect(fs.readFileSync(f.file)).toEqual(before)
    expect(f.driver.start).toHaveBeenCalledTimes(1)
  })
  it('fails before a first intent when the original prefix or inactive fixed unit is unverified', async () => {
    const f = fixture()
    f.driver.assertIdle.mockRejectedValueOnce(new Error('already active'))
    await expect(f.prepare()).rejects.toThrow('already active')
    f.original.steps.pop()
    await expect(f.prepare()).rejects.toThrow()
    expect(fs.existsSync(f.file)).toBe(false)
    expect(f.driver.start).not.toHaveBeenCalled()
  })
  it('refuses an unconfirmed historical anchor and malformed native facts', async () => {
    const f = fixture()
    f.original.steps.push({ step: 'security_policy', status: 'completed', facts: { inode: '123' } },
      { step: 'anchor', status: 'dispatching' })
    await expect(f.prepare()).rejects.toMatchObject({ install_reason: 'user_base_anchor_unknown' })
    f.original.steps.pop()
    f.driver.start.mockResolvedValueOnce({ ...anchor, started: 'different-boot:123' })
    await expect(f.prepare()).rejects.toThrow()
    expect(JSON.parse(fs.readFileSync(f.file, 'utf8')).anchor).toEqual({ status: 'dispatching' })
  })
})
