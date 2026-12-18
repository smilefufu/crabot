import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import type { LinuxExecutionResourceOperationRequest, LinuxExecutionResourceOperationResult } from './execution-opensandbox-types.js'
import type { LinuxExecutionResourceHelper } from './execution-opensandbox-types.js'
import type { LinuxExecutionControlReclaimRequest, LinuxExecutionControlReclaimResult } from './execution-control-reclaim-types.js'
import type { LinuxExecutionControlPoolRequest, LinuxExecutionControlPoolResult } from './execution-control-pool-types.js'
import { copyExecutionControlSlot } from './execution-control-reclaim.js'
import { copyLinuxResourceIdentity } from './execution-resource-floor.js'
import { controlUuid } from './execution-control-protocol.js'
import { copyWorkPoolOperationLease } from './execution-work-pool-operation.js'
import { copyResourceFloor } from './execution-resource-floor.js'
import { isDeepStrictEqual } from 'node:util'

const environment = { PATH: '/usr/bin:/bin', LANG: 'C', SYSTEMD_COLORS: '0', SYSTEMD_PAGER: 'cat' }
const fail = (): never => { throw new Error('Linux resource operation is not verified') }
const positive = (value: number) => Number.isSafeInteger(value) && value > 0

function read(file: string, max = 8192): string {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
  try {
    if (!fs.fstatSync(fd).isFile()) return fail()
    const bytes = Buffer.alloc(max + 1);let length = 0, count = 0
    while (length < bytes.length && (count = fs.readSync(fd, bytes, length, bytes.length - length, null)) > 0) length += count
    if (length > max) return fail()
    return bytes.subarray(0, length).toString('utf8').trim()
  } finally { fs.closeSync(fd) }
}
function number(file: string): number {
  const value = read(file, 128)
  if (!/^(0|[1-9][0-9]*)$/.test(value) || !Number.isSafeInteger(Number(value))) return fail()
  return Number(value)
}
function group(value: string): string {
  if (typeof value !== 'string' || !path.isAbsolute(value) || path.normalize(value) !== value || value === '/' || /[\0\r\n]/.test(value)) return fail()
  const directory = '/sys/fs/cgroup' + value
  if (fs.realpathSync(directory) !== directory) return fail()
  for (let current = directory;; current = path.dirname(current)) {
    const info = fs.lstatSync(current)
    if (!info.isDirectory() || info.uid !== 0 || info.mode & 0o022) return fail()
    if (current === '/sys/fs/cgroup') break
  }
  return directory
}
function flat(file: string): Map<string, string> {
  const result = new Map<string, string>()
  for (const line of read(file).split('\n')) {
    const [key, value, extra] = line.split(' ')
    if (!key || value === undefined || extra !== undefined || result.has(key)) return fail()
    result.set(key, value)
  }
  return result
}
function command(file: string, args: string[], timeout: number): string {
  try { return execFileSync(file, args, { env: environment, timeout, maxBuffer: 8192, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() }
  catch { return fail() }
}
function unitPath(name: string): string {
  return '/org/freedesktop/systemd1/unit/' + name.replace(/[^a-zA-Z0-9]/g, character => '_' + character.charCodeAt(0).toString(16))
}
function unit(name: string, timeout: number): Map<string, string> {
  const output = command('/usr/bin/systemctl', ['show', '--property=Id', '--property=Job', '--property=Transient', '--property=ControlGroup',
    '--property=InvocationID', '--property=Type', '--property=RemainAfterExit', '--property=LoadState', '--property=FragmentPath',
    '--property=MemoryMax', '--property=TasksMax', '--property=Description', name], timeout)
  const result = new Map<string, string>()
  for (const line of output.split('\n')) {
    const at = line.indexOf('='), key = line.slice(0, at)
    if (at < 1 || result.has(key)) return fail()
    result.set(key, line.slice(at + 1))
  }
  if (result.get('Id') !== name || result.get('Transient') !== 'yes' || result.get('LoadState') !== 'loaded'
    || result.get('FragmentPath') !== '/run/systemd/transient/' + name) return fail()
  return result
}
function cpu(directory: string, nano_cpus: number): void {
  const values = read(directory + '/cpu.max', 128).split(' ')
  if (values.length !== 2 || !values.every(value => /^[1-9][0-9]*$/.test(value))
    || BigInt(values[0]) * 1000000000n !== BigInt(nano_cpus) * BigInt(values[1])) return fail()
}

function helperIdentity(helper: LinuxExecutionResourceHelper, operation_id: string): { invocation: string; timeout: number } {
  if (!helper || Object.keys(helper).sort().join(',') !== 'cgroup_path,memory_bytes,nano_cpus,pids,timeout_ms,unit'
    || helper.unit !== 'crabot-resource-' + operation_id.replace(/-/g, '') + '.service' || path.basename(helper.cgroup_path) !== helper.unit
    || ![helper.memory_bytes, helper.nano_cpus, helper.pids, helper.timeout_ms].every(positive) || helper.timeout_ms > 30000) return fail()
  const timeout = Math.min(helper.timeout_ms, 5000), own = group(helper.cgroup_path)
  if (read('/proc/self/cgroup', 1024) !== '0::' + helper.cgroup_path || number(own + '/memory.max') !== helper.memory_bytes
    || read(own + '/memory.swap.max', 128) !== '0' || number(own + '/pids.max') !== helper.pids) return fail()
  cpu(own, helper.nano_cpus)
  const service = unit(helper.unit, timeout), invocation = process.env.INVOCATION_ID
  if (service.get('Type') !== 'oneshot' || service.get('RemainAfterExit') !== 'yes' || service.get('ControlGroup') !== helper.cgroup_path
    || !invocation || !/^[a-f0-9]{32}$/.test(invocation) || service.get('InvocationID') !== invocation) return fail()
  const deadline = command('/usr/bin/busctl', ['--system', 'get-property', 'org.freedesktop.systemd1', unitPath(helper.unit),
    'org.freedesktop.systemd1.Service', 'TimeoutStartUSec'], timeout)
  if (!/^t [1-9][0-9]*$/.test(deadline) || BigInt(deadline.slice(2)) !== BigInt(helper.timeout_ms) * 1000n) return fail()
  return { invocation, timeout }
}

/** Runs only in the fixed root helper's already limited service, never in the control event loop. */
export function executeLinuxResourceOperation(request: LinuxExecutionResourceOperationRequest,
  assertCurrent: () => void,assertObjects?:()=>void): LinuxExecutionResourceOperationResult {
  if (process.platform !== 'linux' || process.getuid?.() !== 0 || request?.version !== 1 || !controlUuid(request.operation_id)
    || !['activate', 'reclaim'].includes(request.kind)) return fail()
  const slot = request.slot, lease = slot?.lease, helper = request.helper
  if (!slot || !lease || !controlUuid(slot.baseline_id) || !controlUuid(lease.lease_id) || !controlUuid(lease.domain_id)
    || lease.owner?.instance_id !== slot.instance_id || lease.state !== (request.kind === 'activate' ? 'assigned' : 'reclaiming')
    || !helper || helper.unit !== 'crabot-resource-' + request.operation_id.replace(/-/g, '').toLowerCase() + '.service'
    || path.basename(helper.cgroup_path) !== helper.unit || !positive(helper.timeout_ms) || helper.timeout_ms > 30000
    || ![helper.memory_bytes, helper.nano_cpus, helper.pids, slot.parent.memory_bytes, slot.parent.nano_cpus, slot.parent.pids,
      lease.resources.memory_bytes, lease.resources.pids].every(positive)) return fail()
  const memory = slot.parent.memory_bytes + lease.resources.memory_bytes, pids = slot.parent.pids + lease.resources.pids
  if (![memory, pids].every(positive) || path.basename(slot.parent.cgroup_path) !== slot.parent.parent
    || !/^[A-Za-z0-9_-]{1,220}\.slice$/.test(slot.parent.parent)) return fail()
  if (request.pool_lease) copyWorkPoolOperationLease(request)
  const sealedCache = request.pool_lease && request.kind === 'reclaim' && lease.resource_floor !== null
  if (sealedCache) {
    const floor = copyResourceFloor(lease.resource_floor!, { baseline_id: slot.baseline_id, resources: { memory_bytes: slot.parent.memory_bytes, pids: slot.parent.pids } })
    if (floor.lease_id !== lease.lease_id || !isDeepStrictEqual(floor.identity, slot.identity)) return fail()
  }
  const maximumMemory = sealedCache ? slot.parent.memory_bytes : memory, maximumPids = sealedCache ? slot.parent.pids : pids
  const identity = copyLinuxResourceIdentity(slot.identity), { timeout, invocation } = helperIdentity(helper, request.operation_id)
  if (helper.cgroup_path === slot.parent.cgroup_path || helper.cgroup_path.startsWith(slot.parent.cgroup_path + '/')) return fail()

  const target = group(slot.parent.cgroup_path)
  const verify = (): number => {
    assertCurrent()
    group(slot.parent.cgroup_path)
    if (read('/proc/sys/kernel/random/boot_id', 64) !== identity.boot_id
      || fs.statSync(target, { bigint: true }).ino.toString() !== identity.cgroup_inode) return fail()
    const facts = unit(slot.parent.parent, timeout), events = flat(target + '/cgroup.events'), stats = flat(target + '/cgroup.stat')
    const dying = stats.get('nr_dying_descendants')
    if (facts.get('Job') !== '' || facts.get('ControlGroup') !== slot.parent.cgroup_path || facts.get('InvocationID') !== identity.invocation_id
      || events.get('populated') !== '0' || stats.get('nr_descendants') !== '0' || dying === undefined || !/^(0|[1-9][0-9]*)$/.test(dying)
      || !Number.isSafeInteger(Number(dying)) || request.kind === 'activate' && dying !== '0' && !assertObjects
      || ![String(slot.parent.memory_bytes), String(maximumMemory)].includes(facts.get('MemoryMax') ?? '')
      || ![String(slot.parent.pids), String(maximumPids)].includes(facts.get('TasksMax') ?? '')
      || ![slot.parent.memory_bytes, maximumMemory].includes(number(target + '/memory.max'))
      || ![slot.parent.pids, maximumPids].includes(number(target + '/pids.max')) || read(target + '/memory.swap.max', 128) !== '0') return fail()
    cpu(target, slot.parent.nano_cpus)
    if(assertObjects&&assertObjects()!==undefined)return fail()
    assertCurrent()
    if (fs.statSync(target, { bigint: true }).ino.toString() !== identity.cgroup_inode) return fail()
    return number(target + '/memory.current')
  }
  const write = (name: 'memory.reclaim' | 'memory.max' | 'pids.max', value: number): void => {
    const current = verify()
    if (name === 'memory.max' && value === slot.parent.memory_bytes && current > value) return fail()
    const fd = fs.openSync(target + '/' + name, fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
    try {
      if (!fs.fstatSync(fd).isFile()) return fail()
      const bytes = Buffer.from(String(value))
      try { if (fs.writeSync(fd, bytes) !== bytes.length) return fail() }
      catch (error) { if (name !== 'memory.reclaim' || (error as NodeJS.ErrnoException).code !== 'EAGAIN') throw error }
    } finally { fs.closeSync(fd) }
  }
  let current = verify()
  const result: LinuxExecutionResourceOperationResult = { version: 1, operation_id: request.operation_id, baseline_id: slot.baseline_id,
    lease_id: lease.lease_id, helper_invocation_id: invocation, state: 'unknown', memory_current_bytes: null, resource_floor: null }
  if (request.kind === 'activate') {
    if (current > slot.parent.memory_bytes) return fail()
    write('pids.max', pids);write('memory.max', memory)
    result.state = 'active'
  } else {
    if (current > 0) {
      write('memory.reclaim', current)
    }
    current = verify()
    if (current > slot.parent.memory_bytes) return { ...result, state: 'reclaiming', memory_current_bytes: current }
    write('pids.max', slot.parent.pids);write('memory.max', slot.parent.memory_bytes)
    result.state = 'sealed'
  }
  current = verify()
  const expectedMemory = result.state === 'sealed' ? slot.parent.memory_bytes : memory
  const expectedPids = result.state === 'sealed' ? slot.parent.pids : pids
  if (result.state === 'sealed' && current > slot.parent.memory_bytes) return fail()
  const marker = 'crabot-resource-operation-' + request.operation_id
  // One manager mutation only. A lost reply leaves this lease unknown; it must not be replayed or reused.
  command('/usr/bin/busctl', ['--system', 'call', 'org.freedesktop.systemd1', unitPath(slot.parent.parent),
    'org.freedesktop.systemd1.Unit', 'SetProperties', 'ba(sv)', 'true', '3', 'MemoryMax', 't', String(expectedMemory),
    'TasksMax', 't', String(expectedPids), 'Description', 's', marker], timeout)
  current = verify()
  const configured = unit(slot.parent.parent, timeout)
  if (configured.get('Description') !== marker || configured.get('MemoryMax') !== String(expectedMemory)
    || configured.get('TasksMax') !== String(expectedPids)) return fail()
  if (number(target + '/memory.max') !== expectedMemory || number(target + '/pids.max') !== expectedPids
    || result.state === 'sealed' && current > slot.parent.memory_bytes) return fail()
  result.memory_current_bytes = current
  if (result.state === 'sealed') result.resource_floor = { baseline_id: slot.baseline_id, lease_id: lease.lease_id, identity,
    limit: { memory_bytes: slot.parent.memory_bytes, pids: slot.parent.pids }, memory_current_bytes: current }
  return result
}

/** Control cleanup has no work lease, limit mutation, manager setter or credit return. */
export function executeLinuxControlReclaim(request: LinuxExecutionControlReclaimRequest, assertCurrent: () => void,
  assertObjects?:()=>void,objectsReady?:()=>boolean): LinuxExecutionControlReclaimResult {
  if (process.platform !== 'linux' || process.getuid?.() !== 0 || request?.version !== 1 || request.kind !== 'reclaim_control'
    || !controlUuid(request.operation_id) || Object.keys(request).sort().join(',') !== 'helper,kind,operation_id,slot,version') return fail()
  const slot = copyExecutionControlSlot(request.slot), { invocation, timeout } = helperIdentity(request.helper, request.operation_id)
  if (request.helper.cgroup_path === slot.parent.cgroup_path || request.helper.cgroup_path.startsWith(slot.parent.cgroup_path + '/')) return fail()
  const target = group(slot.parent.cgroup_path)
  const verify = (): { memory: number; dying: string } => {
    assertCurrent();group(slot.parent.cgroup_path)
    for (let current = target;; current = path.dirname(current)) {
      for (const name of ['cgroup.procs', 'cgroup.threads', 'cgroup.subtree_control']) {
        const info = fs.lstatSync(path.join(current, name))
        if (!info.isFile() || info.uid !== 0 || info.mode & 0o022) return fail()
      }
      if (current === '/sys/fs/cgroup') break
    }
    const facts = unit(slot.parent.parent, timeout), stats = flat(target + '/cgroup.stat'), dying = stats.get('nr_dying_descendants')
    if (read('/proc/sys/kernel/random/boot_id', 64) !== slot.identity.boot_id || fs.statSync(target, { bigint: true }).ino.toString() !== slot.identity.cgroup_inode
      || facts.get('InvocationID') !== slot.identity.invocation_id || facts.get('ControlGroup') !== slot.parent.cgroup_path || facts.get('Job') !== ''
      || facts.get('MemoryMax') !== String(slot.parent.memory_bytes) || facts.get('TasksMax') !== String(slot.parent.pids)
      || number(target + '/memory.max') !== slot.parent.memory_bytes || number(target + '/pids.max') !== slot.parent.pids || read(target + '/memory.swap.max', 128) !== '0'
      || flat(target + '/cgroup.events').get('populated') !== '0' || stats.get('nr_descendants') !== '0' || !/^(0|[1-9][0-9]*)$/.test(dying ?? '')) return fail()
    cpu(target, slot.parent.nano_cpus);assertCurrent()
    if (fs.statSync(target, { bigint: true }).ino.toString() !== slot.identity.cgroup_inode) return fail()
    return { memory: number(target + '/memory.current'), dying: dying! }
  }
  const before = verify()
  if(assertObjects&&assertObjects()!==undefined)return fail()
  if (before.memory > 0) {
    verify()
    const fd = fs.openSync(target + '/memory.reclaim', fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
    try {
      const info = fs.fstatSync(fd), bytes = Buffer.from(String(before.memory))
      if (!info.isFile() || info.uid !== 0 || info.mode & 0o022) return fail()
      try { if (fs.writeSync(fd, bytes) !== bytes.length) return fail() }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EAGAIN') throw error }
    } finally { fs.closeSync(fd) }
  }
  const after = verify()
  const ready=objectsReady?objectsReady()===true:after.dying==='0'
  assertCurrent()
  return { version: 1, operation_id: request.operation_id, baseline_id: slot.baseline_id, helper_invocation_id: invocation,
    state: after.memory <= slot.parent.memory_bytes && ready ? 'ready' : 'reclaiming', memory_current_bytes: after.memory }
}

/** Capacity transition only. The Root owner must prove the original Core/definitions stopped and retire this helper before returning C. */
export function executeLinuxControlPoolTransition(request: LinuxExecutionControlPoolRequest, assertCurrent: () => void,
  assertObjects: () => void, objectsReady: () => boolean): LinuxExecutionControlPoolResult {
  const closed = (value: unknown, fields: string) => !!value && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).sort().join(',') === fields
  if (process.platform !== 'linux' || process.getuid?.() !== 0 || !closed(request, 'helper,kind,lease,operation_id,slot,version')
    || request.version !== 1 || !controlUuid(request.operation_id) || !['activate_control', 'park_control'].includes(request.kind)
    || ![assertCurrent, assertObjects, objectsReady].every(value => typeof value === 'function')) return fail()
  const { slot, lease } = request, b = slot?.baseline, p = slot?.parent
  if (!closed(slot, 'baseline,identity,parent') || !closed(b, 'baseline_id,commitment_resources,kind,pool_id,resources,slot_id')
    || b.kind !== 'control' || !controlUuid(b.baseline_id) || !controlUuid(b.pool_id) || !positive(b.slot_id) || b.slot_id > 200
    || !closed(b.resources, 'memory_bytes,pids') || !closed(b.commitment_resources, 'memory_bytes,pids')
    || ![b.resources.memory_bytes, b.resources.pids, b.commitment_resources.memory_bytes, b.commitment_resources.pids].every(positive)
    || !closed(p, 'cgroup_path,memory_bytes,nano_cpus,parent,pids') || p.memory_bytes !== b.resources.memory_bytes || p.pids !== b.resources.pids
    || !positive(p.nano_cpus) || p.nano_cpus < 10000000 || p.nano_cpus % 10000 !== 0 || !/^[A-Za-z0-9_-]{1,220}\.slice$/.test(p.parent)
    || typeof p.cgroup_path !== 'string' || path.basename(p.cgroup_path) !== p.parent
    || !closed(lease, 'baseline_id,binding_sha256,boot_id,gid,instance_id,kind,lease_id,pool_id,slot_id,startup_id,state,uid')
    || lease.kind !== 'control' || !['committed', 'unknown'].includes(lease.state) || !controlUuid(lease.lease_id) || !controlUuid(lease.startup_id)
    || !controlUuid(lease.boot_id) || ![lease.binding_sha256, lease.instance_id].every(value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value))
    || !positive(lease.uid) || lease.uid > 0xfffffffe || !Number.isSafeInteger(lease.gid) || lease.gid < 0 || lease.gid > 0xfffffffe
    || lease.baseline_id !== b.baseline_id || lease.pool_id !== b.pool_id || lease.slot_id !== b.slot_id) return fail()
  const identity = copyLinuxResourceIdentity(slot.identity), memory = p.memory_bytes + b.commitment_resources.memory_bytes,
    pids = p.pids + b.commitment_resources.pids
  if (identity.boot_id !== lease.boot_id || ![memory, pids].every(positive)) return fail()
  assertCurrent()
  const { timeout, invocation } = helperIdentity(request.helper, request.operation_id)
  if (request.helper.cgroup_path === p.cgroup_path || request.helper.cgroup_path.startsWith(p.cgroup_path + '/')) return fail()
  const target = group(p.cgroup_path)
  const verify = (): number => {
    assertCurrent();group(p.cgroup_path)
    for (let current = target;; current = path.dirname(current)) {
      const controls = ['cgroup.procs', 'cgroup.threads', 'cgroup.subtree_control']
      if (current === target) controls.push('memory.max', 'memory.swap.max', 'pids.max', 'cpu.max', 'memory.reclaim')
      for (const name of controls) {
        const info = fs.lstatSync(path.join(current, name))
        if (!info.isFile() || info.uid !== 0 || info.mode & 0o022) return fail()
      }
      if (current === '/sys/fs/cgroup') break
    }
    const facts = unit(p.parent, timeout), stats = flat(target + '/cgroup.stat'), dying = stats.get('nr_dying_descendants')
    if (read('/proc/sys/kernel/random/boot_id', 64) !== identity.boot_id || fs.statSync(target, { bigint: true }).ino.toString() !== identity.cgroup_inode
      || facts.get('InvocationID') !== identity.invocation_id || facts.get('ControlGroup') !== p.cgroup_path || facts.get('Job') !== ''
      || ![String(p.memory_bytes), String(memory)].includes(facts.get('MemoryMax') ?? '')
      || ![String(p.pids), String(pids)].includes(facts.get('TasksMax') ?? '')
      || ![p.memory_bytes, memory].includes(number(target + '/memory.max')) || ![p.pids, pids].includes(number(target + '/pids.max'))
      || read(target + '/memory.swap.max', 128) !== '0' || flat(target + '/cgroup.events').get('populated') !== '0'
      || stats.get('nr_descendants') !== '0' || !/^(0|[1-9][0-9]*)$/.test(dying ?? '')) return fail()
    cpu(target, p.nano_cpus)
    if (assertObjects() !== undefined) return fail()
    assertCurrent()
    if (fs.statSync(target, { bigint: true }).ino.toString() !== identity.cgroup_inode) return fail()
    return number(target + '/memory.current')
  }
  const write = (name: 'memory.reclaim' | 'memory.max' | 'pids.max', value: number) => {
    const current = verify()
    if (name === 'memory.max' && value === p.memory_bytes && current > value) return fail()
    const fd = fs.openSync(target + '/' + name, fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
    try {
      const info = fs.fstatSync(fd), bytes = Buffer.from(String(value))
      if (!info.isFile() || info.uid !== 0 || info.mode & 0o022) return fail()
      try { if (fs.writeSync(fd, bytes) !== bytes.length) return fail() }
      catch (error) { if (name !== 'memory.reclaim' || (error as NodeJS.ErrnoException).code !== 'EAGAIN') throw error }
    } finally { fs.closeSync(fd) }
  }
  const result: LinuxExecutionControlPoolResult = { version: 1, operation_id: request.operation_id, baseline_id: b.baseline_id,
    lease_id: lease.lease_id, helper_invocation_id: invocation, state: 'unknown', memory_current_bytes: null }
  let current = verify()
  if (request.kind === 'activate_control') {
    if (current > p.memory_bytes || objectsReady() !== true) return fail()
  } else {
    if (current > 0) write('memory.reclaim', current)
    current = verify()
    const ready = objectsReady() === true
    assertCurrent()
    if (current > p.memory_bytes || !ready) return { ...result, state: 'reclaiming', memory_current_bytes: current }
  }
  const active = request.kind === 'activate_control', expectedMemory = active ? memory : p.memory_bytes, expectedPids = active ? pids : p.pids
  write('pids.max', expectedPids);write('memory.max', expectedMemory)
  verify()
  const marker = 'crabot-control-pool-operation-' + request.operation_id
  command('/usr/bin/busctl', ['--system', 'call', 'org.freedesktop.systemd1', unitPath(p.parent),
    'org.freedesktop.systemd1.Unit', 'SetProperties', 'ba(sv)', 'true', '3', 'MemoryMax', 't', String(expectedMemory),
    'TasksMax', 't', String(expectedPids), 'Description', 's', marker], timeout)
  current = verify()
  const configured = unit(p.parent, timeout)
  if (configured.get('Description') !== marker || configured.get('MemoryMax') !== String(expectedMemory) || configured.get('TasksMax') !== String(expectedPids)
    || number(target + '/memory.max') !== expectedMemory || number(target + '/pids.max') !== expectedPids
    || !active && current > p.memory_bytes || objectsReady() !== true) return fail()
  assertCurrent()
  return { ...result, state: active ? 'active' : 'parked', memory_current_bytes: current }
}
