import { execFile } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import {
  DurableStorageCorruptionError,
  readJsonDurable,
  writeFileDurable,
  type DurableReadCorruptionEvent,
} from 'crabot-shared'
import {
  isProcessTreeAlive as isOwnedProcessTreeAlive,
  terminateProcessTree as terminateOwnedProcessTree,
  waitForProcessTreeExit,
  type TerminateProcessTreeOptions,
} from './process-tree.js'

const { probeProcessStartIdentity: probeModuleStartIdentity } = require('../../scripts/lib/module-process-start.cjs') as {
  probeProcessStartIdentity: (pid: number) => Promise<string | null>
}

export interface ModuleRuntimeRecord {
  schema_version: 1 | 2
  instance_id: string
  runtime_id: string
  module_id: string
  root_pid: number
  process_start_identity: string
  module_port: number
  rpc_transport?: 'ipc' | 'pipe'
  owner_pid?: number
  owner_process_start_identity?: string
  windows_job_bound?: true
  created_at: string
}

export interface RuntimeIdentity {
  instance_id: string
  module_id: string
  runtime_id: string
}

export interface WindowsPortOwner {
  pid: number
  process_name: string
  command_line?: string
  process_start_identity: string
}

export interface OrphanTerminationCandidate {
  record: ModuleRuntimeRecord
  record_path: string
  listener: WindowsPortOwner
}

export interface StaleManagedRecordCandidate {
  record: ModuleRuntimeRecord
  record_path: string
}

interface RecordSpawnInput {
  runtimeId: string
  moduleId: string
  rootPid: number
  modulePort: number
  rpcTransport?: 'ipc' | 'pipe'
  windowsJobBound?: boolean
}

interface RecoverOrphansInput {
  moduleId?: string
  runtimeIds?: ReadonlySet<string>
  currentRuntimeIds: ReadonlySet<string>
  gracefulTimeoutMs: number
  /** Current private recovery role; guarded calls require an explicit fixed scope. */
  verify?: () => void | Promise<void>
}

async function guardedOrphanStep<T>(verify: RecoverOrphansInput['verify'], operation: () => T | Promise<T>): Promise<T> {
  if (!verify) return operation()
  await verify()
  const result = await operation()
  await verify()
  return result
}

export interface ModuleRuntimeRegistryOptions {
  probeProcessStartIdentity?: (pid: number) => Promise<string | null>
  isProcessTreeAlive?: (pid: number, modulePort: number, rootExited: boolean) => boolean | Promise<boolean>
  terminateProcessTree?: (pid: number, options: TerminateProcessTreeOptions) => Promise<void>
  inspectWindowsPortOwners?: (port: number) => Promise<WindowsPortOwner[]>
  probeWindowsBootTime?: () => Promise<string>
  probeRuntimeIdentity?: (port: number) => Promise<RuntimeIdentity | null>
  confirmOrphanTermination?: (candidate: OrphanTerminationCandidate) => Promise<boolean>
  confirmStaleManagedRecord?: (candidate: StaleManagedRecordCandidate) => Promise<boolean>
  onStorageWarning?: (event: DurableReadCorruptionEvent) => void
  ownerPid?: number
  platform?: NodeJS.Platform
  createId?: () => string
  now?: () => string
}

function execFileText(file: string, args: string[], timeout?: number): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(file, args, {
      windowsHide: true,
      maxBuffer: 1024 * 1024,
      timeout,
      env: { ...process.env, LC_ALL: 'C' },
    }, (error, stdout) => {
      if (error) reject(error)
      else resolve(stdout)
    })
  })
}

export async function probeProcessStartIdentity(pid: number): Promise<string | null> {
  return probeModuleStartIdentity(pid)
}

