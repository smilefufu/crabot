import fs from 'node:fs'
import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { LinuxExecutionManagedCoreLauncher } from './execution-managed-core-launcher.js'
import type { LinuxExecutionManagedCoreRecord } from './execution-managed-core-types.js'
import type { LinuxExecutionObjectCapacity } from './execution-linux-object-capacity.js'
import { ExecutionResourceLedger } from './execution-resource-ledger.js'
import type { ExecutionControlPoolLease, ExecutionResourcePoolBaseline } from './execution-resource-types.js'

vi.mock('node:child_process', () => ({ execFile: vi.fn() }))
// Native birth validation has separate physical-filesystem/race tests. Here it
// supplies one already-verified child while we test dispatch and persistence.
vi.mock('./execution-managed-core-authority.js', () => ({ LinuxExecutionManagedCoreAuthority: class {
  verify(peer: { pid: number }) { return peer.pid === 124 }
  verifyController(peer: { pid: number }) { return peer.pid === 123 }
} }))
afterEach(() => { vi.restoreAllMocks() })

function fixture() {
  vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');vi.spyOn(process, 'getuid').mockReturnValue(0)
  const account = { uid: 62001, gid: 62001, user: 'agent-a', home: '/home/agent-a', data_dir: '/home/agent-a/.crabot/data-100', port_offset: 100, enabled: true, autostart: false }
  const instance = createHash('sha256').update('62001\0' + account.data_dir).digest('hex'), baseline = 'a0000000-0000-4000-8000-000000000001'
  const configuration = { baseline_id: baseline, instance_id: instance, account, node: '/opt/crabot/node', controller_entry: '/opt/crabot/controller.mjs', core_entry: '/opt/crabot/main.js',
    wait_ms: 1, launch: { parent: { parent: 'crabot-a.slice', cgroup_path: '/crabot.slice/crabot-a.slice', memory_bytes: 134217728, nano_cpus: 500000000, pids: 32 },
      parent_identity: { boot_id: 'b0000000-0000-4000-8000-000000000001', cgroup_inode: '101', invocation_id: 'b'.repeat(32) },
      limits: { memory_bytes: 134217728, nano_cpus: 500000000, pids: 32 } } }
  let saved: LinuxExecutionManagedCoreRecord = { version: 1, baseline_id: baseline, instance_id: instance, uid: account.uid, phase: 'idle', launch: null, birth: null }
  const writes: LinuxExecutionManagedCoreRecord[] = [], calls: { file: string; args: string[]; options: any }[] = []
  let writeFailure = '', commandFailure = '', stopped = false, stopStuck = false, failOwner = false, parentInode = 101n, delegated = false, delayedJob = false, job = ''
  const native = { inspectProcess: vi.fn((pid: number) => stopped ? null : pid === 123
    ? { pid: 123, parent: 1, owner: '62001', started: 'controller', executable: configuration.node }
    : { pid: 124, parent: 123, owner: '62001', started: 'core', executable: configuration.node }),
    inspectProcessArguments: vi.fn((pid: number) => [configuration.node, pid === 123 ? configuration.controller_entry : configuration.core_entry]) }
  const journal = { get initial() { return structuredClone(saved) }, write: vi.fn((value: LinuxExecutionManagedCoreRecord) => {
    if (value.phase === writeFailure || writeFailure === 'controller' && value.phase === 'starting' && value.birth) throw new Error('private write failed')
    saved = structuredClone(value);writes.push(structuredClone(value))
  }) }
  const deps = { native, ledger: { getBaseline: vi.fn(() => ({ baseline_id: baseline, instance_id: instance, resources: { memory_bytes: 134217728, pids: 32 } })) },
    assertOwner: vi.fn(() => { if (failOwner) throw new Error('original owner revoked') }), qualifyInstallation: vi.fn(async () => true), verifyAccount: vi.fn(() => true),
    prepareParent: vi.fn(async () => true), diagnose: vi.fn() }
  const parentFacts = { Id: configuration.launch.parent.parent, LoadState: 'loaded', Transient: 'yes', FragmentPath: '/run/systemd/transient/' + configuration.launch.parent.parent,
    ControlGroup: configuration.launch.parent.cgroup_path, InvocationID: configuration.launch.parent_identity.invocation_id, Job: '', Description: 'parent' }
  function facts(unit: string) {
    if (unit === parentFacts.Id) return parentFacts
    return { Id: unit, LoadState: stopped ? 'not-found' : 'loaded', Transient: stopped ? 'no' : 'yes', FragmentPath: stopped ? '' : '/run/systemd/transient/' + unit,
      ControlGroup: stopped ? '' : configuration.launch.parent.cgroup_path + '/' + unit, InvocationID: stopped ? '' : 'c'.repeat(32), MainPID: stopped ? '0' : '123', Job: job,
      Description: stopped ? unit : 'crabot-managed-core-' + saved.launch!.startup_id }
  }
  vi.mocked(execFile).mockImplementation(((file: string, args: string[], options: any, callback: any) => {
    calls.push({ file, args, options })
    if (args.includes('StartTransientUnit')) { expect(saved.phase).toBe('starting'); stopped = false }
    if (args[0] === 'stop') {
      expect(saved.phase).toBe('stopping');if (!stopStuck) stopped = true
      if (delayedJob) { job = '99';setTimeout(() => { job = '' }, 20) }
    }
    if (args.includes(commandFailure)) callback(new Error('outcome lost'), '')
    else callback(null, file === '/usr/bin/systemctl' && args[0] === 'show' ? Object.entries(facts(args[1])).map(([k, v]) => k + '=' + v).join('\n') : 'o "/org/freedesktop/systemd1/job/1"')
    return {} as any
  }) as any)
  const parent = '/sys/fs/cgroup' + configuration.launch.parent.cgroup_path
  const files = new Map([[parent + '/memory.max', '134217728'], [parent + '/memory.swap.max', '0'], [parent + '/pids.max', '32'],
    [parent + '/cpu.max', '50000 100000'], [parent + '/cgroup.events', 'populated 0\nfrozen 0'], [parent + '/cgroup.stat', 'nr_descendants 0\nnr_dying_descendants 0'],
    ['/proc/sys/kernel/random/boot_id', configuration.launch.parent_identity.boot_id]])
  const fds = new Map<number, { bytes: Buffer; offset: number }>();let next = 10
  vi.spyOn(fs, 'realpathSync').mockImplementation(file => String(file))
  vi.spyOn(fs, 'lstatSync').mockImplementation(file => {
    const name = String(file)
    if (stopped && (name.startsWith(parent + '/crabot-core-') || name.startsWith('/run/systemd/transient/crabot-core-'))) throw Object.assign(new Error('gone'), { code: 'ENOENT' })
    return { uid: delegated && name.endsWith('/cgroup.procs') ? 62001 : 0, mode: 0o755,
      isDirectory: () => ![configuration.node, configuration.controller_entry, configuration.core_entry, '/usr/bin/env'].includes(name), isFile: () => true } as fs.Stats
  })
  vi.spyOn(fs, 'statSync').mockImplementation(file => ({ ino: String(file) === parent ? parentInode : 202n }) as unknown as fs.Stats)
  vi.spyOn(fs, 'openSync').mockImplementation(file => {
    const name = String(file), value = files.get(name) ?? (name.endsWith('/cgroup.procs') ? '123\n124'
      : name === '/proc/123/cgroup' ? '0::' + configuration.launch.parent.cgroup_path + '/' + saved.launch!.unit : undefined)
    if (value === undefined) throw new Error('missing fixture fact: ' + name)
    const fd = next++;fds.set(fd, { bytes: Buffer.from(value), offset: 0 });return fd
  })
  vi.spyOn(fs, 'fstatSync').mockImplementation(() => ({ uid: 0, mode: 0o644, isFile: () => true }) as fs.Stats)
  vi.spyOn(fs, 'readSync').mockImplementation(((fd: number, bytes: Buffer, offset: number, length: number) => {
    const value = fds.get(fd)!, count = Math.min(length, value.bytes.length - value.offset)
    value.bytes.copy(bytes, offset, value.offset, value.offset + count);value.offset += count;return count
  }) as typeof fs.readSync)
  vi.spyOn(fs, 'closeSync').mockImplementation(fd => { fds.delete(fd) })
  const make = (objects?:LinuxExecutionObjectCapacity) => new LinuxExecutionManagedCoreLauncher(configuration, journal, {...deps,objects})
  return { make, configuration, journal, deps, calls, writes, parentFacts, files, fds, saved: () => saved,
    failWrite: (phase: string) => { writeFailure = phase }, failCommand: (value: string) => { commandFailure = value },
    revoke: () => { failOwner = true }, replaceParent: () => { parentInode = 999n }, delegate: () => { delegated = true },
    stuck: () => { stopStuck = true }, ended: () => { stopped = true }, delayedJob: () => { delayedJob = true } }
}

