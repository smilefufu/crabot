import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { performance } from 'node:perf_hooks'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { LinuxExecutionResourceHelperPolicy, LinuxExecutionResourceOperationRecord, LinuxExecutionResourceOperationRequest, LinuxExecutionResourceSlot } from './execution-opensandbox-types.js'
import type { ExecutionDomainRecord } from './execution-domain-types.js'
import type { LinuxExecutionControlReclaimRequest, LinuxExecutionControlSlot } from './execution-control-reclaim-types.js'
import type { LinuxExecutionObjectCapacity } from './execution-linux-object-capacity.js'
import { ExecutionControlError } from './execution-control-protocol.js'
import { LinuxExecutionSlots } from './execution-linux-slots.js'
import { LinuxExecutionResourceSupervisor } from './execution-linux-resource-supervisor.js'
import type { ExecutionPlatformState, ExecutionPlatformStateChange } from './execution-platform-state.js'
import type { LinuxExecutionResourcePoolSlot, LinuxExecutionControlPoolRequest, LinuxExecutionControlPoolSlot } from './execution-control-pool-types.js'
import { ExecutionResourceLedger } from './execution-resource-ledger.js'
import { PrivateExecutionJournal } from './private-execution-journal.js'

vi.mock('node:child_process', () => ({ execFile: vi.fn() }))
afterEach(() => { vi.restoreAllMocks() })

function fixture(kind: 'activate' | 'reclaim' = 'activate') {
  vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');vi.spyOn(process, 'getuid').mockReturnValue(0)
  const state = '/var/lib/crabot/operations', mib = 1048576, invocation = 'b'.repeat(32)
  const policy: LinuxExecutionResourceHelperPolicy = { parent: { parent: 'crabot-control-helpers.slice', cgroup_path: '/crabot.slice/crabot-control.slice/crabot-control-helpers.slice',
    memory_bytes: 128 * mib, pids: 32, nano_cpus: 500000000 }, budget: { memory_bytes: 64 * mib, pids: 8, nano_cpus: 250000000, timeout_ms: 5000 },
    max_in_flight: 1, slots_max_bytes: 32768, node_path: '/opt/crabot/bin/node', program_path: '/opt/crabot/core/helper.js',
    node_sha256: createHash('sha256').update('fixed-node').digest('hex'), program_sha256: createHash('sha256').update('fixed-program').digest('hex') }
  const slot: LinuxExecutionResourceSlot = { baseline_id: 'a0000000-0000-4000-8000-000000000001', instance_id: 'a',
    parent: { parent: 'crabot-a-slot.slice', cgroup_path: '/crabot.slice/crabot-a.slice/crabot-a-slot.slice', memory_bytes: 4 * mib, pids: 1, nano_cpus: 500000000 },
    identity: { boot_id: 'f0000000-0000-4000-8000-000000000001', cgroup_inode: '101', invocation_id: 'a'.repeat(32) },
    lease: { lease_id: 'c0000000-0000-4000-8000-000000000001', domain_id: 'd0000000-0000-4000-8000-000000000001',
      owner: { instance_id: 'a', runtime_id: 'one' }, execution_id: 'work', commitment_id: 'held', resources: { memory_bytes: 96 * mib, pids: 16 },
      state: kind === 'activate' ? 'assigned' : 'reclaiming', resource_floor: null } }
  const record: ExecutionDomainRecord = { ...slot.lease!, domain_id: slot.lease!.domain_id, sandbox_id: null, state: 'preparing', stop_requested: false }
  const all = [slot], slots = { snapshot: () => ({ version: 1, slots: structuredClone(all) }), lookup: vi.fn((domain: ExecutionDomainRecord) => {
    const found = all.find(value => value.lease!.domain_id === domain.domain_id)
    return found ? structuredClone(found) : null
  }), persistenceBlocked: false } as unknown as LinuxExecutionSlots
  const files = new Map<string, string>([[policy.node_path, 'fixed-node'], [policy.program_path, 'fixed-program'],
    ['/proc/sys/kernel/random/boot_id', slot.identity.boot_id]])
  const directories = new Set<string>(['/', state, '/run/systemd/transient']), inodes = new Map<string, bigint>()
  const target = '/sys/fs/cgroup' + slot.parent.cgroup_path, parent = '/sys/fs/cgroup' + policy.parent.cgroup_path
  function parents(file: string) { for (let current = file; current !== '/'; current = path.dirname(current)) directories.add(current) }
  for (const value of [state, target, parent, '/run/systemd/transient', '/opt/crabot/bin', '/opt/crabot/core']) parents(value)
  const setLimits = (group: string, memory: number, pids: number, nano = 500000000) => {
    files.set(group + '/memory.max', String(memory));files.set(group + '/memory.swap.max', '0');files.set(group + '/pids.max', String(pids))
    files.set(group + '/cpu.max', String(nano / 10000) + ' 100000');files.set(group + '/memory.current', '0')
    files.set(group + '/cgroup.events', 'populated 0\nfrozen 0');files.set(group + '/cgroup.stat', 'nr_descendants 0\nnr_dying_descendants 0')
  }
  setLimits(parent, policy.parent.memory_bytes, policy.parent.pids)
  setLimits(target, kind === 'activate' ? slot.parent.memory_bytes : 100 * mib, kind === 'activate' ? 1 : 17)
  inodes.set(target, 101n)
  const unitFacts = new Map<string, Record<string, string>>()
  const baseFacts = (unit: string, group: string): Record<string, string> => ({ Id: unit, LoadState: 'loaded', Transient: 'yes',
    FragmentPath: '/run/systemd/transient/' + unit, ControlGroup: group, InvocationID: unit === slot.parent.parent ? slot.identity.invocation_id : invocation,
    Job: '', ActiveState: 'active', SubState: 'active', MemoryMax: files.get('/sys/fs/cgroup' + group + '/memory.max')!,
    MemorySwapMax: '0', TasksMax: files.get('/sys/fs/cgroup' + group + '/pids.max')!, Description: unit })
  unitFacts.set(slot.parent.parent, baseFacts(slot.parent.parent, slot.parent.cgroup_path))
  files.set('/run/systemd/transient/' + slot.parent.parent, '[Slice]')
  let nextInode = 1000n, nextFd = 10, failedPhase: string | null = null, mode: 'success' | 'lost-start' | 'lost-reply' | 'wrong-marker' | 'reclaiming' | 'wrong-invocation' | 'delayed-control-retirement' = 'success'
  const descriptors = new Map<number, { file: string; bytes: Buffer; offset: number }>()
  const commands: Array<{ file: string; args: string[]; options: any }> = [], phases: string[] = []
  let backingStore: ExecutionPlatformState | undefined
  const json = (file: string) => JSON.parse(files.get(file)!)
  const dispatchFile = state + '/slot-dispatch-' + slot.baseline_id + '.json'
  function info(file: string, bigint: boolean) {
    if (!directories.has(file) && !files.has(file)) throw Object.assign(new Error('missing fixture file'), { code: 'ENOENT' })
    if (!inodes.has(file)) inodes.set(file, nextInode++)
    const number = (n: number | bigint) => bigint ? BigInt(n) : Number(n)
    return { uid: number(0), mode: number(directories.has(file) ? file === state ? 0o40700 : 0o40755 : 0o100600),
      dev: number(1), ino: number(inodes.get(file)!), nlink: number(1), size: number(Buffer.byteLength(files.get(file) ?? '')),
      mtimeNs: 10n, ctimeNs: 20n, isFile: () => files.has(file), isDirectory: () => directories.has(file) }
  }
  vi.spyOn(fs, 'realpathSync').mockImplementation(value => String(value))
  vi.spyOn(fs, 'lstatSync').mockImplementation(((file: string, options: any) => info(String(file), options?.bigint === true)) as typeof fs.lstatSync)
  vi.spyOn(fs, 'statSync').mockImplementation(((file: string, options: any) => info(String(file), options?.bigint === true)) as typeof fs.statSync)
  vi.spyOn(fs, 'openSync').mockImplementation((file, flags) => {
    const value = String(file), mask = Number(flags)
    if (mask & fs.constants.O_CREAT) {
      if (files.has(value) && mask & fs.constants.O_EXCL) throw Object.assign(new Error('exists'), { code: 'EEXIST' })
      files.set(value, '')
    }
    info(value, false)
    const fd = nextFd++;descriptors.set(fd, { file: value, bytes: Buffer.from(files.get(value) ?? ''), offset: 0 });return fd
  })
  vi.spyOn(fs, 'fstatSync').mockImplementation(((fd: number, options: any) => info(descriptors.get(fd)!.file, options?.bigint === true)) as typeof fs.fstatSync)
  vi.spyOn(fs, 'readSync').mockImplementation(((fd: number, bytes: Buffer, offset: number, length: number) => {
    const value = descriptors.get(fd)!, count = Math.min(length, value.bytes.length - value.offset)
    value.bytes.copy(bytes, offset, value.offset, value.offset + count);value.offset += count;return count
  }) as typeof fs.readSync)
  vi.spyOn(fs, 'closeSync').mockImplementation(fd => { descriptors.delete(fd) })
  vi.spyOn(fs, 'writeFileSync').mockImplementation((file, bytes) => { files.set(typeof file === 'number' ? descriptors.get(file)!.file : String(file), String(bytes)) })
  vi.spyOn(fs, 'fsyncSync').mockImplementation(() => {})
  vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
    const value = files.get(String(from))!
    if (/\/(?:slot|core)-dispatch-/.test(String(to))) {
      const phase = JSON.parse(value).phase
      if (phase === failedPhase) throw new Error('injected durable stage failure')
      phases.push(phase)
    }
    files.set(String(to), value);files.delete(String(from));inodes.set(String(to), inodes.get(String(from)) ?? nextInode++)
  })
  vi.spyOn(fs, 'unlinkSync').mockImplementation(file => { files.delete(String(file)) })
  vi.mocked(execFile).mockImplementation(((file: string, args: string[], options: unknown, callback: (error: Error | null, stdout: string, stderr: string) => void) => {
    commands.push({ file, args, options })
    try {
      if (file === '/usr/bin/systemd-run') {
        const unit = args.find(value => value.startsWith('--unit='))!.slice(7), requestFile = args[args.length - 1]
        const request = json(requestFile) as LinuxExecutionResourceOperationRequest | LinuxExecutionControlReclaimRequest | LinuxExecutionControlPoolRequest
        const pool = request.kind === 'activate_control' || request.kind === 'park_control'
        const baseline = 'baseline' in request.slot ? request.slot.baseline.baseline_id : request.slot.baseline_id
        const attempt = backingStore ? backingStore.read(pool ? 'pool_control_dispatch' : request.kind === 'reclaim_control' ? 'control_dispatch' : 'work_dispatch', baseline)
          : json(state + (request.kind === 'reclaim_control' ? '/core' : '/slot') + '-dispatch-' + baseline + '.json')
        expect(attempt?.phase).toBe('dispatching')
        if (mode === 'lost-start') return callback(new Error('start outcome unknown'), '', '')
        const own = request.helper, helper: Record<string, string> = { ...baseFacts(unit, own.cgroup_path), ControlGroup: '', Type: 'oneshot', RemainAfterExit: 'yes', Restart: 'no',
          ActiveState: 'active', SubState: 'exited', ExecMainCode: '1', ExecMainStatus: '0', ExecMainPID: '101', Result: 'success',
          MemoryMax: String(own.memory_bytes), MemorySwapMax: '0', TasksMax: String(own.pids) }
        if (pool) {
          const r = request as LinuxExecutionControlPoolRequest, b = r.slot.baseline, active = r.kind === 'activate_control' || mode === 'reclaiming'
          const memory = b.resources.memory_bytes + (active ? b.commitment_resources.memory_bytes : 0), pids = b.resources.pids + (active ? b.commitment_resources.pids : 0)
          const group = '/sys/fs/cgroup' + r.slot.parent.cgroup_path
          setLimits(group, memory, pids)
          const owner = unitFacts.get(r.slot.parent.parent)!
          owner.MemoryMax = String(memory);owner.TasksMax = String(pids)
          owner.Description = mode === 'wrong-marker' ? 'old-operation' : 'crabot-control-pool-operation-' + r.operation_id
          const resultState = mode === 'lost-reply' || mode === 'wrong-marker' ? 'unknown' : mode === 'reclaiming' ? 'reclaiming' : active ? 'active' : 'parked'
          const current = mode === 'reclaiming' ? b.resources.memory_bytes + 4096 : 0
          files.set(group + '/memory.current', String(current))
          if (resultState === 'unknown') { helper.ActiveState = 'failed';helper.SubState = 'failed';helper.ExecMainStatus = '1';helper.Result = 'exit-code' }
          unitFacts.set(unit, helper);files.set('/run/systemd/transient/' + unit, '[Service]')
          files.set(state + '/pool-core-result-' + baseline + '.json', JSON.stringify({ version: 1, operation_id: r.operation_id,
            baseline_id: baseline, lease_id: r.lease.lease_id, helper_invocation_id: invocation, state: resultState, memory_current_bytes: resultState === 'unknown' ? null : current }))
          if (mode === 'wrong-invocation') helper.InvocationID = 'c'.repeat(32)
          return callback(null, '', '')
        }
        if (request.kind === 'reclaim_control') {
          const group = '/sys/fs/cgroup' + request.slot.parent.cgroup_path
          const delayed = mode === 'delayed-control-retirement'
          files.set(group + '/memory.current', '0');files.set(group + '/cgroup.stat', 'nr_descendants 0\nnr_dying_descendants ' + (delayed ? '1' : '0'))
          const unknown = mode === 'lost-reply'
          if (unknown) { helper.ActiveState = 'failed';helper.SubState = 'failed';helper.ExecMainStatus = '1';helper.Result = 'exit-code' }
          unitFacts.set(unit, helper);files.set('/run/systemd/transient/' + unit, '[Service]')
          files.set(state + '/core-result-' + request.slot.baseline_id + '.json', JSON.stringify({ version: 1, operation_id: request.operation_id,
            baseline_id: request.slot.baseline_id, helper_invocation_id: invocation, state: unknown ? 'unknown' : delayed ? 'reclaiming' : 'ready', memory_current_bytes: unknown ? null : 0 }))
          if (mode === 'wrong-invocation') helper.InvocationID = 'c'.repeat(32)
          return callback(null, '', '')
        }
        const memory = request.kind === 'activate' || mode === 'reclaiming' ? 100 * mib : 4 * mib, pids = memory === 4 * mib ? 1 : 17
        setLimits(target, memory, pids)
        const owner = unitFacts.get(slot.parent.parent)!
        owner.MemoryMax = String(memory);owner.TasksMax = String(pids)
        owner.Description = mode === 'wrong-marker' ? 'old-operation' : 'crabot-resource-operation-' + request.operation_id
        const resultState = mode === 'lost-reply' || mode === 'wrong-marker' ? 'unknown' : mode === 'reclaiming' ? 'reclaiming' : request.kind === 'activate' ? 'active' : 'sealed'
        const current = mode === 'reclaiming' ? 8 * mib : 0;files.set(target + '/memory.current', String(current))
        if (resultState === 'unknown') { helper.ActiveState = 'failed';helper.SubState = 'failed';helper.ExecMainStatus = '1';helper.Result = 'exit-code' }
        unitFacts.set(unit, helper);files.set('/run/systemd/transient/' + unit, '[Service]')
        const result = { version: 1, operation_id: request.operation_id, baseline_id: request.slot.baseline_id, lease_id: request.slot.lease!.lease_id,
          helper_invocation_id: invocation, state: resultState, memory_current_bytes: resultState === 'unknown' ? null : current,
          resource_floor: resultState === 'sealed' ? { baseline_id: slot.baseline_id, lease_id: slot.lease!.lease_id, identity: slot.identity,
            limit: { memory_bytes: 4 * mib, pids: 1 }, memory_current_bytes: current } : null }
        files.set(state + '/slot-result-' + request.slot.baseline_id + '.json', JSON.stringify(result))
        if (mode === 'wrong-invocation') helper.InvocationID = 'c'.repeat(32)
        return callback(null, '', '')
      }
      expect(file).toBe('/usr/bin/systemctl')
      const unit = args[args.length - 1], facts = unitFacts.get(unit)
      if (args[0] === 'show') {
        if (!facts) return callback(null, args.filter(value => value.startsWith('--property=')).map(value => {
          const key = value.slice(11), missing: Record<string, string> = { Id: unit, LoadState: 'not-found', ActiveState: 'inactive', Transient: 'no' }
          return key + '=' + (missing[key] ?? '')
        }).join('\n'), '')
        return callback(null, args.filter(value => value.startsWith('--property=')).map(value => value.slice(11))
          .filter(key => facts[key] !== undefined).map(key => key + '=' + facts[key]).join('\n'), '')
      }
      expect(['stop', 'reset-failed']).toContain(args[0])
      if (!facts) return callback(new Error('unit gone'), '', '')
      if (facts.ActiveState !== 'failed' || args[0] === 'reset-failed') {
        files.delete('/run/systemd/transient/' + unit);unitFacts.delete(unit)
      }
      return callback(null, '', '')
    } catch (error) { return callback(error as Error, '', '') }
  }) as typeof execFile)
  const controls: LinuxExecutionControlSlot[] = []
  const open = (store?: ExecutionPlatformState,objects?:LinuxExecutionObjectCapacity,pool?:ConstructorParameters<typeof LinuxExecutionResourceSupervisor>[6]) => {
    backingStore = store;return new LinuxExecutionResourceSupervisor(state, slots, policy, pool ? [] : controls, store,objects,pool)
  }
  return { state, slot, record, slots, policy, files, unitFacts, commands, phases, dispatchFile, json, open,
    mode: (next: typeof mode) => { mode = next }, failPhase: (next: string | null) => { failedPhase = next },
    inode: (value: bigint) => { inodes.set(target, value) }, target,
    control: (index = 1) => {
      const name = index === 1 ? 'a' : 'b'
      const value: LinuxExecutionControlSlot = { baseline_id: 'f0000000-0000-4000-8000-' + String(index).padStart(12, '0'), instance_id: name.repeat(64), uid: 62000 + index,
        parent: { parent: 'crabot-core-' + name + '.slice', cgroup_path: '/crabot.slice/crabot-core.slice/crabot-core-' + name + '.slice', memory_bytes: 16 * mib, pids: 32, nano_cpus: 500000000 },
        identity: { boot_id: slot.identity.boot_id, cgroup_inode: String(302 + index), invocation_id: (index === 1 ? 'd' : 'e').repeat(32) } }
      const group = '/sys/fs/cgroup' + value.parent.cgroup_path
      parents(group);setLimits(group, value.parent.memory_bytes, value.parent.pids);inodes.set(group, BigInt(value.identity.cgroup_inode))
      files.set(group + '/memory.current', '20480');files.set(group + '/cgroup.stat', 'nr_descendants 0\nnr_dying_descendants 1')
      const facts = baseFacts(value.parent.parent, value.parent.cgroup_path);facts.InvocationID = value.identity.invocation_id
      unitFacts.set(value.parent.parent, facts);files.set('/run/systemd/transient/' + value.parent.parent, '[Slice]')
      const coreFile = state + '/core-' + value.baseline_id + '.json'
      files.set(coreFile, JSON.stringify({ version: 1, baseline_id: value.baseline_id, instance_id: value.instance_id, uid: value.uid, phase: 'idle', launch: null, birth: null }))
      controls.push(value)
      return { slot: value, group, coreFile, dispatchFile: state + '/core-dispatch-' + value.baseline_id + '.json' }
    },
    another: () => {
      const other = structuredClone(slot)
      other.baseline_id = 'a0000000-0000-4000-8000-000000000002';other.instance_id = 'b'
      other.lease!.domain_id = 'd0000000-0000-4000-8000-000000000002';other.lease!.owner.instance_id = 'b'
      other.parent.parent = 'crabot-b-slot.slice';other.parent.cgroup_path = '/crabot.slice/crabot-b.slice/crabot-b-slot.slice'
      other.identity.cgroup_inode = '102';other.identity.invocation_id = 'c'.repeat(32)
      const group = '/sys/fs/cgroup' + other.parent.cgroup_path
      parents(group);setLimits(group, other.parent.memory_bytes, other.parent.pids);inodes.set(group, 102n)
      all.push(other)
      return { ...record, domain_id: other.lease!.domain_id, owner: { ...other.lease!.owner } }
    } }
}

