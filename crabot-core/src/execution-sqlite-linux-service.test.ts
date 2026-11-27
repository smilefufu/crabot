import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createLinuxExecutionServices } from './execution-linux-service.js'
import { ExecutionPlatformState } from './execution-platform-state.js'
import type { ExecutionPlatformStoreLimits } from './execution-platform-state-types.js'
import type { ExecutionStartupControl } from './execution-startup-control.js'
import type { ExecutionControlDispatch } from './execution-control-dispatch.js'

const captured = vi.hoisted(() => ({ startup: null as ExecutionStartupControl | null, dispatch: null as ExecutionControlDispatch | null,
  store: null as ExecutionPlatformState | null, prepare: vi.fn(), clientClose: vi.fn(), constructBackend: vi.fn() }))
vi.mock('./execution-linux-network.js', () => ({ LinuxExecutionManagementNetwork: class {
  verifyControl = () => true;verifyBackend = () => true;verifyUplink = () => true
} }))
vi.mock('./execution-linux-resource-supervisor.js', () => ({ LinuxExecutionResourceSupervisor: class {
  constructor(_state: unknown, _slots: unknown, _policy: unknown, _controls: unknown, store: ExecutionPlatformState) { captured.store = store }
  prepareControl = captured.prepare
} }))
vi.mock('./execution-opensandbox-client.js', () => ({ ExecutionOpenSandboxClient: class { close = captured.clientClose } }))
vi.mock('./execution-linux-resources.js', () => ({ LinuxExecutionResources: class {} }))
vi.mock('./execution-opensandbox-backend.js', () => ({ ExecutionOpenSandboxBackend: class {
  constructor() { captured.constructBackend() }
  close = captured.clientClose
} }))
vi.mock('./execution-control-server.js', () => ({ ExecutionControlServer: class {
  constructor(_generation: unknown, _auth: unknown, _peer: unknown, dispatch: ExecutionControlDispatch) { captured.dispatch = dispatch }
} }))
vi.mock('./execution-startup-server.js', () => ({ ExecutionStartupServer: class {
  constructor(_generation: unknown, startup: ExecutionStartupControl) { captured.startup = startup }
} }))
const directories: string[] = []
const profile: ExecutionPlatformStoreLimits = { database_bytes: 262144, journal_bytes: 524288, record_bytes: 16384,
  records: 50, transaction_bytes: 65536, transaction_records: 20, cache_bytes: 8192, busy_ms: 20 }
