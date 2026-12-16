import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createLinuxExecutionServices, createMacUserGuestExecutionServices } from './execution-linux-service.js'
import { installedExecutionInstancePlan, installedExecutionInstanceParents, recoverInstalledExecutionCatalog } from './execution-installed-catalog.js'
import type { LinuxExecutionInstalledProfile } from './execution-installed-profile.js'
import { executionAccountBinding } from './execution-account-binding.js'
import { ExecutionPlatformState } from './execution-platform-state.js'
import type { ExecutionPlatformStoreLimits } from './execution-platform-state-types.js'
import type { ExecutionStartupControl } from './execution-startup-control.js'
import type { ExecutionControlDispatch } from './execution-control-dispatch.js'
import type { LinuxExecutionResources } from './execution-linux-resources.js'
import type { ExecutionOpenSandboxBackend } from './execution-opensandbox-backend.js'
import type { LinuxExecutionPreparedInstance, LinuxExecutionInstancePlan } from './execution-linux-instance-provisioner.js'

const captured = vi.hoisted(() => ({ startup: null as ExecutionStartupControl | null, dispatch: null as ExecutionControlDispatch | null,
  personalExit: vi.fn(), qualifyRetirement: vi.fn(),
  store: null as ExecutionPlatformState | null, inventory: null as ConstructorParameters<typeof LinuxExecutionResources>[1] | null,
  prepare: vi.fn(), stageControl: vi.fn(() => () => {}), clientClose: vi.fn(), constructBackend: vi.fn(), recovery: vi.fn(), recover: vi.fn() }))