function sqliteFixtureStore() {
  const rows = new Map<string, any>(), phases: string[] = []
  let failure: string | undefined, blocked = false
  const store = {
    get persistenceBlocked() { return blocked },
    read: vi.fn((kind: string, key: string) => structuredClone(rows.get(kind + ':' + key) ?? null)),
    list: vi.fn((kind: string) => [...rows].filter(([key, value]) => key.startsWith(kind + ':') && value !== null).map(([, value]) => structuredClone(value))),
    commit: vi.fn((changes: ExecutionPlatformStateChange[]) => {
      for (const change of changes) {
        if (failure === (change.after as { phase?: string })?.phase) { blocked = true;throw new Error('injected SQL commit failure') }
        expect(rows.get(change.kind + ':' + change.key) ?? null).toEqual(change.before)
      }
      for (const change of changes) {
        rows.set(change.kind + ':' + change.key, structuredClone(change.after))
        phases.push((change.after as { phase: string }).phase)
      }
    }),
  } as unknown as ExecutionPlatformState
  return { store, rows, phases, fail: (phase: string) => { failure = phase } }
}

function poolFixture(controlCount = 1) {
  const f = fixture(), sql = sqliteFixtureStore(), control = f.control(), mib = 1048576
  const slot: LinuxExecutionControlPoolSlot = { baseline: { baseline_id: control.slot.baseline_id,
    pool_id: 'e0000000-0000-4000-8000-000000000001', slot_id: 1, kind: 'control',
    resources: { memory_bytes: control.slot.parent.memory_bytes, pids: control.slot.parent.pids }, commitment_resources: { memory_bytes: 64 * mib, pids: 8 } },
    parent: { ...control.slot.parent }, identity: { ...control.slot.identity } }
  const additional = controlCount === 2 ? f.control(2) : undefined
  const positions: LinuxExecutionControlPoolSlot[] = [slot, ...(additional ? [{ baseline: { ...slot.baseline, baseline_id: additional.slot.baseline_id, slot_id: 2 },
    parent: additional.slot.parent, identity: additional.slot.identity }] : [])]
  const ledger = new ExecutionResourceLedger({ memory_bytes: 256 * mib, pids: 128 },
    new Map([[control.slot.instance_id, { memory_bytes: 128 * mib, pids: 64 }], ['b'.repeat(64), { memory_bytes: 128 * mib, pids: 64 }]]),
    undefined, [], undefined, positions.map(value => value.baseline), change => {
      if (change.after) sql.rows.set('pool_lease:' + change.after.lease_id, structuredClone(change.after))
      else sql.rows.delete('pool_lease:' + change.before!.lease_id)
      return true
    })
  const original = ledger.reserveControlSlot(slot.baseline.baseline_id, { instance_id: control.slot.instance_id,
    uid: control.slot.uid, gid: control.slot.uid, boot_id: slot.identity.boot_id, binding_sha256: 'a'.repeat(64),
    startup_id: 'e0000000-0000-4000-8000-000000000002' })
  if (original.status !== 'reserved') throw new Error('Expected original pool control')
  const lease = ledger.commitControlSlot(original.lease)
  sql.rows.set('pool_slot:' + slot.baseline.baseline_id, structuredClone(slot))
  sql.rows.set('pool_baseline:' + slot.baseline.baseline_id, structuredClone(slot.baseline))
  sql.rows.set('core:' + slot.baseline.baseline_id, f.json(control.coreFile))
  let otherLease: typeof lease | undefined
  if (additional) {
    const second = positions[1], reserved = ledger.reserveControlSlot(second.baseline.baseline_id, { instance_id: additional.slot.instance_id,
      uid: additional.slot.uid, gid: additional.slot.uid, boot_id: second.identity.boot_id, binding_sha256: 'b'.repeat(64),
      startup_id: 'e0000000-0000-4000-8000-000000000003' })
    if (reserved.status !== 'reserved') throw new Error('Expected second original control')
    otherLease = ledger.commitControlSlot(reserved.lease)
    sql.rows.set('pool_slot:' + second.baseline.baseline_id, structuredClone(second))
    sql.rows.set('pool_baseline:' + second.baseline.baseline_id, structuredClone(second.baseline))
    sql.rows.set('core:' + second.baseline.baseline_id, f.json(additional.coreFile))
  }
  const open = (objects?: LinuxExecutionObjectCapacity, store = sql.store) => f.open(store, objects, { slots: positions, ledger })
  const replace = () => {
    ledger.releaseControlSlot(lease, 'stopped')
    const next = ledger.reserveControlSlot(slot.baseline.baseline_id, { instance_id: 'b'.repeat(64), uid: 62002, gid: 62002,
      boot_id: slot.identity.boot_id, binding_sha256: 'b'.repeat(64), startup_id: 'e0000000-0000-4000-8000-000000000003' })
    if (next.status !== 'reserved') throw new Error('Expected replacement pool control')
    ledger.commitControlSlot(next.lease)
    sql.rows.set('core:' + slot.baseline.baseline_id, { version: 1, baseline_id: slot.baseline.baseline_id,
      instance_id: 'b'.repeat(64), uid: 62002, phase: 'idle', launch: null, birth: null })
    return next.lease
  }
  return { ...f, sql, poolSlot: slot, lease, otherLease, ledger, open, replace, group: control.group,
    dispatch: () => sql.rows.get('pool_control_dispatch:' + slot.baseline.baseline_id) }
}

function workPoolFixture() {
  const f = fixture(), sql = sqliteFixtureStore(), mib = 1048576
  const configured: LinuxExecutionResourcePoolSlot = { baseline: { baseline_id: f.slot.baseline_id,
    pool_id: 'e0000000-0000-4000-8000-000000000001', slot_id: 1, kind: 'work',
    resources: { memory_bytes: f.slot.parent.memory_bytes, pids: f.slot.parent.pids }, commitment_resources: f.slot.lease!.resources },
    parent: f.slot.parent, identity: f.slot.identity }
  const ledger = new ExecutionResourceLedger({ memory_bytes: 512 * mib, pids: 128 },
    new Map([['a', { memory_bytes: 256 * mib, pids: 64 }], ['b', { memory_bytes: 256 * mib, pids: 64 }]]), undefined, [], undefined,
    [configured.baseline], change => {
      if (change.after) sql.rows.set('pool_lease:' + change.after.lease_id, structuredClone(change.after))
      else sql.rows.delete('pool_lease:' + change.before!.lease_id)
      if (change.commitment?.after) sql.rows.set('commitment:' + change.commitment.after.commitment_id, structuredClone(change.commitment.after))
      else if (change.commitment?.before) sql.rows.delete('commitment:' + change.commitment.before.commitment_id)
      return true
    })
  const take = (instance_id = 'a', uid = 62001) => {
    const held = ledger.reserveWorkSlot(configured.baseline.baseline_id, { owner: { instance_id, runtime_id: 'one' }, uid, gid: uid,
      boot_id: configured.identity.boot_id, binding_sha256: instance_id.repeat(64), domain_id: 'd0000000-0000-4000-8000-' + (instance_id === 'a' ? '000000000001' : '000000000002'), execution_id: 'work' })
    if (held.status !== 'reserved') throw new Error('Expected original work pool lease')
    ledger.commit(held.commitment)
    f.slot.instance_id = instance_id
    f.slot.lease = { lease_id: held.lease.lease_id, domain_id: held.lease.domain_id, owner: held.lease.owner,
      execution_id: held.lease.execution_id, commitment_id: held.lease.commitment_id, resources: held.commitment.resources, state: 'assigned', resource_floor: null }
    const record: ExecutionDomainRecord = { domain_id: held.lease.domain_id, owner: held.lease.owner, execution_id: held.lease.execution_id,
      commitment_id: held.lease.commitment_id, sandbox_id: null, state: 'preparing', stop_requested: false }
    sql.rows.set('work_slot:' + configured.baseline.baseline_id, structuredClone(f.slot))
    sql.rows.set('domain:' + record.domain_id, structuredClone(record))
    return { ...held, record }
  }
  const first = take()
  sql.rows.set('pool_slot:' + configured.baseline.baseline_id, structuredClone(configured))
  sql.rows.set('pool_baseline:' + configured.baseline.baseline_id, structuredClone(configured.baseline))
  f.slots.poolSlots = () => [structuredClone(configured)]
  const open = (objects?: LinuxExecutionObjectCapacity) => f.open(sql.store, objects, { slots: [], ledger })
  const returnC = (floor: NonNullable<LinuxExecutionResourceOperationRecord['observed_result']>['resource_floor']) => {
    f.slot.lease!.state = 'sealed';f.slot.lease!.resource_floor = floor
    first.record.state = 'stopped';first.record.stop_requested = true
    sql.rows.set('domain:' + first.record.domain_id, structuredClone(first.record))
    sql.rows.set('work_slot:' + configured.baseline.baseline_id, structuredClone(f.slot))
    ledger.releaseWorkSlot(first.lease, 'stopped')
  }
  return { ...f, sql, ledger, configured, first, take, returnC, open,
    dispatch: () => sql.rows.get('work_dispatch:' + configured.baseline.baseline_id) as LinuxExecutionResourceOperationRecord }
}

