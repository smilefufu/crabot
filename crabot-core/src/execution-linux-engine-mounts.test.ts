import fs from 'node:fs'
import { afterEach, expect, it, vi } from 'vitest'
import { LinuxExecutionEngineMounts, verifyEngineMountRoots } from './execution-linux-engine-mounts.js'

afterEach(() => { vi.restoreAllMocks() })
const engine = '/proc/117/root', domains = '/run/crabot-execution-domains', homes = '/run/crabot-execution-workspaces'
const domain = domains + '/original', io = domain + '/io', runtime = domain + '/runtime', workspace = homes + '/one'
const file = io + '/passwd', bridge = io + '/channel', original = '/home/original\\040user'
const mounts = [
  { source: workspace, destination: '/workspace', writable: true },
  { source: runtime, destination: '/opt/opensandbox', writable: true },
  { source: file, destination: '/etc/passwd', writable: false },
  { source: io + '/group', destination: '/etc/group', writable: false },
  { source: bridge, destination: '/run/crabot-bridge', writable: true },
]
function row(point: string, root = '/', flags = 'rw,nosuid,nodev', type = 'tmpfs') {
  return '9 1 0:99 ' + root + ' ' + point + ' ' + flags + ' shared:17 - ' + type + ' source rw'
}
function fixture() {
  const stats = new Map<string, any>(), volumes = new Map<string, any>()
  const roots = ['/', '/run', domains, homes, '/run/crabot-execution-engine', domain, io, runtime, workspace, file, io + '/group', bridge]
  for (const [i, entry] of roots.entries()) {
    const human = [workspace, bridge].includes(entry), regular = [file, io + '/group'].includes(entry)
    for (const prefix of ['', engine]) stats.set(prefix + entry, {
      dev: 51n, ino: BigInt(101 + i), mode: regular ? 0o100444n : 0o40700n, uid: human ? 17n : 0n, gid: human ? 19n : 0n, nlink: 1n,
      isDirectory: () => !regular, isFile: () => regular,
    })
  }
  for (const d of [io, runtime]) for (const prefix of ['', engine]) {
    volumes.set(prefix + d, { type: 0x01021994n, bsize: 4096n, blocks: 256n, files: 128n })
  }
  vi.spyOn(fs, 'lstatSync').mockImplementation(((p: string) => {
    const stat = stats.get(p)
    if (!stat) throw Object.assign(Error('missing'), {code:'ENOENT'})
    return stat
  }) as any)
  vi.spyOn(fs, 'statfsSync').mockImplementation(((p: string) => volumes.get(p)) as any)
  const host = [row('/'), row('/run'), row(workspace, original, 'rw,nodev,nosuid,noexec', 'ext4'), row(io, '/', 'rw,nosuid,nodev,noexec'), row(runtime)]
  const other = host.map(item => item.replace('9 1 ', '104 88 ').replace('shared:17', 'shared:22 master:17'))
  const view = () => new LinuxExecutionEngineMounts(117, host.join('\n'), other.join('\n'))
  const check = () => view().active(domain, mounts, 17, 19, 1048576)
  return { stats, volumes, host, other, view, check }
}
it('compares actual objects and restrictions, independently of mount IDs and other domains', () => {
  const f = fixture()
  f.other.push(row(domain + '-other/io'))
  verifyEngineMountRoots(117)
  f.check()
})
it.each(['device', 'inode', 'owner', 'group', 'mode', 'missing', 'base', 'parent', 'source type', 'write', 'writable file', 'hardlink', 'capacity', 'inodes', 'fs type'] as const)(
  'refuses a mismatched or unprotected %s on a bind source or parent', fault => {
    const f = fixture(), input = f.stats.get(engine + file)
    if (fault === 'device') input.dev++
    if (fault === 'inode') f.stats.get(engine + workspace).ino++
    if (fault === 'owner') f.stats.get(engine + bridge).uid++
    if (fault === 'group') input.gid++
    if (fault === 'mode') input.mode = 0o100400n
    if (fault === 'missing') f.stats.delete(engine + runtime)
    if (fault === 'base') f.stats.get(engine + domains).ino++
    if (fault === 'parent') for (const p of ['', engine]) f.stats.get(p + domain).mode = 0o40777n
    if (fault === 'source type') input.isFile = () => false
    if (fault === 'write') for (const p of ['', engine]) f.stats.get(p + file).mode = 0o100666n
    if (fault === 'writable file') {
      expect(() => f.view().active(domain, mounts.map(m => ({ ...m, writable: true })), 17, 19, 1048576)).toThrow()
      return
    }
    if (fault === 'hardlink') input.nlink++
    if (fault === 'capacity') f.volumes.get(engine + io).blocks++
    if (fault === 'inodes') f.volumes.get(engine + runtime).files++
    if (fault === 'fs type') f.volumes.get(engine + runtime).type = 1n
    expect(f.check).toThrow()
  })
