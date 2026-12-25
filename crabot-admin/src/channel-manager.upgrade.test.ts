import { afterEach, describe, expect, it, vi } from 'vitest'
import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { signRegistryPayload } from '../tests/helpers/signed-registry.js'
import { installTestChannel } from '../tests/helpers/installed-channel.js'
import { RpcCallError, RpcError } from 'crabot-shared'
import { ChannelManager, DEFAULT_STOP_TIMEOUT_MS, type ChannelManagerOptions } from './channel-manager.js'
import { CHANNEL_NPM_REGISTRY, ChannelPackageStore } from './channel-package.js'

const roots: string[] = []
afterEach(async () => {
  vi.restoreAllMocks()
  for (const root of roots.splice(0)) {
    await fs.rm(root, { recursive: true, force: true })
  }
})

async function writeSyntheticStage(
  stage: string,
  options: { name: string; version: string; hostApi?: unknown; marker?: string; failMainLoad?: boolean },
) {
  const pkgDir = path.join(stage, 'node_modules', options.name)
  await fs.mkdir(path.join(pkgDir, 'dist'), { recursive: true })
  const pkgJson: Record<string, unknown> = {
    name: options.name,
    version: options.version,
    main: 'dist/main.js',
  }
  if (options.hostApi !== undefined) pkgJson.crabot = { host_api: options.hostApi }
  await fs.writeFile(path.join(pkgDir, 'package.json'), JSON.stringify(pkgJson, null, 2))
  await fs.writeFile(
    path.join(pkgDir, 'dist/main.js'),
    options.failMainLoad
      ? 'throw new Error("corrupt plugin entry")'
      : 'exports.apply = () => {}; exports.createConfig = () => ({})',
  )
  await fs.writeFile(
    path.join(pkgDir, 'dist/onboard.js'),
    `exports.createOnboarder = () => ({ begin: async () => ({ marker: ${JSON.stringify(options.marker ?? options.version)} }), stopGc() {}, dispose: async () => {} });`,
  )
  await fs.writeFile(
    path.join(pkgDir, 'crabot-module.yaml'),
    `module_id: ${options.name.replace('crabot-', '')}
onboarding_methods:
  - id: device_code_oauth
    name: OAuth
    type: device_code
    handler: dist/onboard.js
`,
  )
}

function createPackument(versions: string[], overrides: Record<string, Record<string, unknown>> = {}) {
  return {
    versions: Object.fromEntries(
      versions.map(ver => [ver, { version: ver, ...(overrides[ver] ?? {}) }]),
    ),
  }
}

interface SimulatedMm {
  statuses: Map<string, string>
  definitions: Map<string, any>
  events: string[]
  startBehavior: Map<string, (id: string, def: any) => void>
  updateErrorFor: Set<string>
  rpc: Record<string, any>
}

function createSimulatedMm(): SimulatedMm {
  const statuses = new Map<string, string>()
  const definitions = new Map<string, any>()
  const events: string[] = []
  const startBehavior = new Map<string, (id: string, def: any) => void>()
  const updateErrorFor = new Set<string>()

  const rpc = {
    registerModuleDefinition: vi.fn(async (def: any) => {
      definitions.set(def.module_id, def)
      if (!statuses.has(def.module_id)) statuses.set(def.module_id, 'stopped')
    }),
    updateModuleDefinition: vi.fn(async (moduleId: string, updates: any) => {
      const def = definitions.get(moduleId)
      if (!def) throw new RpcCallError('NOT_FOUND', `Module not found: ${moduleId}`)
      if (statuses.get(moduleId) === 'running') {
        throw new RpcCallError('MODULE_MANAGER_MODULE_RUNNING', 'Module is running, stop it first')
      }
      if (updateErrorFor.has(moduleId)) {
        throw new Error(`Simulated updateModuleDefinition failure for ${moduleId}`)
      }
      const nextDef = { ...def, ...updates }
      definitions.set(moduleId, nextDef)
      const pkgMatch = String(nextDef.cwd ?? '').match(/([0-9]+\.[0-9]+\.[0-9]+)/)
      events.push(`update:${moduleId}:${pkgMatch?.[1] ?? 'unknown'}`)
      return { module_definition: nextDef }
    }),
    stopModule: vi.fn(async (moduleId: string) => {
      events.push(`stop:${moduleId}`)
      statuses.set(moduleId, 'stopped')
    }),
    startModule: vi.fn(async (moduleId: string) => {
      events.push(`start:${moduleId}`)
      const behavior = startBehavior.get(moduleId)
      if (behavior) {
        behavior(moduleId, definitions.get(moduleId))
      } else {
        statuses.set(moduleId, 'starting')
        setTimeout(() => {
          if (statuses.get(moduleId) === 'starting') statuses.set(moduleId, 'running')
        }, 15)
      }
    }),
    callModuleManager: vi.fn(async (method: string) => {
      if (method === 'list_modules') {
        return {
          modules: [...statuses.entries()].map(([module_id, status]) => ({ module_id, status })),
        }
      }
      return {}
    }),
  }

  return { statuses, definitions, events, startBehavior, updateErrorFor, rpc }
}