describe('read-only helper retirement for original metadata; native lifecycle seams', () => {
  it('checks the original retired helper without dispatch, reset, repayment or journal writes', async () => {
    const f=fixture('reclaim'),supervisor=f.open()
    await supervisor.run(f.record,'reclaim')
    const before=f.commands.length,phases=[...f.phases]
    await expect(supervisor.assertRetired({...f.record,state:'stopped'})).resolves.toBeUndefined()
    expect(f.commands.slice(before).every(c=>c.file==='/usr/bin/systemctl'&&c.args[0]==='show')).toBe(true)
    expect(f.phases).toEqual(phases)
  })

  it.each(['prepared','confirmed'] as const)('retains a %s original helper even when its unit is absent', async phase => {
    const f=fixture('reclaim');await f.open().run(f.record,'reclaim')
    const raw=f.json(f.dispatchFile);raw.phase=phase
    if(phase==='prepared'){raw.helper_invocation_id=null;raw.helper_exit=null;raw.observed_result=null}
    f.files.set(f.dispatchFile,JSON.stringify(raw)+'\n')
    const supervisor=f.open(),before=f.commands.length
    await expect(supervisor.assertRetired({...f.record,state:'stopped'})).rejects.toThrow('OUTCOME_UNKNOWN')
    expect(f.commands).toHaveLength(before)
  })

  it('refuses a retained systemd job or replacement helper without stopping it', async () => {
    const f=fixture('reclaim'),supervisor=f.open();await supervisor.run(f.record,'reclaim')
    const request=f.json(f.dispatchFile).request,before=f.commands.length
    f.unitFacts.set(request.helper.unit,{Id:request.helper.unit,LoadState:'not-found',Job:'22',Transient:'no'})
    await expect(supervisor.assertRetired({...f.record,state:'stopped'})).rejects.toThrow('OUTCOME_UNKNOWN')
    expect(f.commands.slice(before).every(c=>c.args[0]==='show')).toBe(true)
  })

  it('does not use another domain helper as permission or try to retire that helper', async () => {
    const f=fixture('reclaim'),supervisor=f.open();await supervisor.run(f.record,'reclaim')
    const raw=f.json(f.dispatchFile),before=f.commands.length
    raw.phase='confirmed';f.files.set(f.dispatchFile,JSON.stringify(raw)+'\n')
    const other={...f.record,state:'stopped' as const,domain_id:'d0000000-0000-4000-8000-000000000002',
      owner:{instance_id:'b',runtime_id:'two'},commitment_id:'other',execution_id:'other'}
    await expect(f.open().assertRetired(other)).resolves.toBeUndefined()
    expect(f.commands).toHaveLength(before)
  })

  it('keeps control helpers outside the work-domain retirement proof',async()=>{
    const f=fixture('reclaim'),control=f.control(),supervisor=f.open()
    await supervisor.prepareControl(control.slot.baseline_id)
    await supervisor.run(f.record,'reclaim')
    const before=f.commands.length
    await expect(supervisor.assertRetired({...f.record,state:'stopped'})).resolves.toBeUndefined()
    const queried=f.commands.slice(before)
    expect(queried.every(c=>c.args[0]==='show')).toBe(true)
    expect(queried.every(c=>!c.args.includes(f.json(control.dispatchFile).request.helper.unit))).toBe(true)
  })
})

describe('qualified original helper receipt cache; native lifecycle seams', () => {
  function original(kind: 'work' | 'control' | 'pool') {
    if (kind === 'pool') {
      const f = poolFixture(), used = f.ledger.used()
      return { ...f, run: (s: LinuxExecutionResourceSupervisor) => s.runControlPool(f.lease, 'activate_control'),
        reconcile: (s: LinuxExecutionResourceSupervisor) => s.reconcileControlPool(f.lease.baseline_id),
        row: f.dispatch, file: f.state + '/pool-core-result-' + f.lease.baseline_id + '.json', used: () => expect(f.ledger.used()).toEqual(used) }
    }
    const f = fixture(), control = kind === 'control' ? f.control() : null
    return { ...f, run: (s: LinuxExecutionResourceSupervisor) => control ? s.prepareControl(control.slot.baseline_id) : s.run(f.record, 'activate'),
      reconcile: (s: LinuxExecutionResourceSupervisor) => control ? s.reconcileControl(control.slot.baseline_id) : s.reconcile(f.record),
      row: () => f.json(control?.dispatchFile ?? f.dispatchFile),
      file: f.state + (control ? '/core-result-' + control.slot.baseline_id : '/slot-result-' + f.slot.baseline_id) + '.json', used: () => {} }
  }

  it.each(['work', 'control', 'pool'] as const)('republishes %s bytes only after the original helper is wholly collected, before retired publication', async kind => {
    const f = original(kind), publish = PrivateExecutionJournal.prototype.republish, seen: string[] = []
    vi.spyOn(PrivateExecutionJournal.prototype, 'republish').mockImplementation(function (this: PrivateExecutionJournal<unknown>) {
      const row = f.row(), file = '/run/systemd/transient/' + row.request.helper.unit, bytes = f.files.get(f.file)!
      expect(row.phase).toBe('confirmed');expect(f.files.has(file)).toBe(false);expect(f.unitFacts.has(row.request.helper.unit)).toBe(false)
      publish.call(this);expect(f.files.get(f.file)).toBe(bytes);seen.push(bytes)
    })
    await f.run(f.open())
    expect(seen).toHaveLength(1);expect(f.row().phase).toBe('retired');f.used()
  })

  it.each(['work', 'control', 'pool'] as const)('reopens retired %s results once per original operation without another helper or accounting change', async kind => {
    const f = original(kind);await f.run(f.open())
    const bytes = f.files.get(f.file), publish = vi.spyOn(PrivateExecutionJournal.prototype, 'republish'), reopened = f.open()
    await f.reconcile(reopened);await f.reconcile(reopened)
    expect(publish).toHaveBeenCalledOnce();expect(f.files.get(f.file)).toBe(bytes);f.used()
    expect(f.commands.filter(call => call.file === '/usr/bin/systemd-run')).toHaveLength(1)
  })

  it.each(['work', 'control', 'pool'] as const)('retains confirmed %s and C on receipt I/O failure; restart resumes only original metadata', async kind => {
    const f = original(kind), supervisor = f.open()
    const publish = vi.spyOn(PrivateExecutionJournal.prototype, 'republish').mockImplementationOnce(() => { throw new Error('lost receipt fsync') })
    await expect(f.run(supervisor)).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' })
    expect(supervisor.persistenceBlocked).toBe(true);expect(f.row().phase).toBe('confirmed');f.used()
    publish.mockRestore();await f.reconcile(f.open())
    expect(f.row().phase).toBe('retired');f.used()
    expect(f.commands.filter(call => call.file === '/usr/bin/systemd-run')).toHaveLength(1)
  })

  it.each(['pending', 'operation', 'invocation', 'lease', 'missing', 'extra'] as const)('leaves an ineligible %s result untouched instead of fabricating a new result', async mode => {
    const f = fixture();await f.open().run(f.record, 'activate')
    const file = f.state + '/slot-result-' + f.slot.baseline_id + '.json', raw = f.json(file)
    if (mode === 'pending') { raw.state = 'pending';raw.helper_invocation_id = null;raw.memory_current_bytes = null }
    if (mode === 'operation') raw.operation_id = 'a0000000-0000-4000-8000-000000000099'
    if (mode === 'invocation') raw.helper_invocation_id = 'c'.repeat(32)
    if (mode === 'lease') raw.lease_id = 'a0000000-0000-4000-8000-000000000099'
    if (mode === 'extra') raw.untrusted = true
    if (mode === 'missing') f.files.delete(file);else f.files.set(file, JSON.stringify(raw))
    const bytes = f.files.get(file), publish = vi.spyOn(PrivateExecutionJournal.prototype, 'republish')
    await f.open().reconcile(f.record)
    expect(publish).not.toHaveBeenCalled();expect(f.files.get(file)).toBe(bytes)
  })

  it.each(['boot', 'inode', 'parent-invocation'] as const)('does not republish across changed Native %s identity', async mode => {
    const f = fixture();await f.open().run(f.record, 'activate')
    if (mode === 'boot') f.files.set('/proc/sys/kernel/random/boot_id', 'e0000000-0000-4000-8000-000000000099')
    if (mode === 'inode') f.inode(999n)
    if (mode === 'parent-invocation') f.unitFacts.get(f.slot.parent.parent)!.InvocationID = '9'.repeat(32)
    const publish = vi.spyOn(PrivateExecutionJournal.prototype, 'republish')
    await f.open().reconcile(f.record)
    expect(publish).not.toHaveBeenCalled()
  })

  it('does not mistake missing artifacts for an absent pending systemd job', async () => {
    const f = fixture();await f.open().run(f.record, 'activate')
    const row = f.json(f.dispatchFile)
    f.unitFacts.set(row.request.helper.unit, { Id: row.request.helper.unit, LoadState: 'loaded', Transient: 'yes',
      FragmentPath: '', ControlGroup: '', InvocationID: row.helper_invocation_id, Job: '42', ActiveState: 'activating',
      SubState: 'start', MemoryMax: '', MemorySwapMax: '', TasksMax: '', Description: '', Type: '', RemainAfterExit: '',
      Restart: '', ExecMainCode: '', ExecMainStatus: '', ExecMainPID: '', Result: '' })
    const publish = vi.spyOn(PrivateExecutionJournal.prototype, 'republish')
    await expect(f.open().reconcile(f.record)).rejects.toThrow('OUTCOME_UNKNOWN')
    expect(publish).not.toHaveBeenCalled();expect(f.json(f.dispatchFile)).toEqual(row)
  })

  it('does not rewrite the old renter result once replacement control C has already been reserved', async () => {
    const f = poolFixture();await f.open().runControlPool(f.lease, 'activate_control')
    f.replace()
    const publish = vi.spyOn(PrivateExecutionJournal.prototype, 'republish'), raw = f.files.get(f.state + '/pool-core-result-' + f.lease.baseline_id + '.json')
    await f.open().reconcileControlPool(f.lease.baseline_id)
    expect(publish).not.toHaveBeenCalled();expect(f.files.get(f.state + '/pool-core-result-' + f.lease.baseline_id + '.json')).toBe(raw)
  })

  it('adopts the sealed old work receipt after original C return without changing the stopped domain or B', async () => {
    const f = workPoolFixture(), supervisor = f.open()
    await supervisor.run(f.first.record, 'activate');f.slot.lease!.state = 'reclaiming'
    const sealed = await supervisor.run(f.first.record, 'reclaim');f.returnC(sealed.resource_floor)
    const before = structuredClone([...f.sql.rows]), used = f.ledger.used(), publish = vi.spyOn(PrivateExecutionJournal.prototype, 'republish')
    await f.open().reconcile(f.first.record)
    expect(publish).toHaveBeenCalledOnce();expect([...f.sql.rows]).toEqual(before);expect(f.ledger.used()).toEqual(used)
  })

  it('skips a live permanent Core receipt while admitting an independent work helper', async () => {
    const f = fixture(), control = f.control(), supervisor = f.open()
    await supervisor.prepareControl(control.slot.baseline_id)
    const core = f.json(control.coreFile);core.phase = 'running';f.files.set(control.coreFile, JSON.stringify(core))
    const publish = vi.spyOn(PrivateExecutionJournal.prototype, 'republish')
    await f.open().run(f.record, 'activate')
    expect(publish).toHaveBeenCalledOnce() // Only the new work result; never the live Core's old receipt.
  })

  it('does not let a delayed old receipt callback rewrite or return the next operation result', async () => {
    const f = fixture();await f.open().run(f.record, 'activate')
    const old = f.json(f.dispatchFile), reopened = f.open(), execute = vi.mocked(execFile).getMockImplementation()!
    let release: (() => void) | undefined
    vi.mocked(execFile).mockImplementation(((file: string, args: string[], options: any, callback: any) => {
      if (args[0] === 'show' && args.at(-1) === old.request.helper.unit && !release) {
        release = () => (execute as any)(file, args, options, callback);return
      }
      ;(execute as any)(file, args, options, callback)
    }) as typeof execFile)
    const pending = reopened.reconcile(f.record).catch(error => error)
    await vi.waitFor(() => expect(release).toBeTypeOf('function'))
    await reopened.run(f.record, 'activate')
    const latest = f.json(f.dispatchFile), bytes = f.files.get(f.state + '/slot-result-' + f.slot.baseline_id + '.json')
    expect(latest.request.operation_id).not.toBe(old.request.operation_id)
    release!();expect(await pending).toHaveProperty('code', 'OUTCOME_UNKNOWN')
    expect(f.json(f.dispatchFile)).toEqual(latest);expect(f.files.get(f.state + '/slot-result-' + f.slot.baseline_id + '.json')).toBe(bytes)
  })

  it('reissues eligible retired receipts before the original Native capacity check and still refuses when capacity remains full', async () => {
    const f = fixture(), control = f.control();await f.open().prepareControl(control.slot.baseline_id)
    let adopted = false
    const publish = PrivateExecutionJournal.prototype.republish
    vi.spyOn(PrivateExecutionJournal.prototype, 'republish').mockImplementation(function (this: PrivateExecutionJournal<unknown>) { adopted = true;publish.call(this) })
    const objects = { inventory: vi.fn(), verify: vi.fn(async () => {
      expect(adopted).toBe(true);throw new ExecutionControlError('CAPACITY_WAIT')
    }) }
    await expect(f.open(undefined, objects as unknown as LinuxExecutionObjectCapacity).run(f.record, 'activate')).rejects.toThrow('CAPACITY_WAIT')
    expect(f.commands.filter(call => call.file === '/usr/bin/systemd-run')).toHaveLength(1)
    expect(f.json(control.dispatchFile).phase).toBe('retired')
  })
})