// Real resource accounting; replaced ownership below is a trusted-observer fault seam, not native exit evidence.
function poolFixture(commit = true) {
  const f = fixture(), baseline: ExecutionResourcePoolBaseline = { baseline_id: f.configuration.baseline_id,
    pool_id: 'd0000000-0000-4000-8000-000000000001', slot_id: 1, kind: 'control', resources: { memory_bytes: 33554432, pids: 4 },
    commitment_resources: { memory_bytes: 100663296, pids: 28 } }
  const limits = new Map([[f.configuration.instance_id, { memory_bytes: 536870912, pids: 128 }],
    ['f'.repeat(64), { memory_bytes: 536870912, pids: 128 }]])
  const writes: unknown[] = []; let persistenceFailure = false
  const restore = (snapshot?: ReturnType<ExecutionResourceLedger['snapshot']>) => new ExecutionResourceLedger(
    { memory_bytes: 536870912, pids: 128 }, limits, snapshot, [], undefined, [baseline], change => {
      if (persistenceFailure) throw new Error('pool store failed')
      writes.push(structuredClone(change)); return true
    })
  const ledger = restore(), reserved = ledger.reserveControlSlot(baseline.baseline_id, { instance_id: f.configuration.instance_id,
    startup_id: 'e0000000-0000-4000-8000-000000000001', uid: f.configuration.account.uid, gid: f.configuration.account.gid,
    boot_id: f.configuration.launch.parent_identity.boot_id, binding_sha256: 'a'.repeat(64) })
  if (reserved.status !== 'reserved') throw new Error('Expected fixed control budget')
  const lease = reserved.lease
  if (commit) ledger.commitControlSlot(lease)
  Object.assign(f.configuration, { pool_lease: lease }); Object.assign(f.deps, { ledger })
  const parent = '/sys/fs/cgroup' + f.configuration.launch.parent.cgroup_path
  f.files.set(parent + '/memory.max', String(baseline.resources.memory_bytes)); f.files.set(parent + '/pids.max', String(baseline.resources.pids))
  f.deps.prepareParent.mockImplementation(async () => {
    expect(f.files.get(parent + '/memory.max')).toBe(String(baseline.resources.memory_bytes))
    expect(f.files.get(parent + '/pids.max')).toBe(String(baseline.resources.pids))
    f.files.set(parent + '/memory.max', String(f.configuration.launch.limits.memory_bytes)); f.files.set(parent + '/pids.max', String(f.configuration.launch.limits.pids))
    return true
  })
  const replace = () => {
    ledger.releaseControlSlot(lease, 'stopped')
    const next = ledger.reserveControlSlot(baseline.baseline_id, { instance_id: 'f'.repeat(64), uid: 62002, gid: 62002,
      startup_id: 'e0000000-0000-4000-8000-000000000002', boot_id: lease.boot_id, binding_sha256: 'b'.repeat(64) })
    if (next.status !== 'reserved') throw new Error('Expected replacement budget')
    ledger.commitControlSlot(next.lease)
    return next.lease
  }
  return { ...f, ledger, lease, baseline, restore, resourceWrites: writes, replace, parent,
    failResourceWrites: () => { persistenceFailure = true } }
}