const guest = vi.hoisted(() => ({
  ingress: vi.fn(), inspectParent: vi.fn(), observeWorkspace: vi.fn(), ordinary: vi.fn(), work: vi.fn(), attach: vi.fn(),
}))
vi.mock('./macos-user-guest-ingress.js', () => ({ startMacUserGuestIngress: guest.ingress }))
vi.mock('./macos-user-guest-ordinary.js', () => ({ launchMacGuestOrdinary: guest.ordinary }))
vi.mock('./macos-user-guest-work-authority.js', () => ({ inspectMacGuestControlParent: guest.inspectParent, listenMacUserGuestWork: guest.work }))
vi.mock('./execution-linux-workspace-anchor.js', () => ({ observeLinuxExecutionWorkspaceAnchor: guest.observeWorkspace }))
vi.mock('./execution-prior-boot-recovery.js', () => ({ ExecutionPriorBootInstanceRecovery: class {
  constructor(...args: unknown[]) { captured.recovery(...args) }
  recover = captured.recover
} }))
vi.mock('./execution-linux-network.js', () => ({ LinuxExecutionManagementNetwork: class {
  verifyControl = () => true;verifyBackend = () => true;verifyUplink = () => true
} }))
// This suite exercises SQL/catalog ownership; real kernel object checks have their own suite.
vi.mock('./execution-linux-object-capacity.js',()=>({LinuxExecutionObjectCapacity:class {
  inventory=()=>{};verify=async()=>{};verifyProtection=async()=>{}
  qualifyPersonalCoreExit = captured.personalExit
}}))
vi.mock('./execution-linux-resource-supervisor.js', () => ({ LinuxExecutionResourceSupervisor: class {
  constructor(_state: unknown, _slots: unknown, _policy: unknown, _controls: unknown, store: ExecutionPlatformState) { captured.store = store }
  prepareControl = captured.prepare
  stageControl = captured.stageControl
} }))
vi.mock('./execution-opensandbox-client.js', () => ({ ExecutionOpenSandboxClient: class { close = captured.clientClose } }))
vi.mock('./execution-linux-resources.js', () => ({ LinuxExecutionResources: class {
  constructor(_installation: unknown, inventory: ConstructorParameters<typeof LinuxExecutionResources>[1]) { captured.inventory = inventory }
} }))
vi.mock('./execution-opensandbox-backend.js', () => ({ ExecutionOpenSandboxBackend: class {
  constructor(...args: ConstructorParameters<typeof ExecutionOpenSandboxBackend>) { captured.constructBackend(...args) }
  retire = vi.fn()
  qualifyRetirement = captured.qualifyRetirement
  assertRetirementQuiescent = vi.fn()
  forgetRetired = vi.fn()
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
  captured.inventory = null
  vi.restoreAllMocks();vi.clearAllMocks();captured.constructBackend.mockReset();captured.clientClose.mockReset()
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true })
})
function fixture(personal = false, registered = [62001, 62002]) {
  const state = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'crabot-sqlite-service-')))
  directories.push(state);fs.chmodSync(state, 0o700)
  const boot_id = 'b0000000-0000-4000-8000-000000000001', budget = { memory_bytes: 134217728, pids: 32 }
  const accounts = registered.map((uid, i) => ({ uid, gid: uid, user: 'fixture-' + i, home: '/home/fixture-' + i,
    data_dir: '/home/fixture-' + i + '/.crabot/data' + (personal ? '' : '-' + (i + 1) * 100), port_offset: personal ? 0 : (i + 1) * 100,
    ...(personal ? { registration_binding: String(i + 1).repeat(64) } : {}), enabled: true, autostart: false }))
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
    ...controls.map(c => ({ kind: 'control_slot' as const, key: c.baseline_id, before: null, after: {
      baseline_id: c.baseline_id, instance_id: c.instance_id, uid: c.account.uid, parent: c.launch.parent, identity: c.launch.parent_identity,
    } })),
    ...records.map(after => ({ kind: 'core' as const, key: after.baseline_id, before: null, after })),
  ], () => {})
  const lstat = fs.lstatSync, fstat = fs.fstatSync
  vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');vi.spyOn(process, 'getuid').mockReturnValue(0)
  const rootOwned = (info: fs.Stats | fs.BigIntStats) => Object.assign(info, { uid: typeof info.uid === 'bigint' ? 0n : 0 })
  vi.spyOn(fs, 'lstatSync').mockImplementation(((...args: Parameters<typeof fs.lstatSync>) => {
    const info = lstat(...args)
    return info && rootOwned(info)
  }) as typeof fs.lstatSync)
  vi.spyOn(fs, 'fstatSync').mockImplementation(((...args: Parameters<typeof fs.fstatSync>) => rootOwned(fstat(...args))) as typeof fs.fstatSync)
  const peer = { pid: 900, parent: 1, owner: '0', started: 'root-cli', executable: '/usr/bin/root-cli' }, root = { ...peer, pid: process.pid, started: 'control' }
  const configuration = { state, plans: state, boot_id, controls, baselines, capacity: { memory_bytes: 1073741824, pids: 256 }, instance_limits,
    state_limits: profile, work_slots: [], programs: { node: '/fixed/node', controller: '/fixed/controller', core: '/fixed/core' },
    admission: { total: 2, per_instance: 1, wait_ms: 10 }, helper: { parent: { cgroup_path: '/crabot.slice/helpers.slice' } }, platform: { port: 8888 },
    resources: { inventory: { account: (id: string) => {
      const index = controls.findIndex(c => c.instance_id === id)
      return index < 0 ? undefined : { uid: accounts[index].uid, gid: accounts[index].gid, workspaces: new Map(), parent: {
        parent: 'crabot-work-' + index + '.slice', cgroup_path: '/crabot.slice/crabot-work-' + index + '.slice', ...budget, nano_cpus: 500000000,
      } }
    }, profile: () => undefined } }, wire: { control: {}, startup: {} } } as unknown as Parameters<typeof createLinuxExecutionServices>[0]
  const checkPolicy = vi.fn(async () => ({ state: 'ready' as const, reason_codes: [] })), assertOwner = vi.fn()
  const dependencies = { native: { inspectProcess: vi.fn((pid: number) => pid === process.pid ? root : peer), inspectProcessArguments: vi.fn(() => []), inspectPeer: vi.fn(() => peer) },
    installedCoreId: 'a'.repeat(64),
    registry: { read: () => accounts, verifyAccount: (value: unknown) => value }, qualifyControl: async () => true, qualifyInstallation: async () => false,
    network: { anchor: { ...root, pid: 1400 }, backend: () => ({ engine: { ...root, pid: 1401 }, server: { ...root, pid: 1402 }, uplink: { ...root, pid: 1403, owner: '63001' }, uid: 63001, gid: 63002 }) },
    checkPolicy, assertAvailable: () => {} } as unknown as Parameters<typeof createLinuxExecutionServices>[1]
  if (personal) {
    configuration.deployment_mode = 'user'
    configuration.work_slots_per_instance = 2
  }
  const open = () => createLinuxExecutionServices(configuration, dependencies, 'c0000000-0000-4000-8000-000000000001', assertOwner)
  const get = (uid: number) => captured.startup!.call({ uid: 0, instance_id: null, peer, isCurrent: () => true }, { version: 1, generation: 'c0000000-0000-4000-8000-000000000001', id: 1, method: 'get_core', uid })
  const status = () => captured.dispatch!.call({ uid: 62002, peer, owner: { instance_id: controls[1].instance_id, runtime_id: 'current-b' }, connection_id: 'fixture', isCurrent: () => true },
    { version: 1, generation: 'c0000000-0000-4000-8000-000000000001', id: 1, method: 'get_status' })
  const prepare = (uid: number) => captured.startup!.call({ uid: 0, instance_id: null, peer, isCurrent: () => true },
    { version: 1, generation: 'c0000000-0000-4000-8000-000000000001', id: 1, method: 'prepare_instance', uid })
  return { state, configuration, controls, records, checkPolicy, assertOwner, dependencies, accounts, peer, open, get, status, prepare }
}