describe('pooled work through the original shared supervisor; OS/SQL persistence seams', () => {
  it('refuses an orphan helper dispatch whose original work metadata cannot be identified', async () => {
    const f = workPoolFixture();await f.open().run(f.first.record, 'activate')
    f.sql.rows.delete('work_slot:' + f.configured.baseline.baseline_id)
    expect(() => f.open()).toThrow('NOT_READY')
  })

  it('captures the full original pool lease and fixed slot, using the same finite helper journal', async () => {
    const f = workPoolFixture(), result = await f.open().run(f.first.record, 'activate')
    expect(result.state).toBe('active');expect(f.dispatch().request.pool_lease).toEqual(f.first.lease)
    expect(f.sql.phases).toEqual(['prepared', 'dispatching', 'confirmed', 'retired'])
    expect(f.ledger.snapshot().commitments).toHaveLength(1)
  })

  it('does not dispatch a new activation with unknown C', async () => {
    const f = workPoolFixture();f.ledger.markUnknown(f.first.commitment)
    await expect(f.open().run(f.first.record, 'activate')).rejects.toThrow('OUTCOME_UNKNOWN')
    expect(f.commands.some(call => call.file === '/usr/bin/systemd-run')).toBe(false)
  })

  it('recovers an unknown original attempt without replaying helper or releasing C', async () => {
    const f = workPoolFixture(), supervisor = f.open();f.mode('lost-start')
    await expect(supervisor.run(f.first.record, 'activate')).rejects.toThrow('OUTCOME_UNKNOWN')
    f.ledger.markUnknown(f.first.commitment)
    await expect(f.open().reconcile(f.first.record)).rejects.toThrow('OUTCOME_UNKNOWN')
    expect(f.commands.filter(call => call.file === '/usr/bin/systemd-run')).toHaveLength(1)
    expect(f.ledger.snapshot().leases).toHaveLength(1)
  })

  it('uses the prior original captured lease only for B-cache reclaim after actual C return', async () => {
    const f = workPoolFixture(), supervisor = f.open()
    await supervisor.run(f.first.record, 'activate');f.slot.lease!.state = 'reclaiming'
    const sealed = await supervisor.run(f.first.record, 'reclaim');f.returnC(sealed.resource_floor)
    const used = f.ledger.used(), reopened = f.open()
    f.slot.lease!.state = 'reclaiming'
    expect((await reopened.run(f.first.record, 'reclaim')).state).toBe('sealed')
    expect(f.dispatch().request.pool_lease).toEqual(f.first.lease);expect(f.ledger.used()).toEqual(used)
    expect(f.ledger.snapshot().leases).toEqual([])
  })

  it('never captures a missing historical lease or another UID replacement for stale cache work', async () => {
    const f = workPoolFixture(), supervisor = f.open()
    await supervisor.run(f.first.record, 'activate');f.slot.lease!.state = 'reclaiming'
    const sealed = await supervisor.run(f.first.record, 'reclaim');f.returnC(sealed.resource_floor)
    // Fault seam: book replacement before old work metadata retirement. No valid allocator may do this.
    const old = structuredClone(f.slot), next = f.take('b', 62002)
    Object.assign(f.slot, old);f.slot.lease!.state = 'reclaiming'
    await expect(supervisor.run(f.first.record, 'reclaim')).rejects.toThrow()
    expect(f.ledger.snapshot().leases[0].lease_id).toBe(next.lease.lease_id)
    expect(f.commands.filter(call => call.file === '/usr/bin/systemd-run')).toHaveLength(2)
  })

  it('loads a retired old-renter dispatch for the same fixed Native slot without granting it replacement authority', async () => {
    const f = workPoolFixture(), supervisor = f.open()
    await supervisor.run(f.first.record, 'activate');f.slot.lease!.state = 'reclaiming'
    const sealed = await supervisor.run(f.first.record, 'reclaim');f.returnC(sealed.resource_floor)
    const next = f.take('b', 62002), reopened = f.open()
    expect(await reopened.reconcile(next.record)).toBeNull()
    await expect(reopened.verifyActive(f.first.record)).rejects.toThrow('OUTCOME_UNKNOWN')
    expect((await reopened.run(next.record, 'activate')).state).toBe('active')
    expect(f.dispatch().request.pool_lease?.uid).toBe(62002)
  })
})