describe('Core owned by an original platform control lease', () => {
  it('passes the current start request into parent preparation and retains C if it is revoked before dispatch', async () => {
    const f = poolFixture(), launcher = f.make();let current = true
    f.deps.prepareParent.mockImplementation(async (...args: unknown[]) => {
      expect(args[2]).toBeTypeOf('function');current = false;(args[2] as () => void)();return true
    })
    await expect(launcher.start(() => { if (!current) throw new Error('original start revoked') })).rejects.toThrow('original start revoked')
    expect(f.saved().phase).toBe('idle');expect(f.ledger.snapshot().leases[0].state).toBe('unknown')
    expect(f.calls.some(call => call.args.includes('StartTransientUnit'))).toBe(false)
  })

  it('checks B before activation, B+C afterward, and uses the lease startup rather than an independent UUID', async () => {
    const f = poolFixture(), launcher = f.make(), birth = await launcher.start()
    expect(f.ledger.getBaseline(f.configuration.baseline_id)).toBeNull()
    expect(birth.startup_id).toBe(f.lease.startup_id)
    expect(f.saved().launch!.startup_id).toBe(f.lease.startup_id)
    expect(f.calls.filter(c => c.args.includes('StartTransientUnit'))).toHaveLength(1)
    expect(f.calls.find(c => c.args.includes('StartTransientUnit'))!.args).toContain('crabot-core-' + f.lease.startup_id.replace(/-/g, '') + '.service')
    expect(f.deps.prepareParent).toHaveBeenCalledOnce()
    expect(f.ledger.used()).toEqual({ memory_bytes: 134217728, pids: 32 })
    expect(launcher.lookup(birth.instance_id)).toEqual(birth)
  })

  it('persists unknown control C before stopping, retains the entire charge, and refuses another start on the old lease', async () => {
    const f = poolFixture(), launcher = f.make(), birth = await launcher.start(), write = f.journal.write.getMockImplementation()!
    f.journal.write.mockImplementation(value => {
      if (value.phase === 'stopping' || value.phase === 'idle') expect(f.ledger.snapshot().leases[0]).toMatchObject({ state: 'unknown' })
      return write(value)
    })
    await launcher.stop(birth.startup_id)
    expect(launcher.snapshot().phase).toBe('idle')
    expect(f.ledger.snapshot().leases).toEqual([{ ...f.lease, state: 'unknown' }])
    expect(f.ledger.used()).toEqual({ memory_bytes: 134217728, pids: 32 })
    await expect(launcher.start()).rejects.toThrow('NOT_READY')
    expect(f.calls.filter(c => c.args.includes('StartTransientUnit'))).toHaveLength(1)
    expect(f.calls.filter(c => c.args[0] === 'stop')).toHaveLength(1)
  })

  it('does not start from a restored unknown idle lease or consume it as a fresh attempt', async () => {
    const f = poolFixture(), restored = f.restore(f.ledger.snapshot())
    Object.assign(f.deps, { ledger: restored })
    const launcher = f.make(), before = restored.snapshot()
    await expect(launcher.start()).rejects.toThrow('NOT_READY')
    expect(restored.snapshot()).toEqual(before); expect(f.calls).toEqual([]); expect(f.writes).toEqual([])
  })

  it('restores only an original native birth under its held unknown peak and can stop it without releasing C', async () => {
    const f = poolFixture(), first = f.make(), birth = await first.start(), restored = f.restore(f.ledger.snapshot())
    Object.assign(f.deps, { ledger: restored })
    const next = f.make()
    expect(next.lookup(birth.instance_id)).toEqual(birth)
    await next.stop(birth.startup_id)
    expect(next.snapshot().phase).toBe('idle')
    expect(restored.used()).toEqual({ memory_bytes: 134217728, pids: 32 })
    expect(restored.snapshot().leases[0]).toMatchObject({ state: 'unknown' })
    await expect(next.start()).rejects.toThrow('NOT_READY')
  })

  it('leaves a failed pre-dispatch start unknown without any retry or credit return', async () => {
    const f = poolFixture(), launcher = f.make()
    f.deps.prepareParent.mockRejectedValueOnce(new Error('original activate outcome unknown'))
    await expect(launcher.start()).rejects.toThrow('original activate outcome unknown')
    expect(launcher.snapshot().phase).toBe('idle')
    expect(f.ledger.snapshot().leases[0]).toMatchObject({ state: 'unknown' })
    expect(f.ledger.used()).toEqual({ memory_bytes: 134217728, pids: 32 })
    await expect(launcher.start()).rejects.toThrow('NOT_READY')
    expect(f.deps.prepareParent).toHaveBeenCalledOnce(); expect(f.calls.some(c => c.args.includes('StartTransientUnit'))).toBe(false)
  })

  it('does not touch a replacement lease after asynchronous preparation changes the original owner', async () => {
    const f = poolFixture(), launcher = f.make()
    let replacement: ExecutionControlPoolLease
    f.deps.qualifyInstallation.mockImplementationOnce(async () => { await Promise.resolve(); replacement = f.replace(); return true })
    await expect(launcher.start()).rejects.toThrow('NOT_READY')
    expect(f.ledger.snapshot().leases).toEqual([{ ...replacement!, state: 'committed' }])
    expect(f.writes).toEqual([]); expect(f.calls).toEqual([]); expect(f.ledger.persistenceBlocked).toBe(false)
  })

  it('refuses a late original birth write after dispatch when the trusted fixture replaces the lease', async () => {
    const f = poolFixture(), launcher = f.make(), dispatch = vi.mocked(execFile).getMockImplementation()!
    let replacement: ExecutionControlPoolLease
    vi.mocked(execFile).mockImplementation(((file: string, args: string[], options: any, callback: any) => {
      if (args.includes('StartTransientUnit')) replacement = f.replace()
      return dispatch(file, args, options, callback)
    }) as typeof execFile)
    await expect(launcher.start()).rejects.toThrow('NOT_READY')
    expect(f.writes.map(row => row.phase)).toEqual(['starting'])
    expect(f.ledger.snapshot().leases).toEqual([{ ...replacement!, state: 'committed' }])
    expect(f.ledger.persistenceBlocked).toBe(false)
    expect(launcher.lookup(f.configuration.instance_id)).toBeUndefined()
  })

  it('keeps the original birth and C when the unknown-control write fails before stopping', async () => {
    const f = poolFixture(), launcher = f.make(), birth = await launcher.start(), before = launcher.snapshot(), writes = f.writes.length
    f.failResourceWrites()
    await expect(launcher.stop(birth.startup_id)).rejects.toThrow('pool store failed')
    expect(launcher.snapshot()).toEqual(before); expect(f.writes).toHaveLength(writes)
    expect(f.ledger.persistenceBlocked).toBe(true); expect(f.ledger.used()).toEqual({ memory_bytes: 134217728, pids: 32 })
    expect(f.calls.some(c => c.args[0] === 'stop')).toBe(false)
    expect(launcher.lookup(birth.instance_id)).toBeUndefined()
    expect(f.deps.diagnose).toHaveBeenLastCalledWith(expect.objectContaining({ stage: 'persist_stopping', reason: 'PERSISTENCE_FAILED' }))
  })

  it('does not write idle over another lease after an asynchronous original stop', async () => {
    const f = poolFixture(), launcher = f.make(), birth = await launcher.start(), dispatch = vi.mocked(execFile).getMockImplementation()!
    let replacement: ExecutionControlPoolLease
    vi.mocked(execFile).mockImplementation(((file: string, args: string[], options: any, callback: any) => {
      if (args[0] === 'stop') replacement = f.replace()
      return dispatch(file, args, options, callback)
    }) as typeof execFile)
    await expect(launcher.stop(birth.startup_id)).rejects.toThrow('NOT_READY')
    expect(f.writes.at(-1)!.phase).toBe('stopping'); expect(f.writes.some(row => row.phase === 'idle')).toBe(false)
    expect(f.ledger.snapshot().leases).toEqual([{ ...replacement!, state: 'committed' }])
    expect(f.ledger.persistenceBlocked).toBe(false)
  })

  it('cannot adopt an old Core birth using a new lease with the same account and native parent', async () => {
    const f = poolFixture(), first = f.make(); await first.start()
    f.ledger.releaseControlSlot(f.lease, 'stopped')
    const next = f.ledger.reserveControlSlot(f.baseline.baseline_id, { instance_id: f.lease.instance_id, uid: f.lease.uid, gid: f.lease.gid,
      boot_id: f.lease.boot_id, binding_sha256: f.lease.binding_sha256, startup_id: 'f0000000-0000-4000-8000-000000000003' })
    if (next.status !== 'reserved') throw new Error('Expected replacement startup')
    f.ledger.commitControlSlot(next.lease); Object.assign(f.configuration, { pool_lease: next.lease })
    const calls = f.calls.length, writes = f.writes.length
    expect(() => f.make()).toThrow('NOT_READY')
    expect(f.calls).toHaveLength(calls); expect(f.writes).toHaveLength(writes)
  })

  it.each(['active-before-prepare', 'missing-activation'] as const)('refuses %s before attempting Node and holds the unknown charge', async mode => {
    const f = poolFixture(), launcher = f.make()
    if (mode === 'active-before-prepare') {
      f.files.set(f.parent + '/memory.max', '134217728'); f.files.set(f.parent + '/pids.max', '32')
    } else f.deps.prepareParent.mockResolvedValueOnce(true)
    await expect(launcher.start()).rejects.toThrow('NOT_READY')
    expect(f.calls.some(c => c.args.includes('StartTransientUnit'))).toBe(false)
    expect(f.writes).toEqual([]); expect(f.ledger.snapshot().leases[0]).toMatchObject({ state: 'unknown' })
    expect(f.ledger.used()).toEqual({ memory_bytes: 134217728, pids: 32 })
  })

  it.each(['reserved', 'missing', 'uid', 'gid', 'binding', 'boot', 'startup', 'pool', 'budget', 'blocked', 'missing-api', 'personal'] as const)(
    'rejects an unqualified %s binding before any startup intent', async problem => {
      const f = poolFixture(problem !== 'reserved')
      const ref = (f.configuration as typeof f.configuration & { pool_lease: ExecutionControlPoolLease }).pool_lease
      if (problem === 'missing') f.ledger.releaseControlSlot(f.lease, 'stopped')
      if (problem === 'uid') ref.uid++
      if (problem === 'gid') ref.gid++
      if (problem === 'binding') ref.binding_sha256 = 'b'.repeat(64)
      if (problem === 'boot') ref.boot_id = f.lease.startup_id
      if (problem === 'startup') ref.startup_id = f.lease.lease_id
      if (problem === 'pool') ref.pool_id = f.lease.lease_id
      if (problem === 'budget') Object.assign(f.ledger, { getPoolBaseline: () => ({ ...f.baseline, commitment_resources: { ...f.baseline.commitment_resources, pids: 1 } }) })
      if (problem === 'blocked') Object.defineProperty(f.ledger, 'persistenceBlocked', { get: () => true })
      if (problem === 'missing-api') Object.assign(f.deps, { ledger: { getBaseline: () => null } })
      if (problem === 'personal') { Object.assign(f.configuration, { deployment_mode: 'user' }); f.configuration.account.port_offset = 0; Object.assign(f.configuration.account, { registration_binding: 'a'.repeat(64) }) }
      expect(() => f.make()).toThrow('NOT_READY')
      expect(f.calls).toEqual([]); expect(f.writes).toEqual([])
    })
})