function freshGuest() {
  const f = fixture(true, []), uid = 62003
  const account = { uid, gid: uid, user: 'guest', home: '/home/guest', data_dir: '/home/guest/.crabot/data',
    port_offset: 0, registration_binding: 'c'.repeat(64), enabled: true, autostart: false }
  f.accounts.push(account)
  f.configuration.programs.node = process.execPath
  const selected = { core_budget: { memory_bytes: 134217728, pids: 32, nano_cpus: 500000000 },
    work_baseline: { memory_bytes: 67108864, pids: 16 }, work_slots_per_instance: 2,
    work_parent: { memory_bytes: 536870912, pids: 128, nano_cpus: 500000000 }, core_wait_ms: 10 } as LinuxExecutionInstalledProfile
  const plan = installedExecutionInstancePlan(account, selected), parents = installedExecutionInstanceParents(plan, selected)
  const identity = (n: number) => ({ boot_id: f.configuration.boot_id, cgroup_inode: String(100 + n), invocation_id: String(n).repeat(32) })
  const prepared = { control: { baseline_id: plan.control_baseline_id, instance_id: plan.instance_id, uid, parent: parents.control, identity: identity(1) },
    work_slots: parents.slots.map((parent, i) => ({ baseline_id: plan.baselines[i + 1].baseline_id, instance_id: plan.instance_id,
      lease: null, parent, identity: identity(i + 2) })) }
  const nativePrepare = vi.fn(async () => structuredClone(prepared))
  f.dependencies.qualifyInstallation = async () => true
  f.dependencies.provisioning = { resolve: () => structuredClone(plan), prepare: nativePrepare, observe: async () => structuredClone(prepared) }
  let connect!: (boot: string) => void, disconnect!: () => void
  guest.ingress.mockImplementation(() => {
    let reject!: (error: Error) => void
    const connection = new Promise((resolve, fail) => {
      reject = fail
      connect = boot => resolve({ guestBoot: boot })
    })
    disconnect = () => reject(new Error('fixture host disconnected'))
    return { connection, close: async () => reject(new Error('fixture connection closed')) }
  })
  guest.observeWorkspace.mockReturnValue(true)
  guest.inspectParent.mockReturnValue(true)
  guest.ordinary.mockImplementation(async (_python, _control, _connection, check) => {
    check(0)
    return { role: {}, close: async () => {}, attach: guest.attach }
  })
  guest.work.mockResolvedValue({ close: async () => {} })
  const openGuest = async (generation = 'c0000000-0000-4000-8000-000000000001') => {
    const db = new ExecutionPlatformState(f.state, profile, f.assertOwner)
    let catalog
    try { catalog = recoverInstalledExecutionCatalog(db, f.accounts, selected, f.configuration.boot_id) } finally { db.close() }
    const configuration = { ...f.configuration, controls: catalog.controls, baselines: catalog.baselines,
      instance_limits: catalog.instance_limits, work_slots: catalog.work_slots,
      resources: { ...f.configuration.resources, inventory: { ...f.configuration.resources.inventory, account: (id: string) => catalog.resources.get(id) } } }
    return createMacUserGuestExecutionServices(configuration, f.dependencies, generation,
      f.assertOwner, '/fixture/python', '/fixture/release')
  }
  return { ...f, uid, account, plan, prepared, nativePrepare, openGuest, connect: (boot = f.configuration.boot_id) => connect(boot),
    disconnect: () => disconnect() }
}

