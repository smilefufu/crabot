import fs from 'node:fs'
import path from 'node:path'
import { randomUUID, createHash } from 'node:crypto'
import { afterEach, expect, it, vi } from 'vitest'
import { enrollMacSeatbeltAccount, openRegisteredMacLedger } from './macos-seatbelt-enrollment.js'

const darwin = it.skipIf(process.platform !== 'darwin' || !process.getuid?.())
const roots: string[] = []
afterEach(() => { vi.restoreAllMocks(); for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }) })
function fixture(scope: 'user' | 'desktop' = 'user') {
  const root = fs.realpathSync(fs.mkdtempSync('/private/tmp/crabot-native-enroll-')); roots.push(root)
  const installRoot = path.join(root, scope === 'user' ? 'install' : 'Crabot.app')
  const dataDir = path.join(root, 'data'), registrationDir = scope === 'user' ? installRoot : path.join(root, 'control')
  for (const dir of new Set([installRoot, dataDir, registrationDir])) fs.mkdirSync(dir, { mode: 0o700 })
  const owner = { installRoot, dataDir, registrationDir, scope, releaseId: 'a'.repeat(64), assertCurrent() {} }
  const prep = (fresh: boolean) => enrollMacSeatbeltAccount(owner, fresh)
  const amount = { memory_bytes: 2048, pids: 8 }
  const read = () => openRegisteredMacLedger({ ...owner, coreGeneration: randomUUID() }, amount)
  const account = path.join(dataDir, 'macos-native-work'), writer = path.join(account, 'writer')
  const registration = path.join(registrationDir, 'macos-native-installation.json')
  const intent = path.join(dataDir, 'macos-native-initialization.json')
  const inspect = (file: string) => [fs.statSync(file).ino, createHash('sha256').update(fs.readFileSync(file)).digest('hex')]
  return { owner, prep, read, writer, account, registration, intent, inspect }
}

darwin.each(['user', 'desktop'] as const)('registers %s once, never resets live charges on upgrade, and recovers once', scope => {
  const f = fixture(scope)
  expect(() => f.read()).toThrow()
  expect(() => f.prep(false)).toThrow()
  expect(fs.existsSync(f.intent)).toBe(false)
  f.prep(true)
  const originals = [f.registration, f.intent, f.writer].map(f.inspect)
  const first = f.read()
  try {
    expect(() => f.read()).toThrow()
    const row = first.reserve('not-issued', { memory_bytes: 1, pids: 1 })
    expect(row.status).toBe('reserved')
  } finally { first.close() }
  f.owner.releaseId = 'b'.repeat(64)
  if (scope === 'desktop') {
    fs.renameSync(f.owner.installRoot, f.owner.installRoot + '.old')
    fs.mkdirSync(f.owner.installRoot, { mode: 0o700 })
  }
  f.prep(false)
  expect([f.registration, f.intent, f.writer].map(f.inspect)).toEqual(originals)
  const next = f.read()
  try {
    expect(next.recover()).toEqual({ returned: 1, held: 0 })
    expect(next.recover()).toEqual({ returned: 0, held: 0 })
  } finally { next.close() }
})

darwin('retains the original account on same-path replacement, missing registration and another selected installation', () => {
  const f = fixture(); f.prep(true)
  const root = f.owner.installRoot, bytes = fs.readFileSync(f.writer)
  const original = f.read()
  try {
    fs.renameSync(f.writer, f.writer + '.old'); fs.writeFileSync(f.writer, bytes, { mode: 0o600 })
    expect(() => original.recover()).toThrow(); expect(() => f.read()).toThrow()
    fs.unlinkSync(f.writer); fs.renameSync(f.writer + '.old', f.writer)
    expect(original.recover()).toEqual({ returned: 0, held: 0 })
  } finally { original.close() }
  fs.renameSync(f.account, f.account + '.old'); fs.mkdirSync(f.account, { mode: 0o700 })
  expect(() => f.prep(false)).toThrow(); expect(() => f.read()).toThrow()
  expect(fs.readdirSync(f.account)).toEqual([])
  fs.rmdirSync(f.account); fs.renameSync(f.account + '.old', f.account)
  fs.renameSync(f.registration, f.registration + '.saved')
  expect(() => f.prep(false)).toThrow(); expect(() => f.prep(true)).toThrow()
  expect(fs.existsSync(f.registration)).toBe(false)
  fs.renameSync(f.registration + '.saved', f.registration)
  f.owner.installRoot = root + '-other'; fs.mkdirSync(f.owner.installRoot, { mode: 0o700 })
  expect(() => f.read()).toThrow()
  f.owner.installRoot = root; f.read().close()
})

darwin('resumes the same private intent after losing the installer before creating originals', () => {
  const f = fixture()
  const mkdir = fs.mkdirSync.bind(fs)
  const injected = vi.spyOn(fs, 'mkdirSync').mockImplementation(((dir: string, options: any) => {
    if (dir.startsWith(f.owner.dataDir + path.sep)) throw Error('interrupted')
    return mkdir(dir, options)
  }) as typeof fs.mkdirSync)
  expect(() => f.prep(true)).toThrow('interrupted')
  injected.mockRestore()
  expect(fs.existsSync(f.intent)).toBe(true); expect(fs.existsSync(f.registration)).toBe(false)
  f.owner.releaseId = 'b'.repeat(64)
  expect(() => f.prep(false)).toThrow()
  f.owner.releaseId = 'a'.repeat(64)
  f.prep(false); f.read().close()
})

darwin('resumes a recorded publication before final rename, retaining the exact staging originals', () => {
  const f = fixture(), files = require('../../scripts/lib/process-identity.cjs')
  const real = files.renameFileNoReplace
  const move = vi.spyOn(files, 'renameFileNoReplace').mockImplementation((...args: unknown[]) => {
    if (args[1] === f.registration) throw Error('interrupted publication')
    return real(...args)
  })
  expect(() => f.prep(true)).toThrow('interrupted publication')
  move.mockRestore()
  const source = f.registration + '.pending', published = f.inspect(source), lock = f.inspect(f.writer)
  fs.renameSync(source, source + '.saved')
  fs.copyFileSync(source + '.saved', source); fs.chmodSync(source, 0o600)
  expect(() => f.prep(false)).toThrow(); expect(fs.existsSync(f.registration)).toBe(false)
  fs.unlinkSync(source); fs.renameSync(source + '.saved', source)
  f.prep(false)
  expect(f.inspect(f.registration)).toEqual(published); expect(f.inspect(f.writer)).toEqual(lock)
  f.read().close()
})

darwin('requires the original UID and machine, preserves both account files and restores access with the original record', () => {
  const f = fixture(); f.prep(true)
  const originals = [f.registration, f.writer, path.join(f.account, 'resource-commitments.json')].map(f.inspect)
  const bytes = fs.readFileSync(f.intent)
  for (const changes of [{ owner_uid: process.getuid!() + 1 }, { machine: 'b'.repeat(64) }]) {
    const record = JSON.parse(bytes.toString()); Object.assign(record.binding, changes)
    fs.writeFileSync(f.intent, JSON.stringify(record))
    expect(() => f.read()).toThrow(); expect(() => f.prep(false)).toThrow()
    expect([f.registration, f.writer, path.join(f.account, 'resource-commitments.json')].map(f.inspect)).toEqual(originals)
  }
  fs.writeFileSync(f.intent, bytes); f.read().close()
})