afterEach(() => {
  captured.store?.close();captured.store = null;captured.startup = null;captured.dispatch = null
  vi.restoreAllMocks();vi.clearAllMocks();captured.constructBackend.mockReset();captured.clientClose.mockReset()
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true })
})
function fixture() {
  const state = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'crabot-sqlite-service-')))
  directories.push(state);fs.chmodSync(state, 0o700)
  const boot_id = 'b0000000-0000-4000-8000-000000000001', budget = { memory_bytes: 134217728, pids: 32 }
  const accounts = [62001, 62002].map((uid, i) => ({ uid, gid: uid, user: 'fixture-' + i, home: '/home/fixture-' + i,
    data_dir: '/home/fixture-' + i + '/.crabot/data-' + (i + 1) * 100, port_offset: (i + 1) * 100, enabled: true, autostart: false }))
  const controls = accounts.map((account, i) => ({ account, baseline_id: 'a0000000-0000-4000-8000-00000000000' + (i + 1),
    instance_id: createHash('sha256').update(String(account.uid) + '\0' + account.data_dir).digest('hex'), wait_ms: 1,
    launch: { parent: { parent: 'crabot-' + i + '.slice', cgroup_path: '/crabot.slice/crabot-' + i + '.slice', ...budget, nano_cpus: 500000000 },
      parent_identity: { boot_id, cgroup_inode: String(i + 101), invocation_id: String(i + 1).repeat(32) }, limits: { ...budget, nano_cpus: 500000000 } } }))
  const baselines = controls.map(c => ({ baseline_id: c.baseline_id, instance_id: c.instance_id, resources: budget }))
  const instance_limits = new Map(controls.map(c => [c.instance_id, { memory_bytes: 536870912, pids: 128 }]))
  const records = controls.map(c => ({ version: 1 as const, baseline_id: c.baseline_id, instance_id: c.instance_id, uid: c.account.uid, phase: 'idle' as const, launch: null, birth: null }))
  ExecutionPlatformState.initialize(state, profile, [
    ...[...instance_limits].map(([instance_id, limit]) => ({ kind: 'instance' as const, key: instance_id, before: null, after: { instance_id, limit } })),
    ...baselines.map(after => ({ kind: 'baseline' as const, key: after.baseline_id, before: null, after })),
    ...records.map(after => ({ kind: 'core' as const, key: after.baseline_id, before: null, after })),
  ], () => {})
  const lstat = fs.lstatSync, fstat = fs.fstatSync
  vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');vi.spyOn(process, 'getuid').mockReturnValue(0)
  vi.spyOn(fs, 'lstatSync').mockImplementation(((...args: Parameters<typeof fs.lstatSync>) => Object.assign(lstat(...args)!, { uid: 0 })) as typeof fs.lstatSync)
  vi.spyOn(fs, 'fstatSync').mockImplementation(((...args: Parameters<typeof fs.fstatSync>) => Object.assign(fstat(...args), { uid: 0 })) as typeof fs.fstatSync)
  const peer = { pid: 900, parent: 1, owner: '0', started: 'root-cli', executable: '/usr/bin/root-cli' }, root = { ...peer, pid: process.pid, started: 'control' }
  const configuration = { state, plans: state, boot_id, controls, baselines, capacity: { memory_bytes: 1073741824, pids: 256 }, instance_limits,
    state_limits: profile, work_slots: [], programs: { node: '/fixed/node', controller: '/fixed/controller', core: '/fixed/core' },
    admission: { total: 2, per_instance: 1, wait_ms: 10 }, helper: {}, platform: { port: 8888 }, resources: {}, wire: { control: {}, startup: {} } } as unknown as Parameters<typeof createLinuxExecutionServices>[0]
  const checkPolicy = vi.fn(async () => ({ state: 'ready' as const, reason_codes: [] })), assertOwner = vi.fn()
  const dependencies = { native: { inspectProcess: vi.fn((pid: number) => pid === process.pid ? root : peer), inspectProcessArguments: vi.fn(() => []), inspectPeer: vi.fn(() => peer) },
    registry: { read: () => accounts, verifyAccount: (value: unknown) => value }, qualifyControl: async () => true, qualifyInstallation: async () => false,
    network: { anchor: { ...root, pid: 1400 }, backend: () => ({ engine: { ...root, pid: 1401 }, server: { ...root, pid: 1402 }, uplink: { ...root, pid: 1403, owner: '63001' }, uid: 63001, gid: 63002 }) },
    checkPolicy, assertAvailable: () => {} } as unknown as Parameters<typeof createLinuxExecutionServices>[1]
  const open = () => createLinuxExecutionServices(configuration, dependencies, 'c0000000-0000-4000-8000-000000000001', assertOwner)
  const get = (uid: number) => captured.startup!.call({ uid: 0, instance_id: null, peer, isCurrent: () => true }, { version: 1, generation: 'c0000000-0000-4000-8000-000000000001', id: 1, method: 'get_core', uid })
  const status = () => captured.dispatch!.call({ uid: 62002, peer, owner: { instance_id: controls[1].instance_id, runtime_id: 'current-b' }, connection_id: 'fixture', isCurrent: () => true },
    { version: 1, generation: 'c0000000-0000-4000-8000-000000000001', id: 1, method: 'get_status' })
  return { state, configuration, controls, records, checkPolicy, assertOwner, open, get, status }
}