async function setupManager(options: {
  packuments?: Record<string, { status?: number; payload?: unknown; error?: Error }>
  executeImpl?: (stage: string, pkgName: string, version: string) => Promise<void>
  managerOptions?: Partial<ChannelManagerOptions>
} = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'channel-upgrade-'))
  roots.push(root)
  const mm = createSimulatedMm()

  const fetchMock = vi.fn(async (input: string | URL) => {
    const url = String(input)
    const pkg = decodeURIComponent(url.replace(`${CHANNEL_NPM_REGISTRY}/`, ''))
    const entry = options.packuments?.[pkg]
    if (entry?.error) throw entry.error
    if (!entry) {
      return {
        ok: true,
        status: 200,
        url,
        json: async () => createPackument(pkg === 'crabot-channel-feishu' ? ['0.1.1'] : ['0.1.3']),
      } as unknown as Response
    }
    const status = entry.status ?? 200
    return {
      ok: status >= 200 && status < 300,
      status,
      url,
      json: async () => entry.payload,
    } as unknown as Response
  })

  const execute = vi.fn(async (_cmd: string, args: string[]) => {
    const stage = args[args.indexOf('--prefix') + 1]
    const spec = args.at(-1)!
    const at = spec.lastIndexOf('@')
    const pkgName = spec.slice(0, at)
    const version = spec.slice(at + 1)
    if (options.executeImpl) {
      await options.executeImpl(stage, pkgName, version)
    } else {
      await writeSyntheticStage(stage, { name: pkgName, version, hostApi: 1 })
    }
    await fs.writeFile(
      path.join(stage, 'package-lock.json'),
      JSON.stringify({ packages: { [`node_modules/${pkgName}`]: { resolved: `${CHANNEL_NPM_REGISTRY}/${pkgName}/-/${pkgName}-${version}.tgz` } } }),
    )
    return { stdout: '', stderr: '' }
  })

  const manager = new ChannelManager(root, mm.rpc as any, {
    fetch: fetchMock as unknown as typeof fetch,
    execute: execute as any,
    pollIntervalMs: 5,
    stopTimeoutMs: 200,
    startTimeoutMs: 200,
    ...options.managerOptions,
  })
  await manager.initialize()
  return { root, mm, manager, fetchMock, execute }
}

