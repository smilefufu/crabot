import fs from 'node:fs'
import path from 'node:path'
import { spawn, type ChildProcess } from 'node:child_process'
import { ExecutionControlError } from './execution-control-protocol.js'
import { matchesLinuxBindOptions, systemReadOnlyWorkspaceBind, systemWorkspaceBind, systemWorkspacePython } from './execution-linux-workspace-bind.js'

interface WorkspaceAnchor {
  source: string
  target: string
  uid: number
  gid: number
  identity?: { device: string; inode: string }
  requirePrivateMode?: true
  readOnly?: boolean
}
const preparing = new Set<string>(), producers = new Map<string, Set<ChildProcess>>()
const failure = (stage: string): never => { throw Object.assign(new ExecutionControlError('NOT_READY'), { stage }) }
const same = (a: fs.BigIntStats, b: fs.BigIntStats) => a.dev === b.dev && a.ino === b.ino
const canonical = (s: string) => typeof s === 'string' && s !== '/' && s === path.resolve(s) && !/[\0\r\n]/.test(s)

function matchesIdentity(stat: fs.BigIntStats, identity: NonNullable<WorkspaceAnchor['identity']>): boolean {
  return stat.dev.toString() === identity.device && stat.ino.toString() === identity.inode
}

function root(value: WorkspaceAnchor): void {
  if (process.platform !== 'linux' || process.getuid?.() !== 0 || process.geteuid?.() !== 0
    || !canonical(value.source) || !canonical(value.target) || value.source === value.target
    || !Number.isSafeInteger(value.uid) || value.uid < 1 || value.uid > 0xfffffffe
    || !Number.isSafeInteger(value.gid) || value.gid < 0 || value.gid > 0xfffffffe) failure('workspace_binding')
}

/** Walk through pinned parent descriptors; no ancestor or final component follows an employee symlink. */
function openSource(value: WorkspaceAnchor): number {
  let fd = fs.openSync('/', fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW)
  try {
    for (const part of value.source.slice(1).split('/')) {
      const next = fs.openSync('/proc/self/fd/' + fd + '/' + part,
        fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
      fs.closeSync(fd);fd = next
      const s = fs.fstatSync(fd, { bigint: true })
      if (!s.isDirectory() || ![0n, BigInt(value.uid)].includes(s.uid)
        || s.mode & 0o022n && !(s.uid === 0n && s.mode & 0o1000n)) failure('workspace_source')
    }
    const s = fs.fstatSync(fd, { bigint: true })
    if (s.uid !== BigInt(value.uid) || s.gid !== BigInt(value.gid) || s.mode & 0o077n) failure('workspace_source')
    if (value.requirePrivateMode && (s.mode & 0o7777n) !== 0o700n) failure('workspace_source')
    if (value.identity && !matchesIdentity(s, value.identity)) failure('workspace_source')
    return fd
  } catch (error) { fs.closeSync(fd);throw error }
}

function protectedParent(target: string): void {
  for (let current = path.dirname(target);; current = path.dirname(current)) {
    const s = fs.lstatSync(current)
    if (!s.isDirectory() || s.isSymbolicLink() || s.uid !== 0 || s.mode & 0o022) failure('workspace_anchor')
    if (current === '/') break
  }
}

/** Read-only check before a recovery attempt can allocate any instance resources. */
export function verifyLinuxExecutionWorkspaceSource(value: WorkspaceAnchor, assertCurrent: () => void): void {
  root(value);assertCurrent();protectedParent(value.target)
  const fd = openSource(value)
  try { assertCurrent() } finally { fs.closeSync(fd) }
}

function mount(target: string): { options: string[] } | null {
  const fd = fs.openSync('/proc/self/mountinfo', fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
  try {
    const bytes = Buffer.alloc(1024 * 1024 + 1);let size = 0, n = 0
    while (size < bytes.length && (n = fs.readSync(fd, bytes, size, bytes.length - size, null)) > 0) size += n
    if (size === bytes.length) failure('workspace_mount')
    const lines = bytes.subarray(0, size).toString('utf8').trim().split('\n')
    if (lines.length > 4096) failure('workspace_mount')
    const decode = (s: string) => s.replace(/\\(040|011|012|134)/g, (_m, octal) => String.fromCharCode(parseInt(octal, 8)))
    const found = lines.filter(line => decode(line.split(' ')[4] ?? '') === target)
    if (found.length > 1) failure('workspace_mount')
    return found.length ? { options: found[0].split(' ')[5].split(',') } : null
  } finally { fs.closeSync(fd) }
}

/** Read-only source/anchor binding. A path replacement never adopts a different directory. */
export function observeLinuxExecutionWorkspaceAnchor(value: WorkspaceAnchor, assertCurrent: () => void): boolean {
  root(value);assertCurrent()
  if (!linuxExecutionWorkspaceAnchorSettled(value.target)) return false
  return verifyAnchor(value, assertCurrent)
}

export function linuxExecutionWorkspaceAnchorSettled(target: string): boolean {
  return !preparing.has(target) && !producers.has(target)
}

/** Cleanup checks the sealed mount even when the original task directory has moved. */
export function observeLinuxExecutionTaskWorkspaceForCleanup(target: string, identity: NonNullable<WorkspaceAnchor['identity']>): boolean {
  return observeLinuxExecutionWorkspaceAnchorMount(target,identity)
}

/** Sealed anchor mount only; no task, recovery, ownership transfer or cleanup decision. */
export function observeLinuxExecutionWorkspaceAnchorMount(target: string, identity: NonNullable<WorkspaceAnchor['identity']>): boolean {
  if (process.platform !== 'linux' || process.getuid?.() !== 0 || process.geteuid?.() !== 0 || !canonical(target)) return failure('workspace_binding')
  protectedParent(target)
  if (!linuxExecutionWorkspaceAnchorSettled(target)) throw new ExecutionControlError('OUTCOME_UNKNOWN')
  const info = fs.lstatSync(target, { bigint: true })
  if (!info.isDirectory() || info.isSymbolicLink()) return failure('workspace_anchor')
  if (!mount(target)) {
    if (info.uid !== 0n || info.mode & 0o077n || fs.readdirSync(target).length) return failure('workspace_anchor')
    return false
  }
  if (!matchesIdentity(info, identity)) return failure('workspace_anchor')
  return true
}

function verifyAnchor(value: WorkspaceAnchor, assertCurrent: () => void): boolean {
  root(value);assertCurrent();protectedParent(value.target)
  const fd = openSource(value)
  try {
    const original = fs.fstatSync(fd, { bigint: true }), actual = fs.lstatSync(value.target, { bigint: true }), mounted = mount(value.target)
    if (!actual.isDirectory() || actual.isSymbolicLink() || !same(original, actual) || !mounted
      || !matchesLinuxBindOptions(mounted.options, value.readOnly)) return false
    assertCurrent()
    return same(original, fs.fstatSync(fd, { bigint: true })) && same(original, fs.lstatSync(value.target, { bigint: true }))
  } finally { fs.closeSync(fd) }
}

async function command(target: string, file: string, args: string[], ...descriptors: number[]): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false, bytes = 0
    const child = spawn(file, args, { cwd: '/', env: { PATH: '/usr/bin:/bin', LANG: 'C' },
      stdio: ['ignore', 'pipe', 'pipe', ...descriptors] })
    let held = producers.get(target)
    if (!held) { held = new Set();producers.set(target, held) }
    held.add(child)
    const exited = () => { held!.delete(child);if (!held!.size) producers.delete(target) }
    const finish = (ok: boolean) => {
      if (settled) return
      settled = true;clearTimeout(timer)
      if (ok) resolve();else reject(new ExecutionControlError('OUTCOME_UNKNOWN'))
    }
    const cancel = () => { if (settled) return;try { child.kill('SIGTERM') } catch { /* Unknown is retained until actual exit. */ }finish(false) }
    const timer = setTimeout(cancel, 5000)
    for (const stream of [child.stdout, child.stderr]) stream?.on('data', chunk => {
      if (settled) return
      bytes += chunk.length
      if (bytes > 16384) cancel()
    })
    child.once('error', () => { if (child.pid === undefined) exited();finish(false) })
    child.once('exit', (code, signal) => { exited();finish(code === 0 && signal === null) })
  })
}