describe.skipIf(process.platform === 'win32')('Mac private guest first control publication in the original SQLite service', () => {
  it('accepts once after cold preparation, using the published workspace and charged parent, and waits for the host handshake', async () => {
    const f = freshGuest(), graph = await f.openGuest()
    try {
      expect(guest.ingress).not.toHaveBeenCalled()
      await expect(f.prepare(f.uid)).resolves.toEqual({ uid: f.uid, instance_id: f.plan.instance_id, prepared: true })
      expect(captured.store!.list('control_slot')).toEqual([f.prepared.control])
      expect(captured.store!.list('work_slot')).toHaveLength(2)
      expect(guest.ingress).toHaveBeenCalledOnce()
      expect(guest.observeWorkspace).toHaveBeenCalledWith({ source: f.account.data_dir + '/workspaces/default',
        target: '/run/crabot-execution-workspaces/' + f.plan.instance_id, uid: f.uid, gid: f.uid }, expect.any(Function))
      expect(guest.inspectParent).toHaveBeenCalledWith(f.prepared.control.parent, f.prepared.control.identity, 0)
      await f.prepare(f.uid)
      expect(guest.ingress).toHaveBeenCalledOnce()
      expect(guest.ordinary).not.toHaveBeenCalled()
      expect(guest.work).not.toHaveBeenCalled()
      f.connect()
      await vi.waitFor(() => expect(guest.attach).toHaveBeenCalledOnce())
    } finally { await graph.close() }
    const generation = 'd0000000-0000-4000-8000-000000000002', next = await f.openGuest(generation)
    try {
      expect(guest.ingress).toHaveBeenCalledTimes(2)
      await captured.startup!.call({ uid: 0, instance_id: null, peer: f.peer, isCurrent: () => true },
        { version: 1, generation, id: 1, method: 'prepare_instance', uid: f.uid })
      expect(guest.ingress).toHaveBeenCalledTimes(2)
    } finally { await next.close() }
  })

  it.each(['account', 'extra_sql_slot', 'extra_sql_provision', 'workspace', 'control_parent'] as const)('refuses %s before opening a connection and retains the prepared row', async wrong => {
    const f = freshGuest(), graph = await f.openGuest()
    try {
      if (wrong === 'account') f.accounts.push({ ...f.account, uid: f.uid + 1, gid: f.uid + 1 })
      if (wrong === 'extra_sql_slot') {
        const other = { ...f.prepared.control, baseline_id: 'a0000000-0000-4000-8000-000000000009', uid: f.uid + 1, instance_id: 'e'.repeat(64) }
        captured.store!.commit([{ kind: 'control_slot', key: other.baseline_id, before: null, after: other }])
      }
      if (wrong === 'extra_sql_provision') {
        const other = { version: 1 as const, uid: f.uid + 1, instance_id: 'e'.repeat(64), operation_id: 'a0000000-0000-4000-8000-000000000009',
          phase: 'unknown' as const, profile_sha256: f.plan.profile_sha256, binding_sha256: 'f'.repeat(64) }
        captured.store!.commit([{ kind: 'provision', key: other.instance_id, before: null, after: other }])
      }
      if (wrong === 'workspace') guest.observeWorkspace.mockReturnValue(false)
      if (wrong === 'control_parent') guest.inspectParent.mockReturnValue(false)
      await expect(f.prepare(f.uid)).resolves.toMatchObject({ prepared: true })
      expect(captured.store!.read('provision', f.plan.instance_id)?.phase).toBe('prepared')
      expect(guest.ingress).not.toHaveBeenCalled()
      expect(guest.work).not.toHaveBeenCalled()
    } finally { await graph.close() }
  })

  it('does not open after failed provisioning', async () => {
    const f = freshGuest(), graph = await f.openGuest()
    try {
      f.nativePrepare.mockRejectedValueOnce(new Error('uncertain OS preparation'))
      await expect(f.prepare(f.uid)).rejects.toMatchObject({ code: 'OUTCOME_UNKNOWN' })
      expect(captured.store!.read('provision', f.plan.instance_id)?.phase).toBe('unknown')
      expect(guest.ingress).not.toHaveBeenCalled()
    } finally { await graph.close() }
  })

  it('keeps ordinary Linux personal provisioning independent of the Mac ingress', async () => {
    const linux = freshGuest(), personal = await linux.open()
    try {
      await expect(linux.prepare(linux.uid)).resolves.toMatchObject({ prepared: true })
      expect(guest.ingress).not.toHaveBeenCalled()
    } finally { await personal.close() }
  })

  it.each(['throw', 'disconnect', 'bad_boot', 'registration_changed', 'stop_after_prepare'] as const)('keeps the original reservation and opens no second receiver after %s', async wrong => {
    const f = freshGuest(), graph = await f.openGuest()
    try {
      if (wrong === 'throw') guest.ingress.mockImplementationOnce(() => { throw new Error('original receiver unavailable') })
      await expect(f.prepare(f.uid)).resolves.toMatchObject({ prepared: true })
      expect(guest.ingress).toHaveBeenCalledOnce()
      if (wrong === 'disconnect') f.disconnect()
      if (wrong === 'bad_boot') f.connect('b0000000-0000-4000-8000-000000000009')
      if (wrong === 'registration_changed') {
        f.accounts[0] = { ...f.account, registration_binding: 'd'.repeat(64) }
        f.connect()
      }
      if (wrong === 'stop_after_prepare') { graph.suspendAdmission(); f.connect() }
      await new Promise(resolve => setImmediate(resolve))
      if (wrong === 'registration_changed') await expect(f.prepare(f.uid)).rejects.toThrow()
      else if (wrong !== 'stop_after_prepare') await f.prepare(f.uid)
      expect(guest.ingress).toHaveBeenCalledOnce()
      expect(guest.ordinary).not.toHaveBeenCalled()
      expect(guest.work).not.toHaveBeenCalled()
      expect(captured.store!.read('provision', f.plan.instance_id)?.phase).toBe('prepared')
      expect(captured.store!.list('baseline')).toHaveLength(3)
    } finally { await graph.close() }
  })

  it('rejects an ordinary caller and a competing preparation while the original Root holds its single prepare', async () => {
    const f = freshGuest(), graph = await f.openGuest()
    let finish!: () => void
    f.nativePrepare.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve(f.prepared) }))
    try {
      await expect(captured.startup!.call({ uid: f.uid, instance_id: f.plan.instance_id,
        peer: { ...f.peer, owner: String(f.uid) }, isCurrent: () => true },
        { version: 1, generation: 'c0000000-0000-4000-8000-000000000001', id: 1, method: 'prepare_instance', uid: f.uid }))
        .rejects.toMatchObject({ code: 'UNAUTHORIZED' })
      const pending = f.prepare(f.uid)
      await vi.waitFor(() => expect(f.nativePrepare).toHaveBeenCalledOnce())
      await expect(f.prepare(f.uid)).rejects.toMatchObject({ code: 'OUTCOME_UNKNOWN' })
      expect(guest.ingress).not.toHaveBeenCalled()
      finish()
      await expect(pending).resolves.toMatchObject({ prepared: true })
      expect(guest.ingress).toHaveBeenCalledOnce()
    } finally { await graph.close() }
  })

  it('closes a late work listener without attaching it after suspension', async () => {
    const f = freshGuest(), graph = await f.openGuest(), close = vi.fn(async () => {})
    let finish!: () => void
    guest.work.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve({ close }) }))
    try {
      await f.prepare(f.uid)
      f.connect()
      await vi.waitFor(() => expect(guest.work).toHaveBeenCalledOnce())
      graph.suspendAdmission()
      finish()
      await vi.waitFor(() => expect(close).toHaveBeenCalledOnce())
      expect(guest.attach).not.toHaveBeenCalled()
      expect(captured.store!.read('provision', f.plan.instance_id)?.phase).toBe('prepared')
    } finally { await graph.close() }
  })

  it('ignores a late native completion after the original service suspends admission', async () => {
    const f = freshGuest(), graph = await f.openGuest()
    let finish!: () => void
    f.nativePrepare.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve(f.prepared) }))
    try {
      const pending = f.prepare(f.uid)
      await vi.waitFor(() => expect(f.nativePrepare).toHaveBeenCalledOnce())
      graph.suspendAdmission()
      finish()
      await expect(pending).rejects.toThrow()
      expect(guest.ingress).not.toHaveBeenCalled()
      expect(captured.store!.read('provision', f.plan.instance_id)?.phase).toBe('unknown')
    } finally { await graph.close() }
  })
})

