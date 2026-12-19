import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { ExecutionManagedCoreDiagnostics } from './execution-managed-core-diagnostics.js'
import type { LinuxExecutionManagedCoreDiagnostic } from './execution-managed-core-types.js'

const directories: string[] = []
afterEach(() => { vi.restoreAllMocks();for (const p of directories.splice(0)) fs.rmSync(p, { recursive: true, force: true }) })
const input: LinuxExecutionManagedCoreDiagnostic = { operation: 'stop_core', uid: 62001,
  startup_id: 'a0000000-0000-4000-8000-000000000001', phase: 'stopping', stage: 'observe_stopped', reason: 'DEADLINE_EXCEEDED' }
function fixture() {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'crabot-core-diagnostics-')))
  directories.push(directory);fs.chmodSync(directory, 0o700)
  const owner = vi.fn(), log = new ExecutionManagedCoreDiagnostics(directory, owner), file = path.join(directory, 'core-diagnostics.json')
  return { directory, file, log, owner }
}
it('persists a private closed failure and concrete original-unit repair steps without a raw error', () => {
  const f = fixture();expect(f.log.latest(62001)).toBeNull();f.log.report(input)
  expect(f.log.available).toBe(true)
  const saved = f.log.latest(62001)!
  expect(saved.diagnostic).toEqual(input);expect(saved.repair).toContain('crabot-core-a0000000000040008000000000000001.service')
  expect(saved.repair).toContain('原 controller 整树');expect(fs.statSync(f.file).mode & 0o777).toBe(0o600)
  expect(fs.readdirSync(f.directory)).toEqual(['core-diagnostics.json'])
})
it('keeps one latest failure per UID and a finite 100-record file across more than 100 UIDs', () => {
  const f = fixture()
  for (let n = 0; n < 120; n++) f.log.report({ ...input, uid: 62001 + n })
  expect(f.log.available).toBe(true);expect(f.log.latest(62001)).toBeNull()
  f.log.report({ ...input, uid: 62120, reason: 'OUTCOME_UNKNOWN' })
  const value = JSON.parse(fs.readFileSync(f.file, 'utf8'))
  expect(value.entries).toHaveLength(100);expect(value.entries.filter((e: any) => e.diagnostic.uid === 62120)).toHaveLength(1)
  expect(f.log.latest(62120)!.diagnostic.reason).toBe('OUTCOME_UNKNOWN');expect(fs.statSync(f.file).size).toBeLessThan(262144)
})
it('does not overwrite a malformed existing record or print unrecognized secret-bearing fields', () => {
  const f = fixture();fs.writeFileSync(f.file, 'original damaged diagnostic', { mode: 0o600 })
  f.log.report(input);expect(f.log.available).toBe(false)
  expect(fs.readFileSync(f.file, 'utf8')).toBe('original damaged diagnostic')
  const other = fixture();other.log.report({ ...input, env: { TOKEN: 'secret' } } as any)
  expect(other.log.available).toBe(false);expect(fs.existsSync(other.file)).toBe(false)
})
it('refuses a symlink without changing its target', () => {
  const f = fixture(), target = path.join(f.directory, 'kept')
  fs.writeFileSync(target, 'keep');fs.symlinkSync(target, f.file)
  f.log.report(input);expect(f.log.available).toBe(false);expect(fs.readFileSync(target, 'utf8')).toBe('keep')
})
it('retains the previous record on ENOSPC and latches unavailable without replacing the original operation result', () => {
  const f = fixture();f.log.report(input);const original = fs.readFileSync(f.file)
  vi.spyOn(fs, 'renameSync').mockImplementation(() => { throw Object.assign(new Error('private filesystem detail'), { code: 'ENOSPC' }) })
  expect(() => f.log.report({ ...input, reason: 'PERSISTENCE_FAILED' })).not.toThrow()
  expect(f.log.available).toBe(false);expect(fs.readFileSync(f.file)).toEqual(original)
  expect(fs.readdirSync(f.directory)).toEqual(['core-diagnostics.json'])
  f.log.report(input);expect(fs.readFileSync(f.file)).toEqual(original)
})
it('does not initialize diagnostic storage after Root ownership has been lost', () => {
  const f = fixture();f.owner.mockImplementation(() => { throw new Error('original Root lost') })
  f.log.report(input);expect(f.log.available).toBe(false);expect(fs.existsSync(f.file)).toBe(false)
  expect(() => f.log.latest(62001)).toThrow('original Root lost')
})
