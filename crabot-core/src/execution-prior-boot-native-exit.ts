import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { isDeepStrictEqual } from 'node:util'
import { controlUuid, ExecutionControlError } from './execution-control-protocol.js'
import { assertExecutionInstallBinding } from './execution-platform-install.js'
import type { WorkerProcessIdentity } from 'crabot-shared'
import type { ExecutionBootContext } from './execution-platform-boot.js'
import type { readExecutionPriorBootSource } from './execution-prior-boot-source.js'
import type { readExecutionPriorBootObjects } from './execution-prior-boot-objects.js'

interface Input {
  source: Pick<ReturnType<typeof readExecutionPriorBootSource>, 'source_boot_id' | 'core' | 'control' | 'work_slots' | 'domains' | 'work_dispatches' | 'control_dispatch'>
  binding: ExecutionBootContext['binding']
  domains: Pick<Awaited<ReturnType<typeof readExecutionPriorBootObjects>>['domains'][number], 'domain_id' | 'limits'>[]
  helpers_parent: string
  native: { inspectProcess(pid: number): WorkerProcessIdentity | null }
  assertCurrent(): void
}

const unknown = (): never => { throw new ExecutionControlError('OUTCOME_UNKNOWN') }
const canonical = (value: string) => typeof value === 'string' && value.startsWith('/') && value !== '/'
  && path.posix.normalize(value) === value && !/[\0\r\n]/.test(value)
const properties = ['Id', 'LoadState', 'ActiveState', 'FragmentPath', 'ControlGroup', 'InvocationID', 'Job'] as const
const environment = { PATH: '/usr/bin:/bin', LANG: 'C', SYSTEMD_COLORS: '0', SYSTEMD_PAGER: 'cat' }
const sameProcess = (original: WorkerProcessIdentity, current: WorkerProcessIdentity | null) => !!current
  && original.pid === current.pid && original.parent === current.parent && original.owner === current.owner
  && original.executable === current.executable && original.started === current.started

function read(file: string, maximum: number): string {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
  try {
    const info = fs.fstatSync(fd)
    if (!info.isFile() || info.uid !== 0 || info.mode & 0o022) return unknown()
    const bytes = Buffer.alloc(maximum + 1);let length = 0, count = 0
    while (length < bytes.length && (count = fs.readSync(fd, bytes, length, bytes.length - length, null)) > 0) length += count
    if (length > maximum) return unknown()
    return bytes.subarray(0, length).toString('utf8').trim()
  } finally { fs.closeSync(fd) }
}

/** A missing child is evidence only after every existing ancestor was checked without following links. */
function absent(target: string): void {
  if (!canonical(target)) return unknown()
  let current = ''
  for (const part of target.slice(1).split('/')) {
    current += '/' + part
    let info: fs.Stats
    try { info = fs.lstatSync(current) }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;throw error }
    if (current === target || !info.isDirectory() || info.uid !== 0 || info.mode & 0o022) return unknown()
  }
  return unknown()
}

function mountProof(roots: string[]): string {
  const text = read('/proc/1/mountinfo', 1048576)
  const decode = (value: string) => {
    if (/\\(?!040|011|012|134)/.test(value)) return unknown()
    return value.replace(/\\(040|011|012|134)/g, (_match, octal) => String.fromCharCode(parseInt(octal, 8)))
  }
  const retained = (value: string) => roots.some(root => value === root || value.startsWith(root + '/'))
  for (const line of text.split('\n')) {
    const split = line.split(' - '), left = split[0].split(' '), right = split[1]?.split(' ')
    if (split.length !== 2 || left.length < 6 || !right || right.length !== 3 || !/^[1-9][0-9]*$/.test(left[0])
      || !/^[0-9]+$/.test(left[1]) || !/^[0-9]+:[0-9]+$/.test(left[2])) return unknown()
    const root = decode(left[3]), point = decode(left[4]), source = decode(right[1])
    // A pinned network namespace has an nsfs root such as net:[4026531840].
    const namespace = right[0] === 'nsfs' && /^net:\[[1-9][0-9]*\]$/.test(root)
    if ((!root.startsWith('/') && !namespace) || !point.startsWith('/') || retained(root) || retained(point) || retained(source)) return unknown()
  }
  return createHash('sha256').update(text).digest('hex')
}

async function unitProof(names: string[]): Promise<Record<typeof properties[number], string>[]> {
  const text = await new Promise<string>((resolve, reject) => {
    execFile('/usr/bin/systemctl', ['show', ...names, ...properties.map(name => '--property=' + name)],
      { env: environment, cwd: '/', timeout: 5000, maxBuffer: 262144, encoding: 'utf8' }, (error, stdout) => {
        // show may return 1 for not-found units. Only complete, closed metadata below can prove absence.
        if (error && (error.code !== 1 || error.killed || error.signal)) reject(new ExecutionControlError('OUTCOME_UNKNOWN'))
        else resolve(stdout)
      })
  })
  if (Buffer.byteLength(text) > 262144) return unknown()
  const seen = new Set<string>()
  const result = text.trim().split(/\n\n+/).map(block => {
    const value: Record<string, string> = {}
    for (const line of block.split('\n')) {
      const at = line.indexOf('='), key = line.slice(0, at)
      if (at < 1 || !properties.includes(key as typeof properties[number]) || Object.prototype.hasOwnProperty.call(value, key)) return unknown()
      value[key] = line.slice(at + 1)
    }
    // Looking up a slice may synthesize its inactive definition without creating a cgroup.
    const validLoadState = value.LoadState === 'not-found' || value.LoadState === 'loaded' && value.Id?.endsWith('.slice')
    if (Object.keys(value).length !== properties.length || !names.includes(value.Id) || seen.has(value.Id)
      || !validLoadState || value.ActiveState !== 'inactive'
      || ['FragmentPath', 'ControlGroup', 'InvocationID', 'Job'].some(key => value[key] !== '')) return unknown()
    seen.add(value.Id)
    return value as Record<typeof properties[number], string>
  })
  if (result.length !== names.length) return unknown()
  return result.sort((a, b) => a.Id.localeCompare(b.Id))
}