// The OS console host is not a module-spawned child; only everything else keeps
// the spawn-to-assign window unproven. Unreadable identities fail closed.
export function areOnlyConsoleHostChildren(
  children: unknown,
  inspect: (pid: number) => { executable?: unknown } | null | undefined,
): boolean {
  return Array.isArray(children) && children.every(pid => {
    if (!Number.isInteger(pid)) return false
    try {
      const executable = inspect(pid as number)?.executable
      return typeof executable === 'string' && path.win32.basename(executable).toLowerCase() === 'conhost.exe'
    } catch {
      return false
    }
  })
}

function windowsTimestamp(value: string): number {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,7})?Z$/.test(value)) return NaN
  const time = Date.parse(value)
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 19) === value.slice(0, 19) ? time : NaN
}

async function probeWindowsBootTime(): Promise<string> {
  return (await execFileText(path.join((process.env.SystemRoot || process.env.WINDIR)!, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), [
    '-NoProfile', '-NonInteractive', '-Command',
    "$ErrorActionPreference='Stop'; (Get-CimInstance Win32_OperatingSystem).LastBootUpTime.ToUniversalTime().ToString('o')",
  ], 10000)).trim()
}

export async function inspectWindowsPortOwners(port: number): Promise<WindowsPortOwner[]> {
  const script = "$ErrorActionPreference='Stop'; "
    + `$listenerPids = @(Get-NetTCPConnection -State Listen -LocalPort ${port} -ErrorAction SilentlyContinue `
    + `| ForEach-Object { [int]$_.OwningProcess } | Sort-Object -Unique); `
    + `$owners = @($listenerPids | ForEach-Object { `
    + `$p = Get-CimInstance Win32_Process -Filter \"ProcessId = $($_)\"; `
    + `if ($null -ne $p) { [pscustomobject]@{ `
    + `pid = [int]$p.ProcessId; process_name = [string]$p.Name; `
    + `command_line = [string]$p.CommandLine; `
    + `process_start_identity = 'win32:' + $p.CreationDate.ToUniversalTime().ToString('o') } } }); `
    + `ConvertTo-Json -InputObject @($owners) -Compress -Depth 3`
  const output = await execFileText(path.join((process.env.SystemRoot || process.env.WINDIR)!, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), [
    '-NoProfile',
    '-NonInteractive',
    '-Command',
    script,
  ])
  const decoded = JSON.parse(output.trim() || '[]') as unknown
  if (!Array.isArray(decoded)) throw new Error(`Invalid Windows port owner response for port ${port}`)
  return decoded.map((item) => {
    if (!item || typeof item !== 'object') throw new Error(`Invalid Windows port owner for port ${port}`)
    const owner = item as Partial<WindowsPortOwner>
    if (!Number.isInteger(owner.pid) || (owner.pid ?? 0) <= 0
      || typeof owner.process_name !== 'string'
      || typeof owner.process_start_identity !== 'string') {
      throw new Error(`Invalid Windows port owner for port ${port}`)
    }
    return {
      pid: owner.pid!,
      process_name: owner.process_name,
      ...(owner.command_line ? { command_line: owner.command_line } : {}),
      process_start_identity: owner.process_start_identity,
    }
  })
}

