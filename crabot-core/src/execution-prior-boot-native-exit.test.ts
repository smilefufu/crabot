import fs from 'node:fs'
import { execFile } from 'node:child_process'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { readExecutionPriorBootNativeExit } from './execution-prior-boot-native-exit.js'

vi.mock('node:child_process', () => ({ execFile: vi.fn() }))
afterEach(() => { vi.restoreAllMocks() })
type Input = Parameters<typeof readExecutionPriorBootNativeExit>[0]
const oldBoot = '11111111-1111-4111-8111-111111111111', boot = '22222222-2222-4222-8222-222222222222'
const instance = 'a'.repeat(64), core = 'b'.repeat(64), domain = '33333333-3333-4333-8333-333333333333'
const startup = '44444444-4444-4444-8444-444444444444', helperOperation = '55555555-5555-4555-8555-555555555555'
const coreUnit = 'crabot-core-' + startup.replace(/-/g, '') + '.service'
const helpersParent = '/crabot.slice/crabot-execution.slice/crabot-execution-helpers.slice'
const helperUnit = 'crabot-resource-' + helperOperation.replace(/-/g, '') + '.service'

function fixture(running = false) {
  vi.clearAllMocks()
  vi.spyOn(process, 'platform', 'get').mockReturnValue('linux')
  vi.spyOn(process, 'getuid').mockReturnValue(0);vi.spyOn(process, 'geteuid').mockReturnValue(0)
  const role = (name: string, parent = '/crabot.slice') => ({ parent: name, cgroup_path: parent + '/' + name,
    memory_bytes: 1048576, pids: 32, nano_cpus: 500000000 })
  const control = { baseline_id: '66666666-6666-4666-8666-666666666666', instance_id: instance, uid: 62179,
    parent: role('original-control.slice'), identity: { boot_id: oldBoot, cgroup_inode: '500', invocation_id: 'e'.repeat(32) } }
  const work = { baseline_id: '77777777-7777-4777-8777-777777777777', instance_id: instance,
    parent: role('original-work.slice'), identity: { ...control.identity, cgroup_inode: '501' }, lease: null }
  const limit = role('original-work-' + domain.replace(/-/g, '') + '.slice', work.parent.cgroup_path)
  const limits = { domain: limit, work: role(limit.parent.slice(0, -6) + '-work.slice', limit.cgroup_path),
    auxiliary: role(limit.parent.slice(0, -6) + '-auxiliary.slice', limit.cgroup_path) }
  const launch = { startup_id: startup, unit: coreUnit, parent: control.parent, parent_identity: control.identity,
    limits: { memory_bytes: control.parent.memory_bytes, pids: control.parent.pids, nano_cpus: control.parent.nano_cpus } }
  const birth = { instance_id: instance, uid: 62179, startup_id: startup, unit: coreUnit, cgroup_path: control.parent.cgroup_path + '/' + coreUnit,
    identity: { ...control.identity, cgroup_inode: '502' }, limits: launch.limits,
    controller: { pid: 1729, parent: 1, owner: '62179', executable: '/opt/crabot/node', started: oldBoot + '\n700' } }
  const source: Input['source'] = { source_boot_id: oldBoot, control, work_slots: [work],
    core: { version: 1, baseline_id: control.baseline_id, instance_id: instance, uid: 62179,
      phase: running ? 'running' : 'idle', launch: running ? launch : null, birth: running ? birth : null },
    domains: [{ domain_id: domain, owner: { instance_id: instance, runtime_id: 'original' }, execution_id: 'git',
      commitment_id: 'original-C', sandbox_id: '88888888-8888-4888-8888-888888888888', state: 'ready', stop_requested: false }],
    control_dispatch: { version: 1, phase: 'dispatching', helper_invocation_id: null, helper_exit: null, observed_result: null,
      request: { version: 1, operation_id: helperOperation, kind: 'reclaim_control', slot: control,
        helper: { ...role(helperUnit, helpersParent), unit: helperUnit, timeout_ms: 1000 } } }, work_dispatches: [] }
  const input: Input = { source, binding: { boot_id: boot, core_id: core, profile_sha256: 'f'.repeat(64) },
    helpers_parent: helpersParent, domains: [{ domain_id: domain, limits }], native: { inspectProcess: vi.fn(() => null) }, assertCurrent: vi.fn() }
  const absent = new Set(['/sys/fs/cgroup' + control.parent.cgroup_path, '/sys/fs/cgroup' + work.parent.cgroup_path,
    '/sys/fs/cgroup' + helpersParent + '/' + helperUnit, '/run/crabot-execution-domains/' + domain])
  const unitNames = [control.parent.parent, work.parent.parent, limit.parent, limits.work.parent, limits.auxiliary.parent, helperUnit,
    ...(running ? [coreUnit] : [])]
  for (const name of unitNames) absent.add('/run/systemd/transient/' + name)
  const errors = new Map<string, string>(), unsafe = new Map<string, { uid?: number; mode?: number; directory?: boolean }>()
  vi.spyOn(fs, 'lstatSync').mockImplementation(file => {
    const name = String(file), error = errors.get(name) ?? (absent.has(name) ? 'ENOENT' : undefined)
    if (error) throw Object.assign(new Error('private-filesystem-detail'), { code: error })
    const change = unsafe.get(name)
    return { uid: change?.uid ?? 0, mode: change?.mode ?? 0o755, isDirectory: () => change?.directory ?? true } as fs.Stats
  })
  vi.spyOn(fs, 'readlinkSync').mockReturnValue('mnt:[1]')
  const files = new Map([['/proc/sys/kernel/random/boot_id', boot + '\n'],
    ['/proc/1/mountinfo', '1 0 0:1 / / rw - rootfs rootfs rw\n2 1 0:2 / /run rw - tmpfs tmpfs rw\n']])
  const fds = new Map<number, { bytes: Buffer; offset: number }>();let next = 10
  vi.spyOn(fs, 'openSync').mockImplementation(file => {
    const bytes = files.get(String(file))
    if (bytes === undefined) throw new Error('Missing bounded fixture input')
    const fd = next++;fds.set(fd, { bytes: Buffer.from(bytes), offset: 0 });return fd
  })
  vi.spyOn(fs, 'fstatSync').mockReturnValue({ uid: 0, mode: 0o644, isFile: () => true } as fs.Stats)
  vi.spyOn(fs, 'readSync').mockImplementation(((fd: number, buffer: Buffer, offset: number, length: number) => {
    const file = fds.get(fd)!, count = Math.min(length, file.bytes.length - file.offset)
    file.bytes.copy(buffer, offset, file.offset, file.offset + count);file.offset += count;return count
  }) as typeof fs.readSync)
  vi.spyOn(fs, 'closeSync').mockImplementation(fd => { fds.delete(fd) })
  const facts = new Map(unitNames.map(Id => [Id, { Id, LoadState: 'not-found', ActiveState: 'inactive', FragmentPath: '',
    ControlGroup: '', InvocationID: '', Job: '' }]))
  const calls: { file: string; args: string[]; options: any }[] = []
  let beforeReply = () => {}, commandError: any = null, outputOverride: string | undefined
  vi.mocked(execFile).mockImplementation(((file: string, args: string[], options: any, callback: any) => {
    calls.push({ file, args, options });beforeReply()
    const requested = args.filter(value => value.endsWith('.slice') || value.endsWith('.service'))
    const output = requested.map(name => Object.entries(facts.get(name) ?? {}).map(([key, value]) => key + '=' + value).join('\n')).join('\n\n')
    callback(commandError, outputOverride ?? output, 'private-command-error');return {} as any
  }) as any)
  return { input, source, files, fds, absent, errors, unsafe, facts, unitNames, calls, control, work, limits, birth,
    beforeReply: (action: () => void) => { beforeReply = action },
    commandError: (error: any) => { commandError = error }, output: (text: string) => { outputOverride = text } }
}