/** Actual host observations only. It neither retires old helpers nor settles SQL or object deletion. */
export async function readExecutionPriorBootNativeExit(input: Input) {
  try {
    input.assertCurrent()
    const source = structuredClone(input.source), binding = structuredClone(input.binding), domains = structuredClone(input.domains)
    assertExecutionInstallBinding(binding)
    if (process.platform !== 'linux' || process.getuid?.() !== 0 || process.geteuid?.() !== 0
      || !controlUuid(source.source_boot_id) || source.source_boot_id === binding.boot_id
      || source.control.identity.boot_id !== source.source_boot_id || source.core.instance_id !== source.control.instance_id
      || source.core.uid !== source.control.uid || source.work_slots.length > 64 || source.domains.length > source.work_slots.length
      || domains.length !== source.domains.length || new Set(domains.map(row => row.domain_id)).size !== domains.length
      || input.helpers_parent !== '/crabot.slice/crabot-execution.slice/crabot-execution-helpers.slice') return unknown()
    const groups = new Set<string>(), units = new Map<string, string>()
    const add = (unit: string, group: string) => {
      if (!/^[A-Za-z0-9_-]{1,220}\.(slice|service)$/.test(unit) || !canonical(group) || path.posix.basename(group) !== unit
        || units.has(unit)) return unknown()
      units.set(unit, group);groups.add('/sys/fs/cgroup' + group)
    }
    add(source.control.parent.parent, source.control.parent.cgroup_path)
    for (const slot of source.work_slots) {
      if (slot.instance_id !== source.control.instance_id || slot.identity.boot_id !== source.source_boot_id) return unknown()
      add(slot.parent.parent, slot.parent.cgroup_path)
    }
    if (source.core.launch) {
      const launch = source.core.launch
      if (launch.unit !== 'crabot-core-' + launch.startup_id.replace(/-/g, '') + '.service'
        || launch.parent_identity.boot_id !== source.source_boot_id || !isDeepStrictEqual(launch.parent, source.control.parent)) return unknown()
      add(launch.unit, launch.parent.cgroup_path + '/' + launch.unit)
    } else if (source.core.phase !== 'idle') return unknown()
    const runtime = source.domains.map(row => {
      if (!controlUuid(row.domain_id) || row.owner.instance_id !== source.control.instance_id) return unknown()
      const original = domains.find(item => item.domain_id === row.domain_id)
      if (!original) return unknown()
      const limit = original.limits
      if (!source.work_slots.some(slot => path.posix.dirname(limit.domain.cgroup_path) === slot.parent.cgroup_path)
        || !limit.domain.parent.endsWith('-' + row.domain_id.replace(/-/g, '') + '.slice')
        || path.posix.dirname(limit.work.cgroup_path) !== limit.domain.cgroup_path
        || path.posix.dirname(limit.auxiliary.cgroup_path) !== limit.domain.cgroup_path) return unknown()
      for (const role of [limit.domain, limit.work, limit.auxiliary]) add(role.parent, role.cgroup_path)
      return '/run/crabot-execution-domains/' + row.domain_id
    }).sort()
    const helpers = [...source.work_dispatches, ...(source.control_dispatch ? [source.control_dispatch] : [])]
    for (const helper of helpers) {
      const request = helper.request, unit = 'crabot-resource-' + request.operation_id.replace(/-/g, '') + '.service'
      if (!controlUuid(request.operation_id) || request.helper.unit !== unit || request.helper.cgroup_path !== input.helpers_parent + '/' + unit) return unknown()
      add(unit, request.helper.cgroup_path)
    }
    const absentCgroups = [...groups].sort(), unitNames = [...units.keys()].sort()
    const observe = () => {
      input.assertCurrent()
      if (read('/proc/sys/kernel/random/boot_id', 64) !== binding.boot_id
        || fs.readlinkSync('/proc/self/ns/mnt') !== fs.readlinkSync('/proc/1/ns/mnt')) return unknown()
      const birth = source.core.birth
      if (birth && (birth.identity.boot_id !== source.source_boot_id || sameProcess(birth.controller, input.native.inspectProcess(birth.controller.pid)))) return unknown()
      for (const target of [...absentCgroups, ...unitNames.map(name => '/run/systemd/transient/' + name), ...runtime]) absent(target)
      return mountProof(runtime)
    }
    observe()
    const unitFacts = await unitProof(unitNames)
    const mountinfo = observe()
    return { source_boot_id: source.source_boot_id, boot_id: binding.boot_id, original_core: source.core,
      absent_cgroups: absentCgroups, absent_runtime: runtime, units: unitFacts, mountinfo_sha256: mountinfo }
  } catch {
    input.assertCurrent()
    return unknown()
  }
}
