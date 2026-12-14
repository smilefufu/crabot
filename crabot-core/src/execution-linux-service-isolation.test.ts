import { afterEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { createLegacyLinuxExecutionServices as createLinuxExecutionServices } from './execution-linux-service.js'
import { DurableExecutionResourceLedger } from './durable-execution-resource-ledger.js'
import { DurableExecutionDomainRegistry } from './durable-execution-domain-registry.js'
import { LinuxExecutionSlots } from './execution-linux-slots.js'
import { PrivateExecutionJournal } from './private-execution-journal.js'
import type { ExecutionStartupControl } from './execution-startup-control.js'
import type { ExecutionControlDispatch } from './execution-control-dispatch.js'

// Keep the durable stores, Core record validation and startup control real. OS
// provisioning and the unused backend/sockets are outside this recovery test.
const captured = vi.hoisted(() => ({ startup: null as ExecutionStartupControl | null, dispatch: null as ExecutionControlDispatch | null,
  supervisor: vi.fn(), prepare: vi.fn(), close: vi.fn() }))
const network = vi.hoisted(() => ({ control: vi.fn(() => true), backend: vi.fn(() => true), uplink: vi.fn(() => true) }))
vi.mock('./execution-linux-network.js', () => ({ LinuxExecutionManagementNetwork: class {
  verifyControl = network.control
  verifyBackend = network.backend
  verifyUplink = network.uplink
  get lastFailure() { return 'CONTROL_NAMESPACE' }
} }))
vi.mock('./execution-linux-resource-supervisor.js', () => ({ LinuxExecutionResourceSupervisor: class {
  constructor() { captured.supervisor() }
  prepareControl = captured.prepare
} }))
vi.mock('./execution-opensandbox-client.js', () => ({ ExecutionOpenSandboxClient: class { close = captured.close } }))
vi.mock('./execution-linux-resources.js', () => ({ LinuxExecutionResources: class {} }))
vi.mock('./execution-opensandbox-backend.js', () => ({ ExecutionOpenSandboxBackend: class { close = captured.close } }))
vi.mock('./execution-control-server.js', () => ({ ExecutionControlServer: class {
  constructor(_generation: string, _authority: unknown, _peer: unknown, dispatch: ExecutionControlDispatch) { captured.dispatch = dispatch }
} }))
vi.mock('./execution-startup-server.js', () => ({ ExecutionStartupServer: class {
  constructor(_generation: string, startup: ExecutionStartupControl) { captured.startup = startup }
} }))

const directories: string[] = []
afterEach(() => {
  vi.restoreAllMocks();vi.clearAllMocks();captured.startup = null;captured.dispatch = null
  for (const verify of [network.control, network.backend, network.uplink]) verify.mockReset().mockReturnValue(true)
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true })
})