describe('pool control through the original shared helper supervisor (OS/SQL seams)', () => {
  it('rejects a different actual kernel before preparing or issuing any pool helper',async()=>{
    const f=poolFixture(),used=f.ledger.used()
    f.files.set('/proc/sys/kernel/random/boot_id','f0000000-0000-4000-8000-000000000099')
    await expect(f.open().runControlPool(f.lease,'activate_control')).rejects.toThrow('OUTCOME_UNKNOWN')
    expect(f.dispatch()).toBeUndefined();expect(f.ledger.used()).toEqual(used)
  })

  it.each(['within_deadline', 'after_deadline'] as const)('waits before preparing the second control helper until the first original helper is retired: %s', async timing => {
    const f = poolFixture(2)
    const clock = vi.spyOn(performance, 'now').mockReturnValue(0)
    let release!: () => void, entered!: () => void
    const ready = new Promise<void>(resolve => { entered = resolve })
    const objects = { inventory: vi.fn(), verifyHelperLaunch: vi.fn(), verify: vi.fn(async () => {}) }
    objects.verify.mockImplementationOnce(async () => { entered();await new Promise<void>(resolve => { release = resolve }) })
    const supervisor = f.open(objects as unknown as LinuxExecutionObjectCapacity), used = f.ledger.used()
    const first = supervisor.runControlPool(f.lease, 'activate_control')
    await ready
    let state = 'waiting'
    const second = supervisor.runControlPool(f.otherLease!, 'activate_control').then(result => { state = result.state;return result }, error => { state = error.code;throw error })
    void second.catch(() => {})
    try {
      await new Promise(resolve => setTimeout(resolve, 20))
      expect(state).toBe('waiting')
      expect(f.sql.rows.has('pool_control_dispatch:' + f.otherLease!.baseline_id)).toBe(false)
    } finally { release() }
    expect((await first).state).toBe('active')
    if (timing === 'after_deadline') {
      clock.mockReturnValue(f.policy.budget.timeout_ms + 7000)
      await expect(second).rejects.toThrow('CAPACITY_WAIT')
      expect(f.sql.rows.has('pool_control_dispatch:' + f.otherLease!.baseline_id)).toBe(false)
    } else expect((await second).state).toBe('active')
    expect(f.commands.filter(call => call.file === '/usr/bin/systemd-run')).toHaveLength(timing === 'within_deadline' ? 2 : 1)
    expect(f.sql.phases).toEqual(Array.from({ length: timing === 'within_deadline' ? 2 : 1 }, () => ['prepared', 'dispatching', 'confirmed', 'retired']).flat())
    expect(f.ledger.used()).toEqual(used)
  })

  it('times out before preparing a new helper while an original unknown work helper retains the shared quota', async () => {
    const f = poolFixture(), supervisor = f.open(), used = f.ledger.used()
    f.mode('lost-start');await expect(supervisor.run(f.record, 'activate')).rejects.toThrow('OUTCOME_UNKNOWN')
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const clock = vi.spyOn(performance, 'now').mockReturnValue(0)
    try {
      let state = 'waiting'
      const pending = supervisor.runControlPool(f.lease, 'activate_control').catch(error => { state = error.code;return error })
      await vi.advanceTimersByTimeAsync(1);expect(state).toBe('waiting')
      clock.mockReturnValue(f.policy.budget.timeout_ms + 7000)
      await vi.advanceTimersByTimeAsync(50)
      expect((await pending).code).toBe('CAPACITY_WAIT')
      expect(f.sql.rows.has('pool_control_dispatch:' + f.lease.baseline_id)).toBe(false)
      expect(f.commands.filter(call => call.file === '/usr/bin/systemd-run')).toHaveLength(1)
      expect(f.ledger.used()).toEqual(used)
    } finally { vi.useRealTimers() }
  })

  it.each(['request', 'lease'] as const)('rejects a changed original %s during helper-quota waiting without a new dispatch', async changed => {
    const f = poolFixture(), supervisor = f.open()
    f.mode('lost-start');await expect(supervisor.run(f.record, 'activate')).rejects.toThrow('OUTCOME_UNKNOWN')
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      let current = true, state = 'waiting'
      const pending = supervisor.runControlPool(f.lease, 'activate_control', () => { if (!current) throw new Error('original request revoked') })
        .catch(error => { state = 'rejected';return error })
      await vi.advanceTimersByTimeAsync(1);expect(state).toBe('waiting')
      if (changed === 'request') current = false
      else f.replace() // Trusted-observer fault seam; not native exit evidence.
      const after = f.ledger.snapshot()
      await vi.advanceTimersByTimeAsync(50);expect(await pending).toBeInstanceOf(Error)
      expect(f.sql.rows.has('pool_control_dispatch:' + f.lease.baseline_id)).toBe(false)
      expect(f.commands.filter(call => call.file === '/usr/bin/systemd-run')).toHaveLength(1)
      expect(f.ledger.snapshot()).toEqual(after)
    } finally { vi.useRealTimers() }
  })

  it('rechecks the original request after asynchronous object verification and never dispatches a revoked prepared operation', async () => {
    const f = poolFixture()
    let release!: () => void, entered!: () => void, current = true
    const ready = new Promise<void>(resolve => { entered = resolve })
    const objects = { inventory: vi.fn(), verifyHelperLaunch: vi.fn(), verify: vi.fn(async () => {}) }
    objects.verify.mockImplementationOnce(async () => { entered();await new Promise<void>(resolve => { release = resolve }) })
    const supervisor = f.open(objects as unknown as LinuxExecutionObjectCapacity)
    const pending = supervisor.runControlPool(f.lease, 'activate_control', () => { if (!current) throw new Error('original request revoked') })
    void pending.catch(() => {})
    await ready;current = false;release()
    await expect(pending).rejects.toThrow('original request revoked')
    expect(f.dispatch().phase).toBe('prepared');expect(f.commands.filter(call => call.file === '/usr/bin/systemd-run')).toHaveLength(0)
    expect(await supervisor.reconcileControlPool(f.lease.baseline_id)).toBeNull()
    expect(f.dispatch().phase).toBe('retired');expect(f.ledger.snapshot().leases).toHaveLength(1)
  })

  it('counts a physical pool work position once when its current work record is also present', async () => {
    const f = poolFixture(), snapshot = f.ledger.snapshot.bind(f.ledger)
    vi.spyOn(f.ledger, 'snapshot').mockImplementation(() => ({ ...snapshot(), pool_baselines: [...snapshot().pool_baselines,
      { baseline_id: f.slot.baseline_id, pool_id: 'e0000000-0000-4000-8000-000000000004', slot_id: 1, kind: 'work',
        resources: { memory_bytes: f.slot.parent.memory_bytes, pids: f.slot.parent.pids }, commitment_resources: f.slot.lease!.resources }] }))
    const objects = { inventory: vi.fn((work, controls, helpers) => {
      if (work !== 1 || controls !== 1 || helpers !== 1) throw new ExecutionControlError('NOT_READY')
    }), verify: vi.fn(async () => {}), verifyHelperLaunch: vi.fn() } as unknown as LinuxExecutionObjectCapacity
    const result = await f.open(objects).runControlPool(f.lease, 'activate_control')
    expect(result.state).toBe('active')
  })

  it('refuses the legacy permanent-control provisioner after pool configuration is selected', () => {
    const f = poolFixture(), supervisor = f.open()
    expect(() => supervisor.stageControl(f.control().slot, [])).toThrow('NOT_READY')
    expect(f.commands).toEqual([])
  })

  it('serializes a fresh cached observation with a park of the same original control lease', async () => {
    const f = poolFixture(), objects = { inventory: vi.fn(), verify: vi.fn(async () => {}), verifyHelperLaunch: vi.fn() }
    const supervisor = f.open(objects as unknown as LinuxExecutionObjectCapacity)
    await supervisor.runControlPool(f.lease, 'activate_control')
    let release!: () => void, entered!: () => void
    const waiting = new Promise<void>(resolve => { entered = resolve })
    objects.verify.mockImplementationOnce(async () => { entered(); await new Promise<void>(resolve => { release = resolve }) })
    const observing = supervisor.runControlPool(f.lease, 'activate_control')
    await waiting
    f.ledger.markControlSlotUnknown(f.lease)
    await expect(supervisor.runControlPool(f.lease, 'park_control')).rejects.toThrow('OUTCOME_UNKNOWN')
    objects.verify.mockImplementation(async () => {}); release()
    expect((await observing).state).toBe('active')
    expect(f.commands.filter(c => c.file === '/usr/bin/systemd-run')).toHaveLength(1)
    expect(f.ledger.snapshot().leases[0].state).toBe('unknown')
  })

  it('rechecks the native target after object-capacity observation before reusing a cached result', async () => {
    const f = poolFixture(), objects = { inventory: vi.fn(), verify: vi.fn(async () => {}), verifyHelperLaunch: vi.fn() }
    const supervisor = f.open(objects as unknown as LinuxExecutionObjectCapacity)
    await supervisor.runControlPool(f.lease, 'activate_control')
    objects.verify.mockImplementation(async () => { f.files.set(f.group + '/cgroup.events', 'populated 1\nfrozen 0') })
    await expect(supervisor.runControlPool(f.lease, 'activate_control')).rejects.toThrow('OUTCOME_UNKNOWN')
    expect(f.commands.filter(c => c.file === '/usr/bin/systemd-run')).toHaveLength(1)
    expect(f.ledger.snapshot().leases).toHaveLength(1)
  })

  it('publishes prepared/dispatching before the fixed helper and retires it after native target observation', async () => {
    const f = poolFixture(), supervisor = f.open(), used = f.ledger.used()
    const result = await supervisor.runControlPool(f.lease, 'activate_control')
    expect(result.state).toBe('active')
    expect(f.sql.phases).toEqual(['prepared', 'dispatching', 'confirmed', 'retired'])
    expect(f.dispatch().request.lease.lease_id).toBe(f.lease.lease_id)
    expect(f.commands.filter(c => c.file === '/usr/bin/systemd-run')).toHaveLength(1)
    expect(f.commands.find(c => c.file === '/usr/bin/systemd-run')!.args.at(-1)).toBe(f.state + '/pool-core-operation-' + f.lease.baseline_id + '.json')
    expect(f.unitFacts.has(f.dispatch().request.helper.unit)).toBe(false)
    expect(f.ledger.used()).toEqual(used)
    expect((await supervisor.runControlPool(f.lease, 'activate_control')).state).toBe('active')
    expect(f.commands.filter(c => c.file === '/usr/bin/systemd-run')).toHaveLength(1)
  })

  it('requires unknown C to park and retains the charge even after an independently retired parked helper', async () => {
    const f = poolFixture(), supervisor = f.open()
    await supervisor.runControlPool(f.lease, 'activate_control')
    await expect(supervisor.runControlPool(f.lease, 'park_control')).rejects.toThrow('NOT_READY')
    f.ledger.markControlSlotUnknown(f.lease)
    const used = f.ledger.used(), result = await supervisor.runControlPool(f.lease, 'park_control')
    expect(result.state).toBe('parked'); expect(f.dispatch().phase).toBe('retired')
    expect(f.files.get(f.group + '/memory.max')).toBe(String(f.poolSlot.parent.memory_bytes))
    expect(f.ledger.used()).toEqual(used); expect(f.ledger.snapshot().leases[0]).toMatchObject({ state: 'unknown' })
    await expect(supervisor.runControlPool(f.lease, 'activate_control')).rejects.toThrow('NOT_READY')
  })

  it('provides a fresh post-retirement parked proof without launching a helper or returning C', async () => {
    const f = poolFixture(), supervisor = f.open()
    await supervisor.runControlPool(f.lease, 'activate_control')
    f.ledger.markControlSlotUnknown(f.lease)
    await supervisor.runControlPool(f.lease, 'park_control')
    const used = f.ledger.used(), commands = f.commands.filter(c => c.file === '/usr/bin/systemd-run').length
    await expect(supervisor.verifyControlPoolParked(f.lease)).resolves.toBeUndefined()
    expect(f.ledger.used()).toEqual(used)
    expect(f.commands.filter(c => c.file === '/usr/bin/systemd-run')).toHaveLength(commands)
    f.files.set(f.group + '/cgroup.events', 'populated 1\nfrozen 0')
    await expect(supervisor.verifyControlPoolParked(f.lease)).rejects.toThrow('OUTCOME_UNKNOWN')
    expect(f.ledger.used()).toEqual(used)
  })

  it('does not treat an active result or an uncollected retired helper as a parked proof', async () => {
    const f = poolFixture(), supervisor = f.open()
    await supervisor.runControlPool(f.lease, 'activate_control')
    f.ledger.markControlSlotUnknown(f.lease)
    await expect(supervisor.verifyControlPoolParked(f.lease)).rejects.toThrow('OUTCOME_UNKNOWN')
    await supervisor.runControlPool(f.lease, 'park_control')
    f.files.set('/run/systemd/transient/' + f.dispatch().request.helper.unit, '[Service]')
    await expect(supervisor.verifyControlPoolParked(f.lease)).rejects.toThrow('OUTCOME_UNKNOWN')
    expect(f.ledger.snapshot().leases).toHaveLength(1)
  })

  it('keeps an unobserved dispatched attempt in the same helper count and does not retry it on recovery', async () => {
    const f = poolFixture(), supervisor = f.open(); f.mode('lost-start')
    await expect(supervisor.runControlPool(f.lease, 'activate_control')).rejects.toThrow('OUTCOME_UNKNOWN')
    expect(f.dispatch().phase).toBe('dispatching')
    await expect(supervisor.run(f.record, 'activate')).rejects.toThrow('CAPACITY_WAIT')
    const next = f.open()
    await expect(next.reconcileControlPool(f.lease.baseline_id)).rejects.toThrow('OUTCOME_UNKNOWN')
    expect(f.commands.filter(c => c.file === '/usr/bin/systemd-run')).toHaveLength(1)
  })

  it.each(['confirmed', 'retired'])('recovers a failed %s write by observing the original helper only', async phase => {
    const f = poolFixture(), supervisor = f.open(), used = f.ledger.used()
    f.sql.fail(phase)
    await expect(supervisor.runControlPool(f.lease, 'activate_control')).rejects.toThrow('SERVICE_UNAVAILABLE')
    expect(supervisor.persistenceBlocked).toBe(true)
    const recovered = sqliteFixtureStore()
    for (const [key, value] of f.sql.rows) recovered.rows.set(key, structuredClone(value))
    const next = f.open(undefined, recovered.store)
    expect((await next.reconcileControlPool(f.lease.baseline_id))?.state).toBe('active')
    expect(recovered.rows.get('pool_control_dispatch:' + f.lease.baseline_id).phase).toBe('retired')
    expect(f.commands.filter(c => c.file === '/usr/bin/systemd-run')).toHaveLength(1)
    expect(f.ledger.used()).toEqual(used)
  })

  it.each([['lost-reply', 'active'], ['wrong-invocation', 'unknown']] as const)(
    'observes %s without replaying activation or returning control credit', async (mode, expected) => {
      const f = poolFixture(), supervisor = f.open(), used = f.ledger.used(); f.mode(mode)
      expect((await supervisor.runControlPool(f.lease, 'activate_control')).state).toBe(expected)
      expect(f.dispatch().phase).toBe('retired'); expect(f.ledger.used()).toEqual(used)
      expect(f.json(f.state + '/pool-core-result-' + f.lease.baseline_id + '.json').state).toBe(mode === 'lost-reply' ? 'unknown' : 'active')
      expect(f.commands.filter(c => c.file === '/usr/bin/systemd-run')).toHaveLength(1)
    })

  it('retires a never-dispatched prepared record without spawning a helper or clearing control C', async () => {
    const f = poolFixture(), supervisor = f.open()
    vi.mocked(fs.fsyncSync).mockImplementationOnce(() => { throw new Error('transport sync failed') })
    await expect(supervisor.runControlPool(f.lease, 'activate_control')).rejects.toThrow('SERVICE_UNAVAILABLE')
    expect(f.dispatch().phase).toBe('prepared'); expect(f.commands).toEqual([])
    f.ledger.markControlSlotUnknown(f.lease)
    const used = f.ledger.used(), next = f.open()
    expect(await next.reconcileControlPool(f.lease.baseline_id)).toBeNull()
    expect(f.dispatch().phase).toBe('retired'); expect(f.ledger.used()).toEqual(used); expect(f.commands).toEqual([])
  })

  it('retires only the verified helper when target outcome stays unknown, so a work helper can still run', async () => {
    const f = poolFixture(), supervisor = f.open(); f.mode('wrong-marker')
    expect((await supervisor.runControlPool(f.lease, 'activate_control')).state).toBe('unknown')
    expect(f.dispatch().phase).toBe('retired')
    expect(f.ledger.snapshot().leases).toHaveLength(1)
    f.mode('success')
    expect((await supervisor.run(f.record, 'activate')).state).toBe('active')
    expect(f.commands.filter(c => c.file === '/usr/bin/systemd-run')).toHaveLength(2)
  })

  it('retains a reclaiming control peak and permits only another explicit park after the original helper retires', async () => {
    const f = poolFixture(), supervisor = f.open()
    f.ledger.markControlSlotUnknown(f.lease); f.mode('reclaiming')
    expect((await supervisor.runControlPool(f.lease, 'park_control')).state).toBe('reclaiming')
    expect(f.dispatch().phase).toBe('retired')
    expect(f.files.get(f.group + '/memory.max')).toBe(String(80 * 1048576))
    f.mode('success')
    expect((await supervisor.runControlPool(f.lease, 'park_control')).state).toBe('parked')
    expect(f.commands.filter(c => c.file === '/usr/bin/systemd-run')).toHaveLength(2)
    expect(f.ledger.snapshot().leases).toHaveLength(1)
  })

  it('refuses stale lease callbacks without overwriting the replacement metadata or blocking its ledger', async () => {
    const f = poolFixture(), supervisor = f.open(), replacement = f.replace(), before = structuredClone([...f.sql.rows])
    await expect(supervisor.runControlPool(f.lease, 'park_control')).rejects.toThrow()
    expect([...f.sql.rows]).toEqual(before); expect(f.ledger.persistenceBlocked).toBe(false)
    expect(f.ledger.snapshot().leases[0]).toMatchObject({ lease_id: replacement.lease_id, state: 'committed' })
    expect(f.commands).toEqual([])
  })

  it('does not dispatch after a native object-capacity await changes the original lease', async () => {
    const f = poolFixture()
    const objects = { inventory: vi.fn(), verify: vi.fn(async () => { f.replace() }), verifyHelperLaunch: vi.fn() } as unknown as LinuxExecutionObjectCapacity
    const supervisor = f.open(objects)
    await expect(supervisor.runControlPool(f.lease, 'activate_control')).rejects.toThrow()
    expect(f.commands).toEqual([]); expect(f.dispatch().phase).toBe('prepared')
    expect(f.ledger.snapshot().leases[0]).toMatchObject({ instance_id: 'b'.repeat(64), state: 'committed' })
  })
})

