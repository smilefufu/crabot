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

async function interruptedFixture(interruptedStep: ExecutionBootStep = 'server') {
  const f = fixture(), observe = f.driver.observe.getMockImplementation()!, dispatch = f.driver.dispatch.getMockImplementation()!
  f.driver.observe.mockImplementation(async (step, context, original) => {
    const result = await observe(step, context, original)
    return step === 'backend_images' && result ? { ...result, stopped_objects: 0 } : result
  })
  await f.run(1)
  const complete = f.boot().read()!.current
  f.driver.dispatch.mockImplementation(async (step, context) => {
    await dispatch(step, context)
    if (step === interruptedStep && context.binding.boot_id === nextBoot(2).boot_id) throw new Error('power interrupted')
  })
  await expect(f.run(2)).rejects.toThrow('power interrupted')
  return { f, complete, interrupted: f.boot().read()!.current, originalBytes: fs.readFileSync(f.bootPath) }
}

describe.skipIf(process.platform === 'win32')('cross-boot recovery receipt', () => {
  it('retains an interrupted first pool instances step and can roll through another verified instances interruption',async()=>{
    const f=fixture(),dispatch=f.driver.dispatch.getMockImplementation()!,seen:any[]=[]
    f.driver.dispatch.mockImplementation(async(step,context)=>{
      await dispatch(step,context)
      if(step==='instances'&&context.binding.boot_id!==nextBoot(3).boot_id)throw new Error('pool instances interrupted')
    })
    Object.assign(f.driver,{preflightPoolInterrupted:vi.fn(async(context:any,source:any)=>{seen.push({context,source})})})
    await expect(f.run(1)).rejects.toThrow('pool instances interrupted');const first=f.boot().read()!.current
    await expect(f.run(2)).rejects.toThrow('pool instances interrupted')
    const second=f.boot().read()!;expect(second.version).toBe(3);expect(second.previous).toEqual(first)
    expect(second.current.source_boot_id).toBe(first.binding.boot_id)
    await f.run(3);const final=f.boot().read()!
    expect(final.version).toBe(3);expect(final.previous).toEqual(second.current);expect(final.current.phase).toBe('prepared')
    expect(final.current.source_boot_id).toBe(second.current.binding.boot_id);expect(seen).toHaveLength(2)
    expect(seen[0].source).toEqual(first);expect(seen[1].source).toEqual(second.current)
    expect(()=>assertExecutionBootPrepared(f.install(),f.boot(),nextBoot(3))).not.toThrow()
  })

  it('does not publish the next pool intent or dispatch if interrupted pool source qualification fails',async()=>{
    const f=fixture(),dispatch=f.driver.dispatch.getMockImplementation()!
    f.driver.dispatch.mockImplementation(async(step,context)=>{await dispatch(step,context);if(step==='instances')throw new Error('pool interrupted')})
    await expect(f.run(1)).rejects.toThrow('pool interrupted');const original=fs.readFileSync(f.bootPath),count=f.driver.dispatch.mock.calls.length
    Object.assign(f.driver,{preflightPoolInterrupted:async()=>{throw new Error('pool original source not qualified')}})
    await expect(f.run(2)).rejects.toThrow('pool original source not qualified');expect(fs.readFileSync(f.bootPath)).toEqual(original)
    expect(f.driver.dispatch).toHaveBeenCalledTimes(count)
  })

  it('requires the pool source qualifier for every interrupted instances generation, including the final prepared-write window',async()=>{
    const f=fixture(),observe=f.driver.observe.getMockImplementation()!
    let interrupted=true
    f.driver.observe.mockImplementation(async(step,context,original)=>{
      if(step==='runtime_directories'&&f.effects.size===executionBootSteps.length&&interrupted)throw new Error('final readback interrupted')
      return observe(step,context,original)
    })
    await expect(f.run(1)).rejects.toThrow('final readback interrupted')
    expect(f.boot().read()!.current.steps.at(-1)).toMatchObject({step:'instances',status:'completed'})
    const before=fs.readFileSync(f.bootPath),dispatches=f.driver.dispatch.mock.calls.length
    await expect(f.run(2)).rejects.toMatchObject({install_reason:'incomplete_recovery_from_another_boot'})
    expect(fs.readFileSync(f.bootPath)).toEqual(before);expect(f.driver.dispatch).toHaveBeenCalledTimes(dispatches)
    interrupted=false
    const qualify=vi.fn(async()=>{})
    Object.assign(f.driver,{preflightPoolInterrupted:qualify})
    await f.run(2);expect(qualify).toHaveBeenCalledOnce();expect(f.boot().read()!.version).toBe(3)
    delete (f.driver as any).preflightPoolInterrupted
    await expect(f.run(2)).rejects.toThrow('无法核验')
  })

  it.each(['runtime_directories','backend_images'] as const)('does not extend the pool exception to an interrupted %s effect',async step=>{
    const f=fixture(),dispatch=f.driver.dispatch.getMockImplementation()!,qualify=vi.fn(async()=>{})
    Object.assign(f.driver,{preflightPoolInterrupted:qualify})
    f.driver.dispatch.mockImplementation(async(name,context)=>{await dispatch(name,context);if(name===step)throw new Error('shared interrupted')})
    await expect(f.run(1)).rejects.toThrow('shared interrupted')
    const before=fs.readFileSync(f.bootPath),dispatches=f.driver.dispatch.mock.calls.length
    await expect(f.run(2)).rejects.toMatchObject({install_reason:'incomplete_recovery_from_another_boot',prior_boot_step:step})
    expect(qualify).not.toHaveBeenCalled();expect(fs.readFileSync(f.bootPath)).toEqual(before);expect(f.driver.dispatch).toHaveBeenCalledTimes(dispatches)
  })

  it.each(['uplink', 'server'] as const)('retains the interrupted %s generation while recovering from the last complete boot', async interruptedStep => {
    const { f, complete, interrupted, originalBytes } = await interruptedFixture(interruptedStep)
    const verifySource = vi.fn(async (context: ExecutionBootContext, source: any) => {
      expect(context.source_boot_id).toBe(complete.binding.boot_id)
      expect(source).toEqual({ previous: complete, interrupted })
      expect(fs.readFileSync(f.bootPath)).toEqual(originalBytes)
    })
    Object.assign(f.driver, { preflightInterrupted: verifySource })
    await f.run(3)
    const recovered = f.boot().read()! as any
    expect(recovered.version).toBe(2)
    expect(recovered.previous).toEqual(complete)
    expect(recovered.interrupted).toEqual(interrupted)
    expect(recovered.current.source_boot_id).toBe(complete.binding.boot_id)
    expect(recovered.current.phase).toBe('prepared')
    expect(verifySource).toHaveBeenCalledOnce()
    expect(() => assertExecutionBootPrepared(f.install(), f.boot(), nextBoot(3))).not.toThrow()
    await f.run(3)
    expect(verifySource).toHaveBeenCalledOnce()
    await f.run(4)
    expect(f.boot().read()!.version).toBe(1)
    expect(f.boot().read()!.previous).toEqual(recovered.current)
    expect((f.boot().read()! as any).interrupted).toBeUndefined()
  })

  it('preserves both old receipts when source verification fails before the new intent', async () => {
    const { f, originalBytes } = await interruptedFixture(), count = f.driver.dispatch.mock.calls.length
    Object.assign(f.driver, { preflightInterrupted: vi.fn(async () => { throw new Error('source SQL unsettled') }) })
    await expect(f.run(3)).rejects.toThrow('source SQL unsettled')
    expect(fs.readFileSync(f.bootPath)).toEqual(originalBytes)
    expect(f.driver.dispatch).toHaveBeenCalledTimes(count)
  })

  it('refuses another cross-boot exception until the original v2 completes, then resumes only its first effect', async () => {
    const { f, complete, interrupted } = await interruptedFixture(), dispatch = f.driver.dispatch.getMockImplementation()!
    Object.assign(f.driver, { preflightInterrupted: vi.fn(async () => {}) })
    let lost = true
    f.driver.dispatch.mockImplementation(async (step, context) => {
      await dispatch(step, context)
      if (context.binding.boot_id === nextBoot(3).boot_id && lost) { lost = false;throw new Error('new acknowledgement lost') }
    })
    await expect(f.run(3)).rejects.toThrow('new acknowledgement lost')
    const saved = fs.readFileSync(f.bootPath), pending = f.boot().read()! as any
    expect(pending.version).toBe(2);expect(pending.previous).toEqual(complete);expect(pending.interrupted).toEqual(interrupted)
    await expect(f.run(4)).rejects.toMatchObject({ install_reason: 'incomplete_recovery_from_another_boot' })
    expect(fs.readFileSync(f.bootPath)).toEqual(saved)
    const changed = structuredClone(pending)
    changed.interrupted.steps[0].facts.inode = 99
    expect(() => f.boot().write(changed)).toThrow('无法核验')
    expect(fs.readFileSync(f.bootPath)).toEqual(saved)
    await f.run(3)
    expect(f.driver.dispatch.mock.calls.filter(([step, context]) => step === 'runtime_directories' && context.binding.boot_id === nextBoot(3).boot_id)).toHaveLength(1)
    expect(f.boot().read()!.current.phase).toBe('prepared')
  })

  it.each(['nonempty_inventory', 'instances_dispatched', 'without_verifier', 'without_complete_predecessor'] as const)('does not grant the limited exception for %s', async changed => {
    const { f } = await interruptedFixture(changed === 'instances_dispatched' ? 'instances' : 'server')
    const verify = vi.fn(async () => {})
    if (changed !== 'without_verifier') Object.assign(f.driver, { preflightInterrupted: verify })
    if (changed === 'nonempty_inventory') {
      const record = f.boot().read()!
      record.current.steps.find(row => row.step === 'backend_images')!.facts!.stopped_objects = 1
      fs.writeFileSync(f.bootPath, JSON.stringify(record) + '\n')
    }
    if (changed === 'without_complete_predecessor') {
      const record = f.boot().read()!
      record.previous = null;record.current.source_boot_id = firstBinding.boot_id
      fs.writeFileSync(f.bootPath, JSON.stringify(record) + '\n')
    }
    const original = fs.readFileSync(f.bootPath), count = f.driver.dispatch.mock.calls.length
    await expect(f.run(3)).rejects.toMatchObject({ install_reason: 'incomplete_recovery_from_another_boot' })
    expect(verify).not.toHaveBeenCalled();expect(f.driver.dispatch).toHaveBeenCalledTimes(count)
    expect(fs.readFileSync(f.bootPath)).toEqual(original)
  })

  it('a completed v2 can serve as the exact source of an approved upgrade', async () => {
    const { f } = await interruptedFixture()
    Object.assign(f.driver, { preflightInterrupted: vi.fn(async () => {}) })
    await f.run(3)
    const sourceBoot = bootDigest(f.boot().read()!), first = f.install().read()!
    const target = { ...nextBoot(3), core_id: 'c'.repeat(64), profile_sha256: 'd'.repeat(64) }, operation = '40000000-0000-4000-8000-000000000000'
    const upgrade = new ExecutionPlatformUpgradeJournal(path.join(path.dirname(f.bootPath), 'upgrade.json'), f.assertOwner)
    upgrade.begin(first, first, target, operation, sourceBoot)
    await prepareExecutionUpgrade(upgrade, operation, target, { apply: async () => {}, observe: async () => ({ inode: 1 }) }, f.assertOwner)
    const effective = activeExecutionPlatformInstall(f.install(), upgrade, target), next = { ...target, boot_id: nextBoot(4).boot_id }
    await expect(prepareExecutionBoot(effective, f.boot(), next, f.driver, f.assertOwner, '0'.repeat(64))).rejects.toThrow('无法核验')
    await prepareExecutionBoot(effective, f.boot(), next, f.driver, f.assertOwner, sourceBoot)
    expect(f.boot().read()!.version).toBe(1);expect(f.boot().read()!.previous).toBeNull()
    expect(() => assertExecutionBootPrepared(effective, f.boot(), next)).not.toThrow()
  })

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