function fixture() {
  const state = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'crabot-core-isolation-')))
  directories.push(state);fs.chmodSync(state, 0o700)
  const boot_id = 'b0000000-0000-4000-8000-000000000001', budget = { memory_bytes: 134217728, pids: 32 }
  const accounts = [62001, 62002].map((uid, i) => ({ uid, gid: uid, user: 'agent-' + i, home: '/home/agent-' + i,
    data_dir: '/home/agent-' + i + '/.crabot/data-' + (i + 1) * 100, port_offset: (i + 1) * 100, enabled: true, autostart: false }))
  const controls = accounts.map((account, i) => ({ account, baseline_id: 'a0000000-0000-4000-8000-00000000000' + (i + 1),
    instance_id: createHash('sha256').update(String(account.uid) + '\0' + account.data_dir).digest('hex'), wait_ms: 1,
    launch: { parent: { parent: 'crabot-' + i + '.slice', cgroup_path: '/crabot.slice/crabot-' + i + '.slice', ...budget, nano_cpus: 500000000 },
      parent_identity: { boot_id, cgroup_inode: String(i + 101), invocation_id: String(i + 1).repeat(32) }, limits: { ...budget, nano_cpus: 500000000 } } }))
  const baselines = controls.map(c => ({ baseline_id: c.baseline_id, instance_id: c.instance_id, resources: budget }))
  const capacity = { memory_bytes: 1073741824, pids: 256 }, instance_limits = new Map(controls.map(c => [c.instance_id, { memory_bytes: 536870912, pids: 128 }]))
  DurableExecutionResourceLedger.initialize(state, baselines);DurableExecutionDomainRegistry.initialize(state);LinuxExecutionSlots.initialize(state, [])
  const ledger = new DurableExecutionResourceLedger(state, capacity, instance_limits, 16384, baselines)
  const held = ledger.reserve({ instance_id: controls[0].instance_id, runtime_id: 'original-runtime-a' }, 'original-work-a', { memory_bytes: 1024, pids: 1 })
  expect(held.status).toBe('reserved')
  const records = controls.map(c => ({ version: 1, baseline_id: c.baseline_id, instance_id: c.instance_id, uid: c.account.uid,
    phase: 'idle', launch: null, birth: null }))
  controls.forEach((c, i) => PrivateExecutionJournal.initialize(state, 'core-' + c.baseline_id + '.json', records[i]))
  const file = (i: number) => path.join(state, 'core-' + controls[i].baseline_id + '.json')
  const before = new Map(fs.readdirSync(state).map(name => [name, fs.readFileSync(path.join(state, name))]))

  // The files are real; only their ownership and the host platform are simulated.
  const lstat = fs.lstatSync, fstat = fs.fstatSync
  vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');vi.spyOn(process, 'getuid').mockReturnValue(0)
  vi.spyOn(fs, 'lstatSync').mockImplementation(((...args: Parameters<typeof fs.lstatSync>) => Object.assign(lstat(...args)!, { uid: 0 })) as typeof fs.lstatSync)
  vi.spyOn(fs, 'fstatSync').mockImplementation(((...args: Parameters<typeof fs.fstatSync>) => Object.assign(fstat(...args), { uid: 0 })) as typeof fs.fstatSync)
  const peer = { pid: 900, parent: 1, owner: '0', started: 'root-cli', executable: '/usr/bin/root-cli' }
  const assertOwner = vi.fn(), registry = { read: vi.fn(() => accounts), verifyAccount: vi.fn(account => account) }
  const configuration = { state, plans: state, boot_id, controls, baselines, capacity, instance_limits, work_slots: [],
    programs: { node: '/opt/crabot/node', controller: '/opt/crabot/controller.mjs', core: '/opt/crabot/core.js' },
    records: { ledger_bytes: 16384, domain_bytes: 16384, slot_bytes: 16384 }, admission: { total: 2, per_instance: 1, wait_ms: 10 },
    helper: {}, platform: { port: 8888 }, resources: {}, wire: { control: {}, startup: {} } } as unknown as Parameters<typeof createLinuxExecutionServices>[0]
  const root = { ...peer, pid: process.pid, started: 'root-control', executable: '/opt/crabot/node' }
  const dependencies = { native: { inspectProcess: vi.fn((pid: number) => pid === process.pid ? root : peer), inspectProcessArguments: vi.fn(() => []), inspectPeer: vi.fn(() => peer) },
    registry, qualifyControl: vi.fn(async () => true), qualifyInstallation: vi.fn(async () => false),
    network: { anchor: { ...root, pid: 1400 }, backend: vi.fn(() => ({ engine: { ...root, pid: 1401 }, server: { ...root, pid: 1402 },
      uplink: { ...root, pid: 1403, owner: '63001' }, uid: 63001, gid: 63002 })) },
    checkPolicy: vi.fn(async () => ({ state: 'not_ready', reason_codes: ['BACKEND_UNAVAILABLE'] })), assertAvailable: vi.fn() } as unknown as Parameters<typeof createLinuxExecutionServices>[1]
  return { state, file, controls, accounts, records, before, configuration, dependencies, registry, assertOwner,
    open: () => createLinuxExecutionServices(configuration, dependencies, 'c0000000-0000-4000-8000-000000000001', assertOwner),
    call: (uid: number, method: 'get_core' | 'start_core' = 'get_core') => captured.startup!.call({ uid: 0, instance_id: null, peer, isCurrent: () => true },
      { version: 1, generation: 'c0000000-0000-4000-8000-000000000001', id: 1, method, uid }),
    status: () => captured.dispatch!.call({ uid: 62002, peer, owner: { instance_id: controls[1].instance_id, runtime_id: 'current-runtime-b' },
      connection_id: 'test-control-connection', isCurrent: () => true },
      { version: 1, generation: 'c0000000-0000-4000-8000-000000000001', id: 1, method: 'get_status' }),
    unchanged: () => {
      for (const [name, bytes] of before) if (!name.startsWith('core-')) expect(fs.readFileSync(path.join(state, name))).toEqual(bytes)
      expect(fs.readFileSync(file(1))).toEqual(before.get(path.basename(file(1))))
      expect(fs.readdirSync(state).sort()).toEqual([...before.keys()].sort())
    } }
}

