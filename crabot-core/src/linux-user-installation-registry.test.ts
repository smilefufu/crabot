import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { LinuxUserInstallationRecord } from './linux-user-installation-types.js'

const { machine, account } = vi.hoisted(() => ({ machine: vi.fn(), account: vi.fn() }))
vi.mock('./linux-user-installation-identity.js', () => ({ readLinuxUserMachineId: machine, readLinuxUserAccount: account }))
import { LinuxUserInstallationRegistry } from './linux-user-installation-registry.js'
import { linuxUserRegistrationBinding } from './linux-user-installation-record.js'

const temporary: string[] = [], fixed = '/var/lib/crabot-user-sandbox', core = 'a'.repeat(64)
beforeEach(() => { vi.clearAllMocks() })
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); for (const p of temporary.splice(0)) fs.rmSync(p, { recursive: true, force: true }) })

function fixture() {
  const physical = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'crabot-personal-inventory-'))); temporary.push(physical)
  const records = [1000, 1001].map(uid => ({ version: 1 as const, installation_id: 'b0000000-0000-4000-8000-' + String(uid).padStart(12, '0'),
    machine_id: 'c'.repeat(32), account: { uid, gid: uid, user: 'person' + uid, home: '/home/person' + uid },
    data_dir: '/srv/person' + uid, core_id: core, source_scope: 'user' as const }))
  const write = (record: LinuxUserInstallationRecord, text = JSON.stringify(record)) => {
    const p = path.join(physical, String(record.account.uid)); fs.mkdirSync(p, { recursive: true, mode: 0o700 })
    fs.writeFileSync(path.join(p, 'installation.json'), text, { mode: 0o600 })
  }
  for (const r of records) write(r)
  machine.mockImplementation(() => 'c'.repeat(32))
  account.mockImplementation(uid => structuredClone(records.find(r => r.account.uid === uid)!.account))
  vi.stubGlobal('process', { ...process, platform: 'linux', getuid: () => 0, geteuid: () => 0 })
  const lstat = fs.lstatSync, realpath = fs.realpathSync, open = fs.openSync, fstat = fs.fstatSync, opendir = fs.opendirSync
  const translate = (p: unknown) => String(p).startsWith(fixed) ? physical + String(p).slice(fixed.length) : String(p)
  const rootUid = (info: fs.Stats | fs.BigIntStats, bigint: boolean) => Object.assign(Object.create(Object.getPrototypeOf(info)), info, { uid: bigint ? 0n : 0 })
  const stat = vi.spyOn(fs, 'lstatSync').mockImplementation(((p: unknown, options?: { bigint?: boolean }) => {
    if (['/', '/var', '/var/lib'].includes(String(p))) return { uid: options?.bigint ? 0n : 0, mode: options?.bigint ? 0o40755n : 0o40755,
      isDirectory: () => true } as never
    return rootUid(lstat(translate(p), options as never), options?.bigint === true)
  }) as typeof fs.lstatSync)
  vi.spyOn(fs, 'realpathSync').mockImplementation(((p: unknown) => {
    const actual = realpath(translate(p))
    return actual === physical || actual.startsWith(physical + path.sep) ? fixed + actual.slice(physical.length) : actual
  }) as typeof fs.realpathSync)
  vi.spyOn(fs, 'openSync').mockImplementation(((p: unknown, ...args: unknown[]) => open(translate(p), ...(args as [any]))) as typeof fs.openSync)
  vi.spyOn(fs, 'fstatSync').mockImplementation(((fd: number, options?: { bigint?: boolean }) => rootUid(fstat(fd, options as never), options?.bigint === true)) as typeof fs.fstatSync)
  vi.spyOn(fs, 'opendirSync').mockImplementation(((p: unknown) => opendir(translate(p))) as typeof fs.opendirSync)
  const report = vi.fn(), make = () => new LinuxUserInstallationRegistry(core, report)
  return { physical, records, write, report, stat, make, path: (uid: number) => path.join(physical, String(uid), 'installation.json') }
}