export async function probeRuntimeIdentity(port: number): Promise<RuntimeIdentity | null> {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/get_runtime_identity`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: crypto.randomUUID(),
        source: 'module-manager',
        method: 'get_runtime_identity',
        params: {},
        timestamp: new Date().toISOString(),
      }),
      signal: AbortSignal.timeout(1500),
    })
    if (!response.ok) return null
    const body = await response.json() as { success?: unknown; data?: unknown }
    if (body.success !== true || !body.data || typeof body.data !== 'object') return null
    const identity = body.data as Partial<RuntimeIdentity>
    if (typeof identity.instance_id !== 'string'
      || typeof identity.module_id !== 'string'
      || typeof identity.runtime_id !== 'string') return null
    return {
      instance_id: identity.instance_id,
      module_id: identity.module_id,
      runtime_id: identity.runtime_id,
    }
  } catch {
    return null
  }
}

export function formatOrphanTerminationCandidate(candidate: OrphanTerminationCandidate): string {
  const { record, listener } = candidate
  return [
    'A confirmed orphan Crabot module is still listening:',
    `  module_id: ${record.module_id}`,
    `  runtime_id: ${record.runtime_id}`,
    `  port: ${record.module_port}`,
    `  listener_pid: ${listener.pid}`,
    `  process_name: ${listener.process_name}`,
    `  command_line: ${JSON.stringify(listener.command_line ?? '')}`,
    `  process_start_identity: ${listener.process_start_identity}`,
    `  runtime_record: ${candidate.record_path}`,
  ].join('\n')
}

export function formatStaleManagedRecordCandidate(candidate: StaleManagedRecordCandidate): string {
  const { record } = candidate
  return [
    'An unverified Crabot managed module record remains on disk:',
    `  module_id: ${record.module_id}`,
    `  runtime_id: ${record.runtime_id}`,
    `  rpc_transport: ${record.rpc_transport ?? 'unknown'}`,
    `  root_pid: ${record.root_pid}`,
    `  created_at: ${record.created_at}`,
    `  runtime_record: ${candidate.record_path}`,
  ].join('\n')
}

const ALLOWED_RECORD_KEYS = new Set([
  'schema_version',
  'instance_id',
  'runtime_id',
  'module_id',
  'root_pid',
  'process_start_identity',
  'module_port',
  'rpc_transport',
  'owner_pid',
  'owner_process_start_identity',
  'windows_job_bound',
  'created_at',
])

const WINDOWS_JOB_PROOF_KEYS = ['owner_pid', 'owner_process_start_identity', 'windows_job_bound'] as const

export function isModuleRuntimeRecord(value: unknown): value is ModuleRuntimeRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  if (Object.keys(value).some(key => !ALLOWED_RECORD_KEYS.has(key))) return false
  const record = value as Partial<ModuleRuntimeRecord>
  const baseValid = (record.schema_version === 1 && record.rpc_transport === undefined
    || record.schema_version === 2 && ['ipc', 'pipe'].includes(record.rpc_transport ?? ''))
    && typeof record.instance_id === 'string'
    && typeof record.runtime_id === 'string'
    && typeof record.module_id === 'string'
    && Number.isInteger(record.root_pid) && (record.root_pid ?? 0) > 0
    && typeof record.process_start_identity === 'string'
    && Number.isInteger(record.module_port) && (record.module_port ?? 0) > 0
    && typeof record.created_at === 'string'
  if (!baseValid) return false

  const hasAnyProofKey = WINDOWS_JOB_PROOF_KEYS.some(key => Object.prototype.hasOwnProperty.call(record, key))
  if (!hasAnyProofKey) return true
  if (record.schema_version !== 2) return false
  return Number.isInteger(record.owner_pid) && (record.owner_pid ?? 0) > 0
    && typeof record.owner_process_start_identity === 'string' && record.owner_process_start_identity.length > 0
    && record.windows_job_bound === true
}

export class ModuleRuntimeRegistry {
  private readonly registryDir: string
  private readonly recordsDir: string
  private readonly instanceIdPath: string
  private readonly probeStartIdentity: (pid: number) => Promise<string | null>
  private readonly isTreeAlive: (pid: number, modulePort: number, rootExited: boolean) => boolean | Promise<boolean>
  private readonly terminateTree: (pid: number, options: TerminateProcessTreeOptions) => Promise<void>
  private readonly inspectPortOwners: (port: number) => Promise<WindowsPortOwner[]>
  private readonly probeBootTime: () => Promise<string>
  private readonly probeModuleIdentity: (port: number) => Promise<RuntimeIdentity | null>
  private readonly confirmTermination?: (candidate: OrphanTerminationCandidate) => Promise<boolean>
  private readonly confirmStaleRecord?: (candidate: StaleManagedRecordCandidate) => Promise<boolean>
  private readonly onStorageWarning?: (event: DurableReadCorruptionEvent) => void
  private readonly ownerPid: number
  private readonly platform: NodeJS.Platform
  private readonly createId: () => string
  private readonly now: () => string
  private initializePromise?: Promise<void>
  private instanceId?: string

  constructor(dataDir: string, options: ModuleRuntimeRegistryOptions = {}) {
    this.registryDir = path.join(dataDir, 'module-runtime-registry')
    this.recordsDir = path.join(this.registryDir, 'records')
    this.instanceIdPath = path.join(this.registryDir, 'instance-id')
    this.probeStartIdentity = options.probeProcessStartIdentity ?? probeProcessStartIdentity
    this.platform = options.platform ?? process.platform
    this.isTreeAlive = options.isProcessTreeAlive ?? (async (pid, modulePort, rootExited) => {
      if (this.platform !== 'win32') return isOwnedProcessTreeAlive(pid)
      return !await waitForProcessTreeExit(pid, 0, 100, modulePort, () => rootExited)
    })
    this.terminateTree = options.terminateProcessTree ?? terminateOwnedProcessTree
    this.inspectPortOwners = options.inspectWindowsPortOwners ?? inspectWindowsPortOwners
    this.probeBootTime = options.probeWindowsBootTime ?? probeWindowsBootTime
    this.probeModuleIdentity = options.probeRuntimeIdentity ?? probeRuntimeIdentity
    this.confirmTermination = options.confirmOrphanTermination
    this.confirmStaleRecord = options.confirmStaleManagedRecord
    this.onStorageWarning = options.onStorageWarning
    this.ownerPid = options.ownerPid ?? process.pid
    this.createId = options.createId ?? (() => crypto.randomUUID())
    this.now = options.now ?? (() => new Date().toISOString())
  }

  async initialize(): Promise<void> {
    this.initializePromise ??= this.initializeOnce()
    await this.initializePromise
  }

  getInstanceId(): string {
    if (!this.instanceId) throw new Error('Module runtime registry is not initialized')
    return this.instanceId
  }

  createRuntimeId(): string {
    return this.createId()
  }

  async recordSpawn(input: RecordSpawnInput): Promise<ModuleRuntimeRecord> {
    await this.initialize()
    const processStartIdentity = await this.probeStartIdentity(input.rootPid)
    if (!processStartIdentity) {
      throw new Error(`Cannot capture process start identity for module ${input.moduleId} PID ${input.rootPid}`)
    }
    let ownerProof: { owner_pid: number; owner_process_start_identity: string; windows_job_bound: true } | undefined
    if (this.platform === 'win32' && input.rpcTransport && input.windowsJobBound === true) {
      try {
        const ownerIdentity = await this.probeStartIdentity(this.ownerPid)
        if (typeof ownerIdentity === 'string' && ownerIdentity.length > 0) {
          ownerProof = {
            owner_pid: this.ownerPid,
            owner_process_start_identity: ownerIdentity,
            windows_job_bound: true,
          }
        }
      } catch {
        ownerProof = undefined
      }
    }
    const record: ModuleRuntimeRecord = {
      schema_version: input.rpcTransport ? 2 : 1,
      instance_id: this.getInstanceId(),
      runtime_id: input.runtimeId,
      module_id: input.moduleId,
      root_pid: input.rootPid,
      process_start_identity: processStartIdentity,
      module_port: input.modulePort,
      ...(input.rpcTransport ? { rpc_transport: input.rpcTransport } : {}),
      ...(ownerProof ?? {}),
      created_at: this.now(),
    }
    await this.writeAtomic(this.recordPath(record.runtime_id), `${JSON.stringify(record, null, 2)}\n`)
    return record
  }

  async removeRuntime(runtimeId: string): Promise<void> {
    try {
      await fs.unlink(this.recordPath(runtimeId))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }

  async listRecords(): Promise<ModuleRuntimeRecord[]> {
    await this.initialize()
    const entries = (await fs.readdir(this.recordsDir, { withFileTypes: true }))
      .filter(entry => entry.isFile() && entry.name.endsWith('.json'))
      .sort((a, b) => a.name.localeCompare(b.name))
    const records: ModuleRuntimeRecord[] = []
    for (const entry of entries) {
      const filePath = path.join(this.recordsDir, entry.name)
      let parsed: unknown
      try {
        parsed = await readJsonDurable<unknown>(filePath, {
          onCorrupt: 'throw',
          validate: (value) => isModuleRuntimeRecord(value) && `${(value as ModuleRuntimeRecord).runtime_id}.json` === entry.name,
          onWarning: this.onStorageWarning,
        })
      } catch (error) {
        if (error instanceof DurableStorageCorruptionError && error.kind === 'corrupt_schema') {
          throw new Error(`Invalid module runtime record: ${filePath}`)
        }
        throw new Error(`Cannot read module runtime record ${filePath}: ${String(error)}`)
      }
      if (!isModuleRuntimeRecord(parsed) || `${parsed.runtime_id}.json` !== entry.name) {
        throw new Error(`Invalid module runtime record: ${filePath}`)
      }
      records.push(parsed)
    }
    return records
  }

  async recoverOrphans(input: RecoverOrphansInput): Promise<void> {
    const runtimeIds = input.runtimeIds === undefined ? undefined : new Set(input.runtimeIds)
    const { verify, moduleId, gracefulTimeoutMs } = input
    if (verify !== undefined && (typeof verify !== 'function' || runtimeIds === undefined)) throw new Error('Guarded orphan recovery requires an explicit runtime scope')
    const currentRuntimeIds = verify ? new Set(input.currentRuntimeIds) : input.currentRuntimeIds
    const records = await guardedOrphanStep(verify, () => this.listRecords())
    let windowsBootTime: number | undefined
    for (const record of records) {
      if (record.instance_id !== this.getInstanceId()) continue
      if (moduleId !== undefined && record.module_id !== moduleId) continue
      if (runtimeIds !== undefined && !runtimeIds.has(record.runtime_id)) continue
      if (currentRuntimeIds.has(record.runtime_id)) continue

      let currentIdentity: string | null = null
      let probeError: unknown = undefined
      try {
        currentIdentity = await guardedOrphanStep(verify, () => this.probeStartIdentity(record.root_pid))
      } catch (error) {
        probeError = error
      }
      if (this.platform === 'win32'
        && (probeError !== undefined || currentIdentity !== record.process_start_identity)) {
        if (record.rpc_transport) {
          const startedAt = record.process_start_identity.startsWith('win32:') ? windowsTimestamp(record.process_start_identity.slice(6)) : NaN
          if (Number.isFinite(startedAt)) {
            windowsBootTime ??= await guardedOrphanStep(verify, async () => {
              try { return windowsTimestamp(await this.probeBootTime()) } catch { return NaN }
            })
            // A reboot ended the entire old tree, even if its PID now belongs to another process.
            if (startedAt < windowsBootTime) {
              await guardedOrphanStep(verify, () => this.removeRuntime(record.runtime_id))
              continue
            }
          }
          if (probeError !== undefined) throw probeError
          if (record.windows_job_bound === true
            && record.owner_pid !== undefined
            && record.owner_process_start_identity !== undefined) {
            const ownerIdentity = await guardedOrphanStep(verify, () => this.probeStartIdentity(record.owner_pid!))
            if (ownerIdentity !== record.owner_process_start_identity) {
              // KILL_ON_JOB_CLOSE on the non-inheritable Job handle guarantees the entire
              // managed module tree exited once its owning MM process exited.
              await guardedOrphanStep(verify, () => this.removeRuntime(record.runtime_id))
              continue
            }
            throw new Error(
              `Cannot recover detached managed runtime ${record.module_id}/${record.runtime_id}: owning Module Manager PID ${record.owner_pid} is still running; retained runtime record: ${this.recordPath(record.runtime_id)}`,
            )
          }
          if (this.confirmStaleRecord) {
            const candidate: StaleManagedRecordCandidate = {
              record,
              record_path: this.recordPath(record.runtime_id),
            }
            if (!await guardedOrphanStep(verify, () => this.confirmStaleRecord!(candidate))) {
              throw new Error(`${formatStaleManagedRecordCandidate(candidate)}\nStartup stopped because stale runtime record removal was not approved.`)
            }
            const recheckedIdentity = await guardedOrphanStep(verify, () => this.probeStartIdentity(record.root_pid))
            if (recheckedIdentity === record.process_start_identity) {
              throw new Error(
                `Cannot remove stale runtime record ${record.module_id}/${record.runtime_id}: recorded root PID ${record.root_pid} is still running; retained runtime record: ${candidate.record_path}`,
              )
            }
            await guardedOrphanStep(verify, () => this.removeRuntime(record.runtime_id))
            continue
          }
          throw new Error(`Cannot prove detached managed runtime exit for ${record.module_id}/${record.runtime_id}; retained runtime record: ${this.recordPath(record.runtime_id)}`)
        }
        if (probeError !== undefined) throw probeError
        await this.recoverDetachedWindowsRuntime(record, gracefulTimeoutMs, verify)
        continue
      }
      if (probeError !== undefined) throw probeError
      if (!currentIdentity) {
        if (!await guardedOrphanStep(verify, () => this.isTreeAlive(record.root_pid, record.module_port, true))) {
          await guardedOrphanStep(verify, () => this.removeRuntime(record.runtime_id))
          continue
        }
        await guardedOrphanStep(verify, () => this.terminateTree(record.root_pid, {
          gracefulTimeoutMs,
          modulePort: record.module_port,
          requireOwnedProcess: true,
          isRootPidExited: () => true,
        }))
        await guardedOrphanStep(verify, () => this.removeRuntime(record.runtime_id))
        continue
      }
      if (currentIdentity !== record.process_start_identity) {
        // Detached POSIX modules use root_pid as PGID; that numeric PID cannot be
        // reused while any member of the recorded process group still exists.
        await guardedOrphanStep(verify, () => this.removeRuntime(record.runtime_id))
        continue
      }

      await guardedOrphanStep(verify, () => this.terminateTree(record.root_pid, this.platform === 'win32'
        ? {
            gracefulTimeoutMs,
            requireOwnedProcess: true,
          }
        : {
            gracefulTimeoutMs,
            modulePort: record.module_port,
            requireOwnedProcess: true,
          }))
      if (this.platform === 'win32'
        && !record.rpc_transport && this.runtimeIdentityMatches(record, await guardedOrphanStep(verify, () => this.probeModuleIdentity(record.module_port)))) {
        throw new Error(
          `Cannot recover orphan ${record.module_id}/${record.runtime_id}: recorded runtime still responds after terminating root PID ${record.root_pid}; runtime record: ${this.recordPath(record.runtime_id)}`,
        )
      }
      await guardedOrphanStep(verify, () => this.removeRuntime(record.runtime_id))
    }
  }

  private async recoverDetachedWindowsRuntime(
    record: ModuleRuntimeRecord,
    gracefulTimeoutMs: number,
    verify?: RecoverOrphansInput['verify'],
  ): Promise<void> {
    const owners = await guardedOrphanStep(verify, () => this.inspectPortOwners(record.module_port))
    if (owners.length === 0) {
      await guardedOrphanStep(verify, () => this.removeRuntime(record.runtime_id))
      return
    }
    if (owners.length !== 1) {
      throw new Error(
        `Cannot recover orphan ${record.module_id}/${record.runtime_id}: port ${record.module_port} has ambiguous Windows listeners ${owners.map(owner => owner.pid).join(', ')}; runtime record: ${this.recordPath(record.runtime_id)}`,
      )
    }

    const listener = owners[0]
    const listenerIdentity = await guardedOrphanStep(verify, () => this.probeStartIdentity(listener.pid))
    const runtimeIdentity = await guardedOrphanStep(verify, () => this.probeModuleIdentity(record.module_port))
    if (listenerIdentity !== listener.process_start_identity
      || !this.runtimeIdentityMatches(record, runtimeIdentity)) {
      throw new Error(
        `Cannot recover orphan ${record.module_id}/${record.runtime_id}: listener on port ${record.module_port} did not prove the recorded runtime identity; listener PID ${listener.pid}; runtime record: ${this.recordPath(record.runtime_id)}`,
      )
    }

    const candidate: OrphanTerminationCandidate = {
      record,
      record_path: this.recordPath(record.runtime_id),
      listener,
    }
    if (!this.confirmTermination) {
      throw new Error(
        `${formatOrphanTerminationCandidate(candidate)}\nRun \`crabot start\` in an interactive terminal to approve termination, or stop this process manually.`,
      )
    }
    if (!await guardedOrphanStep(verify, () => this.confirmTermination!(candidate))) {
      throw new Error(`${formatOrphanTerminationCandidate(candidate)}\nStartup stopped because orphan termination was not approved.`)
    }

    const ownersAfterConfirmation = await guardedOrphanStep(verify, () => this.inspectPortOwners(record.module_port))
    const runtimeIdentityAfterConfirmation = await guardedOrphanStep(verify, () => this.probeModuleIdentity(record.module_port))
    const processIdentityAfterConfirmation = await guardedOrphanStep(verify, () => this.probeStartIdentity(listener.pid))
    if (ownersAfterConfirmation.length !== 1
      || ownersAfterConfirmation[0].pid !== listener.pid
      || ownersAfterConfirmation[0].process_start_identity !== listener.process_start_identity
      || processIdentityAfterConfirmation !== listener.process_start_identity
      || !this.runtimeIdentityMatches(record, runtimeIdentityAfterConfirmation)) {
      throw new Error(
        `Cannot recover orphan ${record.module_id}/${record.runtime_id}: Windows listener identity changed during confirmation; runtime record: ${this.recordPath(record.runtime_id)}`,
      )
    }

    await guardedOrphanStep(verify, () => this.terminateTree(listener.pid, {
      gracefulTimeoutMs,
      requireOwnedProcess: true,
    }))
    await guardedOrphanStep(verify, () => this.removeRuntime(record.runtime_id))
  }

  private runtimeIdentityMatches(
    record: ModuleRuntimeRecord,
    identity: RuntimeIdentity | null,
  ): boolean {
    return identity?.instance_id === record.instance_id
      && identity.module_id === record.module_id
      && identity.runtime_id === record.runtime_id
  }

  private async initializeOnce(): Promise<void> {
    await fs.mkdir(this.recordsDir, { recursive: true })
    try {
      const raw = await fs.readFile(this.instanceIdPath, 'utf8')
      const instanceId = raw.trim()
      if (!instanceId || raw.includes('\0')) {
        const message = `Corrupt or empty instance ID at ${this.instanceIdPath}`
        this.onStorageWarning?.({
          filePath: this.instanceIdPath,
          kind: raw.includes('\0') ? 'corrupt_zero_filled' : 'corrupt_schema',
          action: 'failed_closed',
          message,
          recordedAt: new Date().toISOString(),
        })
        throw new Error(message)
      }
      this.instanceId = instanceId
      return
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }

    const instanceId = this.createId()
    await this.writeAtomic(this.instanceIdPath, `${instanceId}\n`)
    this.instanceId = instanceId
  }

  private recordPath(runtimeId: string): string {
    if (!/^[A-Za-z0-9_-]+$/.test(runtimeId)) {
      throw new Error(`Invalid module runtime ID: ${runtimeId}`)
    }
    return path.join(this.recordsDir, `${runtimeId}.json`)
  }

  private async writeAtomic(target: string, content: string): Promise<void> {
    await writeFileDurable(target, content)
  }
}
