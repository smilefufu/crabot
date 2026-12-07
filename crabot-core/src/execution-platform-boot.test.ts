import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { assertExecutionBootPrepared, bootDigest, ExecutionPlatformBootJournal, executionBootSteps, prepareExecutionBoot,
  type ExecutionBootContext, type ExecutionBootStep } from './execution-platform-boot.js'
import { ExecutionPlatformInstallJournal, executionInstallSteps, type ExecutionInstallFacts, type ExecutionInstallStep } from './execution-platform-install.js'
import { activeExecutionPlatformInstall, ExecutionPlatformUpgradeJournal, prepareExecutionUpgrade } from './execution-platform-upgrade.js'

const firstBinding = { boot_id: '10000000-0000-4000-8000-000000000000', core_id: 'a'.repeat(64), profile_sha256: 'b'.repeat(64) }
const nextBoot = (generation: number) => ({ ...firstBinding, boot_id: '20000000-0000-4000-8000-' + String(generation).padStart(12, '0') })
const directories: string[] = []
afterEach(() => { for (const dir of directories.splice(0)) fs.rmSync(dir, { recursive: true, force: true }) })

function fixture(phase: 'preparing' | 'prepared' = 'prepared') {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'execution-boot-'))
  directories.push(dir)
  const installPath = path.join(dir, 'install.json'), bootPath = path.join(dir, 'boot.json')
  const assertOwner = vi.fn()
  const install = () => new ExecutionPlatformInstallJournal(installPath, assertOwner)
  const boot = () => new ExecutionPlatformBootJournal(bootPath, assertOwner)
  const completed = executionInstallSteps.map(step => ({ step, status: 'completed' as const, facts: { inode: 1 } }))
  install().write({ version: 1, operation_id: '30000000-0000-4000-8000-000000000000', phase, binding: firstBinding,
    steps: phase === 'prepared' ? completed : [...completed.slice(0, -2), { step: 'uplink', status: 'dispatching' }] })
  const effects = new Map<string, number>()
  const key = (step: ExecutionBootStep, context: ExecutionBootContext) => context.operation_id + ':' + step
  const driver = {
    preflight: vi.fn(async (_: ExecutionBootContext) => {}),
    dispatch: vi.fn(async (step: ExecutionBootStep, context: ExecutionBootContext): Promise<ExecutionInstallFacts | void> => {
      expect(boot().read()!.current.steps.at(-1)).toEqual({ step, status: 'dispatching' })
      const id = key(step, context)
      if (effects.has(id)) throw new Error('original effect already dispatched')
      effects.set(id, effects.size + 1)
    }),
    observe: vi.fn(async (step: ExecutionBootStep, context: ExecutionBootContext, _original?: ExecutionInstallFacts) => {
      const inode = effects.get(key(step, context))
      return inode === undefined ? null : { inode }
    }),
  }
  const run = (generation: number) => prepareExecutionBoot(install(), boot(), nextBoot(generation), driver, assertOwner)
  return { install, boot, installPath, bootPath, driver, run, effects, assertOwner }
}

