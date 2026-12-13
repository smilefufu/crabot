import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { execFileSync } from 'node:child_process'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ExecutionPlatformInstallJournal, executionInstallSteps, prepareExecutionPlatform, assertExecutionPlatformPrepared } from './execution-platform-install.js'
import * as installation from './execution-platform-install.js'

const directories: string[] = []
afterEach(() => { vi.restoreAllMocks();for (const d of directories.splice(0)) fs.rmSync(d, { recursive: true, force: true }) })
const binding = { core_id: 'a'.repeat(64), profile_sha256: 'b'.repeat(64), boot_id: '520793df-b400-4797-a920-c65f49d9545e' }
function fixture() {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'crabot-platform-install-')));directories.push(directory)
  const file = path.join(directory, 'install.json');let owned = true
  const assertOwner = () => { if (!owned) throw new Error('original owner lost') }
  const journal = () => new ExecutionPlatformInstallJournal(file, assertOwner)
  const effects: string[] = []
  const driver = { preflight: vi.fn(async () => structuredClone(binding)), assertFresh: vi.fn(async () => {}),
    apply: vi.fn(async (step: string) => { effects.push(step);return { sha256: 'c'.repeat(64), inode: 123 } }),
    verify: vi.fn(async (_step: string, _facts: object) => {}) }
  return { directory, file, journal, assertOwner, driver, effects, lose: () => { owned = false } }
}
describe.skipIf(!process.getuid)('finite platform first-install records', () => {
  it('persists every intent before real effects and only reports prepared after every verified completion', async () => {
    const f = fixture(), j = f.journal(), apply = f.driver.apply.getMockImplementation()!
    f.driver.apply.mockImplementation(async step => {
      const state = JSON.parse(fs.readFileSync(f.file, 'utf8'))
      expect(state.phase).toBe('preparing');expect(state.steps.at(-1)).toEqual({ step, status: 'dispatching' })
      return apply(step)
    })
    await expect(prepareExecutionPlatform(j, f.driver, f.assertOwner)).resolves.toMatchObject({ prepared: true })
    expect(f.effects).toEqual([...executionInstallSteps]);expect(f.driver.verify).toHaveBeenCalledTimes(executionInstallSteps.length*2)
    expect(fs.statSync(f.file).mode & 0o777).toBe(0o600);expect(fs.statSync(f.file).nlink).toBe(1)
    expect(fs.readdirSync(f.directory)).toEqual(['install.json'])
    expect(() => assertExecutionPlatformPrepared(f.journal(), binding)).not.toThrow()
  })
  it('a rejected read-only preflight does not create progress or dispatch anything', async () => {
    const f = fixture();f.driver.preflight.mockRejectedValue(new Error('host reserve unavailable'))
    await expect(prepareExecutionPlatform(f.journal(), f.driver, f.assertOwner)).rejects.toThrow('reserve')
    expect(fs.readdirSync(f.directory)).toEqual([]);expect(f.driver.assertFresh).not.toHaveBeenCalled();expect(f.effects).toEqual([])
  })
  it('rechecks early effects after later steps before committing prepared',async()=>{
    const f=fixture()
    f.driver.verify.mockImplementation(async step=>{
      if(step==='state'&&f.effects.length===executionInstallSteps.length)throw new Error('earlier effect changed')
    })
    await expect(prepareExecutionPlatform(f.journal(),f.driver,f.assertOwner)).rejects.toThrow('earlier effect changed')
    expect(f.effects).toEqual([...executionInstallSteps]);expect(f.journal().read()!.phase).toBe('preparing')
  })
  it('a fresh-state conflict cannot be replaced with an empty progress record', async () => {
    const f = fixture();f.driver.assertFresh.mockRejectedValue(new Error('original SQL exists'))
    await expect(prepareExecutionPlatform(f.journal(), f.driver, f.assertOwner)).rejects.toThrow('original SQL')
    expect(fs.existsSync(f.file)).toBe(false);expect(f.effects).toEqual([])
  })
  it('a lost result remains unknown after a new owner and never redispatches', async () => {
    const f = fixture();f.driver.apply.mockImplementation(async step => { f.effects.push(step);throw new Error('result lost') })
    await expect(prepareExecutionPlatform(f.journal(), f.driver, f.assertOwner)).rejects.toThrow('result lost')
    const original = fs.readFileSync(f.file)
    f.driver.apply.mockClear()
    await expect(prepareExecutionPlatform(f.journal(), f.driver, f.assertOwner)).rejects.toMatchObject({ code: 'CRABOT_EXECUTION_INSTALL_UNKNOWN', install_step: 'state' })
    expect(f.driver.apply).not.toHaveBeenCalled();expect(f.effects).toEqual(['state']);expect(fs.readFileSync(f.file)).toEqual(original)
  })
  it('after a completed step a new owner rechecks its original facts and continues only the undispatched suffix', async () => {
    const f = fixture(), j = f.journal(), write = j.write.bind(j)
    vi.spyOn(j, 'write').mockImplementation(v => {
      if (v.steps.length === 2) throw new Error('next intent not saved')
      write(v)
    })
    await expect(prepareExecutionPlatform(j, f.driver, f.assertOwner)).rejects.toThrow('not saved')
    expect(f.effects).toEqual(['state'])
    f.driver.verify.mockClear()
    await prepareExecutionPlatform(f.journal(), f.driver, f.assertOwner)
    expect(f.effects).toEqual([...executionInstallSteps])
    expect(f.driver.verify.mock.calls[0]).toEqual(['state', { sha256: 'c'.repeat(64), inode: 123 }])
  })
  it('identifies a first-install retry from another boot without redispatching a step', async () => {
    const f = fixture()
    f.driver.apply.mockRejectedValueOnce(new Error('result lost'))
    await expect(prepareExecutionPlatform(f.journal(), f.driver, f.assertOwner)).rejects.toThrow('result lost')
    const original = fs.readFileSync(f.file)
    f.driver.preflight.mockResolvedValue({ ...binding, boot_id: '620793df-b400-4797-a920-c65f49d9545e' })
    f.driver.apply.mockClear()
    await expect(prepareExecutionPlatform(f.journal(), f.driver, f.assertOwner)).rejects.toMatchObject({
      code: 'CRABOT_EXECUTION_INSTALL_UNVERIFIED',
      install_reason: 'incomplete_install_from_another_boot',
      prior_boot_step: 'state',
      prior_boot_step_status: 'dispatching',
    })
    expect(f.driver.apply).not.toHaveBeenCalled()
    expect(fs.readFileSync(f.file)).toEqual(original)
  })
  it('changed original effects stop continuation without replay or a prepared claim', async () => {
    const f = fixture(), j = f.journal(), write = j.write.bind(j)
    vi.spyOn(j, 'write').mockImplementation(v => { if (v.steps.length === 2) throw new Error('interrupted');write(v) })
    await expect(prepareExecutionPlatform(j, f.driver, f.assertOwner)).rejects.toThrow()
    const original = fs.readFileSync(f.file);f.driver.verify.mockRejectedValue(new Error('original inode changed'))
    await expect(prepareExecutionPlatform(f.journal(), f.driver, f.assertOwner)).rejects.toThrow('inode changed')
    expect(f.effects).toEqual(['state']);expect(fs.readFileSync(f.file)).toEqual(original)
  })
  it('loss of original OS ownership after an await cannot commit completion', async () => {
    const f = fixture();f.driver.apply.mockImplementation(async step => { f.effects.push(step);f.lose();return { sha256: 'c'.repeat(64), inode: 123 } })
    await expect(prepareExecutionPlatform(f.journal(), f.driver, f.assertOwner)).rejects.toThrow('owner lost')
    expect(JSON.parse(fs.readFileSync(f.file, 'utf8')).steps).toEqual([{ step: 'state', status: 'dispatching' }])
    expect(f.driver.verify).not.toHaveBeenCalled()
  })
  it('prepared runtime SQL and services are not replayed or compared to obsolete install-time contents', async () => {
    const f = fixture();await prepareExecutionPlatform(f.journal(), f.driver, f.assertOwner)
    const original = fs.readFileSync(f.file);f.driver.apply.mockClear();f.driver.verify.mockRejectedValue(new Error('runtime legitimately changed'))
    await expect(prepareExecutionPlatform(f.journal(), f.driver, f.assertOwner)).resolves.toMatchObject({ prepared: true })
    expect(f.driver.apply).not.toHaveBeenCalled();expect(fs.readFileSync(f.file)).toEqual(original)
  })
  it.each(['core_id', 'profile_sha256', 'boot_id'] as const)('rejects a different %s without adopting old records', async field => {
    const f = fixture();await prepareExecutionPlatform(f.journal(), f.driver, f.assertOwner)
    const original = fs.readFileSync(f.file)
    f.driver.preflight.mockResolvedValue({ ...binding, [field]: field === 'boot_id' ? '620793df-b400-4797-a920-c65f49d9545e' : 'd'.repeat(64) })
    f.driver.apply.mockClear()
    await expect(prepareExecutionPlatform(f.journal(), f.driver, f.assertOwner)).rejects.toThrow('无法核验')
    expect(f.driver.apply).not.toHaveBeenCalled();expect(fs.readFileSync(f.file)).toEqual(original)
  })
  it.each(['mode', 'hardlink', 'symlink', 'corrupt', 'oversize', 'reordered'])('rejects an unsafe %s record without replacing it', async mode => {
    const f = fixture();await prepareExecutionPlatform(f.journal(), f.driver, f.assertOwner)
    if (mode === 'mode') fs.chmodSync(f.file, 0o644)
    if (mode === 'hardlink') fs.linkSync(f.file, f.file + '.linked')
    if (mode === 'symlink') { fs.renameSync(f.file, f.file + '.original');fs.symlinkSync(f.file + '.original', f.file) }
    if (mode === 'corrupt') fs.writeFileSync(f.file, '{')
    if (mode === 'oversize') fs.writeFileSync(f.file, Buffer.alloc(32769))
    if (mode === 'reordered') { const v=JSON.parse(fs.readFileSync(f.file,'utf8'));v.steps.reverse();fs.writeFileSync(f.file,JSON.stringify(v)) }
    expect(() => f.journal()).toThrow()
  })
  it('detects identical-byte replacement and external writes to a live journal', async () => {
    const f = fixture();await prepareExecutionPlatform(f.journal(), f.driver, f.assertOwner)
    const j = f.journal(), bytes = fs.readFileSync(f.file)
    fs.renameSync(f.file, f.file + '.original');fs.writeFileSync(f.file, bytes, { mode: 0o600 })
    expect(() => j.read()).toThrow('无法核验')
    const replacement = f.journal();fs.writeFileSync(f.file, '{}');expect(() => replacement.read()).toThrow()
  })
  it('an interrupted fixed temporary blocks dispatch and cannot accumulate more temporaries', async () => {
    const f = fixture();fs.writeFileSync(f.file + '.tmp', '{}', { mode: 0o600 })
    await expect(prepareExecutionPlatform(f.journal(), f.driver, f.assertOwner)).rejects.toThrow()
    expect(f.effects).toEqual([]);expect(fs.readdirSync(f.directory)).toEqual(['install.json.tmp'])
  })
  it('rejects a FIFO without waiting for a writer', () => {
    const f=fixture();execFileSync('/usr/bin/mkfifo',[f.file])
    expect(()=>f.journal()).toThrow('无法核验')
  })
  it('allows a protected shared parent while keeping the record private',async()=>{
    const f=fixture();fs.chmodSync(f.directory,0o755)
    await prepareExecutionPlatform(f.journal(),f.driver,f.assertOwner)
    expect(fs.statSync(f.file).mode&0o777).toBe(0o600)
  })
  it('snapshots returned facts before a verifier can mutate the driver-owned object', async () => {
    const f=fixture(), result={sha256:'c'.repeat(64),inode:123}
    f.driver.apply.mockResolvedValue(result)
    f.driver.verify.mockImplementation(async()=>{result.inode=456})
    await prepareExecutionPlatform(f.journal(),f.driver,f.assertOwner)
    expect(f.journal().read()!.steps[0].facts!.inode).toBe(123)
  })

  it('personal base prefix persists the original intents and never prepares or executes the backend', async () => {
    const f=fixture()
    const source=await installation.prepareLinuxUserExecutionPlatformPrefix(f.journal(),f.driver,f.assertOwner)
    expect(f.effects).toEqual(['state','account','credentials','configuration','units','platform_parent','infrastructure_parent','helpers_parent','object_capacity'])
    expect(source).toEqual(f.journal().read());expect(source.phase).toBe('preparing')
    expect(source.steps.every(row=>row.status==='completed')).toBe(true)
    expect(()=>assertExecutionPlatformPrepared(f.journal(),binding)).toThrow()
    const op=source.operation_id
    await expect(prepareExecutionPlatform(f.journal(),f.driver,f.assertOwner)).resolves.toEqual({operation_id:op,prepared:true})
    expect(f.effects).toEqual([...executionInstallSteps])
  })

  it('personal prefix leaves an unknown backend intent unchanged and verifies only original base facilities',async()=>{
    const f=fixture(),apply=f.driver.apply.getMockImplementation()!
    f.driver.apply.mockImplementation(step=>step==='security_policy'?Promise.reject(Error('backend result unknown')):apply(step))
    await expect(prepareExecutionPlatform(f.journal(),f.driver,f.assertOwner)).rejects.toThrow('backend result unknown')
    const original=fs.readFileSync(f.file);f.driver.apply.mockClear();f.driver.verify.mockClear()
    const source=await installation.prepareLinuxUserExecutionPlatformPrefix(f.journal(),f.driver,f.assertOwner)
    expect(source.steps.at(-1)).toEqual({step:'security_policy',status:'dispatching'})
    expect(f.driver.apply).not.toHaveBeenCalled();expect(fs.readFileSync(f.file)).toEqual(original)
    expect(f.driver.verify.mock.calls.map(([step])=>step)).toEqual([...executionInstallSteps.slice(0,9),...executionInstallSteps.slice(0,9)])
    await expect(prepareExecutionPlatform(f.journal(),f.driver,f.assertOwner)).rejects.toMatchObject({code:'CRABOT_EXECUTION_INSTALL_UNKNOWN',install_step:'security_policy'})
    expect(fs.readFileSync(f.file)).toEqual(original)
  })

  it('personal prefix cannot recreate an unknown original base effect',async()=>{
    const f=fixture();f.driver.apply.mockRejectedValueOnce(Error('base result unknown'))
    await expect(installation.prepareLinuxUserExecutionPlatformPrefix(f.journal(),f.driver,f.assertOwner)).rejects.toThrow('base result unknown')
    const original=fs.readFileSync(f.file);f.driver.apply.mockClear()
    await expect(installation.prepareLinuxUserExecutionPlatformPrefix(f.journal(),f.driver,f.assertOwner))
      .rejects.toMatchObject({code:'CRABOT_EXECUTION_INSTALL_UNKNOWN',install_step:'state'})
    expect(f.driver.apply).not.toHaveBeenCalled();expect(fs.readFileSync(f.file)).toEqual(original)
  })

  it('personal prefix rechecks an already prepared original without changing its phase or backend history',async()=>{
    const f=fixture();await prepareExecutionPlatform(f.journal(),f.driver,f.assertOwner)
    const original=fs.readFileSync(f.file);f.driver.apply.mockClear();f.driver.verify.mockClear()
    const source=await installation.prepareLinuxUserExecutionPlatformPrefix(f.journal(),f.driver,f.assertOwner)
    expect(source.phase).toBe('prepared');expect(f.driver.apply).not.toHaveBeenCalled()
    expect(f.driver.verify.mock.calls).toHaveLength(18);expect(fs.readFileSync(f.file)).toEqual(original)
    f.driver.verify.mockRejectedValueOnce(Error('base inode changed'))
    await expect(installation.prepareLinuxUserExecutionPlatformPrefix(f.journal(),f.driver,f.assertOwner)).rejects.toThrow('base inode changed')
    expect(fs.readFileSync(f.file)).toEqual(original)
  })

  it('personal prefix rejects a different kernel boot without adopting or truncating the original',async()=>{
    const f=fixture();await installation.prepareLinuxUserExecutionPlatformPrefix(f.journal(),f.driver,f.assertOwner)
    const original=fs.readFileSync(f.file);f.driver.apply.mockClear()
    f.driver.preflight.mockResolvedValue({...binding,boot_id:'620793df-b400-4797-a920-c65f49d9545e'})
    await expect(installation.prepareLinuxUserExecutionPlatformPrefix(f.journal(),f.driver,f.assertOwner))
      .rejects.toMatchObject({install_reason:'incomplete_install_from_another_boot'})
    expect(f.driver.apply).not.toHaveBeenCalled();expect(fs.readFileSync(f.file)).toEqual(original)
  })
})