it('reads bounded private registrations without NSS scans, writes, recovery or an extra settings lock', () => {
  const f = fixture(), source = f.make(), write = vi.spyOn(fs, 'writeFileSync'), sync = vi.spyOn(fs, 'fsyncSync')
  const entries = source.read().sort((a, b) => a.uid - b.uid)
  expect(entries).toHaveLength(2); expect(entries[0]).toEqual({ ...f.records[0].account, data_dir: f.records[0].data_dir,
    enabled: true, autostart: false, port_offset: 0, registration_binding: linuxUserRegistrationBinding(f.records[0]) })
  expect(account).not.toHaveBeenCalled(); expect(write).not.toHaveBeenCalled(); expect(sync).not.toHaveBeenCalled()
  expect(source.verifyAccount(entries[1])).toEqual(f.records[1].account)
  expect(account.mock.calls.map(args => args[0])).toEqual([1001])
})

it('reads one original installation without acquiring or changing the independent settings writer', () => {
  const f = fixture(), source = f.make(), write = vi.spyOn(fs, 'writeFileSync'), sync = vi.spyOn(fs, 'fsyncSync')
  const result = source.readInstallation(1001)
  expect(result).toEqual(f.records[1]); result.account.user = 'caller change'
  expect(source.readInstallation(1001)).toEqual(f.records[1])
  expect(account.mock.calls.map(args => args[0])).toEqual([1001, 1001])
  expect(write).not.toHaveBeenCalled(); expect(sync).not.toHaveBeenCalled()
})

it('single-installation observation rejects account replacement and isolates an invalid sibling', () => {
  const f = fixture(), source = f.make()
  f.write(f.records[0], '{broken')
  expect(source.readInstallation(1001)).toEqual(f.records[1])
  account.mockImplementation(uid => ({ ...f.records.find(r => r.account.uid === uid)!.account, home: '/different' }))
  expect(() => source.readInstallation(1001)).toThrow('NOT_READY')
  expect(JSON.parse(fs.readFileSync(f.path(1001), 'utf8'))).toEqual(f.records[1])
})

it.each(['darwin', 'uid', 'euid'])('refuses non-Root or wrong platform before private filesystem reads: %s', kind => {
  const f = fixture()
  vi.stubGlobal('process', { ...process, platform: kind === 'darwin' ? 'darwin' : 'linux', getuid: () => kind === 'uid' ? 1000 : 0, geteuid: () => kind === 'euid' ? 1000 : 0 })
  f.stat.mockClear()
  expect(() => f.make()).toThrow('NOT_READY'); expect(f.stat).not.toHaveBeenCalled(); expect(machine).not.toHaveBeenCalled()
})

it.each(['machine', 'core', 'uid', 'format', 'oversize', 'mode', 'link', 'symlink', 'missing', 'leaf-mode'])('isolates one %s record and retains the healthy sibling and original bytes', kind => {
  const f = fixture(), p = f.path(1000)
  if (kind === 'machine') f.write({ ...f.records[0], machine_id: 'd'.repeat(32) })
  if (kind === 'core') f.write({ ...f.records[0], core_id: 'd'.repeat(64) })
  if (kind === 'uid') fs.writeFileSync(p, JSON.stringify({ ...f.records[0], account: { ...f.records[0].account, uid: 1002 } }))
  if (kind === 'format') fs.writeFileSync(p, '{bad')
  if (kind === 'oversize') fs.writeFileSync(p, ' '.repeat(16385))
  if (kind === 'mode') fs.chmodSync(p, 0o644)
  if (kind === 'leaf-mode') fs.chmodSync(path.dirname(p), 0o755)
  if (kind === 'link') fs.linkSync(p, p + '.tmp')
  if (kind === 'symlink') { fs.renameSync(p, p + '.original'); fs.symlinkSync('installation.json.original', p) }
  if (kind === 'missing') fs.renameSync(p, p + '.tmp')
  const before = kind === 'missing' ? null : fs.readFileSync(p), source = f.make()
  expect(source.read().map(a => a.uid)).toEqual([1001]); expect(source.read().map(a => a.uid)).toEqual([1001])
  expect(f.report).toHaveBeenCalledTimes(1); expect(f.report).toHaveBeenCalledWith(1000, 'RECORD_UNVERIFIED')
  if (before) expect(fs.readFileSync(p)).toEqual(before)
  if (kind === 'missing') expect(fs.existsSync(p)).toBe(false)
})