describe('SQLite supervisor record routing with OS/backend doubles', () => {
  it('publishes a newly prepared control only after its exact SQL row exists, without resetting the work slot', async () => {
    const f = fixture(), sql = sqliteFixtureStore(), supervisor = f.open(sql.store), control = f.control(), before = f.slots.snapshot()
    const publish = supervisor.stageControl(control.slot, [])
    expect(() => publish()).toThrow('NOT_READY')
    await expect(supervisor.prepareControl(control.slot.baseline_id)).rejects.toThrow()
    expect(f.commands.filter(call => call.file === '/usr/bin/systemd-run')).toHaveLength(0)
    sql.rows.set('control_slot:' + control.slot.baseline_id, control.slot)
    sql.rows.set('core:' + control.slot.baseline_id, f.json(control.coreFile))
    publish();await supervisor.prepareControl(control.slot.baseline_id)
    expect(sql.rows.get('control_dispatch:' + control.slot.baseline_id).phase).toBe('retired')
    expect(f.slots.snapshot()).toEqual(before)
    supervisor.stageControl(control.slot, [])()
    expect(f.commands.filter(call => call.file === '/usr/bin/systemd-run')).toHaveLength(1)
  })

  it('rejects a new work parent inside the helper or another original control before publication', () => {
    const f = fixture(), control = f.control(), sql = sqliteFixtureStore(), supervisor = f.open(sql.store)
    const next = { ...control.slot, baseline_id: 'f0000000-0000-4000-8000-000000000002', instance_id: 'b'.repeat(64), uid: 62002,
      parent: { ...control.slot.parent, parent: 'crabot-core-b.slice', cgroup_path: '/crabot.slice/crabot-core.slice/crabot-core-b.slice' } }
    for (const root of [f.policy.parent.cgroup_path, control.slot.parent.cgroup_path]) {
      const work = { ...f.slot, instance_id: next.instance_id, lease: null, parent: { ...f.slot.parent, cgroup_path: root + '/crabot-intruder.slice', parent: 'crabot-intruder.slice' } }
      expect(() => supervisor.stageControl(next, [work])).toThrow('NOT_READY')
    }
    expect(sql.store.commit).not.toHaveBeenCalled();expect(f.commands).toEqual([])
  })
  it('persists and retires a work attempt only in its original SQLite row', async () => {
    const f = fixture(), sql = sqliteFixtureStore()
    await expect(f.open(sql.store).run(f.record, 'activate')).resolves.toMatchObject({ state: 'active' })
    expect(sql.phases).toEqual(['prepared', 'dispatching', 'confirmed', 'retired'])
    const original = sql.rows.get('work_dispatch:' + f.slot.baseline_id)
    expect(original).toMatchObject({ phase: 'retired', request: { slot: { baseline_id: f.slot.baseline_id } } })
    expect(f.files.has(f.dispatchFile)).toBe(false)
    expect(f.commands.filter(call => call.file === '/usr/bin/systemd-run')).toHaveLength(1)
  })

  it('observes a lost original SQLite attempt after reconstruction without issuing another launch', async () => {
    const f = fixture(), sql = sqliteFixtureStore();f.mode('lost-start')
    await expect(f.open(sql.store).run(f.record, 'activate')).rejects.toThrow('OUTCOME_UNKNOWN')
    await expect(f.open(sql.store).reconcile(f.record)).rejects.toThrow('OUTCOME_UNKNOWN')
    expect(sql.rows.get('work_dispatch:' + f.slot.baseline_id).phase).toBe('dispatching')
    expect(f.commands.filter(call => call.file === '/usr/bin/systemd-run')).toHaveLength(1)
  })

  it.each([true, false])('keeps the original helper pending when its InvocationID is absent and its start is queued (%s)', async queued => {
    const f = fixture(), sql = sqliteFixtureStore(), supervisor = f.open(sql.store)
    let captured = false
    const execute = vi.mocked(execFile).getMockImplementation() as unknown as (
      file: string, args: string[], options: unknown, callback: (error: Error | null, stdout: string, stderr: string) => void,
    ) => void
    vi.mocked(execFile).mockImplementation(((file: string, args: string[], options: unknown, callback: Parameters<typeof execute>[3]) => {
      const unit = args.at(-1)!, original = f.unitFacts.get(unit)
      if (captured || file !== '/usr/bin/systemctl' || args[0] !== 'show' || !unit.endsWith('.service') || !original) {
        return execute(file, args, options, callback)
      }
      captured = true
      f.unitFacts.set(unit, { ...original, InvocationID: '', ...(queued ? { Job: '21076', ActiveState: 'inactive',
        SubState: 'dead', ExecMainCode: '0', ExecMainPID: '0' } : {}) })
      try { execute(file, args, options, callback) }
      finally { f.unitFacts.set(unit, original) }
    }) as typeof execFile)
    const operation = supervisor.run(f.record, 'activate')
    if (queued) {
      await expect(operation).resolves.toMatchObject({ state: 'active' })
      expect(sql.phases).toEqual(['prepared', 'dispatching', 'confirmed', 'retired'])
    } else {
      await expect(operation).rejects.toThrow('OUTCOME_UNKNOWN')
      expect(sql.phases).toEqual(['prepared', 'dispatching'])
    }
    expect(captured).toBe(true)
    expect(f.commands.filter(call => call.file === '/usr/bin/systemd-run')).toHaveLength(1)
  })

  it('does not launch after the SQLite dispatching write fails', async () => {
    const f = fixture(), sql = sqliteFixtureStore();sql.fail('dispatching')
    await expect(f.open(sql.store).run(f.record, 'activate')).rejects.toThrow('SERVICE_UNAVAILABLE')
    expect(sql.rows.get('work_dispatch:' + f.slot.baseline_id).phase).toBe('prepared')
    expect(f.commands.filter(call => call.file === '/usr/bin/systemd-run')).toHaveLength(0)
    expect(f.files.has(f.dispatchFile)).toBe(false)
  })

  it('takes idle Core and control-dispatch ownership from SQLite, keeping legacy files separate', async () => {
    const f = fixture(), control = f.control(), sql = sqliteFixtureStore()
    sql.rows.set('core:' + control.slot.baseline_id, f.json(control.coreFile))
    sql.rows.set('control_slot:' + control.slot.baseline_id, control.slot)
    f.files.set(control.coreFile, JSON.stringify({ ...f.json(control.coreFile), phase: 'starting' }))
    await f.open(sql.store).prepareControl(control.slot.baseline_id)
    expect(sql.rows.get('control_dispatch:' + control.slot.baseline_id).phase).toBe('retired')
    expect(sql.phases).toEqual(['prepared', 'dispatching', 'confirmed', 'retired'])
    expect(f.files.has(control.dispatchFile)).toBe(false)
    expect(f.commands.filter(call => call.file === '/usr/bin/systemd-run')).toHaveLength(1)
  })
})

describe('shared bounded helper lifecycle for idle control parents', () => {
  it('persists the control attempt, confirms actual exit, and retires it without changing work leases or control caps', async () => {
    const f = fixture(), c = f.control(), before = f.slots.snapshot(), supervisor = f.open()
    await supervisor.prepareControl(c.slot.baseline_id)
    expect(f.json(c.dispatchFile).phase).toBe('retired')
    expect(f.phases).toEqual(['dispatching', 'confirmed', 'retired'])
    expect(f.json(c.dispatchFile).observed_result).toMatchObject({ state: 'ready', memory_current_bytes: 0 })
    expect(f.slots.snapshot()).toEqual(before)
    expect(f.files.get(c.group + '/memory.max')).toBe(String(c.slot.parent.memory_bytes))
    expect(f.commands.filter(call => call.file === '/usr/bin/systemd-run')).toHaveLength(1)
    expect(f.commands.filter(call => call.args[0] === 'stop').map(call => call.args[1])).toEqual([f.json(c.dispatchFile).request.helper.unit])
  })
  it('uses a read-only fast path for an idle reusable parent with no unfinished helper', async () => {
    const f = fixture(), c = f.control();f.files.set(c.group + '/cgroup.stat', 'nr_descendants 0\nnr_dying_descendants 0')
    await f.open().prepareControl(c.slot.baseline_id)
    expect(f.files.has(c.dispatchFile)).toBe(false);expect(f.commands.every(call => call.file === '/usr/bin/systemctl' && call.args[0] === 'show')).toBe(true)
  })
  it.each(['core-active', 'core-missing', 'parent-live', 'parent-replaced'])('does not dispatch for %s', async reason => {
    const f = fixture(), c = f.control(), supervisor = f.open()
    if (reason === 'core-active') { const core = f.json(c.coreFile);core.phase = 'starting';f.files.set(c.coreFile, JSON.stringify(core)) }
    if (reason === 'core-missing') f.files.delete(c.coreFile)
    if (reason === 'parent-live') f.files.set(c.group + '/cgroup.events', 'populated 1\nfrozen 0')
    if (reason === 'parent-replaced') f.unitFacts.get(c.slot.parent.parent)!.InvocationID = 'e'.repeat(32)
    await expect(supervisor.prepareControl(c.slot.baseline_id)).rejects.toThrow()
    expect(f.commands.filter(call => call.file === '/usr/bin/systemd-run')).toHaveLength(0)
  })
  it('counts an unknown work helper against the same pool before accepting control reclamation', async () => {
    const f = fixture('activate'), c = f.control(), supervisor = f.open();f.mode('lost-start')
    await expect(supervisor.run(f.record, 'activate')).rejects.toThrow('OUTCOME_UNKNOWN')
    await expect(supervisor.prepareControl(c.slot.baseline_id)).rejects.toThrow('CAPACITY_WAIT')
    expect(f.commands.filter(call => call.file === '/usr/bin/systemd-run')).toHaveLength(1)
    expect(f.files.has(c.dispatchFile)).toBe(false)
  })
  it('counts an unknown control helper against the same pool before accepting work activation', async () => {
    const f = fixture('activate'), c = f.control(), supervisor = f.open();f.mode('lost-start')
    await expect(supervisor.prepareControl(c.slot.baseline_id)).rejects.toThrow('OUTCOME_UNKNOWN')
    await expect(supervisor.run(f.record, 'activate')).rejects.toThrow('CAPACITY_WAIT')
    expect(f.commands.filter(call => call.file === '/usr/bin/systemd-run')).toHaveLength(1)
  })
  it('retains a lost control launch across reload without reissuing the helper', async () => {
    const f = fixture(), c = f.control(), supervisor = f.open();f.mode('lost-start')
    await expect(supervisor.prepareControl(c.slot.baseline_id)).rejects.toThrow('OUTCOME_UNKNOWN')
    await expect(f.open().prepareControl(c.slot.baseline_id)).rejects.toThrow('OUTCOME_UNKNOWN')
    expect(f.json(c.dispatchFile).phase).toBe('dispatching')
    expect(f.commands.filter(call => call.file === '/usr/bin/systemd-run')).toHaveLength(1)
  })
  it('recovers actual ready state from an original failed helper only after its real exit proof', async () => {
    const f = fixture(), c = f.control();f.mode('lost-reply')
    await f.open().prepareControl(c.slot.baseline_id)
    const record = f.json(c.dispatchFile)
    expect(record.helper_exit).toMatchObject({ status: 1, result: 'exit-code' });expect(record.observed_result.state).toBe('ready')
    expect(f.json(f.state + '/core-result-' + c.slot.baseline_id + '.json').state).toBe('unknown')
  })
  it('recovers confirmation persistence failure without replaying a completed control helper', async () => {
    const f = fixture(), c = f.control(), supervisor = f.open();f.failPhase('confirmed')
    await expect(supervisor.prepareControl(c.slot.baseline_id)).rejects.toThrow('SERVICE_UNAVAILABLE')
    expect(f.json(c.dispatchFile).phase).toBe('dispatching')
    f.failPhase(null);await f.open().prepareControl(c.slot.baseline_id)
    expect(f.json(c.dispatchFile).phase).toBe('retired')
    expect(f.commands.filter(call => call.file === '/usr/bin/systemd-run')).toHaveLength(1)
  })
  it('does not occupy shared helper capacity while only waiting for kernel metadata retirement', async () => {
    const f = fixture('activate'), c = f.control(), supervisor = f.open();f.mode('delayed-control-retirement')
    const preparing = supervisor.prepareControl(c.slot.baseline_id);void preparing.catch(() => {})
    try {
      await vi.waitFor(() => expect(f.json(c.dispatchFile).phase).toBe('retired'))
      expect((await supervisor.run(f.record, 'activate')).state).toBe('active')
      expect(f.commands.filter(call => call.file === '/usr/bin/systemd-run')).toHaveLength(2)
    } finally {
      f.files.set(c.group + '/cgroup.stat', 'nr_descendants 0\nnr_dying_descendants 0');await preparing
    }
  })
})

