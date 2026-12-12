import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { controlUuid, ExecutionControlError } from './execution-control-protocol.js'
import { assertExecutionInstallBinding, type ExecutionInstallBinding } from './execution-platform-install.js'
import type { WorkerProcessIdentity } from 'crabot-shared'

interface Input {
  source_boot_id: string
  binding: ExecutionInstallBinding
  groups: readonly { unit: string; cgroup_path: string }[]
  runtime: readonly string[]
  controller: WorkerProcessIdentity | null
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

/** Neutral, bounded host observations only. Caller determines original ownership and settlement scope. */
async function observeHostAbsence(input: Input, minimumGroups: number) {
  try {
    input.assertCurrent()
    const binding = structuredClone(input.binding), source_boot_id = input.source_boot_id,
      groups = structuredClone(input.groups), runtime = [...input.runtime].sort(), controller = structuredClone(input.controller)
    assertExecutionInstallBinding(binding)
    if (process.platform !== 'linux' || process.getuid?.() !== 0 || process.geteuid?.() !== 0
      || !controlUuid(source_boot_id) || source_boot_id === binding.boot_id || !Array.isArray(groups) || groups.length < minimumGroups || groups.length > 384
      || !Array.isArray(input.runtime) || runtime.length > 64 || new Set(runtime).size !== runtime.length
      || runtime.some(value => !value.startsWith('/run/crabot-execution-domains/') || !controlUuid(value.slice('/run/crabot-execution-domains/'.length)))) return unknown()
    const units = new Map<string,string>()
    for (const group of groups) {
      if (!group || Object.keys(group).sort().join(',') !== 'cgroup_path,unit' || !/^[A-Za-z0-9_-]{1,220}\.(slice|service)$/.test(group.unit)
        || !canonical(group.cgroup_path) || !group.cgroup_path.startsWith('/crabot.slice/') || path.posix.basename(group.cgroup_path) !== group.unit
        || units.has(group.unit) || [...units.values()].includes(group.cgroup_path)) return unknown()
      units.set(group.unit,group.cgroup_path)
    }
    const absentCgroups = [...units.values()].map(group => '/sys/fs/cgroup'+group).sort(), names = [...units.keys()].sort()
    const observe = () => {
      input.assertCurrent()
      if (read('/proc/sys/kernel/random/boot_id',64) !== binding.boot_id
        || fs.readlinkSync('/proc/self/ns/mnt') !== fs.readlinkSync('/proc/1/ns/mnt')
        || controller && sameProcess(controller,input.native.inspectProcess(controller.pid))) return unknown()
      for (const target of [...absentCgroups,...names.map(name => '/run/systemd/transient/'+name),...runtime]) absent(target)
      return mountProof(runtime)
    }
    observe()
    const facts = names.length ? await unitProof(names) : [], mountinfo = observe()
    return {source_boot_id,boot_id:binding.boot_id,absent_cgroups:absentCgroups,absent_runtime:runtime,units:facts,mountinfo_sha256:mountinfo}
  } catch {
    input.assertCurrent();return unknown()
  }
}

/** Complete original Host scope; its original nonempty-group requirement is retained. */
export function readExecutionBootHostAbsence(input: Input) {
  return observeHostAbsence(input, 1)
}

/** Old descendants/runtime only. The caller separately verifies the rebuilt physical base before and after this observation. */
export function readExecutionBootHostRemainderAbsence(input: Input) {
  return observeHostAbsence(input, 0)
}
