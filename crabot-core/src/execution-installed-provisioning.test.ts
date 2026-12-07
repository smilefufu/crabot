import fs from 'node:fs'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { afterEach, expect, it, vi } from 'vitest'
import { installedExecutionProvisioning } from './execution-installed-provisioning.js'
import { installedExecutionInstanceParents, installedExecutionInstancePlan } from './execution-installed-catalog.js'
import type { LinuxExecutionInstalledProfile } from './execution-installed-profile.js'
import type { LinuxExecutionObjectCapacityProfile } from './execution-linux-object-types.js'
import type { LinuxExecutionInstancePlan } from './execution-linux-instance-provisioner.js'
import { ExecutionControlError } from './execution-control-protocol.js'
import { PrivateExecutionJournal } from './private-execution-journal.js'
import { ExecutionPlatformState } from './execution-platform-state.js'

vi.mock('node:child_process', () => ({ execFile: vi.fn() }))
vi.mock('./execution-platform-state.js', () => ({ ExecutionPlatformState: vi.fn() }))
vi.mock('./execution-linux-workspace-anchor.js', () => ({
  observeLinuxExecutionWorkspaceAnchor: vi.fn(() => true),
  prepareLinuxExecutionWorkspaceAnchor: vi.fn(async () => {}),
  verifyLinuxExecutionWorkspaceSource: vi.fn(),
}))

afterEach(() => { vi.restoreAllMocks() })
it.each(['prepare', 'observe'] as const)('preserves original authorization failure when %s diagnostics fail, before OS work', async method => {
  const open = vi.spyOn(fs, 'openSync'), log = vi.spyOn(console, 'error').mockImplementation(() => { throw Error('diagnostic unavailable') })
  const error = new ExecutionControlError('STALE_INSTANCE');error.message = 'private original context'
  const provider = installedExecutionProvisioning({} as LinuxExecutionInstalledProfile, {} as LinuxExecutionObjectCapacityProfile,
    {} as Parameters<typeof installedExecutionProvisioning>[2], () => { throw error })
  const plan = { account: { uid: 62001 } } as LinuxExecutionInstancePlan
  await expect(provider[method](plan, {} as Parameters<typeof provider.prepare>[1], () => { throw error })).rejects.toBe(error)
  expect(open).not.toHaveBeenCalled()
  expect(log).toHaveBeenCalledOnce()
  expect(log.mock.calls[0][0]).not.toContain('private original context')
})