async function personalHistory(blockDirectory = false) {
  const f = fixture(true)
  const { baseline_id, instance_id, account, launch } = f.controls[0]
  const owner = { instance_id, runtime_id: 'c'.repeat(64) }
  const domain = { domain_id: 'd0000000-0000-4000-8000-000000000001', execution_id: 'original-work', owner,
    commitment_id: 'e0000000-0000-4000-8000-000000000001', sandbox_id: 'original', state: 'stopped' as const, stop_requested: true }
  const provision = { version: 1 as const, uid: account.uid, instance_id, operation_id: 'b0000000-0000-4000-8000-000000000004',
    binding_sha256: executionAccountBinding(account), profile_sha256: 'e'.repeat(64), phase: 'prepared' as const }
  const db = new ExecutionPlatformState(f.state, profile, f.assertOwner)
  try {
    db.commit([{ kind: 'domain', key: domain.domain_id, before: null, after: domain },
      { kind: 'provision', key: instance_id, before: null, after: provision }])
  } finally { db.close() }
  const files = ['creation', 'domain', 'deletion-source'].map(role => path.join(f.state, role + '-' + domain.domain_id + '.json'))
  const directory = path.join(f.state, 'domain-gc')
  if (blockDirectory) fs.writeFileSync(directory, 'retain', { mode: 0o600 })
  for (const file of files) fs.writeFileSync(file, '{}', { mode: 0o600 })
  captured.qualifyRetirement.mockResolvedValue({ sha256: 'a'.repeat(64), absent: ['create-receipt'] })
  captured.personalExit.mockImplementation(async (target, uid, native, idle) => {
    const { parent, cgroup_path } = launch.parent
    expect(target).toEqual({ parent: { parent, cgroup_path }, identity: launch.parent_identity })
    expect(uid).toBe(account.uid)
    expect(native).toBe(f.dependencies.native)
    expect(idle()).toBe(true)
    return idle
  })
  const service = await f.open()
  const stop = () => captured.startup!.call({ uid: 0, instance_id: null, peer: f.peer, isCurrent: () => true },
    { version: 1, generation: 'c0000000-0000-4000-8000-000000000001', id: 1, method: 'stop_core', uid: account.uid,
      startup_id: 'c0000000-0000-4000-8000-000000000002' })
  const acknowledge = (runtime_id: string) => captured.dispatch!.call({ uid: account.uid, peer: f.peer,
    owner: { instance_id, runtime_id }, connection_id: 'original', isCurrent: () => true },
    { version: 1, generation: 'c0000000-0000-4000-8000-000000000001', id: 1, method: 'retire_domain', domain_id: domain.domain_id })
  return { service, stop, acknowledge, domain, provision, files, baseline_id, account, store: captured.store!,
    directory, get: f.get, status: f.status }
}

