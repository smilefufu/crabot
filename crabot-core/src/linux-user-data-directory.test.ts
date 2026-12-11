import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { openLinuxUserDataDirectory } from './linux-user-data-directory.js'

let parent: string, data: string
const descriptors = new Map<number, string>()
beforeEach(() => {
  parent = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'crabot-personal-data-facts-')))
  data = path.join(parent, 'data');fs.mkdirSync(data, { mode: 0o700 })
  vi.spyOn(process, 'platform', 'get').mockReturnValue('linux')
  vi.spyOn(process, 'getuid').mockReturnValue(0);vi.spyOn(process, 'geteuid').mockReturnValue(0)
  const open = fs.openSync, close = fs.closeSync, stat = fs.fstatSync
  // FD-relative traversal on Darwin is only an adapter here; Linux is checked separately.
  vi.spyOn(fs, 'openSync').mockImplementation(((file: string, ...args: any[]) => {
    const match = /^\/proc\/self\/fd\/(\d+)\/(.*)$/.exec(String(file))
    const actual = match ? path.join(descriptors.get(Number(match[1]))!, match[2]) : String(file)
    const fd = (open as any)(actual, ...args);descriptors.set(fd, actual);return fd
  }) as any)
  vi.spyOn(fs, 'closeSync').mockImplementation(fd => { close(fd);descriptors.delete(fd) })
  vi.spyOn(fs, 'fstatSync').mockImplementation(((fd: number, options: any) => {
    const value = stat(fd, options) as fs.BigIntStats, file = descriptors.get(fd)!
    return Object.assign(Object.create(Object.getPrototypeOf(value)), value, { uid: file === data ? 1001n : 0n,
      mode: file === data ? value.mode : value.mode & ~0o022n })
  }) as any)
})
afterEach(() => {
  expect(descriptors.size).toBe(0)
  vi.restoreAllMocks();fs.rmSync(parent, { recursive: true, force: true })
})

for (const mode of [0o700, 0o750, 0o755, 0o2755]) test('preserves valid existing data mode ' + mode.toString(8), () => {
  fs.chmodSync(data, mode);const actualMode = fs.statSync(data).mode & 0o7777, view = openLinuxUserDataDirectory(1001, data)
  try { view.assertCurrent();expect(Object.isFrozen(view)).toBe(true);expect(view.identity.inode).toBe(fs.statSync(data).ino.toString());expect(fs.statSync(data).mode & 0o7777).toBe(actualMode) }
  finally { view.close() }
  expect(() => view.assertCurrent()).toThrow();view.close()
})
for (const mode of [0o600, 0o770, 0o777]) test('refuses invalid data mode ' + mode.toString(8) + ' without chmod', () => {
  fs.chmodSync(data, mode);expect(() => openLinuxUserDataDirectory(1001, data)).toThrow();expect(fs.statSync(data).mode & 0o777).toBe(mode)
})
test('rejects another UID without leaving a pinned descriptor', () => {
  expect(() => openLinuxUserDataDirectory(1002, data)).toThrow()
})
test('rejects a final symlink and a symlink ancestor', () => {
  const alias = path.join(parent, 'alias');fs.symlinkSync(data, alias)
  expect(() => openLinuxUserDataDirectory(1001, alias)).toThrow()
  fs.mkdirSync(path.join(data, 'nested'));expect(() => openLinuxUserDataDirectory(1001, path.join(alias, 'nested'))).toThrow()
})
test('rejects replacing the original directory and can recognize the restored original only', () => {
  const view = openLinuxUserDataDirectory(1001, data)
  try {
    fs.renameSync(data, data + '-original');fs.mkdirSync(data, { mode: 0o700 })
    expect(() => view.assertCurrent()).toThrow()
    fs.rmdirSync(data);fs.renameSync(data + '-original', data);view.assertCurrent()
  } finally { view.close() }
})
test('rejects changed original permissions and UID authority', () => {
  const view = openLinuxUserDataDirectory(1001, data)
  try {
    fs.chmodSync(data, 0o750);expect(() => view.assertCurrent()).toThrow()
    fs.chmodSync(data, 0o700);vi.mocked(process.geteuid).mockReturnValue(1001);expect(() => view.assertCurrent()).toThrow()
  } finally { view.close() }
})
for (const value of ['', '/', '/a/../b', '/a\n', '/a\0', 'relative']) test('rejects an invalid original path ' + JSON.stringify(value), () => {
  expect(() => openLinuxUserDataDirectory(1001, value)).toThrow()
})
test('refuses missing data without creating a new empty directory', () => {
  fs.rmdirSync(data);expect(() => openLinuxUserDataDirectory(1001, data)).toThrow();expect(fs.existsSync(data)).toBe(false)
})
for (const uid of [0, -1, 1.5, NaN, 0xffffffff]) test('refuses invalid UID ' + uid + ' before pinning anything', () => {
  expect(() => openLinuxUserDataDirectory(uid, data)).toThrow()
})
test('refuses a foreign-owned ancestor and closes the path descriptors', () => {
  const stat = vi.mocked(fs.fstatSync).getMockImplementation()!
  vi.mocked(fs.fstatSync).mockImplementation(((fd: number, options: any) => {
    const value = (stat as any)(fd, options)
    return descriptors.get(fd) === parent ? Object.assign(value, { uid: 1002n }) : value
  }) as any)
  expect(() => openLinuxUserDataDirectory(1001, data)).toThrow()
})
test('only Root sticky ancestors may retain broad write permissions', () => {
  const stat = vi.mocked(fs.fstatSync).getMockImplementation()!;let sticky = false
  vi.mocked(fs.fstatSync).mockImplementation(((fd: number, options: any) => {
    const value = (stat as any)(fd, options)
    return descriptors.get(fd) === parent ? Object.assign(value, { mode: value.mode | 0o022n | (sticky ? 0o1000n : 0n) }) : value
  }) as any)
  expect(() => openLinuxUserDataDirectory(1001, data)).toThrow()
  sticky = true;const view = openLinuxUserDataDirectory(1001, data)
  try { view.assertCurrent() } finally { view.close() }
})