/** Effect for the original persisted workspace preparation. The caller owns its operation record. */
export async function prepareLinuxExecutionWorkspaceAnchor(value: WorkspaceAnchor, assertCurrent: () => void, mode: 'system' | 'user'): Promise<void> {
  root(value);assertCurrent();protectedParent(value.target)
  if (mode !== 'system' && (mode !== 'user' || value.readOnly)) failure('workspace_binding')
  if (preparing.has(value.target) || producers.has(value.target)) throw new ExecutionControlError('OUTCOME_UNKNOWN')
  if (new Set([...preparing, ...producers.keys()]).size >= 200) throw new ExecutionControlError('CAPACITY_WAIT')
  preparing.add(value.target)
  let fd: number | undefined
  try {
    fd = openSource(value)
    if (mount(value.target)) throw new ExecutionControlError('OUTCOME_UNKNOWN')
    const target = fs.lstatSync(value.target, { bigint: true })
    if (!target.isDirectory() || target.isSymbolicLink() || target.uid !== 0n || target.mode & 0o077n
      || fs.readdirSync(value.target).length !== 0) failure('workspace_anchor')
    assertCurrent()
    if (mode === 'system') {
      const python = systemWorkspacePython()
      const out = fs.openSync(value.target, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
      try {
        if (!same(target, fs.fstatSync(out, { bigint: true })) || mount(value.target)) failure('workspace_anchor')
        assertCurrent()
        await command(value.target, python, ['-ISB', '-c', value.readOnly ? systemReadOnlyWorkspaceBind : systemWorkspaceBind], fd, out)
      } finally { fs.closeSync(out) }
    } else {
      await command(value.target, '/usr/bin/mount', ['--internal-only', '--no-mtab', '--no-canonicalize', '--bind', '/proc/self/fd/3', value.target], fd)
      assertCurrent()
      if (!same(fs.fstatSync(fd, { bigint: true }), fs.lstatSync(value.target, { bigint: true }))) failure('workspace_anchor')
      await command(value.target, '/usr/bin/mount', ['--internal-only', '--no-mtab', '--no-canonicalize', '-o', 'remount,bind,nodev,nosuid', value.target])
    }
    assertCurrent()
    if (!verifyAnchor(value, assertCurrent)) throw new ExecutionControlError('OUTCOME_UNKNOWN')
  } finally { if (fd !== undefined) fs.closeSync(fd);preparing.delete(value.target) }
}