describe.skipIf(process.platform === 'win32')('SQLite product graph storage ownership; OS and backend mocked', () => {
  it('retains the personal management endpoint when its retirement directory is unavailable and retries only after repair', async () => {
    const f = await personalHistory(true)
    try {
      await expect(f.get(f.account.uid)).resolves.toMatchObject({ phase: 'idle', work_settled: true })
      await expect(f.status()).resolves.toMatchObject({ state: 'not_ready', reason_codes: ['STORAGE_UNAVAILABLE'] })
      await expect(f.acknowledge(f.domain.owner.runtime_id)).rejects.toThrow()
      expect(fs.readFileSync(f.directory, 'utf8')).toBe('retain')
      expect(f.store.list('domain')).toEqual([f.domain])
      expect(f.files.every(file => fs.existsSync(file))).toBe(true)
      fs.unlinkSync(f.directory)
      await expect(f.stop()).resolves.toMatchObject({ phase: 'idle', work_settled: true })
      expect(f.store.list('domain')).toEqual([])
    } finally { await f.service.close() }
  })

  it('accepts a fixed personal retirement only from the original Core generation', async () => {
    const f = await personalHistory()
    try {
      await expect(f.acknowledge('b'.repeat(64))).rejects.toThrow('UNAUTHORIZED')
      expect(f.files.every(file => fs.existsSync(file))).toBe(true)
      await expect(f.acknowledge(f.domain.owner.runtime_id)).resolves.toBeNull()
      expect(captured.personalExit).not.toHaveBeenCalled()
      expect(f.store.list('domain')).toEqual([])
      expect(f.files.some(file => fs.existsSync(file))).toBe(false)
    } finally { await f.service.close() }
  })

  it.each(['original', 'missing', 'duplicate', 'rebound', 'live', 'late'] as const)('checks the personal installation and one original control parent again after exit: %s', async problem => {
    const f = await personalHistory()
    try {
      const original = f.store.read('control_slot', f.baseline_id)!
      if (problem === 'missing') f.store.commit([{ kind: 'control_slot', key: f.baseline_id, before: original, after: null }])
      if (problem === 'duplicate') {
        const key = 'a0000000-0000-4000-8000-000000000099'
        f.store.commit([{ kind: 'control_slot', key, before: null, after: { ...original, baseline_id: key } }])
      }
      const replaceBinding = () => f.store.commit([{ kind: 'provision', key: f.provision.instance_id, before: f.provision,
        after: { ...f.provision, binding_sha256: 'a'.repeat(64) } }])
      if (problem === 'rebound') replaceBinding()
      if (problem === 'live') captured.personalExit.mockResolvedValueOnce(() => { throw Error('original still running') })
      if (problem === 'late') captured.qualifyRetirement.mockImplementationOnce(async () => {
        replaceBinding()
        return { sha256: 'a'.repeat(64), absent: ['create-receipt'] }
      })
      if (problem === 'missing') await expect(f.stop()).rejects.toThrow('NOT_READY')
      else await expect(f.stop()).resolves.toMatchObject({ phase: 'idle', work_settled: true })
      expect(f.store.list('domain')).toEqual(problem === 'original' ? [] : [f.domain])
      for (const file of f.files) expect(fs.existsSync(file)).toBe(problem !== 'original')
      expect(captured.qualifyRetirement).toHaveBeenCalledTimes(['original','late'].includes(problem) ? 1 : 0)
    } finally { await f.service.close() }
  })

  it('binds explicit recovery to the original Root store and authenticated UID gate, independently of ordinary prepare', async () => {
    const f = fixture(), control = f.controls[1]
    f.dependencies.bootRepair = { blocked: () => new Set(), settlementTarget: vi.fn() } as any
    f.dependencies.provisioning = { resolve: vi.fn(), prepare: vi.fn(), observe: vi.fn() }
    ;(f.dependencies as any).priorBootRecovery = { context: {}, profile: {}, egressImage: 'sha256:' + 'a'.repeat(64),
      inventory: vi.fn(), qualify: vi.fn(), sourceReceipt: vi.fn(), assertAvailable: vi.fn() }
    captured.recover.mockResolvedValue({ uid: control.account.uid, instance_id: control.instance_id, settled: true, prepared: false })
    const graph = await f.open()
    try {
      expect(captured.recovery).toHaveBeenCalledOnce()
      expect(captured.recovery.mock.calls[0][1].store).toBe(captured.store)
      const request = { version: 1 as const, generation: 'c0000000-0000-4000-8000-000000000001', id: 1, method: 'recover_instance' as const, uid: control.account.uid }
      const peer = f.dependencies.native.inspectProcess(900)!
      await expect(captured.startup!.call({ uid: 0, instance_id: null, peer, isCurrent: () => true }, request)).resolves.toEqual({
        uid: control.account.uid, instance_id: control.instance_id, settled: true, prepared: false })
      await expect(captured.startup!.call({ uid: control.account.uid, instance_id: control.instance_id, peer: { ...peer, owner: String(control.account.uid) }, isCurrent: () => true }, request)).rejects.toThrow('UNAUTHORIZED')
      expect(captured.recover).toHaveBeenCalledOnce()
    } finally { await graph.close() }
  })

  it('does not claim any boot intent before shared maintenance coordination admits it', async () => {
    const f = fixture(), claim = vi.fn(() => true)
    f.configuration.helper.max_in_flight = 2
    f.dependencies.bootRepair = { blocked: () => new Set(), autostartTargets: () => [62001, 62002], claimAutostart: claim } as any
    let release!: () => void
    const pending = new Promise<void>(resolve => { release = resolve })
    const coordinate = vi.fn(async (_targets, current, run) => { await pending;current();await run([62002]) })
    ;(f.dependencies as any).coordinateBootAutostart = coordinate
    const graph = await f.open(), call = vi.spyOn(captured.startup!, 'call').mockResolvedValue(undefined as any)
    const started = graph.startBootInstances('a'.repeat(32))
    try {
      await Promise.resolve()
      expect(coordinate).toHaveBeenCalledOnce()
      expect(claim).not.toHaveBeenCalled()
      release();await started
      expect(claim.mock.calls).toEqual([['a'.repeat(32), 62002]])
      expect(call).toHaveBeenCalledOnce()
    } finally { release();await started.catch(() => {});await graph.close() }
  })

  it('cancels a boot sequence waiting for maintenance when shutdown suspends admission', async () => {
    const f = fixture(), claim = vi.fn(() => true)
    f.configuration.helper.max_in_flight = 2
    f.dependencies.bootRepair = { blocked: () => new Set(), autostartTargets: () => [62001], claimAutostart: claim } as any
    let release!: () => void
    const pending = new Promise<void>(resolve => { release = resolve })
    f.dependencies.coordinateBootAutostart = async (_targets, current, run) => { await pending;current();await run([62001]) }
    const graph = await f.open(), call = vi.spyOn(captured.startup!, 'call').mockResolvedValue(undefined as any)
    const started = graph.startBootInstances('a'.repeat(32)), refused = expect(started).rejects.toMatchObject({ code: 'NOT_READY' })
    graph.suspendAdmission();release()
    await refused
    expect(claim).not.toHaveBeenCalled();expect(call).not.toHaveBeenCalled()
    await graph.close()
  })

  it('refuses boot claims without the trusted maintenance coordinator and never retries the same window', async () => {
    const f = fixture(), claim = vi.fn(() => true)
    f.configuration.helper.max_in_flight = 2
    f.dependencies.bootRepair = { blocked: () => new Set(), autostartTargets: () => [62001], claimAutostart: claim } as any
    const graph = await f.open(), call = vi.spyOn(captured.startup!, 'call').mockResolvedValue(undefined as any)
    await expect(graph.startBootInstances('a'.repeat(32))).rejects.toMatchObject({ code: 'NOT_READY' })
    f.dependencies.coordinateBootAutostart = async (_targets, _current, run) => { await run([62001]) }
    await expect(graph.startBootInstances('a'.repeat(32))).rejects.toMatchObject({ code: 'NOT_READY' })
    expect(claim).not.toHaveBeenCalled();expect(call).not.toHaveBeenCalled()
    await graph.close()
  })

  it('keeps coordination until an in-flight start settles when another claim fails', async () => {
    const f = fixture(), claim = vi.fn((_invocation, uid) => { if (uid === 62002) throw new Error('claim write failed');return true })
    f.configuration.helper.max_in_flight = 2
    f.dependencies.bootRepair = { blocked: () => new Set(), autostartTargets: () => [62001, 62002], claimAutostart: claim } as any
    let held = false, release!: () => void
    f.dependencies.coordinateBootAutostart = async (_targets, _current, run) => {
      held = true
      try { await run([62001, 62002]) } finally { held = false }
    }
    const graph = await f.open()
    vi.spyOn(captured.startup!, 'call').mockImplementation(() => new Promise(resolve => { release = () => resolve(undefined as any) }))
    const started = graph.startBootInstances('a'.repeat(32))
    const settled = started.catch(() => {})
    try {
      await new Promise(resolve => setImmediate(resolve))
      expect(claim).toHaveBeenCalledTimes(2)
      expect(held).toBe(true)
      release()
      await expect(started).rejects.toThrow('claim write failed')
      expect(held).toBe(false)
    } finally { release();await settled;await graph.close() }
  })

  it('binds the canonical boot ID to the verified server whose native identity retains the kernel newline', async () => {
    const f = fixture(), roles = f.dependencies.network.backend()!
    let started = f.configuration.boot_id + '\n:40120'
    f.dependencies.network.backend = () => ({ ...roles, server: { ...roles.server, started } })
    const graph = await f.open()
    try {
      const captureServer = captured.constructBackend.mock.calls[0][4]
      expect(captureServer()).toEqual({ boot_id: f.configuration.boot_id, core_id: f.dependencies.installedCoreId,
        server_pid: roles.server.pid, server_start_ticks: '40120' })
      started = 'b0000000-0000-4000-8000-000000000002\n:40120'
      expect(captureServer).toThrow('NOT_READY')
    } finally { await graph.close() }
  })

  it('opens a newly registered A in the live factory without rebuilding B or starting Core, and publishes the same resources to the work factory', async () => {
    const f = fixture(), uid = 62003, account = { ...f.accounts[0], uid, gid: uid, user: 'fixture-c', home: '/home/fixture-c', data_dir: '/home/fixture-c/.crabot/data-300', port_offset: 300 }
    const instance_id = createHash('sha256').update(uid + '\0' + account.data_dir).digest('hex')
    const ids = ['a0000000-0000-4000-8000-000000000003', 'a0000000-0000-4000-8000-000000000004'], amount = { memory_bytes: 67108864, pids: 16 }
    const plan: LinuxExecutionInstancePlan = { account, instance_id, profile_sha256: 'e'.repeat(64), limit: { memory_bytes: 536870912, pids: 128 },
      baselines: ids.map(baseline_id => ({ baseline_id, instance_id, resources: amount })), control_baseline_id: ids[0], wait_ms: 10,
      resources: { uid, gid: uid, workspaces: new Map(), parent: { parent: 'crabot-c-work.slice', cgroup_path: '/crabot.slice/crabot-c-work.slice', memory_bytes: 469762048, pids: 112, nano_cpus: 500000000 } } }
    const identity = { boot_id: f.configuration.boot_id, cgroup_inode: '303', invocation_id: 'f'.repeat(32) }
    const prepared: LinuxExecutionPreparedInstance = { control: { baseline_id: ids[0], instance_id, uid, identity,
      parent: { parent: 'crabot-c-control.slice', cgroup_path: '/crabot.slice/crabot-c-control.slice', ...amount, nano_cpus: 500000000 } },
      work_slots: [{ baseline_id: ids[1], instance_id, identity: { ...identity, cgroup_inode: '304' }, lease: null,
        parent: { parent: 'crabot-c-slot.slice', cgroup_path: '/crabot.slice/crabot-c-work.slice/crabot-c-slot.slice', ...amount, nano_cpus: 500000000 } }] }
    const prepare = vi.fn(async () => structuredClone(prepared)), observe = vi.fn(async () => structuredClone(prepared))
    const provider = Object.create({ resolve: () => structuredClone(plan),
      prepare() { expect(this).toBe(provider);return prepare() }, observe() { expect(this).toBe(provider);return observe() } })
    f.dependencies.provisioning = provider
    f.dependencies.qualifyInstallation = async () => true
    const graph = await f.open(), before = await f.get(62002)
    f.accounts.push(account)
    plan.account = { ...account, home: '/home/other' }
    await expect(f.prepare(uid)).rejects.toMatchObject({ code: 'NOT_READY' })
    expect(prepare).not.toHaveBeenCalled();expect(captured.store!.list('provision')).toEqual([])
    plan.account = account
    await expect(f.prepare(uid)).resolves.toEqual({ uid, instance_id, prepared: true })
    await expect(f.get(uid)).resolves.toMatchObject({ uid, instance_id, phase: 'idle', work_settled: true })
    expect(captured.inventory!.account(instance_id)).toEqual(plan.resources)
    expect(captured.store!.read('control_slot', ids[0])).toEqual(prepared.control)
    expect(captured.store!.list('baseline')).toHaveLength(4)
    account.autostart = true
    await f.prepare(uid)
    expect(prepare).toHaveBeenCalledOnce();expect(observe).toHaveBeenCalledOnce()
    await expect(f.get(62002)).resolves.toEqual(before)
    expect(captured.prepare).not.toHaveBeenCalled();await graph.close()
  })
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

  it('isolates a changed control-parent identity in A without replacing B and accepts an exact trusted repair', async () => {
    const f = fixture(), graph = await f.open(), store = captured.store!, id = f.controls[0].baseline_id
    const original = store.read('control_slot', id)!, b = store.read('control_slot', f.controls[1].baseline_id)
    const changed = { ...original, identity: { ...original.identity, cgroup_inode: '99999' } }
    store.commit([{ kind: 'control_slot', key: id, before: original, after: changed }])
    await expect(f.get(62001)).rejects.toMatchObject({ code: 'NOT_READY' })
    await expect(f.get(62002)).resolves.toMatchObject({ phase: 'idle', uid: 62002 })
    expect(graph.unavailable_instances).toEqual([{ uid: 62001, reason_code: 'CONTROL_UNVERIFIED' }])
    store.commit([{ kind: 'control_slot', key: id, before: changed, after: original }])
    await expect(f.get(62001)).resolves.toMatchObject({ phase: 'idle' })
    expect(store.read('control_slot', f.controls[1].baseline_id)).toEqual(b)
    expect(captured.prepare).not.toHaveBeenCalled();await graph.close()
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
