import fs from 'node:fs'
import path from 'node:path'
import { ExecutionControlError } from './execution-control-protocol.js'
import { matchesLinuxBindOptions } from './execution-linux-workspace-bind.js'
import type { LinuxExecutionMount } from './execution-linux-observer.js'

const roots = ['/run/crabot-execution-workspaces', '/run/crabot-execution-domains', '/run/crabot-execution-engine']
const invalid = (): never => { throw new ExecutionControlError('NOT_READY') }
const decode = (s: string) => s.replace(/\\(040|011|012|134)/g, (_, octal) => String.fromCharCode(parseInt(octal, 8)))
const below = (entry: string, root: string) => entry === root || entry.startsWith(root + '/')
const engineRoot = (pid: number) => '/proc/' + pid + '/root'

function paired(root: string, file: string, kind: 'protected' | 'workspace' | 'input') {
  const host = fs.lstatSync(file, { bigint: true }), engine = fs.lstatSync(root + file, { bigint: true })
  if (host.dev !== engine.dev || host.ino !== engine.ino || host.mode !== engine.mode
    || host.uid !== engine.uid || host.gid !== engine.gid) return invalid()
  for (const item of [host, engine]) {
    if (kind === 'input') {
      if (!item.isFile() || item.uid !== 0n || item.nlink !== 1n || (item.mode & 0o7777n) !== 0o444n) return invalid()
    } else if (!item.isDirectory() || (kind === 'protected' ? item.uid !== 0n || item.mode & 0o022n : item.mode & 0o077n)) return invalid()
  }
  return host
}

/** Only called inside the original engine namespace observation. Never enter the peer's namespace. */
export function verifyEngineMountRoots(pid: number): void {
  const root = engineRoot(pid)
  for (const directory of ['/', '/run', ...roots]) paired(root, directory, 'protected')
}

function parse(text: string) {
  const lines = text.split('\n')
  if (lines.length > 4096) return invalid()
  return lines.map(line => {
    const [left, right] = line.split(' - '), a = left.split(' '), b = right?.split(' ')
    if (a.length < 6 || b?.length !== 3 || !/^[1-9][0-9]*$/.test(a[0]) || !/^[0-9]+$/.test(a[1])
      || !/^[0-9]+:[0-9]+$/.test(a[2]) || !a[4].startsWith('/') || !a[5]) return invalid()
    const options = a[5].split(',')
    return { point: decode(a[4]), root: decode(a[3]), options, shared: a.slice(6).find(s => s.startsWith('shared:')),
      type: b[0], identity: JSON.stringify([a[2], a[3], options.slice().sort(), b]) }
  })
}

/** A synchronous reading for one original domain. No result survives a request or an unmount. */
export class LinuxExecutionEngineMounts {
  private readonly root: string
  private readonly tables: ReturnType<typeof parse>[]
  constructor(pid: number, host: string, engine: string) {
    this.root = engineRoot(pid)
    verifyEngineMountRoots(pid)
    this.tables = [parse(host), parse(engine)]
    this.match('/', true)
    for (const point of ['/run', ...roots]) this.match(point, false)
  }

  private match(point: string, required: boolean) {
    const [a, b] = this.tables.map(entries => entries.filter(row => row.point === point))
    if (a.length !== b.length || a.length > 1 || required && !a.length) return invalid()
    if (!a.length) return null
    // Different mount IDs are expected. Sharing a peer group would propagate engine mounts back to the host.
    if (a[0].identity !== b[0].identity || a[0].shared && a[0].shared === b[0].shared) return invalid()
    return a[0]
  }

  private restrict(directory: string, allowed: ReadonlySet<string>): void {
    for (const entries of this.tables) for (const row of entries) {
      if (below(row.point, directory) && !allowed.has(row.point)) return invalid()
    }
  }

  private checkedMount(target: string, readOnly = false) {
    this.restrict(target, new Set([target]))
    const mount = this.match(target, true)!
    if (!matchesLinuxBindOptions(mount.options, readOnly)) return invalid()
    return mount
  }

  workspace(target: string, readOnly = false) {
    this.checkedMount(target, readOnly)
    return paired(this.root, target, 'workspace')
  }

  unmounted(target: string): void {
    this.restrict(target, new Set())
    paired(this.root, target, 'protected')
  }

  removed(directory: string): void {
    this.restrict(directory, new Set())
    for (const prefix of ['', this.root]) {
      try { fs.lstatSync(prefix + directory);return invalid() }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
    }
  }

  volume(target: string, bytes: number, inodes: number, noexec: boolean): void {
    const mount = this.checkedMount(target)
    if (mount.root !== '/' || mount.type !== 'tmpfs' || noexec && !mount.options.includes('noexec')) return invalid()
    paired(this.root, target, 'protected')
    const host = fs.statfsSync(target, { bigint: true }), engine = fs.statfsSync(this.root + target, { bigint: true })
    if (host.type !== 0x01021994n || host.blocks <= 0n || host.bsize <= 0n || host.blocks * host.bsize > BigInt(bytes)
      || host.files <= 0n || host.files > BigInt(inodes)
      || (['type', 'files', 'blocks', 'bsize'] as const).some(k => engine[k] !== host[k])) return invalid()
  }

  active(directory: string, mounts: readonly LinuxExecutionMount[], uid: number, gid: number, runtimeBytes: number): void {
    if (path.dirname(directory) !== roots[1]) return invalid()
    paired(this.root, directory, 'protected')
    const allowed = new Set([directory + '/io', directory + '/runtime'])
    this.volume(directory + '/io', 1048576, 128, true)
    this.volume(directory + '/runtime', runtimeBytes, 2048, false)
    for (const { source, destination, writable } of mounts) {
      const input = ['/etc/passwd', '/etc/group', '/etc/hosts'].includes(destination)
      const readOnlyTask = !writable && destination === '/workspace' && source.startsWith(directory + '/task-workspace.')
      if (path.resolve(source) !== source || !readOnlyTask && writable === input) return invalid()
      if (input) paired(this.root, source, 'input')
      else if (destination !== '/opt/opensandbox') {
        const bridge = destination === '/run/crabot-bridge'
        const owner = bridge ? paired(this.root, source, 'workspace') : this.workspace(source, readOnlyTask)
        if (owner.uid !== BigInt(uid) || owner.gid !== BigInt(gid)) return invalid()
        if (bridge) continue
        if (path.dirname(source) === directory) allowed.add(source)
        else if (path.dirname(source) !== roots[0] || destination !== '/workspace') return invalid()
      }
    }
    this.restrict(directory, allowed)
  }
}