function enableRequest(owner: string) {
  return { version: 1 as const, id: 1, generation: 'c0000000-0000-4000-8000-000000000001', method: 'save_user_sandbox_setting' as const,
    change: { owner, admin_runtime_id: 'admin', human_session: 'a'.repeat(64), installation_id: '11111111-1111-4111-8111-111111111111',
      challenge_id: '22222222-2222-4222-8222-222222222222', desired_policy: 'enabled' as const, expected_revision: 1, expires_at: Date.now() + 5000 } }
}

function personalCore(mode: 'enabled' | 'disabled' | undefined, index = 0, f = fixture()) {
  f.configuration.deployment_mode = 'user'
  for (const [i, a] of f.accounts.entries()) Object.assign(a, { port_offset: 0, registration_binding: String(i + 1).repeat(64) })
  const slot = f.controls[index], uid = slot.account.uid, owner = String(uid)
  const policy = { registration_binding: String(index + 1).repeat(64), policy: mode, settings_revision: mode === 'enabled' ? 0 : 1 }
  const startup_id = 'd0000000-0000-4000-8000-00000000000' + (index + 1), unit = 'crabot-core-' + startup_id.replaceAll('-', '') + '.service'
  const controller = { pid: 200 + index * 10, parent: 1, owner, executable: f.configuration.programs.node, started: 'original' }
  const birth = { uid, instance_id: slot.instance_id, startup_id, unit, controller, limits: slot.launch.limits,
    identity: { ...slot.launch.parent_identity, cgroup_inode: String(511 + index) }, cgroup_path: slot.launch.parent.cgroup_path + '/' + unit }
  fs.writeFileSync(f.file(index), JSON.stringify({ version: 1, uid, baseline_id: slot.baseline_id, instance_id: slot.instance_id,
    phase: 'running', launch: { ...slot.launch, startup_id, unit, user_sandbox: mode ? policy : undefined }, birth }))
  f.before.set(path.basename(f.file(index)), fs.readFileSync(f.file(index)))
  return { f, slot, uid, owner, policy, startup_id, controller }
}