describe('durable bounded native resource supervisor', () => {
  it('keeps a capacity denial before helper launch unissued and observes the original base limits',async()=>{
    const f=fixture(),objects={inventory:vi.fn(),verify:vi.fn(async()=>{}),
      verifyHelperLaunch:vi.fn(()=>{throw new ExecutionControlError('CAPACITY_WAIT')}),
      recoverIdleHelperCache:vi.fn(async()=>false)}
    const supervisor=f.open(undefined,objects as unknown as LinuxExecutionObjectCapacity)
    await expect(supervisor.run(f.record,'activate')).rejects.toThrow('CAPACITY_WAIT')
    expect(f.commands.some(call=>call.file==='/usr/bin/systemd-run')).toBe(false)
    expect(f.json(f.dispatchFile).phase).toBe('retired')
    await expect(supervisor.reconcile(f.record)).resolves.toBeNull()
    expect(f.json(f.dispatchFile)).toMatchObject({phase:'retired',helper_invocation_id:null,observed_result:null})
    await expect(supervisor.verifyUnstarted(f.record)).resolves.toBeUndefined()
    f.slot.lease!.state='unknown'
    await expect(supervisor.verifyUnstarted(f.record)).rejects.toThrow('OUTCOME_UNKNOWN')
  })
  it('does not retain a shared helper reservation for a verified undispatched capacity refusal', async () => {
    const f = fixture(), other = f.another(), sql = sqliteFixtureStore()
    const objects = { inventory: vi.fn(), verify: vi.fn(async () => {}),
      verifyHelperLaunch: vi.fn().mockImplementationOnce(() => { throw new ExecutionControlError('CAPACITY_WAIT') }),
      recoverIdleHelperCache: vi.fn(async () => false) }
    const supervisor = f.open(sql.store, objects as unknown as LinuxExecutionObjectCapacity)
    await expect(supervisor.run(f.record, 'activate')).rejects.toThrow('CAPACITY_WAIT')
    expect(sql.rows.get('work_dispatch:' + f.slot.baseline_id)).toMatchObject({
      phase: 'retired', helper_invocation_id: null, helper_exit: null, observed_result: null,
    })
    expect(f.commands.filter(call => call.file === '/usr/bin/systemd-run')).toHaveLength(0)
    f.mode('lost-start')
    await expect(supervisor.run(other, 'activate')).rejects.toThrow('OUTCOME_UNKNOWN')
    const next = [...sql.rows.values()].find(row => row.request?.slot.lease?.domain_id === other.domain_id)
    expect(next).toMatchObject({ phase: 'dispatching' })
    expect(f.commands.filter(call => call.file === '/usr/bin/systemd-run')).toHaveLength(1)
  })
  it('observes the original base limits after both activation and reclaim were rejected before launch',async()=>{
    const f=fixture(),objects={inventory:vi.fn(),verify:vi.fn(async()=>{}),
      verifyHelperLaunch:vi.fn(()=>{throw new ExecutionControlError('CAPACITY_WAIT')}),
      recoverIdleHelperCache:vi.fn(async()=>false)}
    const supervisor=f.open(undefined,objects as unknown as LinuxExecutionObjectCapacity)
    await expect(supervisor.run(f.record,'activate')).rejects.toThrow('CAPACITY_WAIT')
    await expect(supervisor.reconcile(f.record)).resolves.toBeNull()
    f.slot.lease!.state='reclaiming'
    await expect(supervisor.run(f.record,'reclaim')).rejects.toThrow('CAPACITY_WAIT')
    expect(f.json(f.dispatchFile)).toMatchObject({phase:'retired',request:{kind:'reclaim'}})
    await expect(supervisor.reconcile(f.record)).resolves.toBeNull()
    expect(f.json(f.dispatchFile)).toMatchObject({phase:'retired',helper_invocation_id:null,helper_exit:null,observed_result:null})
    await expect(supervisor.verifyUnstarted(f.record)).resolves.toBeUndefined()
    expect(f.commands.some(call=>call.file==='/usr/bin/systemd-run')).toBe(false)
    f.slot.lease!.state='unknown'
    await expect(supervisor.verifyUnstarted(f.record)).rejects.toThrow('OUTCOME_UNKNOWN')
  })
  it('allows safe observation of the original expanded work slot after its first reclaim was denied before launch', async () => {
    const f = fixture()
    const objects = { inventory: vi.fn(), verify: vi.fn(async () => {}), verifyHelperLaunch: vi.fn(),
      recoverIdleHelperCache: vi.fn(async () => false) }
    const capacity = objects as unknown as LinuxExecutionObjectCapacity
    const supervisor = f.open(undefined, capacity)
    const active = await supervisor.run(f.record, 'activate')
    f.slot.lease!.state = 'reclaiming'
    f.record.state = 'unknown'
    f.record.stop_requested = true
    objects.verifyHelperLaunch.mockImplementationOnce(() => { throw new ExecutionControlError('CAPACITY_WAIT') })
    await expect(supervisor.run(f.record, 'reclaim')).rejects.toThrow('CAPACITY_WAIT')
    const first = f.json(f.dispatchFile)
    expect(first).toMatchObject({ phase: 'retired', helper_invocation_id: null, observed_result: null })
    const reopened = f.open(undefined, capacity)
    await expect(reopened.reconcile(f.record)).resolves.toBeNull()
    f.files.set(f.target + '/memory.current', String(2 * f.slot.parent.memory_bytes))
    f.files.set(f.target + '/cgroup.stat', 'nr_descendants 0\nnr_dying_descendants 3')
    await expect(reopened.verifyStopped(f.record)).resolves.toEqual({ floor: null, reusable: false })
    await expect(reopened.verifyFloor(f.record)).rejects.toThrow('OUTCOME_UNKNOWN')

    const group = f.unitFacts.get(f.slot.parent.parent)!
    group.Description = 'crabot-resource-operation-' + first.request.operation_id
    await expect(reopened.verifyStopped(f.record)).rejects.toThrow('OUTCOME_UNKNOWN')
    group.Description = 'crabot-resource-operation-' + active.operation_id
    f.files.set(f.target + '/cgroup.events', 'populated 1\nfrozen 0')
    await expect(reopened.verifyStopped(f.record)).rejects.toThrow('OUTCOME_UNKNOWN')
    f.files.set(f.target + '/cgroup.events', 'populated 0\nfrozen 0')
    const reclaimed = await reopened.run(f.record, 'reclaim')
    expect(reclaimed.resource_floor).toMatchObject({ lease_id: f.slot.lease!.lease_id, limit: { memory_bytes: f.slot.parent.memory_bytes } })
    expect(f.commands.filter(command => command.file === '/usr/bin/systemd-run')).toHaveLength(2)
  })
  it('projects an earlier unconfirmed control helper before launching another work helper',async()=>{
    const f=fixture(),c=f.control()
    f.policy.max_in_flight=2
    f.files.set(c.group+'/memory.current',String(c.slot.parent.memory_bytes+4096))
    const objects={inventory:vi.fn(),verify:vi.fn(async()=>{}),verifyHelperLaunch:vi.fn(),recoverIdleHelperCache:vi.fn(async()=>false)}
    const supervisor=f.open(undefined,objects as unknown as LinuxExecutionObjectCapacity)
    f.mode('lost-start')
    await expect(supervisor.prepareControl(c.slot.baseline_id)).rejects.toThrow('OUTCOME_UNKNOWN')
    expect(objects.verifyHelperLaunch).toHaveBeenNthCalledWith(1,[])
    const pending=f.json(c.dispatchFile).request.helper.unit
    objects.verifyHelperLaunch.mockImplementation(()=>{throw new ExecutionControlError('CAPACITY_WAIT')})
    await expect(supervisor.run(f.record,'activate')).rejects.toThrow('CAPACITY_WAIT')
    expect(objects.verifyHelperLaunch).toHaveBeenNthCalledWith(2,[pending])
    expect(f.json(c.dispatchFile).phase).toBe('dispatching')
    expect(f.commands.filter(call=>call.file==='/usr/bin/systemd-run')).toHaveLength(1)
  })
  it('rechecks capacity and dispatches the same prepared helper once after idle cache recovery',async()=>{
    const f=fixture(),objects={inventory:vi.fn(),verify:vi.fn(async()=>{}),
      verifyHelperLaunch:vi.fn().mockImplementationOnce(()=>{throw new ExecutionControlError('CAPACITY_WAIT')}),
      recoverIdleHelperCache:vi.fn(async()=>{
        expect(f.json(f.dispatchFile).phase).toBe('prepared')
        expect(f.commands.some(call=>call.file==='/usr/bin/systemd-run')).toBe(false)
        return true
      })}
    const supervisor=f.open(undefined,objects as unknown as LinuxExecutionObjectCapacity)
    expect((await supervisor.run(f.record,'activate')).state).toBe('active')
    expect(objects.recoverIdleHelperCache).toHaveBeenCalledOnce()
    expect(objects.recoverIdleHelperCache).toHaveBeenCalledWith([])
    expect(objects.verifyHelperLaunch).toHaveBeenCalledTimes(2)
    expect(f.commands.filter(call=>call.file==='/usr/bin/systemd-run')).toHaveLength(1)
  })

  it.each([
    { kind: 'reclaim', changed: false, recoverFirst: false, recoverAfterRetirement: false },
    { kind: 'reclaim', changed: true, recoverFirst: false, recoverAfterRetirement: false },
    { kind: 'activate', changed: false, recoverFirst: false, recoverAfterRetirement: false },
    { kind: 'activate', changed: false, recoverFirst: true, recoverAfterRetirement: false },
    { kind: 'activate', changed: false, recoverFirst: true, recoverAfterRetirement: true },
  ] as const)('waits for an original helper before prepared $kind (changed $changed, recovery before $recoverFirst and after $recoverAfterRetirement)', async ({ kind, changed, recoverFirst, recoverAfterRetirement }) => {
    const f = fixture(kind), control = f.control()
    f.policy.max_in_flight = 2
    f.files.set(control.group + '/memory.current', String(control.slot.parent.memory_bytes + 4096))
    let release: (() => void) | undefined
    const execute = vi.mocked(execFile).getMockImplementation() as unknown as (
      file: string, args: string[], options: unknown, callback: (error: Error | null, stdout: string, stderr: string) => void,
    ) => void
    vi.mocked(execFile).mockImplementation(((file: string, args: string[], options: unknown, callback: Parameters<typeof execute>[3]) => {
      if (file === '/usr/bin/systemd-run' && args.at(-1)?.includes('/core-operation-') && !release) {
        release = () => execute(file, args, options, callback)
        return
      }
      execute(file, args, options, callback)
    }) as typeof execFile)
    let originalWork: Promise<void> | undefined
    const startOriginal = async () => {
      originalWork = supervisor.prepareControl(control.slot.baseline_id)
      await vi.waitFor(() => expect(release).toBeTypeOf('function'))
    }
    const recoverIdleHelperCache = vi.fn(async () => {
      if (!originalWork) await startOriginal()
      return true
    })
    const objects = {
      inventory: vi.fn(), verify: vi.fn(async () => {}), recoverIdleHelperCache,
      verifyHelperLaunch: vi.fn((pending: readonly string[]) => {
        if (pending.length || recoverFirst && !originalWork && !release) throw new ExecutionControlError('CAPACITY_WAIT')
        if (recoverAfterRetirement && release && f.json(control.dispatchFile).phase === 'retired'
          && recoverIdleHelperCache.mock.calls.length < 2) throw new ExecutionControlError('CAPACITY_WAIT')
      }),
    }
    const supervisor = f.open(undefined, objects as unknown as LinuxExecutionObjectCapacity)
    if (!recoverFirst) await startOriginal()
    const prepared = supervisor.run(f.record, kind).catch(error => error)
    try {
      await vi.waitFor(() => expect(objects.verifyHelperLaunch).toHaveBeenCalledTimes(recoverFirst ? 3 : 2))
      expect(f.json(f.dispatchFile).phase).toBe('prepared')
      expect(objects.recoverIdleHelperCache).toHaveBeenCalledTimes(recoverFirst ? 1 : 0)
      expect(f.commands.filter(call => call.file === '/usr/bin/systemd-run')).toHaveLength(0)
      if (changed) f.slot.lease!.lease_id = 'c0000000-0000-4000-8000-000000000002'
    } finally {
      release?.()
      await originalWork
    }
    const result = await prepared
    if (changed) expect(result).toHaveProperty('code', 'OUTCOME_UNKNOWN')
    else {
      expect(result).toMatchObject({ state: kind === 'reclaim' ? 'sealed' : 'active' })
      expect(f.json(f.dispatchFile).phase).toBe('retired')
    }
    expect(recoverIdleHelperCache).toHaveBeenCalledTimes(Number(recoverFirst) + Number(recoverAfterRetirement))
    expect(f.commands.filter(call => call.file === '/usr/bin/systemd-run')).toHaveLength(changed ? 1 : 2)
  })

  it('keeps an unresolved prior helper and retires a new unissued reclaim when the bounded wait ends', async () => {
    const f = fixture('reclaim'), control = f.control()
    f.policy.max_in_flight = 2
    f.files.set(control.group + '/memory.current', String(control.slot.parent.memory_bytes + 4096))
    f.mode('lost-start')
    const objects = {
      inventory: vi.fn(), verify: vi.fn(async () => {}), recoverIdleHelperCache: vi.fn(async () => false),
      verifyHelperLaunch: vi.fn((pending: readonly string[]) => {
        if (pending.length) throw new ExecutionControlError('CAPACITY_WAIT')
      }),
    }
    const supervisor = f.open(undefined, objects as unknown as LinuxExecutionObjectCapacity)
    await expect(supervisor.prepareControl(control.slot.baseline_id)).rejects.toThrow('OUTCOME_UNKNOWN')
    const waiting = supervisor.run(f.record, 'reclaim').catch(error => error)
    await vi.waitFor(() => expect(objects.verifyHelperLaunch).toHaveBeenCalledTimes(2))
    expect(f.json(f.dispatchFile).phase).toBe('prepared')
    await expect(waiting).resolves.toHaveProperty('code', 'CAPACITY_WAIT')
    expect(f.json(f.dispatchFile)).toMatchObject({ phase: 'retired', helper_invocation_id: null, observed_result: null })
    expect(f.json(control.dispatchFile).phase).toBe('dispatching')
    expect(objects.recoverIdleHelperCache).not.toHaveBeenCalled()
    expect(f.commands.filter(call => call.file === '/usr/bin/systemd-run')).toHaveLength(1)
  })

  it('retires an undispatched preparation when capacity is still unavailable after recovery',async()=>{
    const f=fixture(),objects={inventory:vi.fn(),verify:vi.fn(async()=>{}),
      verifyHelperLaunch:vi.fn(()=>{throw new ExecutionControlError('CAPACITY_WAIT')}),
      recoverIdleHelperCache:vi.fn(async()=>true)}
    const supervisor=f.open(undefined,objects as unknown as LinuxExecutionObjectCapacity)
    await expect(supervisor.run(f.record,'activate')).rejects.toThrow('CAPACITY_WAIT')
    expect(objects.verifyHelperLaunch).toHaveBeenCalledTimes(2)
    expect(f.json(f.dispatchFile)).toMatchObject({phase:'retired',helper_invocation_id:null,observed_result:null})
    expect(f.commands.some(call=>call.file==='/usr/bin/systemd-run')).toBe(false)
  })
  it('can observe a locally unstarted assignment at B but never imports that knowledge into a restored unknown lease',async()=>{
    const f=fixture(),supervisor=f.open()
    await supervisor.verifyUnstarted(f.record)
    f.slot.lease!.state='unknown'
    await expect(supervisor.verifyUnstarted(f.record)).rejects.toThrow('OUTCOME_UNKNOWN')
    expect(f.commands.every(call=>call.file==='/usr/bin/systemctl'&&call.args[0]==='show')).toBe(true)
  })
  it('rechecks the original active slot while allowing its actual running descendants',async()=>{
    const f=fixture(),supervisor=f.open();await supervisor.run(f.record,'activate')
    f.files.set(f.target+'/cgroup.events','populated 1\nfrozen 0');f.files.set(f.target+'/cgroup.stat','nr_descendants 3\nnr_dying_descendants 0')
    await supervisor.verifyActive(f.record)
    f.unitFacts.get(f.slot.parent.parent)!.InvocationID='c'.repeat(32)
    await expect(supervisor.verifyActive(f.record)).rejects.toThrow('OUTCOME_UNKNOWN')
  })

  it('reads a fresh floor after sealing and distinguishes safe credit return from actual controller reuse',async()=>{
    const f=fixture('reclaim'),supervisor=f.open(),result=await supervisor.run(f.record,'reclaim')
    f.slot.lease!.state='sealed';f.slot.lease!.resource_floor=result.resource_floor
    f.files.set(f.target+'/memory.current','1024');f.files.set(f.target+'/cgroup.stat','nr_descendants 0\nnr_dying_descendants 2')
    expect(await supervisor.verifyFloor(f.record)).toMatchObject({floor:{memory_current_bytes:1024},reusable:false})
    f.files.set(f.target+'/cgroup.stat','nr_descendants 0\nnr_dying_descendants 0')
    expect((await supervisor.verifyFloor(f.record)).reusable).toBe(true)
    f.files.set(f.target+'/memory.max',String(100*1048576))
    await expect(supervisor.verifyFloor(f.record)).rejects.toThrow('OUTCOME_UNKNOWN')
  })

  it('allows an already sealed empty work position with dying objects only after fresh object capacity',async()=>{
    const f=fixture('reclaim'),objects={inventory:vi.fn(),verify:vi.fn(async()=>{}),verifyHelperLaunch:vi.fn()}
    const supervisor=f.open(undefined,objects as unknown as LinuxExecutionObjectCapacity),result=await supervisor.run(f.record,'reclaim')
    f.slot.lease!.state='sealed';f.slot.lease!.resource_floor=result.resource_floor
    f.files.set(f.target+'/memory.current','16384');f.files.set(f.target+'/cgroup.stat','nr_descendants 0\nnr_dying_descendants 5')
    expect(await supervisor.verifyFloor(f.record)).toMatchObject({floor:{memory_current_bytes:16384},reusable:true})
    expect(objects.verify).toHaveBeenCalledWith('work',expect.objectContaining({baseline_id:f.slot.baseline_id}))
    objects.verify.mockRejectedValue(new ExecutionControlError('CAPACITY_WAIT'))
    expect(await supervisor.verifyFloor(f.record)).toMatchObject({floor:{memory_current_bytes:16384},reusable:false})
  })
  it('re-observes the exact sealed floor when a later reclaim was never dispatched', async () => {
    const f = fixture('reclaim'), objects = {
      inventory: vi.fn(), verify: vi.fn(async () => {}), verifyHelperLaunch: vi.fn(),
      recoverIdleHelperCache: vi.fn(async () => false),
    }
    const capacity = objects as unknown as LinuxExecutionObjectCapacity
    const supervisor = f.open(undefined, capacity)
    const initial = await supervisor.run(f.record, 'reclaim')
    f.slot.lease!.resource_floor = initial.resource_floor
    f.record.state = 'stopped'
    f.record.stop_requested = true
    objects.verifyHelperLaunch.mockImplementation(() => { throw new ExecutionControlError('CAPACITY_WAIT') })
    await expect(supervisor.run(f.record, 'reclaim')).rejects.toThrow('CAPACITY_WAIT')
    const original = f.json(f.dispatchFile)
    expect(original.phase).toBe('retired')

    const reopened = f.open(undefined, capacity)
    await expect(reopened.reconcile(f.record)).resolves.toBeNull()
    f.files.set(f.target + '/memory.current', '12288')
    await expect(reopened.verifyFloor(f.record)).resolves.toMatchObject({ floor: { memory_current_bytes: 12288 }, reusable: true })
    objects.verify.mockRejectedValueOnce(new ExecutionControlError('CAPACITY_WAIT'))
    await expect(reopened.verifyFloor(f.record)).resolves.toMatchObject({ reusable: false })

    const unit = f.unitFacts.get(f.slot.parent.parent)!
    unit.Description = 'crabot-resource-operation-' + original.request.operation_id
    await expect(reopened.verifyFloor(f.record)).rejects.toThrow('OUTCOME_UNKNOWN')
    unit.Description = 'crabot-resource-operation-' + initial.operation_id
    f.slot.lease!.resource_floor = { ...initial.resource_floor!, memory_current_bytes: 1 }
    await expect(reopened.verifyFloor(f.record)).rejects.toThrow('OUTCOME_UNKNOWN')
    f.slot.lease!.resource_floor = initial.resource_floor
    f.files.set(f.target + '/cgroup.events', 'populated 1\nfrozen 0')
    await expect(reopened.verifyFloor(f.record)).rejects.toThrow('OUTCOME_UNKNOWN')
    expect(f.commands.filter(call => call.file === '/usr/bin/systemd-run')).toHaveLength(1)
  })
  it('does not oversubscribe helpers while the first original request awaits capacity observation',async()=>{
    const f=fixture(),other=f.another();let release!:()=>void
    const objects={inventory:vi.fn(),verify:vi.fn(()=>new Promise<void>(resolve=>{release=resolve})),verifyHelperLaunch:vi.fn()}
    const supervisor=f.open(undefined,objects as unknown as LinuxExecutionObjectCapacity),first=supervisor.run(f.record,'activate')
    await expect(supervisor.run(other,'activate')).rejects.toThrow('CAPACITY_WAIT')
    objects.verify.mockImplementation(async()=>{});release();await first
    expect(f.commands.filter(c=>c.file==='/usr/bin/systemd-run')).toHaveLength(1)
  })
  it('does not create a reclaim helper for a control position already within B and bounded object capacity',async()=>{
    const f=fixture(),c=f.control(),objects={inventory:vi.fn(),verify:vi.fn(async()=>{})}
    const supervisor=f.open(undefined,objects as unknown as LinuxExecutionObjectCapacity)
    await supervisor.prepareControl(c.slot.baseline_id)
    expect(objects.verify).toHaveBeenCalledWith('control',c.slot)
    expect(f.commands.some(call=>call.file==='/usr/bin/systemd-run')).toBe(false)
  })
  it('does not confuse a retired previous lease receipt with the replacement activation',async()=>{
    const f=fixture(),supervisor=f.open();await supervisor.run(f.record,'activate')
    f.slot.lease!.lease_id='c0000000-0000-4000-8000-000000000002'
    expect(await supervisor.reconcile(f.record)).toBeNull()
    await expect(supervisor.verifyActive(f.record)).rejects.toThrow('OUTCOME_UNKNOWN')
  })

  it('persists dispatch before launch and actual confirmation before original helper retirement', async () => {
    const f = fixture(), supervisor = f.open(), result = await supervisor.run(f.record, 'activate')
    expect(result.state).toBe('active');expect(f.json(f.dispatchFile).phase).toBe('retired')
    expect(f.phases).toEqual(['dispatching', 'confirmed', 'retired'])
    const launch = f.commands.find(call => call.file === '/usr/bin/systemd-run')!
    expect(launch.args.slice(-4)).toEqual(['--', f.policy.node_path, f.policy.program_path, f.state + '/slot-operation-' + f.slot.baseline_id + '.json'])
    expect(launch.args).toContain('--property=KillMode=control-group');expect(launch.args).toContain('--property=TimeoutStartSec=5000ms')
    expect(launch.options.env).toEqual({ PATH: '/usr/bin:/bin', LANG: 'C', SYSTEMD_COLORS: '0', SYSTEMD_PAGER: 'cat' })
    expect(f.commands.filter(call => call.args[0] === 'stop').map(call => call.args[1])).toEqual([result.helper_invocation_id && f.json(f.dispatchFile).request.helper.unit])
    expect(Buffer.byteLength(f.files.get(f.dispatchFile)!)).toBeLessThan(32768)
  })

  it('returns complete floor evidence only after actual base and original generation readback', async () => {
    const f = fixture('reclaim'), result = await f.open().run(f.record, 'reclaim')
    expect(result).toMatchObject({ state: 'sealed', resource_floor: { baseline_id: f.slot.baseline_id, lease_id: f.slot.lease!.lease_id,
      identity: f.slot.identity, limit: { memory_bytes: 4194304, pids: 1 } } })
    expect(f.slot.lease!.state).toBe('reclaiming')
  })

  it('keeps a successful residual result reclaiming instead of synthesizing a credit proof', async () => {
    const f = fixture('reclaim');f.mode('reclaiming')
    const result = await f.open().run(f.record, 'reclaim')
    expect(result).toMatchObject({ state: 'reclaiming', memory_current_bytes: 8388608, resource_floor: null })
    expect(f.files.get(f.target + '/memory.max')).toBe('104857600')
  })

  it.each(['activate', 'reclaim'] as const)('recovers a %s manager reply loss from current facts without rewriting helper failure', async kind => {
    const f = fixture(kind);f.mode('lost-reply')
    const result = await f.open().run(f.record, kind)
    expect(result.state).toBe(kind === 'activate' ? 'active' : 'sealed')
    expect(f.json(f.state + '/slot-result-' + f.slot.baseline_id + '.json').state).toBe('unknown')
    expect(f.commands.filter(call => call.file === '/usr/bin/systemd-run')).toHaveLength(1)
    expect(f.commands.filter(call => call.args[0] === 'reset-failed')).toHaveLength(1)
  })

  it.each(['wrong-marker', 'wrong-invocation'] as const)('retains the original dispatch and does not stop another generation on %s', async failure => {
    const f = fixture();f.mode(failure)
    const supervisor = f.open()
    await expect(supervisor.run(f.record, 'activate')).rejects.toMatchObject({ code: 'OUTCOME_UNKNOWN' })
    expect(f.json(f.dispatchFile).phase).toBe('dispatching')
    await expect(supervisor.run(f.record, 'activate')).rejects.toMatchObject({ code: 'OUTCOME_UNKNOWN' })
    expect(f.commands.filter(call => call.file === '/usr/bin/systemd-run')).toHaveLength(1)
    expect(f.commands.filter(call => call.args[0] === 'stop')).toHaveLength(0)
  })

  it('does not infer a lost start never happened, overwrite it or replay it after restart', async () => {
    const f = fixture();f.mode('lost-start')
    await expect(f.open().run(f.record, 'activate')).rejects.toMatchObject({ code: 'OUTCOME_UNKNOWN' })
    const original = f.files.get(f.dispatchFile), restored = f.open()
    await expect(restored.reconcile(f.record)).rejects.toMatchObject({ code: 'OUTCOME_UNKNOWN' })
    await expect(restored.run(f.record, 'activate')).rejects.toMatchObject({ code: 'OUTCOME_UNKNOWN' })
    expect(f.files.get(f.dispatchFile)).toBe(original)
    expect(f.commands.filter(call => call.file === '/usr/bin/systemd-run')).toHaveLength(1)
  })

  it('counts an unresolved launch against the finite shared helper pool without queuing a second launch', async () => {
    const f = fixture(), other = f.another(), supervisor = f.open();f.mode('lost-start')
    await expect(supervisor.run(f.record, 'activate')).rejects.toMatchObject({ code: 'OUTCOME_UNKNOWN' })
    await expect(supervisor.run(other, 'activate')).rejects.toMatchObject({ code: 'CAPACITY_WAIT' })
    expect(f.commands.filter(call => call.file === '/usr/bin/systemd-run')).toHaveLength(1)
    expect(f.files.has(f.state + '/slot-dispatch-a0000000-0000-4000-8000-000000000002.json')).toBe(false)
  })

  it('keeps one dispatch and two transport files across repeated confirmed operations', async () => {
    const f = fixture('reclaim'), supervisor = f.open()
    for (let i = 0; i < 20; i++) expect((await supervisor.run(f.record, 'reclaim')).state).toBe('sealed')
    expect([...f.files.keys()].filter(file => file.startsWith(f.state + '/slot-')).sort()).toEqual([
      f.dispatchFile, f.state + '/slot-operation-' + f.slot.baseline_id + '.json', f.state + '/slot-result-' + f.slot.baseline_id + '.json',
    ].sort())
    expect(f.unitFacts.size).toBe(1)
    expect(f.json(f.dispatchFile).phase).toBe('retired')
  })

  it.each(['confirmed', 'retired'])('fails closed on %s persistence and reconciles the original operation after restart', async phase => {
    const f = fixture('reclaim'), supervisor = f.open();f.failPhase(phase)
    await expect(supervisor.run(f.record, 'reclaim')).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' })
    expect(supervisor.persistenceBlocked).toBe(true)
    await expect(supervisor.run(f.record, 'reclaim')).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' })
    f.failPhase(null);f.slot.lease!.state = 'unknown'
    const result = await f.open().reconcile(f.record)
    expect(result?.state).toBe('sealed');expect(f.json(f.dispatchFile).phase).toBe('retired')
    expect(f.commands.filter(call => call.file === '/usr/bin/systemd-run')).toHaveLength(1)
  })

  it('retires a persisted prepared attempt without launching it or producing a limit proof', async () => {
    const f = fixture();f.mode('lost-start')
    await expect(f.open().run(f.record, 'activate')).rejects.toThrow()
    const value = f.json(f.dispatchFile) as LinuxExecutionResourceOperationRecord
    value.phase = 'prepared';f.files.set(f.dispatchFile, JSON.stringify(value));f.commands.length = 0
    const restored = f.open()
    expect(await restored.reconcile(f.record)).toBeNull()
    expect(f.json(f.dispatchFile)).toMatchObject({ phase: 'retired', observed_result: null, helper_invocation_id: null })
    expect(f.commands).toHaveLength(0)
  })

  it('rejects a replaced target inode before confirming a completed helper', async () => {
    const f = fixture(), supervisor = f.open();f.inode(102n)
    await expect(supervisor.run(f.record, 'activate')).rejects.toMatchObject({ code: 'OUTCOME_UNKNOWN' })
    expect(f.json(f.dispatchFile).phase).toBe('dispatching')
  })

  it('validates the fixed installation and the helper aggregate pool before launching any code', async () => {
    const f = fixture(), supervisor = f.open();f.files.set(f.policy.program_path, 'changed')
    await expect(supervisor.run(f.record, 'activate')).rejects.toMatchObject({ code: 'NOT_READY' })
    expect(f.commands).toHaveLength(0)
    f.policy.max_in_flight = 3
    expect(() => f.open()).toThrow()
  })

  it('rejects a tampered historical floor instead of returning it as confirmed evidence', async () => {
    const f = fixture('reclaim');await f.open().run(f.record, 'reclaim')
    const value = f.json(f.dispatchFile) as LinuxExecutionResourceOperationRecord
    value.observed_result!.resource_floor!.identity.cgroup_inode = '999'
    f.files.set(f.dispatchFile, JSON.stringify(value))
    expect(() => f.open()).toThrow()
  })

  it('restores the same trusted budget when its object fields were reordered', async () => {
    const f = fixture();await f.open().run(f.record, 'activate')
    const old = f.policy.budget
    f.policy.budget = { pids: old.pids, timeout_ms: old.timeout_ms, memory_bytes: old.memory_bytes, nano_cpus: old.nano_cpus }
    expect((await f.open().reconcile(f.record))?.state).toBe('active')
  })
})