function fixedParents() {
  const profile = {
    work_parent: { memory_bytes: 800, pids: 128, nano_cpus: 1000000000 },
    core_budget: { memory_bytes: 200, pids: 32, nano_cpus: 500000000 },
    work_baseline: { memory_bytes: 16, pids: 1 }, work_slots_per_instance: 2, core_wait_ms: 1000,
  } as LinuxExecutionInstalledProfile
  const account = { uid: 62001, gid: 62001, user: 'first', home: '/home/first',
    data_dir: '/home/first/.crabot/data-100', port_offset: 100, enabled: true, autostart: false }
  const plan = installedExecutionInstancePlan(account, profile)
  const parents = installedExecutionInstanceParents(plan, profile)
  const roles = [parents.instance, parents.control, parents.work, ...parents.slots]
  const operation = '22222222-2222-4222-8222-222222222222'
  const boot = '11111111-1111-4111-8111-111111111111'
  const dropIn = (unit: string) => '/run/systemd/system/' + unit + '.d/00-crabot-shutdown.conf'
  const supplied = '[Unit]\nDefaultDependencies=no\n'
  const directories = new Set(['/'])
  const addDirectory = (p: string) => {
    for (let dir = p; dir !== '/'; dir = path.dirname(dir)) directories.add(dir)
  }
  for (const directory of ['/run/systemd/system', '/run/systemd/transient', '/run/crabot-execution-workspaces', '/var/lib/crabot-execution/provision-results']) addDirectory(directory)
  const files = new Map([['/proc/sys/kernel/random/boot_id', boot]])
  const systemd = new Map<string, Record<string, string>>()
  const calls: string[] = []
  const alias = new Map<string, string>()
  const links = new Map<string, number>()
  const status = (file: string) => ({
    uid: 0, mode: 0o700, nlink: links.get(file) ?? 1, isDirectory: () => directories.has(file), isFile: () => files.has(file),
  }) as fs.Stats
  const absent = () => Object.assign(new Error('missing'), { code: 'ENOENT' })
  vi.spyOn(fs, 'realpathSync').mockImplementation(file => alias.get(String(file)) ?? String(file))
  vi.spyOn(fs, 'lstatSync').mockImplementation(file => {
    const p = String(file)
    if (!directories.has(p) && !files.has(p)) throw absent()
    return status(p)
  })
  vi.spyOn(fs, 'mkdirSync').mockImplementation(((file: string) => {
    if (directories.has(file) || files.has(file)) throw Error('existing directory')
    directories.add(file)
  }) as typeof fs.mkdirSync)
  vi.spyOn(fs, 'writeFileSync').mockImplementation((file, data, options) => {
    if (String(file).endsWith('/00-crabot-shutdown.conf')) {
      expect(options).toMatchObject({ flag: 'wx' })
      expect(directories.has(path.dirname(String(file)))).toBe(true)
      expect(files.has(String(file))).toBe(false)
    }
    files.set(String(file), String(data))
  })
  const descriptors = new Map<number, { file: string; data: Buffer; offset: number }>()
  let next = 10
  vi.spyOn(fs, 'openSync').mockImplementation((file, flags) => {
    expect(Number(flags) & fs.constants.O_NOFOLLOW).not.toBe(0)
    const data = files.get(String(file))
    if (data === undefined) throw absent()
    const fd = next++; descriptors.set(fd, { file: String(file), data: Buffer.from(data), offset: 0 }); return fd
  })
  vi.spyOn(fs, 'fstatSync').mockImplementation(fd => status(descriptors.get(fd)!.file))
  vi.spyOn(fs, 'readSync').mockImplementation(((fd: number, buffer: Buffer, offset: number, length: number) => {
    const read = descriptors.get(fd)!
    const copied = read.data.copy(buffer, offset, read.offset, read.offset + length)
    read.offset += copied; return copied
  }) as typeof fs.readSync)
  vi.spyOn(fs, 'closeSync').mockImplementation(fd => { descriptors.delete(fd) })
  vi.spyOn(fs, 'statSync').mockReturnValue({ ino: 123n } as unknown as fs.Stats)
  vi.spyOn(fs, 'statfsSync').mockReturnValue({ type: 0x63677270n } as unknown as fs.StatsFs)
  vi.mocked(execFile).mockImplementation(((file: string, args: string[], _options: unknown, done: (error: null, stdout: string) => void) => {
    if (file === '/usr/bin/busctl') {
      const unit = args[7], p = roles.find(role => role.parent === unit)!
      calls.push(unit)
      expect(args[8]).toBe('fail')
      expect(files.get(dropIn(unit))).toBe(supplied)
      const group = '/sys/fs/cgroup' + p.cgroup_path
      addDirectory(group)
      for (let parent = group; parent !== '/sys/fs'; parent = path.dirname(parent)) {
        for (const name of ['cgroup.procs', 'cgroup.threads', 'cgroup.subtree_control']) files.set(parent + '/' + name, '')
      }
      for (const [name, value] of Object.entries({
        'pids.max': p.pids, 'memory.max': p.memory_bytes, 'memory.swap.max': 0,
        'cpu.max': (p.nano_cpus / 10000) + ' 100000', 'cgroup.events': 'populated 0',
      })) files.set(group + '/' + name, String(value))
      systemd.set(unit, { Id: unit, LoadState: 'loaded', Transient: 'yes', FragmentPath: '/run/systemd/transient/' + unit,
        ControlGroup: p.cgroup_path, Description: args[args.indexOf('Description') + 2], InvocationID: 'a'.repeat(32), Job: '',
        DropInPaths: dropIn(unit), DefaultDependencies: 'no', Before: '', Conflicts: '',
        MemoryMax: String(p.memory_bytes), TasksMax: String(p.pids) })
    }
    if (args.includes('show')) {
      const rows = systemd.get(args[4])!
      done(null, args.filter(x => x.startsWith('--property=')).map(x => x.slice(11)).map(k => k + '=' + rows[k]).join('\n'))
    } else done(null, '')
  }) as typeof execFile)
  const receipt = vi.spyOn(PrivateExecutionJournal, 'initialize').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
  const provider = installedExecutionProvisioning(profile, { work_max_descendants: 12, control_max_descendants: 4 } as LinuxExecutionObjectCapacityProfile,
    {} as Parameters<typeof installedExecutionProvisioning>[2], () => {})
  const original = { operation_id: operation, binding_sha256: 'b'.repeat(64), profile_sha256: plan.profile_sha256 } as Parameters<typeof provider.prepare>[1]
  return { provider, plan, original, operation, receipt, roles, systemd, dropIn, files, calls, alias, links }
}