describe.skipIf(process.platform === 'win32')('per-instance Core recovery isolation', () => {
  it('refuses personal settings in system mode even when a reader and writer are supplied', async () => {
    const f = fixture(); f.configuration.deployment_mode = 'system'
    const read = vi.fn()
    f.dependencies.readUserSetting = read
    const save = vi.fn()
    f.dependencies.saveUserSetting = save
    const available = vi.fn(() => true)
    f.dependencies.userOwnerAvailable = available
    const service = await f.open()
    try {
      const uid = f.accounts[0].uid
      const peer = { pid: 201, parent: 200, owner: String(uid), started: 'current', executable: f.configuration.programs.node }
      const owner = { instance_id: f.controls[0].instance_id, runtime_id: 'current' }
      await expect(captured.dispatch!.call({ uid, peer, owner, connection_id: 'test', isCurrent: () => true },
        { version: 1, generation: 'c0000000-0000-4000-8000-000000000001', id: 1, method: 'read_user_sandbox_setting' }))
        .rejects.toHaveProperty('code', 'UNAUTHORIZED')
      expect(read).not.toHaveBeenCalled()
      const check = { verify: vi.fn(), signal: new AbortController().signal }
      await expect(captured.dispatch!.call({ uid, peer, owner, connection_id: 'test', isCurrent: () => true },
        enableRequest(String(uid)), check)).rejects.toHaveProperty('code', 'UNAUTHORIZED')
      const { change, ...request } = enableRequest(String(uid))
      await expect(captured.dispatch!.call({ uid, peer, owner, connection_id: 'test', isCurrent: () => true },
        { ...request, method: 'confirm_disable_user_sandbox', change: { ...change, desired_policy: 'disabled' } },
        { ...check, confirm: vi.fn() })).rejects.toHaveProperty('code', 'UNAUTHORIZED')
      expect(available).not.toHaveBeenCalled()
      expect(save).not.toHaveBeenCalled()
      expect(check.verify).not.toHaveBeenCalled()
      f.unchanged()
    } finally { await service.close() }
  })

  it.each(['enabled', 'disabled', undefined] as const)('checks the original personal launch policy %s before protected work', async mode => {
    const { f, slot, uid, controller } = personalCore(mode)
    vi.mocked(f.dependencies.checkPolicy).mockResolvedValue({ state: 'ready', reason_codes: [] })
    const service = await f.open()
    try {
      const owner = { instance_id: slot.instance_id, runtime_id: 'original-runtime-a' }
      const context = { uid, owner, peer: { ...controller, pid: 201, parent: controller.pid },
        connection_id: 'personal-work', isCurrent: () => true }
      const frame = { version: 1 as const, id: 1, generation: 'c0000000-0000-4000-8000-000000000001' }
      const status = captured.dispatch!.call(context, { ...frame, method: 'get_status' })
      if (mode === 'enabled') {
        await expect(status).resolves.toEqual({ owner, state: 'ready', reason_codes: [] })
        expect(f.dependencies.checkPolicy).toHaveBeenCalledTimes(1)
      } else {
        await expect(status).rejects.toMatchObject({ code: 'NOT_READY' })
        await expect(captured.dispatch!.call(context, { ...frame, method: 'create_domain', execution_id: 'no-work',
          profile_id: 'mcp-stdio-v1', workspace_id: 'default' })).rejects.toMatchObject({ code: 'NOT_READY' })
        expect(f.dependencies.checkPolicy).not.toHaveBeenCalled()
      }
      f.unchanged()
    } finally { await service.close() }
  })

  it('can read and re-enable the original personal setting with outstanding work and no backend, never a sibling or an old parent', async () => {
    const { f, slot, uid, owner, policy, startup_id, controller } = personalCore('enabled')
    const setting = { owner, installation_id: '11111111-1111-4111-8111-111111111111',
      desired_policy: 'disabled' as const, running_policy: 'enabled' as const, settings_revision: 1 }
    const read = vi.fn(() => setting)
    f.dependencies.readUserSetting = read
    f.dependencies.saveUserSetting = vi.fn(async (originalUid, capturedPolicy, _change, check, current) => {
      expect(originalUid).toBe(uid)
      expect(capturedPolicy).toEqual(policy)
      current()
      await check.verify()
      current()
      return { ...setting, desired_policy: 'enabled' as const, settings_revision: 2 }
    })
    const service = await f.open()
    try {
      const runtime = { instance_id: slot.instance_id, runtime_id: 'current' }
      const peer = { ...controller, pid: 201, parent: controller.pid }
      const context = { uid, owner: runtime, peer, connection_id: 'connection', isCurrent: () => true }
      const request = { version: 1 as const, generation: startup_id, id: 1, method: 'read_user_sandbox_setting' as const }
      const dispatch = captured.dispatch!
      await expect(dispatch.call(context, request)).resolves.toEqual({ runtime, setting })
      expect(read).toHaveBeenCalledWith(uid, policy)
      await expect(dispatch.call({ ...context, peer: { ...peer, parent: 300 } }, request)).rejects.toThrow()
      await expect(dispatch.call({ ...context, owner: { ...runtime, instance_id: f.controls[1].instance_id } }, request)).rejects.toThrow()
      await expect(dispatch.call({ ...context, uid: 62002 }, request)).rejects.toThrow()
      expect(read).toHaveBeenCalledTimes(1)
      const enable = enableRequest(owner)
      const check = { verify: vi.fn(), signal: new AbortController().signal }
      await expect(dispatch.call({ ...context, peer: { ...peer, parent: 300 } }, enable, check)).rejects.toThrow()
      await expect(dispatch.call({ ...context, uid: 62002 }, enable, check)).rejects.toThrow()
      await expect(dispatch.call(context, enable, check)).resolves.toMatchObject({
        runtime, setting: { desired_policy: 'enabled', settings_revision: 2 },
      })
      expect(check.verify).toHaveBeenCalledTimes(1)
      expect(f.dependencies.saveUserSetting).toHaveBeenCalledTimes(1)
      expect(f.dependencies.checkPolicy).not.toHaveBeenCalled()
      expect(f.dependencies.network.backend).not.toHaveBeenCalled()
      f.unchanged()
    } finally { await service.close() }
  })

  it('keeps settings readable with old work and distinguishes settlement from a verified personal control channel', async () => {
    const first = personalCore('disabled')
    const { f } = first
    const second = personalCore('disabled', 1, f)
    f.dependencies.readUserSetting = uid => ({ owner: String(uid), installation_id: '11111111-1111-4111-8111-111111111111',
      running_policy: 'disabled', desired_policy: 'enabled', settings_revision: 2 })
    const service = await f.open()
    try {
      const context = ({ uid, slot, controller }: typeof first) => ({
        uid, owner: { instance_id: slot.instance_id, runtime_id: 'current-runtime-' + uid },
        peer: { ...controller, pid: controller.pid + 1, parent: controller.pid },
        connection_id: 'personal-control-' + uid, isCurrent: () => true,
      })
      const dispatch = captured.dispatch!
      const frame = { version: 1 as const, generation: 'c0000000-0000-4000-8000-000000000001', id: 1 }
      const read = { ...frame, method: 'read_user_sandbox_setting' as const }
      await expect(f.call(first.uid)).resolves.toMatchObject({ phase: 'running', work_settled: false })
      await expect(dispatch.call(context(first), read)).resolves.toMatchObject({
        setting: { owner: first.owner, running_policy: 'disabled', desired_policy: 'enabled' },
      })
      await expect(dispatch.call(context(first), { ...frame, method: 'get_status' })).resolves.toMatchObject({
        state: 'not_ready', reason_codes: ['PRIOR_RUNTIME_UNSETTLED'],
      })
      await expect(dispatch.call(context(second), read)).resolves.toMatchObject({ setting: { owner: second.owner } })
      network.control.mockReturnValue(false)
      await expect(f.call(second.uid)).resolves.toMatchObject({ phase: 'running', work_settled: true })
      await expect(dispatch.call(context(second), read)).rejects.toHaveProperty('code', 'NOT_READY')
      expect(f.dependencies.checkPolicy).not.toHaveBeenCalled()
      expect(f.dependencies.network.backend).not.toHaveBeenCalled()
      f.unchanged()
    } finally { await service.close() }
  })

  it('keeps other personal runtime commitments charged and denies new work before the backend is touched', async () => {
    const { f, controller } = personalCore('enabled')
    const other = personalCore('enabled', 1, f)
    vi.mocked(f.dependencies.checkPolicy).mockResolvedValue({ state: 'ready', reason_codes: [] })
    const service = await f.open()
    try {
      const owner = { instance_id: f.controls[0].instance_id, runtime_id: 'new-runtime-a' }
      const context = { uid: 62001, owner, peer: { ...controller, pid: 300, parent: controller.pid },
        connection_id: 'personal-control', isCurrent: () => true }
      const request = { version: 1 as const, generation: 'c0000000-0000-4000-8000-000000000001', id: 1 }
      const dispatch = captured.dispatch!
      await expect(dispatch.call(context, { ...request, method: 'get_status' })).resolves.toEqual({
        owner, state: 'not_ready', reason_codes: ['PRIOR_RUNTIME_UNSETTLED'],
      })
      await expect(dispatch.call(context, { ...request, method: 'create_domain', execution_id: 'new-work', profile_id: 'git',
        workspace_id: 'default' })).rejects.toHaveProperty('code', 'NOT_READY')
      expect(f.dependencies.checkPolicy).not.toHaveBeenCalled()
      await expect(dispatch.call({ ...context, uid: other.uid, owner: { instance_id: other.slot.instance_id, runtime_id: 'current-runtime-b' },
        peer: { ...other.controller, pid: 301, parent: other.controller.pid } },
        { ...request, method: 'get_status' })).resolves.toMatchObject({ state: 'ready' })
      await expect(dispatch.call({ ...context, owner: { ...owner, runtime_id: 'original-runtime-a' } },
        { ...request, method: 'get_status' })).resolves.toMatchObject({ state: 'ready' })
      f.unchanged()
    } finally { await service.close() }
  })
  it('uses personal offset-zero launchers and withdraws only a replaced registration while retaining its original commitments', async () => {
    const f = fixture(); f.configuration.deployment_mode = 'user'
    for (const [i, a] of f.accounts.entries()) Object.assign(a, { port_offset: 0, registration_binding: String(i + 1).repeat(64) })
    const service = await f.open()
    try {
      await expect(f.call(62001)).resolves.toMatchObject({ uid: 62001, phase: 'idle', work_settled: false })
      await expect(f.call(62002)).resolves.toMatchObject({ uid: 62002, phase: 'idle', work_settled: true })
      f.registry.read.mockReturnValue([{ ...f.accounts[0], ...{ registration_binding: 'e'.repeat(64) } }, f.accounts[1]])
      await expect(f.call(62001)).rejects.toMatchObject({ code: 'NOT_READY' })
      await expect(f.call(62002)).resolves.toMatchObject({ uid: 62002, phase: 'idle', work_settled: true })
      f.unchanged(); expect(captured.prepare).not.toHaveBeenCalled()
    } finally { await service.close() }
  })
  it.each(['backend', 'uplink'] as const)('does not let a policy ready result bypass the actual %s network qualification', async role => {
    const f = fixture();vi.mocked(f.dependencies.checkPolicy).mockResolvedValue({ state: 'ready', reason_codes: [] })
    const service = await f.open();network[role].mockReturnValue(false)
    await expect(f.status()).resolves.toMatchObject({ state: 'not_ready', reason_codes: ['BACKEND_UNAVAILABLE'] })
    f.unchanged();await service.close()
  })

  it('requires the original backend identities for a ready result and rechecks them every time', async () => {
    const f = fixture();vi.mocked(f.dependencies.checkPolicy).mockResolvedValue({ state: 'ready', reason_codes: [] })
    const service = await f.open(), roles = f.dependencies.network.backend()
    await expect(f.status()).resolves.toMatchObject({ state: 'ready', reason_codes: [] })
    expect(network.backend).toHaveBeenCalledWith(roles!.engine, roles!.server, 8888)
    expect(network.uplink).toHaveBeenCalledWith(roles!.uplink, roles!.uid, roles!.gid)
    vi.mocked(f.dependencies.network.backend).mockReturnValue(null)
    await expect(f.status()).resolves.toMatchObject({ state: 'not_ready', reason_codes: ['BACKEND_UNAVAILABLE'] })
    f.unchanged();await service.close()
  })

  it('rechecks the control network after an asynchronous policy check without changing any private state', async () => {
    const f = fixture(), service = await f.open()
    vi.mocked(f.dependencies.checkPolicy).mockImplementation(async () => { network.control.mockReturnValue(false);return { state: 'ready', reason_codes: [] } })
    await expect(f.status()).resolves.toMatchObject({ state: 'not_ready', reason_codes: ['CONTROL_UNVERIFIED'] })
    expect(network.backend).not.toHaveBeenCalled();expect(network.uplink).not.toHaveBeenCalled()
    f.unchanged();await service.close()
  })

  it('refuses a new Core start after control protection is lost but keeps read-only repair available', async () => {
    const f = fixture(), service = await f.open();network.control.mockReturnValue(false)
    await expect(f.call(62002, 'start_core')).rejects.toMatchObject({ code: 'NOT_READY' })
    await expect(f.call(62002)).resolves.toMatchObject({ phase: 'idle', work_settled: true })
    expect(f.dependencies.qualifyInstallation).not.toHaveBeenCalled();expect(captured.prepare).not.toHaveBeenCalled()
    f.unchanged();await service.close()
  })

  it('propagates shared ownership loss while resolving unavailable backend identities', async () => {
    const f = fixture(), service = await f.open()
    vi.mocked(f.dependencies.checkPolicy).mockResolvedValue({ state: 'ready', reason_codes: [] })
    vi.mocked(f.dependencies.network.backend).mockImplementation(() => {
      f.assertOwner.mockImplementation(() => { throw new Error('owner revoked') });return null
    })
    await expect(f.status()).rejects.toThrow('owner revoked')
    f.assertOwner.mockReset();f.unchanged();await service.close()
  })

  it.each(['missing', 'corrupt', 'wide', 'binding', 'symlink'])('keeps B available and original A commitments intact when A is %s', async failure => {
    const f = fixture(), a = f.file(0)
    if (failure === 'missing') fs.unlinkSync(a)
    if (failure === 'corrupt') fs.writeFileSync(a, '{private-invalid-record')
    if (failure === 'wide') fs.chmodSync(a, 0o644)
    if (failure === 'binding') f.registry.read.mockReturnValue([{ ...f.accounts[0], home: '/home/replacement' }, f.accounts[1]])
    if (failure === 'symlink') { fs.unlinkSync(a);fs.symlinkSync(f.file(1), a) }
    const service = await f.open()
    expect(service.unavailable_instances).toEqual([{ uid: 62001, reason_code: failure === 'binding' ? 'OWNER_UNVERIFIED' : 'CONTROL_UNVERIFIED' }])
    await expect(f.call(62002)).resolves.toMatchObject({ uid: 62002, phase: 'idle', work_settled: true })
    await expect(f.call(62001)).rejects.toMatchObject({ code: 'NOT_READY' })
    await expect(f.call(62001, 'start_core')).rejects.toMatchObject({ code: 'NOT_READY' })
    expect(captured.prepare).not.toHaveBeenCalled()
    if (failure === 'missing') expect(fs.existsSync(a)).toBe(false)
    if (failure === 'corrupt') expect(fs.readFileSync(a, 'utf8')).toBe('{private-invalid-record')
    if (failure === 'wide') expect(fs.statSync(a).mode & 0o777).toBe(0o644)
    if (failure === 'symlink') expect(fs.lstatSync(a).isSymbolicLink()).toBe(true)

    // Human repair restores only the original record/binding. Revalidation must
    // not restart the service, replay work, clear A's C or touch healthy B.
    if (failure === 'symlink') fs.unlinkSync(a)
    if (failure === 'missing' || failure === 'corrupt' || failure === 'symlink') fs.writeFileSync(a, f.before.get(path.basename(a))!, { mode: 0o600 })
    if (failure === 'wide') fs.chmodSync(a, 0o600)
    f.registry.read.mockReturnValue(f.accounts)
    await expect(f.call(62001)).resolves.toMatchObject({ uid: 62001, phase: 'idle', work_settled: false })
    expect(service.unavailable_instances).toEqual([])
    await expect(f.call(62002)).resolves.toMatchObject({ uid: 62002, phase: 'idle', work_settled: true })
    f.unchanged();expect(captured.prepare).not.toHaveBeenCalled()
    await service.close()
  })

  it('retains an original unknown starting record after revalidation', async () => {
    const f = fixture(), c = f.controls[0], a = f.file(0)
    const original = { ...f.records[0], phase: 'starting', launch: { ...c.launch,
      startup_id: 'd0000000-0000-4000-8000-000000000001', unit: 'crabot-core-d0000000000040008000000000000001.service' } }
    fs.writeFileSync(a, JSON.stringify(original));fs.chmodSync(a, 0o644)
    const service = await f.open()
    fs.chmodSync(a, 0o600)
    await expect(f.call(62001)).resolves.toMatchObject({ phase: 'starting', startup_id: original.launch.startup_id, work_settled: false })
    await expect(f.call(62001, 'start_core')).rejects.toMatchObject({ code: 'NOT_READY' })
    expect(JSON.parse(fs.readFileSync(a, 'utf8'))).toEqual(original)
    f.unchanged();expect(captured.prepare).not.toHaveBeenCalled()
    await service.close()
  })

  it.each(['resource-commitments.json', 'execution-domains.json', 'resource-slots.json'])('keeps shared recovery failure global for %s', async name => {
    const f = fixture();fs.writeFileSync(path.join(f.state, name), '{broken-shared-state')
    await expect(f.open()).rejects.toThrow()
    expect(captured.startup).toBeNull();expect(fs.readFileSync(path.join(f.state, name), 'utf8')).toBe('{broken-shared-state')
  })

  it('rejects ambiguous configured UIDs even when their first record is unavailable', async () => {
    const f = fixture();fs.unlinkSync(f.file(0))
    f.controls[1].account.uid = 62001
    await expect(f.open()).rejects.toMatchObject({ code: 'NOT_READY' })
    expect(captured.startup).toBeNull()
  })

  it('propagates a shared helper dispatcher failure', async () => {
    const f = fixture();captured.supervisor.mockImplementationOnce(() => { throw new Error('unknown original helper dispatch') })
    await expect(f.open()).rejects.toThrow('unknown original helper dispatch')
    expect(captured.startup).toBeNull();f.unchanged()
  })

  it('does not replace a loaded original starting owner with a disk edit', async () => {
    const f = fixture(), c = f.controls[0], a = f.file(0)
    fs.writeFileSync(a, JSON.stringify({ ...f.records[0], phase: 'starting', launch: { ...c.launch,
      startup_id: 'd0000000-0000-4000-8000-000000000001', unit: 'crabot-core-d0000000000040008000000000000001.service' } }))
    const service = await f.open()
    expect(service.unavailable_instances).toEqual([])
    fs.writeFileSync(a, f.before.get(path.basename(a))!)
    await expect(f.call(62001)).resolves.toMatchObject({ phase: 'starting' })
    await expect(f.call(62001, 'start_core')).rejects.toMatchObject({ code: 'NOT_READY' })
    expect(captured.prepare).not.toHaveBeenCalled();f.unchanged()
    await service.close()
  })

  it('does not swallow shared registry or ownership loss as an isolated record error', async () => {
    const f = fixture();f.registry.read.mockImplementation(() => { throw new Error('shared registry unavailable') })
    await expect(f.open()).rejects.toThrow('shared registry unavailable')
    f.registry.read.mockReturnValue(f.accounts)
    const open = fs.openSync
    vi.spyOn(fs, 'openSync').mockImplementation(((...args: Parameters<typeof fs.openSync>) => {
      if (String(args[0]) === f.file(0)) f.assertOwner.mockImplementation(() => { throw new Error('owner revoked') })
      return open(...args)
    }) as typeof fs.openSync)
    fs.chmodSync(f.file(0), 0o644)
    await expect(f.open()).rejects.toThrow('owner revoked')
    expect(captured.startup).toBeNull()
  })
})