describe.skipIf(process.platform === 'win32')('cross-boot recovery receipt', () => {
  it('only rolls forward to the completed upgrade generation and binds its exact predecessor boot record', async () => {
    const f = fixture(), first = f.install().read()!
    const installBytes = fs.readFileSync(f.installPath)
    await f.run(1)
    const sourceBoot = bootDigest(f.boot().read()!)
    const target = { ...nextBoot(1), core_id: 'c'.repeat(64), profile_sha256: 'd'.repeat(64) }
    const operation = '40000000-0000-4000-8000-000000000000'
    const upgrade = new ExecutionPlatformUpgradeJournal(path.join(path.dirname(f.installPath), 'upgrade.json'), f.assertOwner)
    upgrade.begin(first, first, target, operation, sourceBoot)
    const effective = activeExecutionPlatformInstall(f.install(), upgrade, target)
    expect(() => effective.read()).toThrow('无法核验')
    const effects = new Set<ExecutionInstallStep>()
    const driver = {
      apply: vi.fn(async (step: ExecutionInstallStep) => {
        expect(upgrade.read()?.target.steps.at(-1)).toEqual({ step, status: 'dispatching' })
        expect(effects.has(step)).toBe(false)
        effects.add(step)
        if (step === 'images') throw new Error('original reply lost')
      }),
      observe: async (step: ExecutionInstallStep) => {
        expect(effects.has(step)).toBe(true)
        return { inode: executionInstallSteps.indexOf(step) + 1 }
      },
    }
    await expect(prepareExecutionUpgrade(upgrade, operation, target, driver, f.assertOwner)).rejects.toThrow('reply lost')
    expect(() => effective.read()).toThrow('无法核验')
    await prepareExecutionUpgrade(upgrade, operation, target, driver, f.assertOwner)
    expect(driver.apply.mock.calls.map(([step]) => step)).toEqual(executionInstallSteps)
    expect(activeExecutionPlatformInstall(f.install(), upgrade, target).read().phase).toBe('prepared')
    expect(() => activeExecutionPlatformInstall(f.install(), upgrade, firstBinding).read()).toThrow('无法核验')
    expect(fs.readFileSync(f.installPath)).toEqual(installBytes)
    const targetBoot = { ...target, boot_id: nextBoot(2).boot_id }
    await expect(prepareExecutionBoot(effective, f.boot(), targetBoot, f.driver, f.assertOwner, '0'.repeat(64))).rejects.toThrow('无法核验')
    await prepareExecutionBoot(effective, f.boot(), targetBoot, f.driver, f.assertOwner, sourceBoot)
    expect(f.boot().read()!.current.source_boot_id).toBe(target.boot_id)
    expect(() => assertExecutionBootPrepared(effective, f.boot(), targetBoot)).not.toThrow()
  })

  it('uses the original same-boot preparation and requires new proof for another boot', async () => {
    const f = fixture()
    expect(() => assertExecutionBootPrepared(f.install(), f.boot(), firstBinding)).not.toThrow()
    expect(() => assertExecutionBootPrepared(f.install(), f.boot(), nextBoot(1))).toThrow('无法核验')
    await prepareExecutionBoot(f.install(), f.boot(), firstBinding, f.driver, f.assertOwner)
    expect(f.driver.dispatch).not.toHaveBeenCalled()
    expect(fs.existsSync(f.bootPath)).toBe(false)
    const original = fs.readFileSync(f.installPath)
    await f.run(1)
    expect(f.effects.size).toBe(executionBootSteps.length)
    expect(f.boot().read()!.current.source_boot_id).toBe(firstBinding.boot_id)
    expect(() => assertExecutionBootPrepared(f.install(), f.boot(), nextBoot(1))).not.toThrow()
    expect(fs.readFileSync(f.installPath)).toEqual(original)
  })

  it('recovers an observed original effect after the acknowledgement was lost', async () => {
    const f = fixture(), original = f.driver.dispatch.getMockImplementation()!
    f.driver.dispatch.mockImplementationOnce(async (step, context) => {
      await original(step, context)
      throw new Error('confirmation interrupted')
    })
    await expect(f.run(1)).rejects.toThrow('interrupted')
    expect(f.boot().read()!.current.steps).toEqual([{ step: 'runtime_directories', status: 'dispatching' }])
    await f.run(1)
    expect(f.driver.dispatch.mock.calls.filter(([step]) => step === 'runtime_directories')).toHaveLength(1)
    expect(f.boot().read()!.current.phase).toBe('prepared')
  })

  it('persists the original OS receipt before readback and uses it on retry', async () => {
    const f = fixture(), original = f.driver.dispatch.getMockImplementation()!
    f.driver.dispatch.mockImplementationOnce(async (step, context) => {
      await original(step, context)
      return { inode: 1 }
    })
    f.driver.observe.mockRejectedValueOnce(new Error('readback interrupted'))
    await expect(f.run(1)).rejects.toThrow('readback interrupted')
    expect(f.boot().read()!.current.steps).toEqual([{ step: 'runtime_directories', status: 'dispatching', facts: { inode: 1 } }])
    await f.run(1)
    expect(f.driver.observe.mock.calls[1]?.[2]).toEqual({ inode: 1 })
    expect(f.driver.dispatch.mock.calls.filter(([step]) => step === 'runtime_directories')).toHaveLength(1)
  })

  it('preserves an unproved effect and refuses to roll it into another boot', async () => {
    const f = fixture()
    f.driver.dispatch.mockRejectedValueOnce(new Error('effect unknown'))
    await expect(f.run(1)).rejects.toThrow('unknown')
    const original = fs.readFileSync(f.bootPath)
    await expect(f.run(1)).rejects.toMatchObject({ code: 'CRABOT_EXECUTION_BOOT_UNKNOWN', boot_step: 'runtime_directories' })
    await expect(f.run(2)).rejects.toMatchObject({
      code: 'CRABOT_EXECUTION_BOOT_UNVERIFIED',
      install_reason: 'incomplete_recovery_from_another_boot',
      prior_boot_step: 'runtime_directories',
      prior_boot_step_status: 'dispatching',
    })
    expect(f.driver.preflight).toHaveBeenCalledTimes(2)
    expect(f.driver.dispatch).toHaveBeenCalledTimes(1)
    expect(fs.readFileSync(f.bootPath)).toEqual(original)
  })

  it('retains only the current and immediately prior completed generation', async () => {
    const f = fixture()
    await f.run(1)
    await f.run(2)
    const second = f.boot().read()!.current
    await f.run(3)
    const latest = f.boot().read()!
    expect(latest.previous).toEqual(second)
    expect(latest.current.source_boot_id).toEqual(second.binding.boot_id)
    expect(() => assertExecutionBootPrepared(f.install(), f.boot(), nextBoot(2))).toThrow('无法核验')
    await expect(f.run(2)).rejects.toThrow('无法核验')
    expect(() => assertExecutionBootPrepared(f.install(), f.boot(), nextBoot(3))).not.toThrow()
    expect(fs.readdirSync(path.dirname(f.bootPath)).sort()).toEqual(['boot.json', 'install.json'])
  })

  it('refuses a mismatched selected release before recording or dispatching an effect', async () => {
    const f = fixture()
    await expect(prepareExecutionBoot(f.install(), f.boot(), { ...nextBoot(1), core_id: 'd'.repeat(64) }, f.driver, f.assertOwner)).rejects.toThrow('无法核验')
    expect(f.driver.preflight).not.toHaveBeenCalled()
    expect(f.driver.dispatch).not.toHaveBeenCalled()
    expect(fs.existsSync(f.bootPath)).toBe(false)
  })

  it('identifies an incomplete first install at boot without adopting or rewriting it', async () => {
    const f = fixture('preparing')
    const original = fs.readFileSync(f.installPath)
    await expect(f.run(1)).rejects.toMatchObject({
      code: 'CRABOT_EXECUTION_BOOT_UNVERIFIED',
      install_reason: 'first_install_incomplete',
    })
    const target = nextBoot(1)
    const upgrade = new ExecutionPlatformUpgradeJournal(path.join(path.dirname(f.installPath), 'upgrade.json'), f.assertOwner)
    const effective = activeExecutionPlatformInstall(f.install(), upgrade, target)
    await expect(prepareExecutionBoot(effective, f.boot(), target, f.driver, f.assertOwner)).rejects.toMatchObject({
      code: 'CRABOT_EXECUTION_PLATFORM_UPGRADE_UNVERIFIED',
      install_reason: 'first_install_incomplete',
      prior_boot_step: 'uplink',
      prior_boot_step_status: 'dispatching',
    })
    expect(f.driver.preflight).not.toHaveBeenCalled()
    expect(f.driver.dispatch).not.toHaveBeenCalled()
    expect(fs.existsSync(f.bootPath)).toBe(false)
    expect(fs.readFileSync(f.installPath)).toEqual(original)
  })

  it('does not publish a completed recovery after an early effect changes', async () => {
    const f = fixture()
    const saved = f.driver.observe.getMockImplementation()!
    f.driver.observe.mockImplementation(async (step, ctx) => step === 'runtime_directories' && f.effects.size === executionBootSteps.length
      ? { inode: 99 } : saved(step, ctx))
    await expect(f.run(1)).rejects.toThrow('无法核验')
    expect(f.boot().read()!.current.phase).toBe('recovering')
    expect(() => assertExecutionBootPrepared(f.install(), f.boot(), nextBoot(1))).toThrow('无法核验')
  })

  it('does not adopt an altered first-install receipt or lose original effects on lock loss', async () => {
    const f = fixture(), effect = f.driver.dispatch.getMockImplementation()!
    f.driver.dispatch.mockImplementationOnce(async (step, context) => {
      await effect(step, context)
      f.assertOwner.mockImplementation(() => { throw new Error('writer lock lost') })
    })
    await expect(f.run(1)).rejects.toThrow('writer lock lost')
    f.assertOwner.mockReset()
    const pending = fs.readFileSync(f.bootPath)
    expect(f.boot().read()!.current.steps).toEqual([{ step: 'runtime_directories', status: 'dispatching' }])
    const alternate = f.install().read()!
    alternate.steps[0].facts = { inode: 99 }
    f.install().write(alternate)
    await expect(f.run(1)).rejects.toThrow('无法核验')
    expect(f.effects.size).toBe(1)
    expect(fs.readFileSync(f.bootPath)).toEqual(pending)
  })
})