describe.skipIf(process.platform === 'win32')('SQLite product graph storage ownership; OS and backend mocked', () => {
  it('uses SQLite alone and releases its connection on normal graph close', async () => {
    const f = fixture(), before = fs.readFileSync(path.join(f.state, 'execution-state.sqlite')), graph = await f.open(), store = captured.store!
    expect(store).toBeInstanceOf(ExecutionPlatformState)
    await expect(f.get(62002)).resolves.toMatchObject({ phase: 'idle', uid: 62002 })
    await expect(f.status()).resolves.toMatchObject({ state: 'ready' })
    expect(fs.readFileSync(path.join(f.state, 'execution-state.sqlite'))).toEqual(before)
    await graph.close();expect(store.persistenceBlocked).toBe(true)
    expect(fs.readdirSync(f.state)).toEqual(['execution-state.sqlite'])
  })

  it('isolates a malformed A Core row and can revalidate an exact repair by the same trusted writer without replacing B', async () => {
    const f = fixture(), initial = new ExecutionPlatformState(f.state, profile, () => {})
    const broken = { ...f.records[0], uid: 62003 }
    initial.commit([{ kind: 'core', key: broken.baseline_id, before: f.records[0], after: broken }]);initial.close()
    const graph = await f.open(), store = captured.store!, b = store.read('core', f.records[1].baseline_id)
    expect(graph.unavailable_instances).toEqual([{ uid: 62001, reason_code: 'CONTROL_UNVERIFIED' }])
    await expect(f.get(62001)).rejects.toMatchObject({ code: 'NOT_READY' });await expect(f.get(62002)).resolves.toMatchObject({ phase: 'idle' })
    store.commit([{ kind: 'core', key: broken.baseline_id, before: broken, after: f.records[0] }])
    await expect(f.get(62001)).resolves.toMatchObject({ phase: 'idle' })
    expect(graph.unavailable_instances).toEqual([]);expect(store.read('core', f.records[1].baseline_id)).toEqual(b)
    await graph.close()
  })

  it.each(['before_policy', 'after_policy'] as const)('blocks shared storage failure %s without stopping B or invoking a helper', async when => {
    const f = fixture(), graph = await f.open()
    if (when === 'before_policy') fs.chmodSync(path.join(f.state, 'execution-state.sqlite'), 0o644)
    else f.checkPolicy.mockImplementation(async () => { fs.chmodSync(path.join(f.state, 'execution-state.sqlite'), 0o644);return { state: 'ready', reason_codes: [] } })
    await expect(f.status()).resolves.toMatchObject({ state: 'not_ready', reason_codes: ['STORAGE_UNAVAILABLE'] })
    if (when === 'before_policy') expect(f.checkPolicy).not.toHaveBeenCalled()
    expect(captured.prepare).not.toHaveBeenCalled();await graph.close()
  })

  it('refuses a missing database even when an old JSON ledger exists', async () => {
    const f = fixture();fs.unlinkSync(path.join(f.state, 'execution-state.sqlite'))
    fs.writeFileSync(path.join(f.state, 'resource-commitments.json'), '{"version":2,"baselines":[],"commitments":[]}', { mode: 0o600 })
    await expect(f.open()).rejects.toThrow('Execution state unavailable')
    expect(fs.existsSync(path.join(f.state, 'execution-state.sqlite'))).toBe(false)
    expect(captured.store).toBeNull();expect(captured.startup).toBeNull()
  })

  it.each(['construction', 'close'] as const)('closes SQLite even when backend %s fails', async phase => {
    const f = fixture()
    if (phase === 'construction') {
      captured.constructBackend.mockImplementationOnce(() => { throw new Error('backend creation failed') })
      captured.clientClose.mockImplementationOnce(() => { throw new Error('client close failed') })
      await expect(f.open()).rejects.toThrow('client close failed')
    } else {
      const graph = await f.open();captured.clientClose.mockImplementationOnce(() => { throw new Error('client close failed') })
      await expect(graph.close()).rejects.toThrow('client close failed')
    }
    expect(captured.store!.persistenceBlocked).toBe(true)
  })
})