it.each(['enroll', 'boot'] as const)('preloads the fixed slice configuration before the first manager load on %s', async entry => {
  const f = fixedParents()
  const create = () => entry === 'boot' ? f.provider.boot.prepare(f.plan, f.operation, () => {}) : f.provider.prepare(f.plan, f.original, () => {})
  const result = await create()
  expect(result.work_slots).toHaveLength(2)
  expect(f.receipt).toHaveBeenCalledTimes(entry === 'boot' ? 0 : 1)
  await expect(create()).rejects.toMatchObject({ code: 'OUTCOME_UNKNOWN' })
  expect(f.calls).toEqual(f.roles.map(role => role.parent))
})

it('reads the original provision receipt after upgrade and rejects a mismatched original profile', async () => {
  const f = fixedParents()
  const prepared = await f.provider.prepare(f.plan, f.original, () => {})
  vi.spyOn(process, 'getuid').mockReturnValue(0)
  const [directory, name, receipt] = f.receipt.mock.calls[0]
  const file = path.join(directory, name), bytes = JSON.stringify(receipt)
  f.files.set(file, bytes)
  expect(f.provider.boot.source(f.plan, f.original)).toEqual(prepared)
  const target = { ...f.original, phase: 'prepared' as const, profile_sha256: 'a'.repeat(64),
    prepared_profile_sha256: f.original.profile_sha256 }
  expect(f.provider.boot.source(f.plan, target)).toEqual(prepared)
  expect(() => f.provider.boot.source(f.plan, { ...target, prepared_profile_sha256: 'b'.repeat(64) }))
    .toThrow(ExecutionControlError)
  expect(f.files.get(file)).toBe(bytes)
})

it.each(['Before', 'Conflicts', 'DefaultDependencies', 'DropInPaths', 'contents', 'missing', 'alias', 'link', 'Job'] as const)(
  'does not recover original fixed parents with unverified %s', async fault => {
    const f = fixedParents()
    await f.provider.boot.prepare(f.plan, f.operation, () => {})
    const unit = f.roles.at(-1)!.parent, file = f.dropIn(unit)
    const good = await f.provider.boot.observe(f.plan, f.operation, () => {})
    expect(good.work_slots.at(-1)!.identity.cgroup_inode).toBe('123')
    if (fault === 'contents') f.files.set(file, '[Unit]\nDefaultDependencies=yes\n')
    else if (fault === 'missing') f.files.delete(file)
    else if (fault === 'alias') f.alias.set(path.dirname(file), '/unexpected')
    else if (fault === 'link') f.links.set(file, 2)
    else f.systemd.get(unit)![fault] = {
      Before: 'unrelated.service shutdown.target', Conflicts: 'shutdown.target unrelated.service',
      DefaultDependencies: 'yes', DropInPaths: '/unexpected', Job: '7 /org/freedesktop/systemd1/job/7',
    }[fault]
    await expect(f.provider.boot.observe(f.plan, f.operation, () => {})).rejects.toMatchObject({ code: 'OUTCOME_UNKNOWN' })
    expect(f.calls).toEqual(f.roles.map(role => role.parent))
  },
)

it('rechecks an enrolled work slot with the original helper properties and rejects extra settings', async () => {
  const f = fixedParents()
  const prepared = await f.provider.prepare(f.plan, f.original, () => {})
  vi.mocked(ExecutionPlatformState).mockImplementation(() => ({
    read: () => prepared.control, list: () => prepared.work_slots, close: () => {},
  }) as unknown as ExecutionPlatformState)
  const slot = prepared.work_slots[0].parent
  const active = f.systemd.get(slot.parent)!
  active.Description = 'crabot-resource-operation-' + f.operation
  const directory = '/run/systemd/transient/' + slot.parent + '.d'
  fs.mkdirSync(directory)
  for (const [key, section] of [['MemoryMax', 'Slice'], ['TasksMax', 'Slice'], ['Description', 'Unit']]) {
    const file = directory + '/50-' + key + '.conf'
    f.files.set(file, '# Generated by the manager\n[' + section + ']\n' + key + '=' + active[key] + '\n')
    active.DropInPaths += ' ' + file
  }
  const observe = () => f.provider.observe(f.plan, { ...f.original, phase: 'prepared' }, () => {})
  await expect(observe()).resolves.toEqual(prepared)
  const limits = directory + '/50-TasksMax.conf'
  f.files.set(limits, f.files.get(limits)! + '\n[Unit]\nBefore=shutdown.target\n')
  await expect(observe()).rejects.toMatchObject({ code: 'OUTCOME_UNKNOWN' })
  expect(f.calls).toHaveLength(f.roles.length)
})
