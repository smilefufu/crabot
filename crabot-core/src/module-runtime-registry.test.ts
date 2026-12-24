import { afterEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs/promises'
import http from 'node:http'
import path from 'node:path'
import {
  areOnlyConsoleHostChildren,
  ModuleRuntimeRegistry,
  probeProcessStartIdentity,
  probeRuntimeIdentity,
  type OrphanTerminationCandidate,
  type RuntimeIdentity,
  type WindowsPortOwner,
} from './module-runtime-registry.js'

const cleanupDirs: string[] = []
let nextId = 0

function makeRegistry(
  identities: Map<number, string | null>,
  liveTrees: Set<number> = new Set(),
  options: {
    platform?: NodeJS.Platform
    ownerPid?: number
    inspectWindowsPortOwners?: (port: number) => Promise<WindowsPortOwner[]>
    probeWindowsBootTime?: () => Promise<string>
    probeRuntimeIdentity?: (port: number) => Promise<RuntimeIdentity | null>
    confirmOrphanTermination?: (candidate: OrphanTerminationCandidate) => Promise<boolean>
    confirmStaleManagedRecord?: (candidate: { record: unknown; record_path: string }) => Promise<boolean>
    probeErrorPids?: Set<number>
  } = {},
) {
  nextId += 1
  const dataDir = path.resolve(`test-data/module-runtime-registry-${process.pid}-${nextId}`)
  cleanupDirs.push(dataDir)
  const terminateTree = vi.fn(async () => undefined)
  const registry = new ModuleRuntimeRegistry(dataDir, {
    probeProcessStartIdentity: async (pid) => {
      if (options.probeErrorPids?.has(pid)) throw new Error(`Process identity probe failed for PID ${pid}`)
      return identities.get(pid) ?? null
    },
    isProcessTreeAlive: pid => liveTrees.has(pid),
    terminateProcessTree: terminateTree,
    platform: options.platform,
    ownerPid: options.ownerPid,
    inspectWindowsPortOwners: options.inspectWindowsPortOwners,
    probeWindowsBootTime: options.probeWindowsBootTime,
    probeRuntimeIdentity: options.probeRuntimeIdentity,
    confirmOrphanTermination: options.confirmOrphanTermination,
    confirmStaleManagedRecord: options.confirmStaleManagedRecord,
    createId: vi.fn()
      .mockReturnValueOnce(`instance-${nextId}`)
      .mockReturnValueOnce(`temp-${nextId}-1`)
      .mockReturnValueOnce(`temp-${nextId}-2`)
      .mockReturnValueOnce(`temp-${nextId}-3`),
    now: () => '2026-08-17T00:00:00.000Z',
  })
  return { dataDir, instanceId: `instance-${nextId}`, registry, terminateTree }
}

async function record(
  registry: ModuleRuntimeRegistry,
  runtimeId: string,
  moduleId: string,
  rootPid: number,
  modulePort: number,
): Promise<void> {
  await registry.recordSpawn({ runtimeId, moduleId, rootPid, modulePort })
}

afterEach(async () => {
  vi.restoreAllMocks()
  await Promise.all(cleanupDirs.splice(0).map(dir => fs.rm(dir, { recursive: true, force: true })))
})

describe('ModuleRuntimeRegistry', () => {
  it.each([undefined, 'ipc', 'pipe'] as const)('reads the exact version for %s transport and rejects mismatches without recovery actions', async transport => {
    const { dataDir, registry, terminateTree } = makeRegistry(new Map([[71000, 'original-start']]))
    const record = await registry.recordSpawn({ runtimeId: 'version-runtime', moduleId: 'memory-default', rootPid: 71000, modulePort: 19003, rpcTransport: transport })
    expect(record.schema_version).toBe(transport ? 2 : 1)
    expect(await registry.listRecords()).toEqual([record])
    const recordPath = path.join(dataDir, 'module-runtime-registry/records/version-runtime.json')
    for (const [schema_version, rpc_transport] of [[1, 'ipc'], [1, 'pipe'], [2, undefined], [2, 'http'], [3, 'ipc']]) {
      const bytes = JSON.stringify({ ...record, schema_version, rpc_transport })
      await fs.writeFile(recordPath, bytes)
      await expect(registry.recoverOrphans({ currentRuntimeIds: new Set(), gracefulTimeoutMs: 30000 })).rejects.toThrow('Invalid module runtime record')
      expect(terminateTree).not.toHaveBeenCalled()
      expect(await fs.readFile(recordPath, 'utf8')).toBe(bytes)
    }
  })

  it.each(['ipc', 'pipe'] as const)('retains an unproven detached Windows %s runtime without probing or killing a coincident TCP listener', async transport => {
    const identities = new Map<number, string | null>([[71000, 'original-start']])
    const inspectWindowsPortOwners = vi.fn(async () => [{ pid: 72000, process_name: 'unrelated', process_start_identity: 'other-start' }])
    const probeRuntimeIdentity = vi.fn(async () => null)
    const { registry, terminateTree } = makeRegistry(identities, new Set(), { platform: 'win32', inspectWindowsPortOwners, probeRuntimeIdentity })
    await registry.recordSpawn({ runtimeId: 'managed-runtime', moduleId: 'memory-default', rootPid: 71000, modulePort: 19003, rpcTransport: transport })
    identities.set(71000, null)
    await expect(registry.recoverOrphans({ currentRuntimeIds: new Set(), gracefulTimeoutMs: 30000 })).rejects.toThrow('Cannot prove detached managed runtime exit')
    expect(inspectWindowsPortOwners).not.toHaveBeenCalled()
    expect(probeRuntimeIdentity).not.toHaveBeenCalled()
    expect(terminateTree).not.toHaveBeenCalled()
    expect(await registry.listRecords()).toHaveLength(1)
  })

  it.each([
    ['ipc', null], ['pipe', null],
    ['ipc', 'win32:2026-11-12T05:00:00.0000000Z'],
    ['pipe', 'win32:2026-11-12T05:00:00.0000000Z'],
  ] as const)('settles a pre-reboot Windows %s runtime with current identity %s without targeting any process', async (transport, currentIdentity) => {
    const identities = new Map<number, string | null>([[71000, 'win32:2026-11-12T03:17:34.2398230Z']])
    const probeWindowsBootTime = vi.fn(async () => '2026-11-12T04:39:42.9165700Z')
    const inspectWindowsPortOwners = vi.fn(async () => [{ pid: 72000, process_name: 'unrelated', process_start_identity: 'other-start' }])
    const probeRuntimeIdentity = vi.fn(async () => null)
    const { registry, terminateTree } = makeRegistry(identities, new Set([71000]), {
      platform: 'win32', probeWindowsBootTime, inspectWindowsPortOwners, probeRuntimeIdentity,
    })
    await registry.recordSpawn({ runtimeId: 'before-reboot', moduleId: 'memory-default', rootPid: 71000, modulePort: 19003, rpcTransport: transport })
    identities.set(71000, currentIdentity)

    await registry.recoverOrphans({ currentRuntimeIds: new Set(), gracefulTimeoutMs: 30000 })

    expect(await registry.listRecords()).toEqual([])
    expect(probeWindowsBootTime).toHaveBeenCalledOnce()
    expect(inspectWindowsPortOwners).not.toHaveBeenCalled()
    expect(probeRuntimeIdentity).not.toHaveBeenCalled()
    expect(terminateTree).not.toHaveBeenCalled()
  })

  it('observes Windows boot time once when settling multiple pre-reboot transports', async () => {
    const identities = new Map<number, string | null>([
      [71000, 'win32:2026-11-12T03:17:34.2398230Z'], [71001, 'win32:2026-11-12T03:17:42.7610180Z'],
    ])
    const probeWindowsBootTime = vi.fn(async () => '2026-11-12T04:39:42.9165700Z')
    const { registry, terminateTree } = makeRegistry(identities, new Set(), { platform: 'win32', probeWindowsBootTime })
    await registry.recordSpawn({ runtimeId: 'before-ipc', moduleId: 'admin-web', rootPid: 71000, modulePort: 19001, rpcTransport: 'ipc' })
    await registry.recordSpawn({ runtimeId: 'before-pipe', moduleId: 'memory-default', rootPid: 71001, modulePort: 19003, rpcTransport: 'pipe' })
    identities.clear()

    await registry.recoverOrphans({ currentRuntimeIds: new Set(), gracefulTimeoutMs: 30000 })

    expect(await registry.listRecords()).toEqual([])
    expect(probeWindowsBootTime).toHaveBeenCalledOnce()
    expect(terminateTree).not.toHaveBeenCalled()
  })

  it.each([
    ['2026-11-12T03:00:00.0000000Z', false],
    ['2026-11-12T03:17:34.2398230Z', false],
    ['2026-11-12T03:17:34.2399999Z', false],
    ['invalid', false],
    ['2026-02-30T04:39:42.9165700Z', false],
    ['', true],
  ] as const)('retains detached records when boot observation %s fails to prove a reboot (failure=%s)', async (boot, failed) => {
    const identities = new Map<number, string | null>([[71000, 'win32:2026-11-12T03:17:34.2398230Z']])
    const probeWindowsBootTime = vi.fn(async () => { if (failed) throw new Error('OS observation failed'); return boot })
    const { dataDir, registry, terminateTree } = makeRegistry(identities, new Set(), { platform: 'win32', probeWindowsBootTime })
    await registry.recordSpawn({ runtimeId: 'unproven', moduleId: 'memory-default', rootPid: 71000, modulePort: 19003, rpcTransport: 'pipe' })
    const file = path.join(dataDir, 'module-runtime-registry/records/unproven.json'), before = await fs.readFile(file, 'utf8')
    identities.clear()

    await expect(registry.recoverOrphans({ currentRuntimeIds: new Set(), gracefulTimeoutMs: 30000 })).rejects.toThrow('Cannot prove detached managed runtime exit')

    expect(await fs.readFile(file, 'utf8')).toBe(before)
    expect(terminateTree).not.toHaveBeenCalled()
  })

  it('settles a pre-reboot Windows record even when probing the reused root PID throws access denied', async () => {
    const identities = new Map<number, string | null>([[4944, 'win32:2026-11-12T03:17:34.2398230Z']])
    const probeWindowsBootTime = vi.fn(async () => '2026-11-12T04:39:42.9165700Z')
    const probeErrorPids = new Set<number>()
    const { registry, terminateTree } = makeRegistry(identities, new Set(), {
      platform: 'win32',
      probeWindowsBootTime,
      probeErrorPids,
    })
    await registry.recordSpawn({ runtimeId: 'before-reboot-denied', moduleId: 'crabot-agent', rootPid: 4944, modulePort: 19003, rpcTransport: 'pipe' })
    probeErrorPids.add(4944)
    await registry.recoverOrphans({ currentRuntimeIds: new Set(), gracefulTimeoutMs: 30_000 })
    expect(await registry.listRecords()).toEqual([])
    expect(probeWindowsBootTime).toHaveBeenCalledOnce()
    expect(terminateTree).not.toHaveBeenCalled()
  })

  it('retains a same-boot Windows record when probing root PID throws and boot time does not prove reboot', async () => {
    const identities = new Map<number, string | null>([[4944, 'win32:2026-11-12T05:00:00.0000000Z']])
    const probeWindowsBootTime = vi.fn(async () => '2026-11-12T04:39:42.9165700Z')
    const probeErrorPids = new Set<number>()
    const { registry } = makeRegistry(identities, new Set(), {
      platform: 'win32',
      probeWindowsBootTime,
      probeErrorPids,
    })
    await registry.recordSpawn({ runtimeId: 'same-boot-denied', moduleId: 'crabot-agent', rootPid: 4944, modulePort: 19003, rpcTransport: 'pipe' })
    probeErrorPids.add(4944)
    await expect(registry.recoverOrphans({ currentRuntimeIds: new Set(), gracefulTimeoutMs: 30_000 }))
      .rejects.toThrow('Process identity probe failed for PID 4944')
    expect(await registry.listRecords()).toHaveLength(1)
  })

  it.each(['original-start', 'win32:invalid', 'win32:2026-02-30T03:17:34.2398230Z'])('retains an invalid Windows start identity %s without using boot time', async start => {
    const identities = new Map<number, string | null>([[71000, start]])
    const probeWindowsBootTime = vi.fn(async () => '2026-11-12T04:39:42.9165700Z')
    const { registry, terminateTree } = makeRegistry(identities, new Set(), { platform: 'win32', probeWindowsBootTime })
    await registry.recordSpawn({ runtimeId: 'invalid-start', moduleId: 'memory-default', rootPid: 71000, modulePort: 19003, rpcTransport: 'ipc' })
    identities.clear()

    await expect(registry.recoverOrphans({ currentRuntimeIds: new Set(), gracefulTimeoutMs: 30000 })).rejects.toThrow('Cannot prove detached managed runtime exit')

    expect(await registry.listRecords()).toHaveLength(1)
    expect(probeWindowsBootTime).not.toHaveBeenCalled()
    expect(terminateTree).not.toHaveBeenCalled()
  })

  it('retains a pre-reboot record when guarded recovery authority changes during the OS observation', async () => {
    let authorized = true
    const identities = new Map<number, string | null>([[71000, 'win32:2026-11-12T03:17:34.2398230Z']])
    const probeWindowsBootTime = vi.fn(async () => { authorized = false; return '2026-11-12T04:39:42.9165700Z' })
    const { dataDir, registry, terminateTree } = makeRegistry(identities, new Set(), { platform: 'win32', probeWindowsBootTime })
    await registry.recordSpawn({ runtimeId: 'guarded', moduleId: 'memory-default', rootPid: 71000, modulePort: 19003, rpcTransport: 'pipe' })
    const file = path.join(dataDir, 'module-runtime-registry/records/guarded.json'), before = await fs.readFile(file, 'utf8')
    identities.clear()

    await expect(registry.recoverOrphans({ currentRuntimeIds: new Set(), runtimeIds: new Set(['guarded']), gracefulTimeoutMs: 30000,
      verify: () => { if (!authorized) throw new Error('Recovery authority changed') },
    })).rejects.toThrow('Recovery authority changed')

    expect(await fs.readFile(file, 'utf8')).toBe(before)
    expect(terminateTree).not.toHaveBeenCalled()
  })

  it('probes the standard runtime identity RPC envelope', async () => {
    let requestBody: Record<string, unknown> | undefined
    const server = http.createServer((request, response) => {
      let body = ''
      request.on('data', chunk => { body += chunk })
      request.on('end', () => {
        requestBody = JSON.parse(body) as Record<string, unknown>
        response.writeHead(200, { 'Content-Type': 'application/json' })
        response.end(JSON.stringify({
          id: requestBody.id,
          success: true,
          data: {
            instance_id: 'instance-rpc',
            module_id: 'crabot-agent',
            runtime_id: 'runtime-rpc',
          },
          timestamp: '2026-08-17T00:00:00.000Z',
        }))
      })
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Expected TCP test server')

    try {
      await expect(probeRuntimeIdentity(address.port)).resolves.toEqual({
        instance_id: 'instance-rpc',
        module_id: 'crabot-agent',
        runtime_id: 'runtime-rpc',
      })
      expect(requestBody).toMatchObject({
        source: 'module-manager',
        method: 'get_runtime_identity',
        params: {},
      })
    } finally {
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
    }
  })

  it('captures a stable identity for the current process', async () => {
    const first = await probeProcessStartIdentity(process.pid)
    const second = await probeProcessStartIdentity(process.pid)

    expect(first).toBeTruthy()
    expect(second).toBe(first)
  })

  it('reports a PID with no live process as absent', async () => {
    expect(await probeProcessStartIdentity(2_147_483_647)).toBeNull()
  })

  it.each(['linux', 'win32'] as const)('recovers every stale runtime for one module before replacement on %s', async platform => {
    const identities = new Map<number, string | null>([
      [101, 'start-101'],
      [102, 'start-102'],
    ])
    const { registry, terminateTree } = makeRegistry(identities, new Set(), { platform, probeRuntimeIdentity: async () => null })
    await record(registry, 'runtime-a', 'crabot-agent', 101, 19003)
    await record(registry, 'runtime-b', 'crabot-agent', 102, 19003)

    await registry.recoverOrphans({
      moduleId: 'crabot-agent',
      currentRuntimeIds: new Set(),
      gracefulTimeoutMs: 30_000,
    })

    expect(terminateTree).toHaveBeenCalledTimes(2)
    const options = { gracefulTimeoutMs: 30_000, requireOwnedProcess: true, ...(platform === 'win32' ? {} : { modulePort: 19003 }) }
    expect(terminateTree).toHaveBeenNthCalledWith(1, 101, options)
    expect(terminateTree).toHaveBeenNthCalledWith(2, 102, options)
    expect(await registry.listRecords()).toEqual([])
  })

  it('preserves a runtime owned by the current MM', async () => {
    const identities = new Map<number, string | null>([[201, 'start-201']])
    const { registry, terminateTree } = makeRegistry(identities)
    await record(registry, 'runtime-current', 'memory-default', 201, 19004)

    await registry.recoverOrphans({
      moduleId: 'memory-default',
      currentRuntimeIds: new Set(['runtime-current']),
      gracefulTimeoutMs: 30_000,
    })

    expect(terminateTree).not.toHaveBeenCalled()
    expect((await registry.listRecords()).map(item => item.runtime_id)).toEqual(['runtime-current'])
  })

  it('ignores runtime records belonging to another Crabot instance', async () => {
    const identities = new Map<number, string | null>([[251, 'start-251']])
    const { dataDir, registry, terminateTree } = makeRegistry(identities)
    await record(registry, 'runtime-foreign', 'memory-default', 251, 19004)
    const recordPath = path.join(dataDir, 'module-runtime-registry', 'records', 'runtime-foreign.json')
    const stored = JSON.parse(await fs.readFile(recordPath, 'utf8')) as { instance_id: string }
    stored.instance_id = 'another-instance'
    await fs.writeFile(recordPath, `${JSON.stringify(stored, null, 2)}\n`, 'utf8')

    await registry.recoverOrphans({
      currentRuntimeIds: new Set(),
      gracefulTimeoutMs: 30_000,
    })

    expect(terminateTree).not.toHaveBeenCalled()
    expect((await registry.listRecords()).map(item => item.runtime_id)).toEqual(['runtime-foreign'])
  })

  it.each(['linux', 'darwin', 'win32'] as const)('removes a dead runtime record without signalling another process (%s)', async platform => {
    const identities = new Map<number, string | null>([[301, 'start-301']])
    const inspectWindowsPortOwners = vi.fn(async () => [])
    const { registry, terminateTree } = makeRegistry(identities, new Set(), { platform, inspectWindowsPortOwners })
    await record(registry, 'runtime-dead', 'feishu-default', 301, 19005)
    identities.set(301, null)

    await registry.recoverOrphans({
      moduleId: 'feishu-default',
      currentRuntimeIds: new Set(),
      gracefulTimeoutMs: 30_000,
    })

    expect(terminateTree).not.toHaveBeenCalled()
    expect(inspectWindowsPortOwners).toHaveBeenCalledTimes(platform === 'win32' ? 1 : 0)
    if (platform === 'win32') expect(inspectWindowsPortOwners).toHaveBeenCalledWith(19005)
    expect(await registry.listRecords()).toEqual([])
  })

  it.skipIf(process.platform === 'win32')('recovers a recorded POSIX process group after its root exits', async () => {
    const identities = new Map<number, string | null>([[351, 'start-351']])
    const liveTrees = new Set<number>()
    const { registry, terminateTree } = makeRegistry(identities, liveTrees)
    await record(registry, 'runtime-descendants', 'memory-default', 351, 19004)
    identities.set(351, null)
    liveTrees.add(351)

    await registry.recoverOrphans({
      moduleId: 'memory-default',
      currentRuntimeIds: new Set(),
      gracefulTimeoutMs: 30_000,
    })

    expect(terminateTree).toHaveBeenCalledWith(351, expect.objectContaining({
      gracefulTimeoutMs: 30_000,
      modulePort: 19004,
      requireOwnedProcess: true,
    }))
    expect(await registry.listRecords()).toEqual([])
  })

  it.skipIf(process.platform === 'win32')('removes a stale POSIX runtime record when its root PID has been reused', async () => {
    const identities = new Map<number, string | null>([[401, 'original-start']])
    const { registry, terminateTree } = makeRegistry(identities)
    await record(registry, 'runtime-reused', 'crabot-agent', 401, 19003)
    identities.set(401, 'replacement-start')

    await registry.recoverOrphans({
      moduleId: 'crabot-agent',
      currentRuntimeIds: new Set(),
      gracefulTimeoutMs: 30_000,
    })

    expect(terminateTree).not.toHaveBeenCalled()
    expect(await registry.listRecords()).toEqual([])
  })

  it('removes a stale Windows record when a reused root PID has no listener', async () => {
    const identities = new Map<number, string | null>([[401, 'original-start']])
    const inspectWindowsPortOwners = vi.fn(async () => [])
    const { registry, terminateTree } = makeRegistry(identities, new Set(), {
      platform: 'win32',
      inspectWindowsPortOwners,
    })
    await record(registry, 'runtime-reused', 'crabot-agent', 401, 19003)
    identities.set(401, 'replacement-start')

    await registry.recoverOrphans({
      moduleId: 'crabot-agent',
      currentRuntimeIds: new Set(),
      gracefulTimeoutMs: 30_000,
    })

    expect(inspectWindowsPortOwners).toHaveBeenCalledWith(19003)
    expect(terminateTree).not.toHaveBeenCalled()
    expect(await registry.listRecords()).toEqual([])
  })

  it('terminates an exact recorded Windows root without following later port owners', async () => {
    const identities = new Map<number, string | null>([[401, 'original-start']])
    const probeRuntimeIdentity = vi.fn(async () => null)
    const { registry, terminateTree } = makeRegistry(identities, new Set(), {
      platform: 'win32',
      probeRuntimeIdentity,
    })
    await record(registry, 'runtime-exact', 'crabot-agent', 401, 19003)

    await registry.recoverOrphans({
      currentRuntimeIds: new Set(),
      gracefulTimeoutMs: 30_000,
    })

    expect(terminateTree).toHaveBeenCalledWith(401, {
      gracefulTimeoutMs: 30_000,
      requireOwnedProcess: true,
    })
    expect(probeRuntimeIdentity).toHaveBeenCalledWith(19003)
    expect(await registry.listRecords()).toEqual([])
  })

  it('keeps the Windows record and blocks startup if the runtime survives root termination', async () => {
    const identities = new Map<number, string | null>([[401, 'original-start']])
    const expectedInstanceId = `instance-${nextId + 1}`
    const { registry } = makeRegistry(identities, new Set(), {
      platform: 'win32',
      probeRuntimeIdentity: async () => ({
        instance_id: expectedInstanceId,
        module_id: 'crabot-agent',
        runtime_id: 'runtime-exact',
      }),
    })
    await record(registry, 'runtime-exact', 'crabot-agent', 401, 19003)

    await expect(registry.recoverOrphans({
      currentRuntimeIds: new Set(),
      gracefulTimeoutMs: 30_000,
    })).rejects.toThrow('recorded runtime still responds')

    expect((await registry.listRecords()).map(item => item.runtime_id)).toEqual(['runtime-exact'])
  })

  it('fails non-interactive Windows startup with actionable details for a confirmed listener', async () => {
    const identities = new Map<number, string | null>([
      [401, 'original-start'],
      [451, 'listener-start'],
    ])
    const owner: WindowsPortOwner = {
      pid: 451,
      process_name: 'node.exe',
      command_line: 'node dist/main.js',
      process_start_identity: 'listener-start',
    }
    const expectedInstanceId = `instance-${nextId + 1}`
    const { dataDir, registry, terminateTree } = makeRegistry(identities, new Set(), {
      platform: 'win32',
      inspectWindowsPortOwners: async () => [owner],
      probeRuntimeIdentity: async () => ({
        instance_id: expectedInstanceId,
        module_id: 'crabot-agent',
        runtime_id: 'runtime-reused',
      }),
    })
    await record(registry, 'runtime-reused', 'crabot-agent', 401, 19003)
    identities.set(401, 'replacement-start')

    await expect(registry.recoverOrphans({
      currentRuntimeIds: new Set(),
      gracefulTimeoutMs: 30_000,
    })).rejects.toThrow(new RegExp(
      `crabot-agent[\\s\\S]*19003[\\s\\S]*451[\\s\\S]*node\\.exe[\\s\\S]*${dataDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`,
    ))

    expect(terminateTree).not.toHaveBeenCalled()
    expect((await registry.listRecords()).map(item => item.runtime_id)).toEqual(['runtime-reused'])
  })

  it('does not prompt or signal when the Windows listener runtime identity does not match', async () => {
    const identities = new Map<number, string | null>([
      [401, 'original-start'],
      [451, 'listener-start'],
    ])
    const confirmOrphanTermination = vi.fn(async () => true)
    const { registry, terminateTree } = makeRegistry(identities, new Set(), {
      platform: 'win32',
      inspectWindowsPortOwners: async () => [{
        pid: 451,
        process_name: 'other.exe',
        command_line: 'other.exe --serve',
        process_start_identity: 'listener-start',
      }],
      probeRuntimeIdentity: async () => ({
        instance_id: 'another-instance',
        module_id: 'crabot-agent',
        runtime_id: 'runtime-reused',
      }),
      confirmOrphanTermination,
    })
    await record(registry, 'runtime-reused', 'crabot-agent', 401, 19003)
    identities.set(401, 'replacement-start')

    await expect(registry.recoverOrphans({
      currentRuntimeIds: new Set(),
      gracefulTimeoutMs: 30_000,
    })).rejects.toThrow('did not prove the recorded runtime identity')

    expect(confirmOrphanTermination).not.toHaveBeenCalled()
    expect(terminateTree).not.toHaveBeenCalled()
    expect((await registry.listRecords()).map(item => item.runtime_id)).toEqual(['runtime-reused'])
  })

  it('does not terminate a confirmed Windows listener when the human declines', async () => {
    const identities = new Map<number, string | null>([
      [401, 'original-start'],
      [451, 'listener-start'],
    ])
    const expectedInstanceId = `instance-${nextId + 1}`
    const confirmOrphanTermination = vi.fn(async () => false)
    const { registry, terminateTree } = makeRegistry(identities, new Set(), {
      platform: 'win32',
      inspectWindowsPortOwners: async () => [{
        pid: 451,
        process_name: 'node.exe',
        command_line: 'node dist/main.js',
        process_start_identity: 'listener-start',
      }],
      probeRuntimeIdentity: async () => ({
        instance_id: expectedInstanceId,
        module_id: 'crabot-agent',
        runtime_id: 'runtime-reused',
      }),
      confirmOrphanTermination,
    })
    await record(registry, 'runtime-reused', 'crabot-agent', 401, 19003)
    identities.set(401, 'replacement-start')

    await expect(registry.recoverOrphans({
      currentRuntimeIds: new Set(),
      gracefulTimeoutMs: 30_000,
    })).rejects.toThrow('termination was not approved')

    expect(confirmOrphanTermination).toHaveBeenCalledOnce()
    expect(terminateTree).not.toHaveBeenCalled()
  })

  it('revalidates and terminates only the confirmed Windows listener PID', async () => {
    const identities = new Map<number, string | null>([
      [401, 'original-start'],
      [451, 'listener-start'],
    ])
    const owner: WindowsPortOwner = {
      pid: 451,
      process_name: 'node.exe',
      command_line: 'node dist/main.js',
      process_start_identity: 'listener-start',
    }
    const expectedInstanceId = `instance-${nextId + 1}`
    const inspectWindowsPortOwners = vi.fn(async () => [owner])
    const probeRuntimeIdentity = vi.fn(async () => ({
      instance_id: expectedInstanceId,
      module_id: 'crabot-agent',
      runtime_id: 'runtime-reused',
    }))
    const confirmOrphanTermination = vi.fn(async () => true)
    const { registry, terminateTree } = makeRegistry(identities, new Set(), {
      platform: 'win32',
      inspectWindowsPortOwners,
      probeRuntimeIdentity,
      confirmOrphanTermination,
    })
    await record(registry, 'runtime-reused', 'crabot-agent', 401, 19003)
    identities.set(401, 'replacement-start')

    await registry.recoverOrphans({
      currentRuntimeIds: new Set(),
      gracefulTimeoutMs: 30_000,
    })

    expect(inspectWindowsPortOwners).toHaveBeenCalledTimes(2)
    expect(probeRuntimeIdentity).toHaveBeenCalledTimes(2)
    expect(confirmOrphanTermination).toHaveBeenCalledOnce()
    expect(terminateTree).toHaveBeenCalledWith(451, {
      gracefulTimeoutMs: 30_000,
      requireOwnedProcess: true,
    })
    expect(await registry.listRecords()).toEqual([])
  })

  it('does not signal when the Windows listener changes during confirmation', async () => {
    const identities = new Map<number, string | null>([
      [401, 'original-start'],
      [451, 'listener-start'],
      [452, 'new-listener-start'],
    ])
    const expectedInstanceId = `instance-${nextId + 1}`
    const inspectWindowsPortOwners = vi.fn()
      .mockResolvedValueOnce([{
        pid: 451,
        process_name: 'node.exe',
        command_line: 'node dist/main.js',
        process_start_identity: 'listener-start',
      }])
      .mockResolvedValueOnce([{
        pid: 452,
        process_name: 'other.exe',
        command_line: 'other.exe --serve',
        process_start_identity: 'new-listener-start',
      }])
    const { registry, terminateTree } = makeRegistry(identities, new Set(), {
      platform: 'win32',
      inspectWindowsPortOwners,
      probeRuntimeIdentity: async () => ({
        instance_id: expectedInstanceId,
        module_id: 'crabot-agent',
        runtime_id: 'runtime-reused',
      }),
      confirmOrphanTermination: async () => true,
    })
    await record(registry, 'runtime-reused', 'crabot-agent', 401, 19003)
    identities.set(401, 'replacement-start')

    await expect(registry.recoverOrphans({
      currentRuntimeIds: new Set(),
      gracefulTimeoutMs: 30_000,
    })).rejects.toThrow('changed during confirmation')

    expect(terminateTree).not.toHaveBeenCalled()
  })

  it('removes only the exact runtime record named by a finalizer', async () => {
    const identities = new Map<number, string | null>([
      [501, 'start-old'],
      [502, 'start-replacement'],
    ])
    const { registry } = makeRegistry(identities)
    await record(registry, 'runtime-old', 'crabot-agent', 501, 19003)
    await record(registry, 'runtime-replacement', 'crabot-agent', 502, 19003)

    await registry.removeRuntime('runtime-old')

    expect((await registry.listRecords()).map(item => item.runtime_id)).toEqual(['runtime-replacement'])
  })

  it.each(['ipc', 'pipe'] as const)('records Windows Job owner proof and auto-recovers same-boot %s crash once owning MM exited', async transport => {
    const identities = new Map<number, string | null>([
      [60001, 'win32:2026-12-10T03:37:00.0000000Z'],
      [71000, 'win32:2026-12-10T03:37:33.4562290Z'],
    ])
    const confirmStaleManagedRecord = vi.fn(async () => true)
    const probeWindowsBootTime = vi.fn(async () => '2026-12-07T02:25:42.5000000Z')
    const { registry, terminateTree } = makeRegistry(identities, new Set(), {
      platform: 'win32',
      ownerPid: 60001,
      probeWindowsBootTime,
      confirmStaleManagedRecord,
    })

    const record = await registry.recordSpawn({
      runtimeId: 'job-proven',
      moduleId: 'crabot-agent',
      rootPid: 71000,
      modulePort: 19003,
      rpcTransport: transport,
      windowsJobBound: true,
    })
    expect(record.schema_version).toBe(2)
    expect(record.owner_pid).toBe(60001)
    expect(record.owner_process_start_identity).toBe('win32:2026-12-10T03:37:00.0000000Z')
    expect(record.windows_job_bound).toBe(true)

    // Same boot, root exited AND owning MM exited (or PID reused by another process).
    identities.set(71000, null)
    identities.set(60001, 'win32:2026-12-10T05:00:00.0000000Z')

    await registry.recoverOrphans({ currentRuntimeIds: new Set(), gracefulTimeoutMs: 30_000 })

    expect(await registry.listRecords()).toEqual([])
    expect(confirmStaleManagedRecord).not.toHaveBeenCalled()
    expect(terminateTree).not.toHaveBeenCalled()
  })

  it('retains a Job-proven record and refuses confirmation when the owning MM PID is still alive', async () => {
    const identities = new Map<number, string | null>([
      [60001, 'win32:2026-12-10T03:37:00.0000000Z'],
      [71000, 'win32:2026-12-10T03:37:33.4562290Z'],
    ])
    const confirmStaleManagedRecord = vi.fn(async () => true)
    const { registry, terminateTree } = makeRegistry(identities, new Set(), {
      platform: 'win32',
      ownerPid: 60001,
      probeWindowsBootTime: async () => '2026-12-07T02:25:42.5000000Z',
      confirmStaleManagedRecord,
    })

    await registry.recordSpawn({
      runtimeId: 'owner-alive',
      moduleId: 'crabot-agent',
      rootPid: 71000,
      modulePort: 19003,
      rpcTransport: 'ipc',
      windowsJobBound: true,
    })
    identities.set(71000, null)

    await expect(registry.recoverOrphans({ currentRuntimeIds: new Set(), gracefulTimeoutMs: 30_000 }))
      .rejects.toThrow('owning Module Manager PID 60001 is still running')
    expect(confirmStaleManagedRecord).not.toHaveBeenCalled()
    expect(terminateTree).not.toHaveBeenCalled()
    expect(await registry.listRecords()).toHaveLength(1)
  })

  it('fails closed when probing owning MM fails during same-boot Job recovery', async () => {
    const identities = new Map<number, string | null>([
      [60001, 'win32:2026-12-10T03:37:00.0000000Z'],
      [71000, 'win32:2026-12-10T03:37:33.4562290Z'],
    ])
    const probeErrorPids = new Set<number>()
    const confirmStaleManagedRecord = vi.fn(async () => true)
    const { registry } = makeRegistry(identities, new Set(), {
      platform: 'win32',
      ownerPid: 60001,
      probeWindowsBootTime: async () => '2026-12-07T02:25:42.5000000Z',
      confirmStaleManagedRecord,
      probeErrorPids,
    })

    await registry.recordSpawn({
      runtimeId: 'owner-probe-fail',
      moduleId: 'crabot-agent',
      rootPid: 71000,
      modulePort: 19003,
      rpcTransport: 'pipe',
      windowsJobBound: true,
    })
    identities.set(71000, null)
    probeErrorPids.add(60001)

    await expect(registry.recoverOrphans({ currentRuntimeIds: new Set(), gracefulTimeoutMs: 30_000 }))
      .rejects.toThrow('Process identity probe failed for PID 60001')
    expect(confirmStaleManagedRecord).not.toHaveBeenCalled()
    expect(await registry.listRecords()).toHaveLength(1)
  })

  it('omits Windows Job proof when windowsJobBound is false or owner identity probe returns null', async () => {
    const identities = new Map<number, string | null>([
      [71000, 'win32:2026-12-10T03:37:33.4562290Z'],
    ])
    const { registry } = makeRegistry(identities, new Set(), {
      platform: 'win32',
      ownerPid: 60001,
      probeWindowsBootTime: async () => '2026-12-07T02:25:42.5000000Z',
    })

    const noJob = await registry.recordSpawn({
      runtimeId: 'no-job',
      moduleId: 'crabot-agent',
      rootPid: 71000,
      modulePort: 19003,
      rpcTransport: 'ipc',
      windowsJobBound: false,
    })
    expect(noJob.windows_job_bound).toBeUndefined()
    expect(noJob.owner_pid).toBeUndefined()

    const noOwner = await registry.recordSpawn({
      runtimeId: 'no-owner-id',
      moduleId: 'memory-default',
      rootPid: 71000,
      modulePort: 19004,
      rpcTransport: 'pipe',
      windowsJobBound: true,
    })
    expect(noOwner.windows_job_bound).toBeUndefined()
    expect(noOwner.owner_pid).toBeUndefined()

    identities.set(71000, null)
    await expect(registry.recoverOrphans({ currentRuntimeIds: new Set(), gracefulTimeoutMs: 30_000 }))
      .rejects.toThrow('Cannot prove detached managed runtime exit')
    expect(await registry.listRecords()).toHaveLength(2)
  })

  it('rejects partial, malformed, unknown, or v1 records carrying Windows Job proof keys', async () => {
    const identities = new Map<number, string | null>([
      [60001, 'win32:2026-12-10T03:37:00.0000000Z'],
      [71000, 'win32:2026-12-10T03:37:33.4562290Z'],
    ])
    const { dataDir, registry } = makeRegistry(identities, new Set(), {
      platform: 'win32',
      ownerPid: 60001,
    })
    const valid = await registry.recordSpawn({
      runtimeId: 'strict-proof',
      moduleId: 'crabot-agent',
      rootPid: 71000,
      modulePort: 19003,
      rpcTransport: 'ipc',
      windowsJobBound: true,
    })
    const recordPath = path.join(dataDir, 'module-runtime-registry/records/strict-proof.json')
    const malformedCases: Array<Record<string, unknown>> = [
      { ...valid, owner_pid: undefined },
      { ...valid, owner_process_start_identity: undefined },
      { ...valid, windows_job_bound: undefined },
      { ...valid, windows_job_bound: false },
      { ...valid, owner_pid: 0 },
      { ...valid, owner_process_start_identity: '' },
      { ...valid, extra_unknown: 123 },
      { ...valid, schema_version: 1, rpc_transport: undefined },
    ]
    for (const candidate of malformedCases) {
      const json = JSON.stringify(candidate)
      await fs.writeFile(recordPath, json)
      await expect(registry.recoverOrphans({ currentRuntimeIds: new Set(), gracefulTimeoutMs: 30_000 }))
        .rejects.toThrow('Invalid module runtime record')
      expect(await fs.readFile(recordPath, 'utf8')).toBe(json)
    }
  })

  it('handles interactive stale record confirmation and re-checks root PID before deletion', async () => {
    const baseMap = (): Map<number, string | null> => new Map([[71000, 'win32:2026-12-10T03:37:33.4562290Z']])

    // 1. Denied by human -> retains record
    {
      const ids = baseMap()
      const { registry } = makeRegistry(ids, new Set(), {
        platform: 'win32',
        probeWindowsBootTime: async () => '2026-12-07T02:25:42.5000000Z',
        confirmStaleManagedRecord: async () => false,
      })
      await registry.recordSpawn({ runtimeId: 'deny-stale', moduleId: 'crabot-agent', rootPid: 71000, modulePort: 19003, rpcTransport: 'ipc' })
      ids.set(71000, null)
      await expect(registry.recoverOrphans({ currentRuntimeIds: new Set(), gracefulTimeoutMs: 30_000 }))
        .rejects.toThrow('not approved')
      expect(await registry.listRecords()).toHaveLength(1)
    }

    // 2. Approved by human, but root PID still active at re-check -> retains record
    {
      const ids = baseMap()
      const { registry } = makeRegistry(ids, new Set(), {
        platform: 'win32',
        probeWindowsBootTime: async () => '2026-12-07T02:25:42.5000000Z',
        confirmStaleManagedRecord: async () => {
          ids.set(71000, 'win32:2026-12-10T03:37:33.4562290Z')
          return true
        },
      })
      await registry.recordSpawn({ runtimeId: 'alive-on-recheck', moduleId: 'crabot-agent', rootPid: 71000, modulePort: 19003, rpcTransport: 'ipc' })
      ids.set(71000, null)
      await expect(registry.recoverOrphans({ currentRuntimeIds: new Set(), gracefulTimeoutMs: 30_000 }))
        .rejects.toThrow('is still running')
      expect(await registry.listRecords()).toHaveLength(1)
    }

    // 3. Approved by human and re-check confirms root is still gone -> removes record
    {
      const ids = baseMap()
      const confirm = vi.fn(async () => true)
      const { registry } = makeRegistry(ids, new Set(), {
        platform: 'win32',
        probeWindowsBootTime: async () => '2026-12-07T02:25:42.5000000Z',
        confirmStaleManagedRecord: confirm,
      })
      await registry.recordSpawn({ runtimeId: 'approve-stale', moduleId: 'crabot-agent', rootPid: 71000, modulePort: 19003, rpcTransport: 'pipe' })
      ids.set(71000, null)
      await registry.recoverOrphans({ currentRuntimeIds: new Set(), gracefulTimeoutMs: 30_000 })
      expect(confirm).toHaveBeenCalledOnce()
      expect(await registry.listRecords()).toEqual([])
    }
  })
})

describe('Job proof child scope', () => {
  const inspector = (values: Record<number, string | Error | null>) => (pid: number) => {
    const value = values[pid]
    if (value instanceof Error) throw value
    return typeof value === 'string' ? { executable: value } : null
  }

  it('accepts no children and console hosts only', () => {
    expect(areOnlyConsoleHostChildren([], inspector({}))).toBe(true)
    expect(areOnlyConsoleHostChildren([70001, 70002], inspector({
      70001: String.raw`C:\Windows\System32\conhost.exe`,
      70002: String.raw`C:\WINDOWS\system32\CONHOST.EXE`,
    }))).toBe(true)
  })

  it('rejects real early children, unreadable identities and malformed lists', () => {
    expect(areOnlyConsoleHostChildren([70003], inspector({
      70003: String.raw`C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe`,
    }))).toBe(false)
    expect(areOnlyConsoleHostChildren([70004], inspector({ 70004: new Error('gone') }))).toBe(false)
    expect(areOnlyConsoleHostChildren([70005], inspector({ 70005: null }))).toBe(false)
    expect(areOnlyConsoleHostChildren(undefined, inspector({}))).toBe(false)
  })
})