describe('ChannelManager independent upgrade and rollback', () => {
  it('installs highest compatible stable version on first install and fails closed if npmmirror query fails', async () => {
    const { root, manager } = await setupManager({
      packuments: {
        'crabot-channel-feishu': {
          payload: createPackument(['0.1.1', '0.1.4', '0.1.5-rc.1', '0.1.6', '0.2.0'], {
            '0.1.6': { deprecated: 'use 0.1.4' },
            '0.1.4': { crabot: { host_api: 1 } },
          }),
        },
        'crabot-channel-slack': { error: new Error('network unreachable') },
      },
    })

    const feishu = await manager.installPlugin('channel-feishu')
    expect(feishu.version).toBe('0.1.4')
    const store = new ChannelPackageStore(path.join(root, 'channel-packages'))
    expect(store.readActiveStateSync().plugins['crabot-channel-feishu']?.active_version).toBe('0.1.4')

    await expect(manager.installPlugin('channel-slack')).rejects.toMatchObject({ code: 'CHANNEL_INSTALL_FAILED' })
    expect(manager.getImplementation('channel-slack')).toBeUndefined()
  })

  it('checkPluginUpdates checks all or single plugins, throws NOT_FOUND for unknown, and isolates per-plugin failures', async () => {
    const { manager } = await setupManager({
      packuments: {
        'crabot-channel-feishu': { payload: createPackument(['0.1.1']) },
        'crabot-channel-slack': { payload: createPackument(['0.1.3', '0.1.7']) },
        'crabot-channel-telegram': { error: new Error('timeout') },
      },
    })
    await manager.installPlugin('channel-feishu')

    const all = await manager.checkPluginUpdates()
    expect(all.items).toHaveLength(6)
    expect(all.items.find(i => i.implementation_id === 'channel-feishu')).toMatchObject({
      installed_version: '0.1.1',
      latest_compatible_version: '0.1.1',
      update_available: false,
    })
    expect(all.items.find(i => i.implementation_id === 'channel-slack')).toMatchObject({
      latest_compatible_version: '0.1.7',
      update_available: false,
    })
    expect(all.items.find(i => i.implementation_id === 'channel-telegram')?.error).toContain('检查更新失败')

    await expect(manager.checkPluginUpdates('unknown-channel')).rejects.toMatchObject({ code: 'NOT_FOUND' })
    const single = await manager.checkPluginUpdates('channel-feishu')
    expect(single.items).toHaveLength(1)
  })

  it('is a no-op when already on the latest compatible version', async () => {
    const { manager, mm, execute } = await setupManager({
      packuments: { 'crabot-channel-feishu': { payload: createPackument(['0.1.1', '0.1.4']) } },
    })
    await manager.installPlugin('channel-feishu')
    await manager.createInstance({ implementation_id: 'channel-feishu', name: 'fs-run', auto_start: false })
    mm.statuses.set('fs-run', 'running')
    execute.mockClear()

    const result = await manager.upgradePlugin('channel-feishu')
    expect(result).toMatchObject({
      implementation: { id: 'channel-feishu', version: '0.1.4' },
      previous_version: '0.1.4',
      restarted_instances: [],
    })
    expect(execute).not.toHaveBeenCalled()
    expect(mm.rpc.stopModule).not.toHaveBeenCalled()
  })

  it('leaves live instances and pointer untouched when staging download or host_api check fails', async () => {
    let availableVersions = ['0.1.1']
    let brokenDownload = false
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'channel-upgrade-stage-fail-'))
    roots.push(root)
    const mm = createSimulatedMm()
    const manager = new ChannelManager(root, mm.rpc as any, {
      fetch: vi.fn(async url => ({
        ok: true,
        status: 200,
        url: String(url),
        json: async () => createPackument(availableVersions),
      })) as any,
      execute: vi.fn(async (_cmd, args: string[]) => {
        const stage = args[args.indexOf('--prefix') + 1]
        const spec = args.at(-1)!
        const version = spec.slice(spec.lastIndexOf('@') + 1)
        const name = spec.slice(0, spec.lastIndexOf('@'))
        if (brokenDownload) throw new Error('checksum error')
        await writeSyntheticStage(stage, { name, version, hostApi: 1 })
        await fs.writeFile(path.join(stage, 'package-lock.json'), JSON.stringify({ packages: {} }))
        return { stdout: '', stderr: '' }
      }) as any,
      pollIntervalMs: 5,
    })
    await manager.initialize()
    await manager.installPlugin('channel-feishu')
    await manager.createInstance({ implementation_id: 'channel-feishu', name: 'fs-live', auto_start: true })
    mm.statuses.set('fs-live', 'running')

    availableVersions = ['0.1.1', '0.1.5']
    brokenDownload = true
    await expect(manager.upgradePlugin('channel-feishu')).rejects.toMatchObject({ code: 'CHANNEL_UPGRADE_FAILED' })
    expect(manager.getImplementation('channel-feishu')?.version).toBe('0.1.1')
    expect(mm.rpc.stopModule).not.toHaveBeenCalled()
    expect(mm.rpc.updateModuleDefinition).not.toHaveBeenCalled()
  })

  it('upgrades running+stopped instances in order, reloads onboarding, and retains only current+previous dirs', async () => {
    let versions = ['0.1.1']
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'channel-upgrade-happy-'))
    roots.push(root)
    const mm = createSimulatedMm()
    const manager = new ChannelManager(root, mm.rpc as any, {
      fetch: vi.fn(async url => ({
        ok: true,
        status: 200,
        url: String(url),
        json: async () => createPackument(versions),
      })) as any,
      execute: vi.fn(async (_cmd, args: string[]) => {
        const stage = args[args.indexOf('--prefix') + 1]
        const spec = args.at(-1)!
        const version = spec.slice(spec.lastIndexOf('@') + 1)
        const name = spec.slice(0, spec.lastIndexOf('@'))
        await writeSyntheticStage(stage, { name, version, hostApi: 1 })
        await fs.writeFile(path.join(stage, 'package-lock.json'), JSON.stringify({ packages: {} }))
        return { stdout: '', stderr: '' }
      }) as any,
      pollIntervalMs: 5,
    })
    await manager.initialize()
    await manager.installPlugin('channel-feishu')

    await manager.createInstance({ implementation_id: 'channel-feishu', name: 'fs-running', auto_start: false })
    await manager.createInstance({ implementation_id: 'channel-feishu', name: 'fs-stopped', auto_start: false })
    mm.statuses.set('fs-running', 'running')
    mm.statuses.set('fs-stopped', 'stopped')

    const reloadedVersions: string[] = []
    versions = ['0.1.1', '0.1.2']
    const first = await manager.upgradePlugin('channel-feishu', {
      onReload: async impl => { reloadedVersions.push(impl.version) },
    })
    expect(first).toMatchObject({
      implementation: { version: '0.1.2' },
      previous_version: '0.1.1',
      restarted_instances: ['fs-running'],
    })
    expect(reloadedVersions).toEqual(['0.1.2'])
    expect(mm.events).toEqual([
      'update:fs-stopped:0.1.2',
      'stop:fs-running',
      'update:fs-running:0.1.2',
      'start:fs-running',
    ])
    expect(mm.statuses.get('fs-stopped')).toBe('stopped')
    expect(mm.statuses.get('fs-running')).toBe('running')

    versions = ['0.1.1', '0.1.2', '0.1.3']
    await manager.upgradePlugin('channel-feishu')
    const dirs = (await fs.readdir(path.join(root, 'channel-packages/crabot-channel-feishu'))).sort()
    expect(dirs).toEqual(['0.1.2', '0.1.3'])
    const plugins = (await manager.listPlugins()).items
    expect(plugins.find(p => p.implementation_id === 'channel-feishu')).toMatchObject({
      version: '0.1.3',
      installed_version: '0.1.3',
      previous_version: '0.1.2',
      rollback_available: true,
    })
  })

  it('auto-rolls back pointer, onboarding, stopped & running instances on startup error or timeout', async () => {
    let versions = ['0.1.1']
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'channel-upgrade-autorollback-'))
    roots.push(root)
    const mm = createSimulatedMm()
    const manager = new ChannelManager(root, mm.rpc as any, {
      fetch: vi.fn(async url => ({
        ok: true,
        status: 200,
        url: String(url),
        json: async () => createPackument(versions),
      })) as any,
      execute: vi.fn(async (_cmd, args: string[]) => {
        const stage = args[args.indexOf('--prefix') + 1]
        const spec = args.at(-1)!
        const version = spec.slice(spec.lastIndexOf('@') + 1)
        const name = spec.slice(0, spec.lastIndexOf('@'))
        await writeSyntheticStage(stage, { name, version, hostApi: 1 })
        await fs.writeFile(path.join(stage, 'package-lock.json'), JSON.stringify({ packages: {} }))
        return { stdout: '', stderr: '' }
      }) as any,
      pollIntervalMs: 5,
      startTimeoutMs: 60,
      stopTimeoutMs: 60,
    })
    await manager.initialize()
    await manager.installPlugin('channel-feishu')
    await manager.createInstance({ implementation_id: 'channel-feishu', name: 'fs-live', auto_start: false })
    await manager.createInstance({ implementation_id: 'channel-feishu', name: 'fs-idle', auto_start: false })
    mm.statuses.set('fs-live', 'running')
    mm.statuses.set('fs-idle', 'stopped')

    // Case 1: new version enters error state on startup
    versions = ['0.1.1', '0.1.2']
    mm.startBehavior.set('fs-live', (id, def) => {
      if (String(def.cwd).includes('0.1.2')) {
        mm.statuses.set(id, 'error')
      } else {
        mm.statuses.set(id, 'running')
      }
    })
    const reloads: string[] = []
    await expect(manager.upgradePlugin('channel-feishu', {
      onReload: async impl => { reloads.push(impl.version) },
    })).rejects.toMatchObject({ code: 'CHANNEL_UPGRADE_ROLLED_BACK' })

    expect(manager.getImplementation('channel-feishu')?.version).toBe('0.1.1')
    expect(reloads).toEqual(['0.1.2', '0.1.1'])
    expect(mm.statuses.get('fs-live')).toBe('running')
    expect(mm.definitions.get('fs-live').cwd).toContain(`${path.sep}0.1.1${path.sep}`)
    expect(mm.definitions.get('fs-idle').cwd).toContain(`${path.sep}0.1.1${path.sep}`)
    expect(manager.getStartupError('fs-live')).toBeUndefined()

    // Case 2: new version hangs in starting until timeout
    versions = ['0.1.1', '0.1.3']
    mm.startBehavior.set('fs-live', (id, def) => {
      if (String(def.cwd).includes('0.1.3')) mm.statuses.set(id, 'starting')
      else mm.statuses.set(id, 'running')
    })
    await expect(manager.upgradePlugin('channel-feishu')).rejects.toMatchObject({ code: 'CHANNEL_UPGRADE_ROLLED_BACK' })
    expect(manager.getImplementation('channel-feishu')?.version).toBe('0.1.1')
    expect(mm.statuses.get('fs-live')).toBe('running')

    // Case 3: updateModuleDefinition fails on stopped instance -> rollback restores previous state cleanly
    mm.updateErrorFor.add('fs-idle')
    await expect(manager.upgradePlugin('channel-feishu')).rejects.toMatchObject({ code: 'CHANNEL_UPGRADE_ROLLED_BACK' })
    expect(manager.getImplementation('channel-feishu')?.version).toBe('0.1.1')
    mm.updateErrorFor.delete('fs-idle')

    // Case 4: rollback restart ALSO fails -> records startupError and still throws CHANNEL_UPGRADE_ROLLED_BACK
    mm.startBehavior.set('fs-live', id => { mm.statuses.set(id, 'error') })
    await expect(manager.upgradePlugin('channel-feishu')).rejects.toMatchObject({ code: 'CHANNEL_UPGRADE_ROLLED_BACK' })
    expect(manager.getStartupError('fs-live')).toContain('回滚重启未就绪')
  })

  it('supports manual rollback, rejects unavailable rollback, and enforces per-platform mutex', async () => {
    let versions = ['0.1.1']
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'channel-rollback-'))
    roots.push(root)
    const mm = createSimulatedMm()
    let releaseUpgrade: (() => void) | undefined
    const manager = new ChannelManager(root, mm.rpc as any, {
      fetch: vi.fn(async url => ({
        ok: true,
        status: 200,
        url: String(url),
        json: async () => createPackument(versions),
      })) as any,
      execute: vi.fn(async (_cmd, args: string[]) => {
        const stage = args[args.indexOf('--prefix') + 1]
        const spec = args.at(-1)!
        const version = spec.slice(spec.lastIndexOf('@') + 1)
        const name = spec.slice(0, spec.lastIndexOf('@'))
        if (version === '0.1.3') {
          await new Promise<void>(resolve => { releaseUpgrade = resolve })
        }
        await writeSyntheticStage(stage, { name, version, hostApi: 1 })
        await fs.writeFile(path.join(stage, 'package-lock.json'), JSON.stringify({ packages: {} }))
        return { stdout: '', stderr: '' }
      }) as any,
      pollIntervalMs: 5,
    })
    await manager.initialize()
    await manager.installPlugin('channel-feishu')
    await expect(manager.rollbackPlugin('channel-feishu')).rejects.toMatchObject({ code: 'CHANNEL_ROLLBACK_UNAVAILABLE' })

    await manager.createInstance({ implementation_id: 'channel-feishu', name: 'fs-main', auto_start: false })
    mm.statuses.set('fs-main', 'running')

    versions = ['0.1.1', '0.1.2']
    await manager.upgradePlugin('channel-feishu')

    // Mutex check while 0.1.3 upgrade is in-flight
    versions = ['0.1.1', '0.1.2', '0.1.3']
    const inflight = manager.upgradePlugin('channel-feishu')
    await vi.waitFor(() => expect(releaseUpgrade).toBeDefined())
    await expect(manager.upgradePlugin('channel-feishu')).rejects.toMatchObject({ code: 'CHANNEL_UPGRADE_CONFLICT' })
    await expect(manager.rollbackPlugin('channel-feishu')).rejects.toMatchObject({ code: 'CHANNEL_UPGRADE_CONFLICT' })
    await expect(manager.installPlugin('channel-feishu')).rejects.toMatchObject({ code: 'CHANNEL_UPGRADE_CONFLICT' })
    releaseUpgrade!()
    await inflight

    // Manual rollback 0.1.3 -> 0.1.2
    const rolled = await manager.rollbackPlugin('channel-feishu')
    expect(rolled).toMatchObject({
      implementation: { version: '0.1.2' },
      previous_version: '0.1.3',
      restarted_instances: ['fs-main'],
    })
    expect(mm.definitions.get('fs-main').cwd).toContain(`${path.sep}0.1.2${path.sep}`)

    // Missing previous dir rejects rollback
    await fs.rm(path.join(root, 'channel-packages/crabot-channel-feishu/0.1.3'), { recursive: true, force: true })
    await expect(manager.rollbackPlugin('channel-feishu')).rejects.toMatchObject({ code: 'CHANNEL_ROLLBACK_UNAVAILABLE' })

    // Rollback restart failure records startupError and throws CHANNEL_UPGRADE_FAILED
    versions = ['0.1.1', '0.1.2', '0.1.4']
    await manager.upgradePlugin('channel-feishu')
    mm.startBehavior.set('fs-main', id => { mm.statuses.set(id, 'error') })
    await expect(manager.rollbackPlugin('channel-feishu')).rejects.toMatchObject({ code: 'CHANNEL_UPGRADE_FAILED' })
    expect(manager.getStartupError('fs-main')).toContain('重启失败')
  })

  it('discovers matrix via signed @crabot/channel-registry, enforces revoked_versions, and degrades gracefully on checkPluginUpdates', async () => {
    const { generateRegistryKeys, packRegistry } = await import('../tests/helpers/signed-registry.js')
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'channel-registry-mgr-'))
    const work = await fs.mkdtemp(path.join(os.tmpdir(), 'channel-registry-work-'))
    roots.push(root, work)

    const generated = await generateRegistryKeys({ outDir: path.join(work, 'keys') })
    const publicKeys = {
      'key-2026-primary': generated.keys['key-2026-primary'].publicKeyPem,
      'key-2026-backup': generated.keys['key-2026-backup'].publicKeyPem,
    }

    const packSignedRegistry = async (serial: number, ver: string, revoked: Record<string, string[]> = {}) => {
      const input = path.join(work, `manifest-${serial}.json`)
      await fs.writeFile(input, JSON.stringify({
        schema_version: 1,
        serial,
        published_at: '2026-12-13T00:00:00.000Z',
        revoked_key_ids: [],
        revoked_versions: revoked,
        channels: [
          {
            implementation_id: 'channel-feishu',
            platform: 'feishu',
            name: '飞书 / Lark',
            package_name: 'crabot-channel-feishu',
            baseline_version: '0.1.1',
            compatible_range: '>=0.1.1 <0.2.0',
            host_api: 1,
            description: '飞书协作通道',
            experimental: false,
          },
          {
            implementation_id: 'channel-matrix',
            platform: 'matrix',
            name: 'Matrix',
            package_name: 'crabot-channel-matrix',
            baseline_version: '0.1.0',
            compatible_range: '>=0.1.0 <0.2.0',
            host_api: 1,
            description: '私有化 Matrix 协作渠道',
            experimental: false,
          },
        ],
      }), 'utf8')
      const summary = await packRegistry({
        inputPath: input,
        keyId: 'key-2026-primary',
        privateKeyPath: generated.keys['key-2026-primary'].privateKeyPath,
        version: ver,
        outDir: path.join(work, 'out'),
      })
      return { summary, tgz: await fs.readFile(summary.path) }
    }

    let registryRelease = await packSignedRegistry(1, '0.1.0')
    let registryAvailable = true
    let matrixVersions = ['0.1.0', '0.1.2']
    const mm = createSimulatedMm()

    const fetchMock = vi.fn(async (input: string | URL) => {
      const url = String(input)
      if (url.includes('%40crabot%2Fchannel-registry')) {
        if (!registryAvailable) throw new Error('registry offline')
        const tgzUrl = `https://cdn.npmmirror.com/@crabot/channel-registry/-/channel-registry-${registryRelease.summary.version}.tgz`
        return {
          ok: true,
          status: 200,
          url,
          json: async () => ({
            versions: {
              [registryRelease.summary.version]: {
                crabot: { registry_schema: 1 },
                dist: { tarball: tgzUrl, integrity: registryRelease.summary.integrity },
              },
            },
          }),
        }
      }
      if (url.includes('cdn.npmmirror.com/@crabot/channel-registry')) {
        return {
          ok: true,
          status: 200,
          url,
          arrayBuffer: async () => registryRelease.tgz.buffer.slice(
            registryRelease.tgz.byteOffset,
            registryRelease.tgz.byteOffset + registryRelease.tgz.byteLength,
          ),
        }
      }
      const pkg = decodeURIComponent(url.replace(`${CHANNEL_NPM_REGISTRY}/`, ''))
      if (pkg === 'crabot-channel-matrix') {
        return { ok: true, status: 200, url, json: async () => createPackument(matrixVersions) }
      }
      return { ok: true, status: 200, url, json: async () => createPackument(pkg === 'crabot-channel-feishu' ? ['0.1.1'] : ['0.1.3']) }
    })

    const execute = vi.fn(async (_cmd: string, args: string[]) => {
      const stage = args[args.indexOf('--prefix') + 1]
      const spec = args.at(-1)!
      const at = spec.lastIndexOf('@')
      const pkgName = spec.slice(0, at)
      const version = spec.slice(at + 1)
      await writeSyntheticStage(stage, { name: pkgName, version, hostApi: 1 })
      await fs.writeFile(path.join(stage, 'package-lock.json'), JSON.stringify({ packages: {} }))
      return { stdout: '', stderr: '' }
    })

    const manager = new ChannelManager(root, mm.rpc as any, {
      fetch: fetchMock as any,
      execute: execute as any,
      registryPublicKeys: publicKeys,
      pollIntervalMs: 5,
    })
    await manager.initialize()

    expect((await manager.listPlugins()).items.some(i => i.implementation_id === 'channel-matrix')).toBe(false)
    const refreshed = await manager.refreshCatalog()
    expect(refreshed.registry_serial).toBe(1)
    expect(refreshed.items.find(i => i.implementation_id === 'channel-matrix')).toMatchObject({
      package_name: 'crabot-channel-matrix',
      description: '私有化 Matrix 协作渠道',
      experimental: false,
    })

    const installed = await manager.installPlugin('channel-matrix')
    expect(installed.version).toBe('0.1.2')

    // Upgrade to 0.1.3 skipping revoked 0.1.4; revoke 0.1.2 as well so rollback is unavailable
    matrixVersions = ['0.1.0', '0.1.2', '0.1.3', '0.1.4']
    registryRelease = await packSignedRegistry(2, '0.1.1', { 'crabot-channel-matrix': ['0.1.2', '0.1.4'] })
    const checked = await manager.checkPluginUpdates()
    expect(checked.registry_refresh_error).toBeUndefined()
    expect(checked.items.find(i => i.implementation_id === 'channel-matrix')).toMatchObject({
      latest_compatible_version: '0.1.3',
    })

    // Re-install/upgrade skipping revoked 0.1.2 & 0.1.4
    registryRelease = await packSignedRegistry(3, '0.1.2', { 'crabot-channel-matrix': ['0.1.4'] })
    await manager.refreshCatalog()
    const upgraded = await manager.upgradePlugin('channel-matrix')
    expect(upgraded.implementation.version).toBe('0.1.3')

    registryRelease = await packSignedRegistry(4, '0.1.3', { 'crabot-channel-matrix': ['0.1.2', '0.1.4'] })
    await manager.refreshCatalog()
    await expect(manager.rollbackPlugin('channel-matrix')).rejects.toMatchObject({ code: 'CHANNEL_ROLLBACK_UNAVAILABLE' })

    // Graceful degradation when registry fetch fails during checkPluginUpdates()
    registryAvailable = false
    const degraded = await manager.checkPluginUpdates()
    expect(degraded.registry_refresh_error).toContain('刷新官方渠道目录失败')
    expect(degraded.items.find(i => i.implementation_id === 'channel-matrix')?.installed_version).toBe('0.1.3')
  })

  it('persists 0o600 local configs and generically syncs x-runtime-path updates while preserving masked secrets', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'channel-generic-config-'))
    roots.push(root)
    let runtimeState = {
      platform: 'matrix',
      credentials: { homeserver_url: 'https://im.example.com', as_token: '***', bot_user_id: '@bot:im.example.com' },
      group: { only_respond_to_mentions: true },
      cache: { max_days: 30 },
    }
    const mm = createSimulatedMm()
    mm.rpc.resolve = vi.fn(async (query: any) => [{ module_id: query.module_id, port: 19901 }])
    mm.rpc.call = vi.fn(async (_port: number, method: string, params: any) => {
      if (method === 'update_config') {
        if (params.config.group?.only_respond_to_mentions !== undefined) {
          runtimeState = { ...runtimeState, group: { only_respond_to_mentions: params.config.group.only_respond_to_mentions } }
        }
        if (params.config.cache?.max_days !== undefined) {
          runtimeState = { ...runtimeState, cache: { max_days: params.config.cache.max_days } }
        }
        if (params.config.credentials?.homeserver_url) {
          runtimeState = { ...runtimeState, credentials: { ...runtimeState.credentials, homeserver_url: params.config.credentials.homeserver_url } }
        }
        return { config: runtimeState, requires_restart: Boolean(params.config.credentials) }
      }
      return {}
    })

    const pkgDir = path.join(root, 'channel-packages/crabot-channel-telegram/0.1.3/node_modules/crabot-channel-telegram')
    await fs.mkdir(path.join(pkgDir, 'dist'), { recursive: true })
    await fs.writeFile(path.join(pkgDir, 'package.json'), JSON.stringify({ name: 'crabot-channel-telegram', version: '0.1.3', main: 'dist/main.js', crabot: { host_api: 1 } }))
    await fs.writeFile(path.join(pkgDir, 'dist/main.js'), 'exports.apply=()=>{};exports.createConfig=()=>({})')
    await fs.writeFile(path.join(pkgDir, 'crabot-module.yaml'), `module_id: channel-telegram
config_schema:
  type: object
  properties:
    TELEGRAM_BOT_TOKEN:
      type: string
      format: password
      x-runtime-path: credentials.as_token
    TELEGRAM_HOMESERVER:
      type: string
      x-runtime-path: credentials.homeserver_url
    TELEGRAM_ONLY_MENTION:
      type: string
      x-runtime-path: group.only_respond_to_mentions
    TELEGRAM_CACHE_DAYS:
      type: string
      x-runtime-path: cache.max_days
`)
    await fs.writeFile(path.join(root, 'channel-packages/crabot-channel-telegram/0.1.3/installation.json'), JSON.stringify({ name: 'crabot-channel-telegram', version: '0.1.3' }))

    const manager = new ChannelManager(root, mm.rpc as any)
    await manager.initialize()
    await manager.createInstance({
      implementation_id: 'channel-telegram',
      name: 'tg-1',
      auto_start: false,
      env: { TELEGRAM_BOT_TOKEN: 'real-secret-token', TELEGRAM_HOMESERVER: 'https://im.example.com' },
    })
    if (process.platform !== 'win32') {
      const mode = (await fs.stat(path.join(root, 'channel-configs/tg-1.json'))).mode & 0o777
      expect(mode).toBe(0o600)
    }

    // Masked '***' does NOT overwrite existing secret, while non-password and new secrets sync back
    await manager.updateConfig({
      instance_id: 'tg-1',
      config: {
        credentials: { as_token: '***', homeserver_url: 'https://im2.example.com' },
        group: { only_respond_to_mentions: false },
        cache: { max_days: 14 },
      },
    })
    expect(await manager.loadLocalConfig('tg-1')).toEqual({
      TELEGRAM_BOT_TOKEN: 'real-secret-token',
      TELEGRAM_HOMESERVER: 'https://im2.example.com',
      TELEGRAM_ONLY_MENTION: 'false',
      TELEGRAM_CACHE_DAYS: '14',
    })

    await manager.updateConfig({
      instance_id: 'tg-1',
      config: { credentials: { as_token: 'rotated-secret' } },
    })
    expect((await manager.loadLocalConfig('tg-1'))?.TELEGRAM_BOT_TOKEN).toBe('rotated-secret')

    await manager.updateConfig({
      instance_id: 'tg-1',
      config: { credentials: { as_token: '' } },
    })
    expect((await manager.loadLocalConfig('tg-1'))?.TELEGRAM_BOT_TOKEN).toBe('rotated-secret')
  })

  it('persists runtime updates for legacy channel-telegram manifest without x-runtime-path', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'channel-legacy-telegram-config-'))
    roots.push(root)
    let botToken = 'tg-initial-secret'
    let markdownFormat = 'auto'
    const mm = createSimulatedMm()
    mm.rpc.resolve = vi.fn(async (query: any) => [{ module_id: query.module_id, port: 19902 }])
    mm.rpc.call = vi.fn(async (_port: number, method: string, params: any) => {
      if (method === 'update_config') {
        let requiresRestart = false
        const incoming = params.config ?? {}
        if (typeof incoming.credentials?.bot_token === 'string' && incoming.credentials.bot_token.length > 0 && incoming.credentials.bot_token !== '***') {
          botToken = incoming.credentials.bot_token
          requiresRestart = true
        }
        if (typeof incoming.markdown_format === 'string' && incoming.markdown_format) {
          markdownFormat = incoming.markdown_format
        }
        return {
          config: { platform: 'telegram', credentials: { bot_token: '***' }, markdown_format: markdownFormat },
          requires_restart: requiresRestart,
        }
      }
      return {}
    })

    await installTestChannel(root, 'telegram')
    const manager = new ChannelManager(root, mm.rpc as any)
    await manager.initialize()
    await manager.createInstance({
      implementation_id: 'channel-telegram',
      name: 'tg-legacy',
      auto_start: false,
      env: { TELEGRAM_BOT_TOKEN: botToken, TELEGRAM_MARKDOWN_FORMAT: markdownFormat },
    })

    await manager.updateConfig({
      instance_id: 'tg-legacy',
      config: { credentials: { bot_token: '***' }, markdown_format: 'on' },
    })
    expect(await manager.loadLocalConfig('tg-legacy')).toEqual({
      TELEGRAM_BOT_TOKEN: 'tg-initial-secret',
      TELEGRAM_MARKDOWN_FORMAT: 'on',
    })

    await manager.updateConfig({
      instance_id: 'tg-legacy',
      config: { credentials: { bot_token: '' }, markdown_format: 'off' },
    })
    expect(await manager.loadLocalConfig('tg-legacy')).toEqual({
      TELEGRAM_BOT_TOKEN: 'tg-initial-secret',
      TELEGRAM_MARKDOWN_FORMAT: 'off',
    })

    await manager.updateConfig({
      instance_id: 'tg-legacy',
      config: { credentials: { bot_token: 'tg-rotated-secret' }, markdown_format: 'off' },
    })
    expect(await manager.loadLocalConfig('tg-legacy')).toEqual({
      TELEGRAM_BOT_TOKEN: 'tg-rotated-secret',
      TELEGRAM_MARKDOWN_FORMAT: 'off',
    })
  })

  it('respects cooldown caching for force=false catalog refresh and update checks, invalidates on mutation, and never caches total offline errors', async () => {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519', {
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    })
    const payload = {
      schema_version: 1,
      serial: 1,
      published_at: '2026-12-14T00:00:00.000Z',
      revoked_key_ids: [],
      revoked_versions: {},
      channels: [
        {
          implementation_id: 'channel-feishu',
          platform: 'feishu',
          name: '飞书',
          package_name: 'crabot-channel-feishu',
          baseline_version: '0.1.1',
          compatible_range: '>=0.1.1 <0.2.0',
          host_api: 1,
        },
        {
          implementation_id: 'channel-matrix',
          platform: 'matrix',
          name: 'Matrix',
          package_name: 'crabot-channel-matrix',
          baseline_version: '0.1.0',
          compatible_range: '>=0.1.0 <0.2.0',
          host_api: 1,
        },
      ],
    }
    const envelope = signRegistryPayload({ payload, keyId: 'key-2026-primary', privateKeyPem: privateKey })
    const entryBytes = Buffer.from(JSON.stringify(envelope, null, 2), 'utf8')
    const header = Buffer.alloc(512, 0)
    Buffer.from('package/manifest.signed.json', 'utf8').copy(header, 0)
    Buffer.from('0000644\0', 'ascii').copy(header, 100)
    Buffer.from('0000000\0', 'ascii').copy(header, 108)
    Buffer.from('0000000\0', 'ascii').copy(header, 116)
    Buffer.from(`${entryBytes.length.toString(8).padStart(11, '0')}\0`, 'ascii').copy(header, 124)
    Buffer.from('00000000000\0', 'ascii').copy(header, 136)
    Buffer.from('        ', 'ascii').copy(header, 148)
    header[156] = '0'.charCodeAt(0)
    Buffer.from('ustar\0', 'ascii').copy(header, 257)
    Buffer.from('00', 'ascii').copy(header, 263)
    let sum = 0
    for (const byte of header) sum += byte
    Buffer.from(`${sum.toString(8).padStart(6, '0')}\0 `, 'ascii').copy(header, 148)
    const pad = Buffer.alloc((512 - (entryBytes.length % 512)) % 512, 0)
    const tgzBuffer = zlib.gzipSync(Buffer.concat([header, entryBytes, pad, Buffer.alloc(1024, 0)]))
    const integrity = `sha512-${crypto.createHash('sha512').update(tgzBuffer).digest('base64')}`

    let clock = 1_000_000
    let feishuVersions = ['0.1.1', '0.1.3']
    let offline = false
    const registryUrl = `${CHANNEL_NPM_REGISTRY}/${encodeURIComponent('@crabot/channel-registry')}`
    const tarballUrl = `${CHANNEL_NPM_REGISTRY}/@crabot/channel-registry/-/channel-registry-0.1.0.tgz`
    let registryMetaHits = 0
    let feishuMetaHits = 0

    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'channel-cooldown-'))
    roots.push(root)
    const mm = createSimulatedMm()

    const fetchMock = vi.fn(async (input: string | URL) => {
      const url = String(input)
      if (offline) throw new Error('offline')
      if (url === registryUrl) {
        registryMetaHits += 1
        return {
          ok: true,
          status: 200,
          url,
          json: async () => ({
            versions: {
              '0.1.0': { crabot: { registry_schema: 1 }, dist: { tarball: tarballUrl, integrity } },
            },
          }),
        } as unknown as Response
      }
      if (url === tarballUrl) {
        return {
          ok: true,
          status: 200,
          url,
          headers: new Headers({ 'content-length': String(tgzBuffer.length) }),
          arrayBuffer: async () => tgzBuffer.buffer.slice(tgzBuffer.byteOffset, tgzBuffer.byteOffset + tgzBuffer.byteLength),
        } as unknown as Response
      }
      const pkg = decodeURIComponent(url.replace(`${CHANNEL_NPM_REGISTRY}/`, ''))
      if (pkg === 'crabot-channel-feishu') feishuMetaHits += 1
      const versions = pkg === 'crabot-channel-feishu' ? feishuVersions : ['0.1.0']
      return {
        ok: true,
        status: 200,
        url,
        json: async () => createPackument(versions),
      } as unknown as Response
    })

    const execute = vi.fn(async (_cmd: string, args: string[]) => {
      const stage = args[args.indexOf('--prefix') + 1]
      const spec = args.at(-1)!
      const at = spec.lastIndexOf('@')
      const pkgName = spec.slice(0, at)
      const version = spec.slice(at + 1)
      await writeSyntheticStage(stage, { name: pkgName, version, hostApi: 1 })
      await fs.writeFile(
        path.join(stage, 'package-lock.json'),
        JSON.stringify({ packages: { [`node_modules/${pkgName}`]: { resolved: `${CHANNEL_NPM_REGISTRY}/${pkgName}/-/${pkgName}-${version}.tgz` } } }),
      )
      return { stdout: '', stderr: '' }
    })

    const manager = new ChannelManager(root, mm.rpc as any, {
      fetch: fetchMock as unknown as typeof fetch,
      execute: execute as any,
      registryPublicKeys: { 'key-2026-primary': publicKey },
      catalogRefreshCooldownMs: 5 * 60_000,
      updateCheckCooldownMs: 10 * 60_000,
      now: () => clock,
    })
    await manager.initialize()

    // Total offline failure must NOT poison update-check cooldown cache
    offline = true
    const offlineCheck = await manager.checkPluginUpdates(undefined, { force: false })
    expect(offlineCheck.registry_refresh_error).toContain('刷新官方渠道目录失败')
    expect(offlineCheck.items.every(i => Boolean(i.error))).toBe(true)

    offline = false
    const firstCatalog = await manager.refreshCatalog({ force: false })
    expect(firstCatalog.items.some(i => i.implementation_id === 'channel-matrix')).toBe(true)
    expect(registryMetaHits).toBe(1)

    // Within 5 min cooldown: force=false reuses cache, force=true bypasses cooldown
    clock += 60_000
    await manager.refreshCatalog({ force: false })
    expect(registryMetaHits).toBe(1)

    await manager.refreshCatalog({ force: true })
    expect(registryMetaHits).toBe(2)

    // Past 5 min cooldown: force=false hits registry again
    clock += 5 * 60_000 + 1
    await manager.refreshCatalog({ force: false })
    expect(registryMetaHits).toBe(3)

    // checkPluginUpdates(undefined, { force: false }) hits cache within 10 min
    const check1 = await manager.checkPluginUpdates(undefined, { force: false })
    expect(check1.items.find(i => i.implementation_id === 'channel-feishu')?.latest_compatible_version).toBe('0.1.3')
    expect(feishuMetaHits).toBe(1)

    clock += 2 * 60_000
    await manager.checkPluginUpdates(undefined, { force: false })
    expect(feishuMetaHits).toBe(1)

    // force=true bypasses cooldown & picks up 0.1.4
    feishuVersions = ['0.1.1', '0.1.3', '0.1.4']
    const forcedCheck = await manager.checkPluginUpdates(undefined, { force: true })
    expect(forcedCheck.items.find(i => i.implementation_id === 'channel-feishu')?.latest_compatible_version).toBe('0.1.4')
    expect(feishuMetaHits).toBe(2)

    // installPlugin invalidates update-check cache immediately
    feishuVersions = ['0.1.1', '0.1.3']
    await manager.installPlugin('channel-feishu')
    const hitsAfterInstall = feishuMetaHits
    feishuVersions = ['0.1.1', '0.1.3', '0.1.4']
    const checkAfterInstall = await manager.checkPluginUpdates(undefined, { force: false })
    expect(checkAfterInstall.items.find(i => i.implementation_id === 'channel-feishu')).toMatchObject({
      installed_version: '0.1.3',
      latest_compatible_version: '0.1.4',
      update_available: true,
    })
    expect(feishuMetaHits).toBe(hitsAfterInstall + 1)

    // upgradePlugin invalidates update-check cache immediately
    await manager.upgradePlugin('channel-feishu')
    const hitsAfterUpgrade = feishuMetaHits
    const afterUpgrade = await manager.checkPluginUpdates(undefined, { force: false })
    expect(afterUpgrade.items.find(i => i.implementation_id === 'channel-feishu')).toMatchObject({
      installed_version: '0.1.4',
      update_available: false,
    })
    expect(feishuMetaHits).toBe(hitsAfterUpgrade + 1)

    // rollbackPlugin invalidates update-check cache immediately
    await manager.rollbackPlugin('channel-feishu')
    const hitsAfterRollback = feishuMetaHits
    const afterRollback = await manager.checkPluginUpdates(undefined, { force: false })
    expect(afterRollback.items.find(i => i.implementation_id === 'channel-feishu')).toMatchObject({
      installed_version: '0.1.3',
      latest_compatible_version: '0.1.4',
      update_available: true,
    })
    expect(feishuMetaHits).toBe(hitsAfterRollback + 1)
  })

  it('waits past MM shutdown_timeout by default and logs rollout stop timeout before rolling back', async () => {
    expect(DEFAULT_STOP_TIMEOUT_MS).toBeGreaterThanOrEqual(35_000)

    const feishuPackument = { payload: createPackument(['0.1.2']) }
    const { manager, mm } = await setupManager({
      packuments: { 'crabot-channel-feishu': feishuPackument },
      managerOptions: { pollIntervalMs: 5, stopTimeoutMs: 25 },
    })
    await manager.installPlugin('channel-feishu')
    await manager.createInstance({ implementation_id: 'channel-feishu', name: 'fs-hang', auto_start: false })
    mm.statuses.set('fs-hang', 'running')

    let stopCalls = 0
    mm.rpc.stopModule.mockImplementation(async (moduleId: string) => {
      stopCalls += 1
      mm.statuses.set(moduleId, stopCalls === 1 ? 'stopping' : 'stopped')
    })

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    feishuPackument.payload = createPackument(['0.1.2', '0.1.3'])
    await expect(manager.upgradePlugin('channel-feishu')).rejects.toMatchObject({ code: 'CHANNEL_UPGRADE_ROLLED_BACK' })

    expect(warnSpy).toHaveBeenCalledWith(
      '[ChannelManager] Plugin rollout failed for channel-feishu -> 0.1.3:',
      expect.stringContaining('Module fs-hang stop timed out'),
    )
    expect(manager.getImplementation('channel-feishu')?.version).toBe('0.1.2')
    expect(mm.statuses.get('fs-hang')).toBe('running')
  })
})
