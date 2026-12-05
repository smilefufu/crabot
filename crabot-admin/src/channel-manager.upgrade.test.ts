import { afterEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { RpcCallError, RpcError } from 'crabot-shared'
import { ChannelManager, type ChannelManagerOptions } from './channel-manager.js'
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
})