it.each(['machine', 'directory', 'ancestor', 'capacity', 'name'])('does not treat a shared %s failure as an empty inventory', kind => {
  const f = fixture(), source = f.make()
  if (kind === 'machine') machine.mockReturnValue('d'.repeat(32))
  if (kind === 'directory') { fs.renameSync(f.physical, f.physical + '-old'); temporary.push(f.physical + '-old'); fs.mkdirSync(f.physical, { mode: 0o700 }) }
  if (kind === 'ancestor') {
    const actual = f.stat.getMockImplementation()!
    f.stat.mockImplementation(((p: unknown, options?: { bigint?: boolean }) => String(p) === '/var/lib'
      ? { uid: 0n, mode: 0o40777n, isDirectory: () => true } : actual(p as never, options as never)) as typeof fs.lstatSync)
  }
  if (kind === 'capacity') for (let n = 2000; n < 2098; n++) fs.mkdirSync(path.join(f.physical, String(n)), { mode: 0o700 })
  if (kind === 'name') fs.mkdirSync(path.join(f.physical, '01000'), { mode: 0o700 })
  expect(() => source.read()).toThrow('NOT_READY')
})

it.each(['uid', 'gid', 'user', 'home', 'installation', 'data', 'native-account'])('rechecks the original %s when verifying a target', kind => {
  const f = fixture(), source = f.make(), original = source.read().find(a => a.uid === 1000)!
  const r = structuredClone(f.records[0])
  if (kind === 'uid') r.account.uid = 1002
  if (kind === 'gid') r.account.gid++
  if (kind === 'user') r.account.user += '-new'
  if (kind === 'home') r.account.home += '-new'
  if (kind === 'installation') r.installation_id = 'd0000000-0000-4000-8000-000000000001'
  if (kind === 'data') r.data_dir += '-new'
  if (kind === 'native-account') {
    const actual = account.getMockImplementation()!
    account.mockImplementation(uid => uid === 1000 ? { ...r.account, gid: 2000 } : actual(uid))
  }
  else fs.writeFileSync(f.path(1000), JSON.stringify(r))
  expect(() => source.verifyAccount(original)).toThrow('NOT_READY')
  expect(f.report).toHaveBeenLastCalledWith(1000, 'ACCOUNT_UNVERIFIED')
  expect(source.verifyAccount(source.read().find(a => a.uid === 1001)!)).toEqual(f.records[1].account)
})

it('rejects a record replaced during reading, then exposes only its newly verified binding on an explicit read', () => {
  const f = fixture(), source = f.make(), read = fs.readSync
  const open = vi.mocked(fs.openSync).getMockImplementation()!
  let target: number | undefined
  vi.mocked(fs.openSync).mockImplementation(((p: unknown, ...args: unknown[]) => {
    const fd = (open as any)(p, ...args)
    if (String(p) === fixed + '/1000/installation.json') target = fd
    return fd
  }) as typeof fs.openSync)
  let replaced = false
  vi.spyOn(fs, 'readSync').mockImplementation(((...args: any[]) => {
    const n = (read as any)(...args)
    if (!replaced && args[0] === target) {
      replaced = true; const p = f.path(1000)
      fs.writeFileSync(p + '.new', JSON.stringify({ ...f.records[0], installation_id: 'd0000000-0000-4000-8000-000000000001' }), { mode: 0o600 })
      fs.renameSync(p + '.new', p)
    }
    return n
  }) as typeof fs.readSync)
  expect(source.read().map(a => a.uid)).toEqual([1001])
  const next = source.read().find(a => a.uid === 1000)!
  expect(next.registration_binding).not.toBe(linuxUserRegistrationBinding(f.records[0]))
})

it('keeps diagnostic tracking bounded even for invalid internal targets and can still read healthy registrations', () => {
  const f = fixture(), source = f.make(), original = source.read()[0]
  for (let uid = 2000; uid < 2200; uid++) expect(() => source.verifyAccount({ ...original, uid })).toThrow('NOT_READY')
  expect(f.report.mock.calls.length).toBeLessThanOrEqual(99)
  expect(source.read()).toHaveLength(2)
})