it.each(['absent', 'shared', 'root', 'device', 'nodev', 'nosuid', 'noexec', 'readonly', 'extra', 'below', 'overlay', 'stacked', 'over-limit', 'malformed'] as const)(
  'does not accept an engine-side %s even if host readback passes', fault => {
    const f = fixture(), m = f.other
    if (fault === 'absent') m.pop()
    if (fault === 'shared') m[1] = f.host[1]
    if (fault === 'root') m[2] = m[2].replace(original, '/home/replaced')
    if (fault === 'device') m[2] = m[2].replace('0:99', '0:100')
    if (fault === 'nodev') m[2] = m[2].replace(',nodev', '')
    if (fault === 'nosuid') m[3] = m[3].replace(',nosuid', '')
    if (fault === 'noexec') m[3] = m[3].replace(',noexec', '')
    if (fault === 'readonly') m[4] = m[4].replace('rw,', 'ro,')
    if (fault === 'extra') m.push(row(file))
    if (fault === 'below') m.push(row(workspace + '/foreign'))
    if (fault === 'overlay') m.push(row(domain))
    if (fault === 'stacked') m.push(m[2])
    if (fault === 'over-limit') m.push(...Array(4096).fill(row('/run/extra')))
    if (fault === 'malformed') m.push('not mountinfo')
    expect(f.check).toThrow()
  })
it('requires both views of the read-only task to retain the original mode through cleanup', () => {
  const f = fixture(), target = domain + '/task-workspace.default_task.w-original.51.108'
  for (const prefix of ['', engine]) f.stats.set(prefix + target, f.stats.get(prefix + workspace))
  const task = [{ source: target, destination: '/workspace', writable: false }, ...mounts.slice(1)]
  const check = () => f.view().active(domain, task, 17, 19, 1048576)
  for (const rows of [f.host, f.other]) rows[2] = rows[2].replace(workspace, target).replace('rw,', 'ro,')
  check()
  f.view().workspace(target, true)
  expect(() => f.view().workspace(target)).toThrow('NOT_READY')
  f.other[2] = f.other[2].replace('ro,', 'rw,')
  expect(check).toThrow('NOT_READY')
  f.host[2] = f.host[2].replace('ro,', 'rw,')
  expect(check).toThrow('NOT_READY')
  expect(() => f.view().workspace(target, true)).toThrow('NOT_READY')
  f.view().workspace(target)
})

it('rejects both views losing a restriction together', () => {
  const f = fixture()
  for (const m of [f.host, f.other]) m[3] = m[3].replace(',noexec', '')
  expect(f.check).toThrow()
  expect(() => f.view().volume(io, 1048576, 128, true)).toThrow()
})
it('requires both sides to release each temporary mount and the domain, independently of the persistent workspace', () => {
  const f = fixture()
  f.view().volume(io, 1048576, 128, true)
  f.host.splice(3)
  expect(() => f.view().volume(io, 1048576, 128, true)).toThrow()
  expect(() => f.view().unmounted(io)).toThrow()
  expect(() => f.view().removed(domain)).toThrow()
  f.other.splice(3)
  f.view().unmounted(io)
  f.stats.delete(domain)
  expect(() => f.view().removed(domain)).toThrow()
  f.stats.delete(engine + domain)
  f.view().removed(domain)
  f.other.push(row(domain + '/runtime'))
  expect(() => f.view().removed(domain)).toThrow()
})