function personalFixture() {
  const f = fixture()
  Object.assign(f.configuration, { deployment_mode: 'user' })
  Object.assign(f.configuration.account, { port_offset: 0, registration_binding: 'a'.repeat(64) })
  const policy = { registration_binding: 'a'.repeat(64), policy: 'disabled', settings_revision: 1 }
  const captureUserPolicy = vi.fn(() => policy)
  Object.assign(f.deps, { captureUserPolicy })
  return { ...f, policy, captureUserPolicy }
}

describe('fixed root managed Core launch slot', () => {
  it('records the original personal choice before dispatch and keeps it through recovery and stop', async () => {
    const f = personalFixture(), original = { ...f.policy }
    const launcher = f.make(), birth = await launcher.start()
    expect(f.captureUserPolicy).toHaveBeenCalledWith(f.configuration.account.uid)
    expect(f.writes[0]).toMatchObject({ phase: 'starting', launch: { user_sandbox: original } })
    Object.assign(f.policy, { policy: 'enabled', settings_revision: 2 })
    expect(launcher.snapshot().launch?.user_sandbox).toEqual(original)
    const recovered = f.make()
    expect(recovered.snapshot().launch?.user_sandbox).toEqual(original)
    expect(f.captureUserPolicy).toHaveBeenCalledOnce()
    const args = f.calls.find(call => call.args.includes('StartTransientUnit'))!.args
    expect(args.join('|')).not.toContain(original.registration_binding)
    expect(args).toContain('CRABOT_PORT_OFFSET=0')
    expect(args.join('|')).toContain('MemorySwapMax|t|0')
    expect(args.join('|')).toContain('NoNewPrivileges|b|true')
    expect(launcher.lookup(birth.instance_id)).toEqual(birth)
    await recovered.stop(birth.startup_id)
    expect(f.writes.find(r => r.phase === 'stopping')?.launch?.user_sandbox).toEqual(original)
    expect(recovered.snapshot()).toMatchObject({ phase: 'idle', launch: null })
    const next = await recovered.start()
    expect(next.startup_id).not.toBe(birth.startup_id)
    expect(recovered.snapshot().launch?.user_sandbox).toEqual({ ...original, policy: 'enabled', settings_revision: 2 })
    expect(f.captureUserPolicy).toHaveBeenCalledTimes(2)
    await recovered.stop(next.startup_id)
  })
  it.each(['missing', 'failed', 'changed', 'uppercase', 'zero', 'unsafe', 'extra', 'policy'])(
    'refuses a %s personal startup policy before writing or launching', async problem => {
      const f = personalFixture()
      if (problem === 'missing') Object.assign(f.deps, { captureUserPolicy: undefined })
      if (problem === 'failed') f.captureUserPolicy.mockImplementation(() => { throw new Error('private path') })
      if (problem === 'changed') f.policy.registration_binding = 'b'.repeat(64)
      if (problem === 'uppercase') f.policy.registration_binding = 'A'.repeat(64)
      if (problem === 'zero') f.policy.settings_revision = 0
      if (problem === 'unsafe') f.policy.settings_revision = Number.MAX_SAFE_INTEGER + 1
      if (problem === 'extra') Object.assign(f.policy, { bypass: true })
      if (problem === 'policy') f.policy.policy = 'maybe'
      await expect(f.make().start()).rejects.toThrow('NOT_READY')
      expect(f.writes).toEqual([])
      expect(f.calls.some(c => c.args.includes('StartTransientUnit'))).toBe(false)
    })
  it('does not reinterpret an old running personal Core using a newer preference', async () => {
    const f = personalFixture()
    const birth = await f.make().start()
    delete f.saved().launch!.user_sandbox
    const recovered = f.make()
    expect(recovered.snapshot().launch).not.toHaveProperty('user_sandbox')
    await recovered.stop(birth.startup_id)
    expect(f.captureUserPolicy).toHaveBeenCalledOnce()
  })
  it('rejects personal settings in system storage and any launch configuration', async () => {
    const f = fixture(), injected = { registration_binding: 'a'.repeat(64), policy: 'disabled', settings_revision: 1 }
    await f.make().start()
    Object.assign(f.saved().launch!, { user_sandbox: injected })
    expect(() => f.make()).toThrow('NOT_READY')
    delete f.saved().launch!.user_sandbox
    Object.assign(f.configuration.launch, { user_sandbox: injected })
    expect(() => f.make()).toThrow('NOT_READY')
  })
  it.each([undefined, 'system'])('keeps offset zero invalid for the %s employee launcher', mode => {
    const f = fixture(); Object.assign(f.configuration, { deployment_mode: mode })
    f.configuration.account.port_offset = 0
    expect(() => f.make()).toThrow('NOT_READY')
    expect(f.calls).toHaveLength(0); expect(f.writes).toHaveLength(0)
  })
  it.each([100, -100, 1, 9900, NaN])('refuses personal offset %s without creating a startup intent', offset => {
    const f = fixture(); Object.assign(f.configuration, { deployment_mode: 'user' })
    Object.assign(f.configuration.account, { registration_binding: 'a'.repeat(64) })
    f.configuration.account.port_offset = offset
    expect(() => f.make()).toThrow('NOT_READY')
    expect(f.calls).toHaveLength(0); expect(f.writes).toHaveLength(0)
  })
  it.each(['desktop', null, true, {}, ''])('does not infer a deployment mode from an unknown value %j', mode => {
    const f = fixture(); Object.assign(f.configuration, { deployment_mode: mode })
    expect(() => f.make()).toThrow('NOT_READY')
  })
  it('withdraws cached birth when the original account or registration is no longer current', async () => {
    const f = fixture(), launcher = f.make(), birth = await launcher.start()
    expect(launcher.lookup(birth.instance_id)).toEqual(birth)
    f.deps.verifyAccount.mockReturnValue(false)
    expect(launcher.lookup(birth.instance_id)).toBeUndefined()
    expect(launcher.snapshot().phase).toBe('running')
    expect(f.calls.filter(call => call.args[0] === 'stop')).toHaveLength(0)
  })
  it.each([undefined, '', 'a'.repeat(63), 'A'.repeat(64), null])('requires the personal original registration binding %j', binding => {
    const f = fixture(); Object.assign(f.configuration, { deployment_mode: 'user' })
    Object.assign(f.configuration.account, { port_offset: 0, registration_binding: binding })
    expect(() => f.make()).toThrow('NOT_READY'); expect(f.writes).toHaveLength(0); expect(f.calls).toHaveLength(0)
  })
  it('does not allow a personal registration marker to change an employee launch binding', () => {
    const f = fixture(); Object.assign(f.configuration.account, { registration_binding: 'a'.repeat(64) })
    expect(() => f.make()).toThrow('NOT_READY')
  })
  it('diagnoses dispatch uncertainty without exposing raw errors or replaying start', async () => {
    const f = fixture();f.failCommand('StartTransientUnit')
    await expect(f.make().start()).rejects.toThrow('OUTCOME_UNKNOWN')
    expect(f.deps.diagnose).toHaveBeenCalledTimes(1)
    expect(f.deps.diagnose).toHaveBeenCalledWith({ operation: 'start_core', uid: 62001,
      startup_id: f.saved().launch!.startup_id, phase: 'starting', stage: 'dispatch_start', reason: 'OUTCOME_UNKNOWN' })
    expect(JSON.stringify(f.deps.diagnose.mock.calls)).not.toContain('outcome lost')
    expect(f.calls.filter(call => call.args.includes('StartTransientUnit'))).toHaveLength(1)
  })
  it('distinguishes Core wait expiry from a controller persistence failure', async () => {
    const f = fixture(), inspect = f.deps.native.inspectProcess.getMockImplementation()!
    f.deps.native.inspectProcess.mockImplementation(pid => pid === 124 ? null as never : inspect(pid))
    await expect(f.make().start()).rejects.toThrow('OUTCOME_UNKNOWN')
    expect(f.deps.diagnose).toHaveBeenLastCalledWith(expect.objectContaining({ stage: 'observe_core', reason: 'DEADLINE_EXCEEDED', phase: 'starting' }))
    expect(f.saved().birth?.controller.pid).toBe(123)
    const other = fixture();other.failWrite('controller')
    await expect(other.make().start()).rejects.toThrow('OUTCOME_UNKNOWN')
    expect(other.deps.diagnose).toHaveBeenLastCalledWith(expect.objectContaining({ stage: 'persist_controller', reason: 'PERSISTENCE_FAILED' }))
    expect(other.saved().birth).toBeNull()
  })
  it('diagnoses original stop uncertainty and still never replays the original stop', async () => {
    const f = fixture(), launcher = f.make(), birth = await launcher.start();f.stuck()
    await expect(launcher.stop(birth.startup_id)).rejects.toThrow('OUTCOME_UNKNOWN')
    expect(f.deps.diagnose).toHaveBeenLastCalledWith(expect.objectContaining({ stage: 'observe_stopped', reason: 'DEADLINE_EXCEEDED', phase: 'stopping' }))
    f.ended();await launcher.stop(birth.startup_id)
    expect(f.calls.filter(call => call.args[0] === 'stop')).toHaveLength(1)
  })
  it('keeps original rejection when diagnostic output fails', async () => {
    const f = fixture();f.deps.qualifyInstallation.mockResolvedValue(false)
    f.deps.diagnose.mockImplementation(() => { throw new Error('logger-private-error') })
    await expect(f.make().start()).rejects.toThrow('NOT_READY')
    expect(f.deps.diagnose).toHaveBeenCalledWith(expect.objectContaining({ stage: 'verify_installation', reason: 'NOT_READY', startup_id: null }))
    expect(f.saved().phase).toBe('idle');expect(f.calls).toHaveLength(0)
  })
  it('does not replace an original error whose diagnostic property cannot be read', async () => {
    const f = fixture(), original = Object.defineProperty(new Error('original failure'), 'code', { get() { throw new Error('unreadable error metadata') } })
    f.deps.qualifyInstallation.mockRejectedValue(original)
    await expect(f.make().start()).rejects.toBe(original)
    expect(f.saved().phase).toBe('idle');expect(f.calls).toHaveLength(0)
  })
  it('allows dying Core objects only with fresh capacity and still persists a new original startup',async()=>{
    const f=fixture(),parent='/sys/fs/cgroup'+f.configuration.launch.parent.cgroup_path
    f.files.set(parent+'/cgroup.stat','nr_descendants 0\nnr_dying_descendants 2')
    const objects={verify:vi.fn(async()=>{})},launcher=f.make(objects as unknown as LinuxExecutionObjectCapacity)
    await launcher.start()
    expect(objects.verify).toHaveBeenCalledWith('control',{parent:f.configuration.launch.parent,identity:f.configuration.launch.parent_identity})
    expect(launcher.snapshot()).toMatchObject({phase:'running',birth:{controller:{pid:123}}})
  })
  it('does not write starting or dispatch a controller when object capacity is full',async()=>{
    const f=fixture(),objects={verify:vi.fn(async()=>{throw new Error('CAPACITY_WAIT')})}
    await expect(f.make(objects as unknown as LinuxExecutionObjectCapacity).start()).rejects.toThrow('CAPACITY_WAIT')
    expect(f.saved().phase).toBe('idle');expect(f.writes).toHaveLength(0)
    expect(f.calls.some(call=>call.args.includes('StartTransientUnit'))).toBe(false)
  })
  it('does not create a Core intent after its request closes during parent preparation', async () => {
    const f = fixture(), launcher = f.make();let current = true
    f.deps.prepareParent.mockImplementation(async () => { current = false;return true })
    await expect(launcher.start(() => { if (!current) throw new Error('STALE_INSTANCE') })).rejects.toThrow('STALE_INSTANCE')
    expect(f.saved().phase).toBe('idle');expect(f.writes).toHaveLength(0)
    expect(f.calls.filter(call => call.args.includes('StartTransientUnit'))).toHaveLength(0)
  })
  it('can prove its in-flight original controller before Core exists, without publishing business birth', async () => {
    const f = fixture();f.configuration.wait_ms = 1000
    const inspect = f.deps.native.inspectProcess.getMockImplementation()!
    let childVisible = false
    f.deps.native.inspectProcess.mockImplementation(pid => pid === 124 && !childVisible ? null as never : inspect(pid))
    const launcher = f.make(), starting = launcher.start(), controller = inspect(123)!
    await vi.waitFor(() => expect(launcher.checkController(controller)).toMatchObject({ verified: true, instance_id: f.configuration.instance_id }))
    expect(launcher.snapshot().phase).toBe('starting');expect(launcher.lookup(f.configuration.instance_id)).toBeUndefined()
    expect(f.saved().birth?.controller).toEqual(controller)
    expect(() => launcher.checkController({ ...controller, pid: 999 })).toThrow('NOT_READY')
    childVisible = true;const birth = await starting
    expect(launcher.checkController(controller).startup_id).toBe(birth.startup_id)
    await launcher.stop(birth.startup_id)
    expect(() => launcher.checkController(controller)).toThrow('NOT_READY')
  })
  it('does not treat a reloaded unknown starting intent as a current controller preparation grant', async () => {
    const f = fixture();f.failCommand('StartTransientUnit')
    await expect(f.make().start()).rejects.toThrow('OUTCOME_UNKNOWN')
    const recovered = f.make()
    expect(() => recovered.checkController(f.deps.native.inspectProcess(123)!)).toThrow('NOT_READY')
  })
  it('preserves a verified controller before Core readiness fails and can stop that original after reload', async () => {
    const f = fixture(), inspect = f.deps.native.inspectProcess.getMockImplementation()!
    f.deps.native.inspectProcess.mockImplementation(pid => pid === 124 ? null as never : inspect(pid))
    const launcher = f.make()
    await expect(launcher.start()).rejects.toThrow('OUTCOME_UNKNOWN')
    expect(f.saved()).toMatchObject({ phase: 'starting', birth: { controller: { pid: 123, started: 'controller' } } })
    const recovered = f.make(), id = f.saved().launch!.startup_id
    expect(recovered.lookup(f.configuration.instance_id)).toBeUndefined()
    expect(() => recovered.checkController(inspect(123)!)).toThrow('NOT_READY')
    await recovered.stop(id)
    expect(f.saved()).toMatchObject({ phase: 'idle', launch: null, birth: null })
    expect(f.calls.filter(call => call.args.includes('StartTransientUnit'))).toHaveLength(1)
    expect(f.calls.filter(call => call.args[0] === 'stop')).toHaveLength(1)
    expect(f.deps.ledger.getBaseline()).toMatchObject({ resources: { memory_bytes: 134217728, pids: 32 } })
  })
  it('cannot grant controller preparation before its original identity write completes', async () => {
    const f = fixture(), write = f.journal.write.getMockImplementation()!, launcher = f.make()
    let observed = false
    f.journal.write.mockImplementation(value => {
      if (value.phase === 'starting' && value.birth) {
        observed = true
        expect(() => launcher.checkController(value.birth!.controller)).toThrow('NOT_READY')
      }
      write(value)
    })
    await launcher.start()
    expect(observed).toBe(true)
  })
  it('keeps an unverified starting identity when the controller write fails and grants neither preparation nor business', async () => {
    const f = fixture(), launcher = f.make();f.failWrite('controller')
    await expect(launcher.start()).rejects.toThrow('OUTCOME_UNKNOWN')
    expect(f.saved()).toMatchObject({ phase: 'starting', birth: null })
    expect(launcher.lookup(f.configuration.instance_id)).toBeUndefined()
    expect(() => launcher.checkController(f.deps.native.inspectProcess(123)!)).toThrow('NOT_READY')
    await expect(launcher.stop(f.saved().launch!.startup_id)).rejects.toThrow('NOT_READY')
    expect(f.calls.filter(call => call.args[0] === 'stop')).toHaveLength(0)
  })
  it('does not replace the first durable controller identity while waiting for Core', async () => {
    const f = fixture(), inspect = f.deps.native.inspectProcess.getMockImplementation()!;f.configuration.wait_ms = 200
    let reads = 0
    f.deps.native.inspectProcess.mockImplementation(pid => {
      if (pid === 124) return null as never
      const original = inspect(pid)!
      return pid === 123 && ++reads > 2 ? { ...original, started: 'replacement' } : original
    })
    await expect(f.make().start()).rejects.toThrow('OUTCOME_UNKNOWN')
    expect(f.saved().birth?.controller.started).toBe('controller')
    expect(f.writes.filter(value => value.phase === 'starting' && value.birth)).toHaveLength(1)
    expect(f.calls.filter(call => call.args.includes('StartTransientUnit'))).toHaveLength(1)
  })
  it('retains a saved starting identity without granting preparation when Root ownership changes during that write', async () => {
    const f = fixture(), write = f.journal.write.getMockImplementation()!, launcher = f.make()
    f.journal.write.mockImplementation(value => {
      write(value)
      if (value.phase === 'starting' && value.birth) f.revoke()
    })
    await expect(launcher.start()).rejects.toThrow()
    expect(f.saved()).toMatchObject({ phase: 'starting', birth: { controller: { started: 'controller' } } })
    expect(() => launcher.checkController(f.deps.native.inspectProcess(123)!)).toThrow()
    expect(launcher.lookup(f.configuration.instance_id)).toBeUndefined()
  })
  it('observes an uncertain stop of recovered starting without submitting that stop twice', async () => {
    const f = fixture(), inspect = f.deps.native.inspectProcess.getMockImplementation()!
    f.deps.native.inspectProcess.mockImplementation(pid => pid === 124 ? null as never : inspect(pid))
    await expect(f.make().start()).rejects.toThrow('OUTCOME_UNKNOWN')
    const id = f.saved().launch!.startup_id;f.failCommand('stop')
    await expect(f.make().stop(id)).rejects.toThrow('OUTCOME_UNKNOWN')
    expect(f.saved().phase).toBe('stopping')
    expect(f.deps.diagnose).toHaveBeenLastCalledWith(expect.objectContaining({ operation: 'stop_core', stage: 'dispatch_stop', reason: 'OUTCOME_UNKNOWN' }))
    await f.make().stop(id)
    expect(f.saved().phase).toBe('idle')
    expect(f.calls.filter(call => call.args[0] === 'stop')).toHaveLength(1)
  })
  it('does not stop or clear a recovered starting controller from another boot', async () => {
    const f = fixture(), inspect = f.deps.native.inspectProcess.getMockImplementation()!
    f.deps.native.inspectProcess.mockImplementation(pid => pid === 124 ? null as never : inspect(pid))
    await expect(f.make().start()).rejects.toThrow('OUTCOME_UNKNOWN')
    f.files.set('/proc/sys/kernel/random/boot_id', 'd0000000-0000-4000-8000-000000000001')
    await expect(f.make().stop(f.saved().launch!.startup_id)).rejects.toThrow('OUTCOME_UNKNOWN')
    expect(f.saved().phase).toBe('stopping')
    expect(f.deps.diagnose).toHaveBeenLastCalledWith(expect.objectContaining({ stage: 'observe_original', reason: 'IDENTITY_UNVERIFIED' }))
    expect(f.calls.filter(call => call.args[0] === 'stop')).toHaveLength(0)
  })
  it('persists first, submits pre-exec limits/UID and clean fixed program, then publishes original birth', async () => {
    const f = fixture(), launcher = f.make(), birth = await launcher.start()
    const start = f.calls.find(c => c.args.includes('StartTransientUnit'))!
    expect(f.writes.map(value => value.phase)).toEqual(['starting', 'starting', 'running'])
    expect(start.file).toBe('/usr/bin/busctl');expect(start.args).toContain('fail')
    expect(start.args.slice(0, 3)).toEqual(['--system', '--', 'call'])
    for (const values of [['MemoryMax', 't', '134217728'], ['MemorySwapMax', 't', '0'], ['TasksMax', 't', '32'], ['User', 's', '62001'],
      ['CPUQuotaPerSecUSec', 't', '500000'], ['Group', 's', '62001'], ['Restart', 's', 'no'], ['NoNewPrivileges', 'b', 'true']]) {
      expect(start.args.join('|')).toContain(values.join('|'))
    }
    expect(start.args).toContain('-i');expect(start.args).toContain('DATA_DIR=' + f.configuration.account.data_dir)
    expect(start.args.slice(-5)).toEqual([f.configuration.node, f.configuration.controller_entry, '1', 'no-env-expand', '0'])
    expect(start.options).toMatchObject({ cwd: '/', timeout: 5000, maxBuffer: 16384 })
    expect(launcher.lookup(birth.instance_id)).toEqual(birth);expect(f.fds.size).toBe(0)
    expect(f.deps.ledger.getBaseline).toHaveBeenCalled()
  })
  it('transports paths with spaces, dollar signs and percent as literal argv', async () => {
    const f = fixture()
    f.configuration.account.home += ' $HOME %u'
    f.configuration.account.data_dir += ' ${HOME} %u'
    f.configuration.instance_id = createHash('sha256').update('62001\0' + f.configuration.account.data_dir).digest('hex')
    f.saved().instance_id = f.configuration.instance_id
    f.deps.ledger.getBaseline.mockReturnValue({ baseline_id: f.configuration.baseline_id, instance_id: f.configuration.instance_id, resources: { memory_bytes: 134217728, pids: 32 } })
    await f.make().start()
    const args = f.calls.find(call => call.args.includes('StartTransientUnit'))!.args
    expect(args).toContain('HOME=' + f.configuration.account.home)
    expect(args).toContain('DATA_DIR=' + f.configuration.account.data_dir)
    expect(args).toContain('ExecStartEx');expect(args).toContain('no-env-expand')
  })
  it.each(['account', 'capacity', 'parent-inode', 'parent-invocation', 'delegated-parent', 'installation'])(
    'does not dispatch an unqualified launch: %s', async reason => {
      const f = fixture(), launcher = f.make()
      if (reason === 'account') f.deps.verifyAccount.mockReturnValue(false)
      if (reason === 'capacity') f.deps.ledger.getBaseline.mockReturnValue(null as never)
      if (reason === 'parent-inode') f.replaceParent()
      if (reason === 'parent-invocation') f.parentFacts.InvocationID = 'd'.repeat(32)
      if (reason === 'delegated-parent') f.delegate()
      if (reason === 'installation') f.deps.qualifyInstallation.mockResolvedValue(false)
      await expect(launcher.start()).rejects.toThrow()
      expect(f.calls.filter(c => c.args.includes('StartTransientUnit'))).toHaveLength(0)
      expect(launcher.snapshot().phase).toBe('idle')
    })
  it('revalidates owner after asynchronous installation qualification', async () => {
    const f = fixture(), launcher = f.make()
    f.deps.qualifyInstallation.mockImplementation(async () => { f.revoke();return true })
    await expect(launcher.start()).rejects.toThrow();expect(f.writes).toHaveLength(0);expect(f.calls).toHaveLength(0)
  })
  it('does not create a service if intent persistence fails', async () => {
    const f = fixture(), launcher = f.make();f.failWrite('starting')
    await expect(launcher.start()).rejects.toThrow('OUTCOME_UNKNOWN')
    expect(f.calls.filter(c => c.args.includes('StartTransientUnit'))).toHaveLength(0)
    await expect(launcher.start()).rejects.toThrow('NOT_READY')
  })
  it('retains starting after a lost dispatch reply, and never repeats it after reload', async () => {
    const f = fixture(), launcher = f.make();f.failCommand('StartTransientUnit')
    await expect(launcher.start()).rejects.toThrow('OUTCOME_UNKNOWN')
    expect(f.saved().phase).toBe('starting')
    await expect(f.make().start()).rejects.toThrow('NOT_READY')
    expect(f.calls.filter(c => c.args.includes('StartTransientUnit'))).toHaveLength(1)
    expect(launcher.lookup(f.configuration.instance_id)).toBeUndefined()
  })
  it('does not publish birth if the running record could not be persisted', async () => {
    const f = fixture(), launcher = f.make();f.failWrite('running')
    await expect(launcher.start()).rejects.toThrow('OUTCOME_UNKNOWN')
    expect(f.saved().phase).toBe('starting');expect(launcher.lookup(f.configuration.instance_id)).toBeUndefined()
    expect(f.calls.filter(c => c.args.includes('StartTransientUnit'))).toHaveLength(1)
  })
  it('rejects concurrent calls before they can create a second startup', async () => {
    const f = fixture(), launcher = f.make();let done!: (value: boolean) => void
    f.deps.qualifyInstallation.mockImplementation(() => new Promise(resolve => { done = resolve }))
    const first = launcher.start();await expect(launcher.start()).rejects.toThrow('NOT_READY');done(true);await first
    expect(f.calls.filter(c => c.args.includes('StartTransientUnit'))).toHaveLength(1)
  })
  it('withdraws the original birth before precise stop and reuses only the fixed record', async () => {
    const f = fixture(), launcher = f.make(), birth = await launcher.start()
    await expect(launcher.stop('f0000000-0000-4000-8000-000000000001')).rejects.toThrow('NOT_READY')
    await launcher.stop(birth.startup_id)
    expect(f.writes.map(value => value.phase)).toEqual(['starting', 'starting', 'running', 'stopping', 'idle'])
    expect(f.calls.filter(c => c.args[0] === 'stop').map(c => c.args)).toEqual([['stop', '--no-block', birth.unit]])
    expect(launcher.lookup(birth.instance_id)).toBeUndefined()
    expect(f.deps.ledger.getBaseline()).toMatchObject({ resources: { memory_bytes: 134217728, pids: 32 } })
  })
  it('retains an unfinished stop across reload; retry observes without repeating the stop', async () => {
    const f = fixture(), launcher = f.make(), birth = await launcher.start();f.stuck()
    await expect(launcher.stop(birth.startup_id)).rejects.toThrow('OUTCOME_UNKNOWN')
    expect(launcher.lookup(birth.instance_id)).toBeUndefined();expect(f.saved().phase).toBe('stopping')
    f.ended();await f.make().stop(birth.startup_id)
    expect(f.calls.filter(c => c.args[0] === 'stop')).toHaveLength(1)
    expect(f.saved().phase).toBe('idle')
  })
  it('accepts an already exited original controller without sending a stop to a replacement', async () => {
    const f = fixture(), launcher = f.make(), birth = await launcher.start();f.ended()
    await launcher.stop(birth.startup_id)
    expect(f.calls.filter(c => c.args[0] === 'stop')).toHaveLength(0)
    expect(f.saved().phase).toBe('idle')
  })
  it('rejects a replaced native controller before requesting a unit stop', async () => {
    const f = fixture(), launcher = f.make(), birth = await launcher.start()
    f.deps.native.inspectProcess.mockReturnValue({ ...birth.controller, started: 'replacement' })
    await expect(launcher.stop(birth.startup_id)).rejects.toThrow('OUTCOME_UNKNOWN')
    expect(f.calls.filter(c => c.args[0] === 'stop')).toHaveLength(0)
    expect(launcher.lookup(birth.instance_id)).toBeUndefined()
  })
  it('does not restore a live launch under a different fixed control profile', async () => {
    const f = fixture();await f.make().start();f.configuration.launch.limits.memory_bytes = 67108864
    expect(() => f.make()).toThrow('NOT_READY')
  })
  it('withdraws birth if its already charged control baseline no longer matches', async () => {
    const f = fixture(), launcher = f.make(), birth = await launcher.start()
    f.deps.ledger.getBaseline.mockReturnValue(null as never)
    expect(launcher.lookup(birth.instance_id)).toBeUndefined()
  })
  it('withdraws birth when the original control parent no longer enforces its aggregate budget', async () => {
    const f = fixture(), launcher = f.make(), birth = await launcher.start()
    f.files.set('/sys/fs/cgroup' + f.configuration.launch.parent.cgroup_path + '/memory.max', 'max')
    expect(launcher.lookup(birth.instance_id)).toBeUndefined()
  })
  it('rejects CPU values that cannot be represented exactly by the kernel period', () => {
    const f = fixture();f.configuration.launch.limits.nano_cpus = 10001000
    expect(() => f.make()).toThrow('NOT_READY')
    expect(f.calls).toHaveLength(0)
  })
  it('requires the fixed control parent itself to fit the charged baseline', () => {
    const f = fixture();f.configuration.launch.parent.memory_bytes *= 2
    expect(() => f.make()).toThrow('NOT_READY')
    expect(f.calls).toHaveLength(0)
  })
  it('does not create a new controller while original parent descendants are still alive or dying', async () => {
    const f = fixture(), launcher = f.make(), parent = '/sys/fs/cgroup' + f.configuration.launch.parent.cgroup_path
    f.files.set(parent + '/cgroup.stat', 'nr_descendants 0\nnr_dying_descendants 1')
    await expect(launcher.start()).rejects.toThrow('NOT_READY')
    expect(f.writes).toHaveLength(0);expect(f.calls.filter(c => c.args.includes('StartTransientUnit'))).toHaveLength(0)
  })
  it('waits for the original queued stop job instead of failing a normal shutdown or collecting early', async () => {
    const f = fixture();f.configuration.wait_ms = 500
    const launcher = f.make(), birth = await launcher.start();f.delayedJob()
    const stopping = launcher.stop(birth.startup_id)
    await new Promise(resolve => setTimeout(resolve, 5))
    expect(launcher.snapshot().phase).toBe('stopping')
    await stopping
    expect(f.saved().phase).toBe('idle')
    expect(f.calls.filter(c => c.args[0] === 'stop')).toHaveLength(1)
  })
  it('does not publish a startup intent or execute Node while control preparation is still in flight', async () => {
    const f = fixture(), parent = '/sys/fs/cgroup' + f.configuration.launch.parent.cgroup_path
    let finish!: (ready: boolean) => void
    f.files.set(parent + '/cgroup.stat', 'nr_descendants 0\nnr_dying_descendants 1')
    f.deps.prepareParent.mockImplementation(() => new Promise(resolve => { finish = resolve }))
    const launcher = f.make(), started = launcher.start()
    await vi.waitFor(() => expect(f.deps.prepareParent).toHaveBeenCalledTimes(1))
    expect(f.writes).toHaveLength(0);expect(f.calls.filter(call => call.args.includes('StartTransientUnit'))).toHaveLength(0)
    f.files.set(parent + '/cgroup.stat', 'nr_descendants 0\nnr_dying_descendants 0');finish(true)
    await started;expect(f.calls.filter(call => call.args.includes('StartTransientUnit'))).toHaveLength(1)
  })
  it('fails closed if the required preparation cannot be proved complete', async () => {
    const f = fixture();f.deps.prepareParent.mockResolvedValue(false)
    await expect(f.make().start()).rejects.toThrow('NOT_READY')
    expect(f.writes).toHaveLength(0);expect(f.calls.filter(call => call.args.includes('StartTransientUnit'))).toHaveLength(0)
  })
  it('revalidates owner and charged budget after asynchronous preparation', async () => {
    const f = fixture()
    f.deps.prepareParent.mockImplementation(async () => { f.deps.ledger.getBaseline.mockReturnValue(null as never);return true })
    await expect(f.make().start()).rejects.toThrow('NOT_READY')
    expect(f.writes).toHaveLength(0);expect(f.calls.filter(call => call.args.includes('StartTransientUnit'))).toHaveLength(0)
  })
})