describe('prior-boot native exit observation', () => {
  it.each([false, true])('checks actual absence and preserves original Core running=%s without a mutation', async running => {
    const f = fixture(running), original = structuredClone(f.source)
    const write = vi.spyOn(fs, 'writeFileSync'), remove = vi.spyOn(fs, 'unlinkSync')
    const proof = await readExecutionPriorBootNativeExit(f.input) as any
    expect(proof.original_core).toEqual(original.core)
    expect(proof.source_boot_id).toBe(oldBoot);expect(proof.boot_id).toBe(boot)
    expect(proof.absent_runtime).toEqual(['/run/crabot-execution-domains/' + domain])
    expect(proof.absent_cgroups).toContain('/sys/fs/cgroup' + f.control.parent.cgroup_path)
    expect(f.source).toEqual(original);expect(write).not.toHaveBeenCalled();expect(remove).not.toHaveBeenCalled()
    expect(f.calls).toHaveLength(1);expect(f.calls[0].file).toBe('/usr/bin/systemctl');expect(f.calls[0].args[0]).toBe('show')
    expect(f.calls[0].options).toMatchObject({ cwd: '/', timeout: 5000, maxBuffer: 262144 })
    expect(f.calls[0].options.env).not.toHaveProperty('HOME');expect(f.fds.size).toBe(0)
  })

  it('accepts the installed read-only host network namespace reference', async () => {
    const f = fixture()
    f.files.set('/proc/1/mountinfo', f.files.get('/proc/1/mountinfo')
      + '351 32 0:4 net:[4026531840] /var/lib/crabot-execution/host-netns ro,nosuid,nodev,noexec shared:312 - nsfs nsfs rw\n')
    await expect(readExecutionPriorBootNativeExit(f.input)).resolves.toBeDefined()
  })

  it('preserves actual loaded metadata for inactive synthesized slices with no remaining resources', async () => {
    const f = fixture(true)
    for (const name of f.unitNames.filter(name => name.endsWith('.slice'))) f.facts.get(name)!.LoadState = 'loaded'
    const proof = await readExecutionPriorBootNativeExit(f.input)
    expect(proof.units.filter(row => row.Id.endsWith('.slice')).every(row => row.LoadState === 'loaded')).toBe(true)
    expect(proof.units.find(row => row.Id === coreUnit)?.LoadState).toBe('not-found')
  })

  it.each(['wrong_filesystem', 'malformed_namespace', 'zero_inode', 'runtime_mount', 'runtime_source'] as const)(
    'keeps namespace mount evidence closed: %s', async issue => {
      const f = fixture(), runtime = '/run/crabot-execution-domains/' + domain
      const root = issue === 'malformed_namespace' ? 'net:[4026531840]extra' : issue === 'zero_inode' ? 'net:[0]' : 'net:[4026531840]'
      const point = issue === 'runtime_mount' ? runtime + '/netns' : '/var/lib/crabot-execution/host-netns'
      const filesystem = issue === 'wrong_filesystem' ? 'tmpfs' : 'nsfs', source = issue === 'runtime_source' ? runtime + '/netns' : 'nsfs'
      f.files.set('/proc/1/mountinfo', f.files.get('/proc/1/mountinfo') + `351 32 0:4 ${root} ${point} ro - ${filesystem} ${source} rw\n`)
      await expect(readExecutionPriorBootNativeExit(f.input)).rejects.toThrow('OUTCOME_UNKNOWN')
    })

  it.each(['same_boot', 'changed_boot', 'namespace', 'not_root', 'missing_domain', 'foreign_role', 'foreign_helper'] as const)(
    'refuses untrusted observation inputs: %s', async issue => {
      const f = fixture()
      if (issue === 'same_boot') f.input.binding.boot_id = oldBoot
      if (issue === 'changed_boot') f.files.set('/proc/sys/kernel/random/boot_id', '99999999-9999-4999-8999-999999999999')
      if (issue === 'namespace') vi.mocked(fs.readlinkSync).mockReturnValueOnce('mnt:[other]')
      if (issue === 'not_root') vi.mocked(process.geteuid).mockReturnValue(62179)
      if (issue === 'missing_domain') f.input.domains = []
      if (issue === 'foreign_role') f.input.domains[0].limits.work.cgroup_path = '/another.slice/work.slice'
      if (issue === 'foreign_helper') f.source.control_dispatch!.request.helper.cgroup_path = '/another.slice/' + helperUnit
      await expect(readExecutionPriorBootNativeExit(f.input)).rejects.toThrow('OUTCOME_UNKNOWN')
      expect(f.calls).toEqual([])
    })

  it('refuses the exact retained original controller and permits an unrelated reuse of its PID', async () => {
    const live = fixture(true);vi.mocked(live.input.native.inspectProcess).mockReturnValue(live.birth.controller)
    await expect(readExecutionPriorBootNativeExit(live.input)).rejects.toThrow('OUTCOME_UNKNOWN')
    const reused = fixture(true);vi.mocked(reused.input.native.inspectProcess).mockReturnValue({ ...reused.birth.controller, started: boot + '\n800' })
    await expect(readExecutionPriorBootNativeExit(reused.input)).resolves.toBeDefined()
  })

  it('does not mistake extra inspector metadata for a different original process', async () => {
    const f = fixture(true)
    vi.mocked(f.input.native.inspectProcess).mockReturnValue({ ...f.birth.controller, extra: 'metadata' } as typeof f.birth.controller)
    await expect(readExecutionPriorBootNativeExit(f.input)).rejects.toThrow('OUTCOME_UNKNOWN')
  })

  it.each(['control_group', 'work_group', 'helper_group', 'runtime', 'unit_file', 'permission', 'symlink_parent', 'writable_parent'] as const)(
    'refuses residual or unreadable original resources: %s', async issue => {
      const f = fixture()
      if (issue === 'control_group') f.absent.delete('/sys/fs/cgroup' + f.control.parent.cgroup_path)
      if (issue === 'work_group') f.absent.delete('/sys/fs/cgroup' + f.work.parent.cgroup_path)
      if (issue === 'helper_group') f.absent.delete('/sys/fs/cgroup' + helpersParent + '/' + helperUnit)
      if (issue === 'runtime') f.absent.delete('/run/crabot-execution-domains/' + domain)
      if (issue === 'unit_file') f.absent.delete('/run/systemd/transient/' + helperUnit)
      if (issue === 'permission') f.errors.set('/run/crabot-execution-domains/' + domain, 'EACCES')
      if (issue === 'symlink_parent') f.unsafe.set('/sys/fs/cgroup/crabot.slice', { directory: false })
      if (issue === 'writable_parent') f.unsafe.set('/run/systemd', { mode: 0o777 })
      await expect(readExecutionPriorBootNativeExit(f.input)).rejects.toThrow('OUTCOME_UNKNOWN')
    })

  it.each(['runtime_mount', 'nested_mount', 'source_reference', 'malformed', 'oversized'] as const)(
    'does not accept a missing path when mount evidence conflicts: %s', async issue => {
      const f = fixture(), target = '/run/crabot-execution-domains/' + domain
      let extra = ''
      if (issue === 'runtime_mount') extra = '3 2 0:3 / ' + target + ' rw - tmpfs tmpfs rw\n'
      if (issue === 'nested_mount') extra = '3 2 0:3 / ' + target + '/task-workspace rw - ext4 /dev/vda1 rw\n'
      if (issue === 'source_reference') extra = '3 2 0:3 ' + target + '/runtime /another rw - tmpfs tmpfs rw\n'
      if (issue === 'malformed') extra = '3 malformed\n'
      if (issue === 'oversized') extra = 'a'.repeat(1048577)
      f.files.set('/proc/1/mountinfo', f.files.get('/proc/1/mountinfo') + extra)
      await expect(readExecutionPriorBootNativeExit(f.input)).rejects.toThrow('OUTCOME_UNKNOWN')
      expect(f.fds.size).toBe(0)
    })

  it.each(['loaded', 'active', 'group', 'invocation', 'job', 'fragment', 'missing_field', 'duplicate_field', 'extra_unit', 'timeout'] as const)(
    'refuses unverified system manager evidence: %s', async issue => {
      const f = fixture(), fact = f.facts.get(helperUnit)!
      if (issue === 'loaded') fact.LoadState = 'loaded'
      if (issue === 'active') fact.ActiveState = 'active'
      if (issue === 'group') fact.ControlGroup = helpersParent + '/' + helperUnit
      if (issue === 'invocation') fact.InvocationID = 'e'.repeat(32)
      if (issue === 'job') fact.Job = '1'
      if (issue === 'fragment') fact.FragmentPath = '/run/systemd/transient/' + helperUnit
      if (issue === 'missing_field') delete (fact as Partial<typeof fact>).Job
      if (issue === 'duplicate_field') f.output('Id=' + helperUnit + '\nId=' + helperUnit)
      if (issue === 'extra_unit') f.output('Id=unrelated.service\nLoadState=not-found')
      if (issue === 'timeout') f.commandError({ killed: true, code: 1 })
      await expect(readExecutionPriorBootNativeExit(f.input)).rejects.toThrow('OUTCOME_UNKNOWN')
    })

  it('requires complete not-found metadata even when systemctl exits with status 1', async () => {
    const f = fixture();f.commandError({ code: 1 })
    await expect(readExecutionPriorBootNativeExit(f.input)).resolves.toBeDefined()
  })

  it('permits an unrelated healthy sibling mount changing during the query', async () => {
    const f = fixture()
    f.beforeReply(() => f.files.set('/proc/1/mountinfo', f.files.get('/proc/1/mountinfo')
      + '3 2 0:3 / /run/crabot-execution-domains/99999999-9999-4999-8999-999999999999/runtime rw - tmpfs tmpfs rw\n'))
    await expect(readExecutionPriorBootNativeExit(f.input)).resolves.toBeDefined()
  })

  it('does not carry an exit observation across an actual boot change', async () => {
    const f = fixture()
    f.beforeReply(() => f.files.set('/proc/sys/kernel/random/boot_id', '99999999-9999-4999-8999-999999999999'))
    await expect(readExecutionPriorBootNativeExit(f.input)).rejects.toThrow('OUTCOME_UNKNOWN')
  })

  it('rechecks original paths and authority after the bounded manager query', async () => {
    const changed = fixture();changed.beforeReply(() => changed.absent.delete('/run/crabot-execution-domains/' + domain))
    await expect(readExecutionPriorBootNativeExit(changed.input)).rejects.toThrow('OUTCOME_UNKNOWN')
    const revoked = fixture();let current = true
    revoked.input.assertCurrent = () => { if (!current) throw new Error('authority-expired') }
    revoked.beforeReply(() => { current = false })
    await expect(readExecutionPriorBootNativeExit(revoked.input)).rejects.toThrow('authority-expired')
  })
})
