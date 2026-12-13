import { afterEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { CHANNEL_CATALOG } from './channel-catalog.js'
import { ChannelPackageStore, CHANNEL_NPM_REGISTRY, selectLatestCompatibleVersion } from './channel-package.js'
const definition = { name: 'crabot-channel-feishu', version: '0.1.0' }
const feishuCatalog = CHANNEL_CATALOG.find(item => item.implementation_id === 'channel-feishu')!
const directories: string[] = []
afterEach(async () => { vi.restoreAllMocks(); vi.unstubAllEnvs(); for (const directory of directories.splice(0)) await fs.rm(directory, { recursive: true, force: true }) })
async function fixture() {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'channel-package-'))
  directories.push(directory)
  return { directory, store: new ChannelPackageStore(directory) }
}
async function writePackage(stage: string, pkg = definition, crabotMeta?: Record<string, unknown>) {
  const mod = path.join(stage, 'node_modules', pkg.name)
  await fs.mkdir(path.join(mod, 'dist'), { recursive: true })
  await fs.writeFile(path.join(mod, 'package.json'), JSON.stringify({ ...pkg, main: 'dist/main.js', ...(crabotMeta ? { crabot: crabotMeta } : {}) }))
  await fs.writeFile(path.join(mod, 'dist/main.js'), 'exports.apply=()=>{};exports.createConfig=()=>({})')
  await fs.writeFile(path.join(mod, 'crabot-module.yaml'), 'module_id: channel-feishu')
}
async function writeInstalledVersion(store: ChannelPackageStore, version: string, crabotMeta?: Record<string, unknown>) {
  const pkgDir = store.packagePath({ name: 'crabot-channel-feishu', version })
  const versionRoot = path.dirname(path.dirname(pkgDir))
  await writePackage(versionRoot, { name: 'crabot-channel-feishu', version }, crabotMeta)
  await fs.writeFile(path.join(versionRoot, 'installation.json'), JSON.stringify({ name: 'crabot-channel-feishu', version }))
}

describe('instance-owned npm Channel packages', () => {
  it('deduplicates installation, fixes domestic registry and cache, then restarts offline from the installed package', async () => {
    const { directory, store } = await fixture()
    vi.stubEnv('CRABOT_JWT_SECRET', 'synthetic-private-secret')
    vi.stubEnv('NODE_OPTIONS', '--require synthetic-private-preload')
    const execute = vi.fn(async (command: string, args: string[], options: any) => {
      expect(command).toBe(process.execPath)
      expect(args[args.indexOf('--registry') + 1]).toBe(CHANNEL_NPM_REGISTRY)
      expect(args[args.indexOf('--cache') + 1]).toBe(path.join(directory, '.npm-cache'))
      expect(args).toContain('--ignore-scripts')
      expect(args.at(-1)).toBe('crabot-channel-feishu@0.1.0')
      expect(options.env.npm_config_registry).toBeUndefined()
      expect(options.env.CRABOT_JWT_SECRET).toBeUndefined()
      expect(options.env.NODE_OPTIONS).toBeUndefined()
      const stage = args[args.indexOf('--prefix') + 1]
      expect(await fs.readFile(path.join(stage, 'user.npmrc'), 'utf8')).toBe('')
      await writePackage(stage)
      await fs.writeFile(path.join(stage, 'package-lock.json'), JSON.stringify({ packages: { 'node_modules/example': { resolved: CHANNEL_NPM_REGISTRY + '/example/-/example-1.0.0.tgz' } } }))
      return { stdout: '', stderr: 'npm http fetch GET 200 https://cdn.npmmirror.com/packages/example.tgz' }
    })
    const first = store.ensure(definition, { execute: execute as any })
    const second = store.ensure(definition, { execute: execute as any })
    expect(first).toBe(second)
    const installed = await first
    expect(installed).toBe(store.packagePath(definition))
    expect(execute).toHaveBeenCalledOnce()
    const restarted = new ChannelPackageStore(directory)
    expect(await restarted.ensure(definition, { execute: vi.fn() as any })).toBe(installed)
  })

  it('retains cache and an older package while cleaning a failed staging directory', async () => {
    const { directory, store } = await fixture()
    const old = { ...definition, version: '0.0.9' }
    const older = path.dirname(path.dirname(store.packagePath(old)))
    await fs.mkdir(older, { recursive: true }); await fs.writeFile(path.join(older, 'retained'), 'older version')
    const execute = vi.fn(async (_command: string, args: string[]) => {
      await fs.writeFile(path.join(directory, '.npm-cache', 'downloaded'), 'cache remains')
      throw new Error('synthetic network failure')
    })
    await expect(store.ensure(definition, { execute: execute as any })).rejects.toThrow('缓存已保留')
    expect(await fs.readFile(path.join(directory, '.npm-cache/downloaded'), 'utf8')).toBe('cache remains')
    expect(await fs.readFile(path.join(older, 'retained'), 'utf8')).toBe('older version')
    expect((await fs.readdir(path.join(directory, definition.name))).some(name => name.startsWith('.install-'))).toBe(false)
    expect(execute).toHaveBeenCalledOnce()
  })

  it('rejects dependency downloads that escape the domestic registry', async () => {
    const { store } = await fixture()
    const execute = vi.fn(async (_command: string, args: string[]) => {
      const stage = args[args.indexOf('--prefix') + 1]
      await writePackage(stage)
      await fs.writeFile(path.join(stage, 'package-lock.json'), JSON.stringify({ packages: { bad: { resolved: 'https://registry.npmjs.org/bad.tgz' } } }))
      return { stdout: '', stderr: '' }
    })
    await expect(store.ensure(definition, { execute: execute as any })).rejects.toThrow('安装失败')
    expect(await store.installed(definition)).toBeUndefined()
  })
})

describe('Channel package update selection, active pointer, and cleanup', () => {
  it('selects highest compatible non-prerelease non-deprecated SemVer with matching host_api', () => {
    const versions = {
      '0.1.0': { version: '0.1.0' },
      '0.1.1': { version: '0.1.1' },
      '0.1.2': { version: '0.1.2', crabot: { host_api: 1 } },
      '0.1.10': { version: '0.1.10' },
      '0.1.11': { version: '0.1.11', deprecated: 'broken' },
      '0.1.12': { version: '0.1.12', crabot: { host_api: 2 } },
      '0.1.13': { version: '0.1.13', crabot: { host_api: '1' } },
      '0.1.99-rc.1': { version: '0.1.99-rc.1', crabot: { host_api: 1 } },
      '0.2.0': { version: '0.2.0', crabot: { host_api: 1 } },
      '1.0.0': { version: '1.0.0', crabot: { host_api: 1 } },
    }
    expect(selectLatestCompatibleVersion(versions, feishuCatalog)).toBe('0.1.10')
  })

  it('rejects untrusted redirect origins and invalid HTTP payloads in fetchLatestCompatibleVersion', async () => {
    const { store } = await fixture()
    const valid = await store.fetchLatestCompatibleVersion(feishuCatalog, {
      fetch: vi.fn(async () => ({
        ok: true,
        status: 200,
        url: 'https://cdn.npmmirror.com/crabot-channel-feishu',
        json: async () => ({ versions: { '0.1.1': {}, '0.1.3': { crabot: { host_api: 1 } } } }),
      })) as any,
    })
    expect(valid).toBe('0.1.3')

    await expect(store.fetchLatestCompatibleVersion(feishuCatalog, {
      fetch: vi.fn(async () => ({
        ok: true,
        status: 200,
        url: 'https://registry.npmjs.org/crabot-channel-feishu',
        json: async () => ({ versions: { '0.1.3': {} } }),
      })) as any,
    })).rejects.toThrow('escaped its registry')

    await expect(store.fetchLatestCompatibleVersion(feishuCatalog, {
      fetch: vi.fn(async () => ({ ok: false, status: 502, url: `${CHANNEL_NPM_REGISTRY}/crabot-channel-feishu` })) as any,
    })).rejects.toThrow('Metadata HTTP 502')

    await expect(store.fetchLatestCompatibleVersion(feishuCatalog, {
      fetch: vi.fn(async () => ({
        ok: true,
        status: 200,
        url: `${CHANNEL_NPM_REGISTRY}/crabot-channel-feishu`,
        json: async () => ({ bad: true }),
      })) as any,
    })).rejects.toThrow('Invalid Channel package metadata')
  })

  it('resolves active versions offline, preserves higher compatible versions, and validates rollback targets', async () => {
    const { directory, store } = await fixture()

    await writeInstalledVersion(store, '0.1.1')
    await writeInstalledVersion(store, '0.1.4')
    // Without active-versions.json, offline scan picks highest local compatible version
    expect(store.resolveActiveSync(feishuCatalog)).toMatchObject({
      version: '0.1.4',
      rollback_available: false,
    })

    // Higher compatible version stays active even if baseline bumps to 0.1.3
    await store.writeActiveVersion('crabot-channel-feishu', '0.1.4', '0.1.1')
    expect(store.resolveActiveSync({
      ...feishuCatalog,
      baseline_version: '0.1.3',
      compatible_range: '>=0.1.3 <0.2.0',
    })).toMatchObject({ version: '0.1.4', rollback_available: false })

    // Previous version 0.1.1 IS valid under 0.1.1 catalog
    expect(store.resolveActiveSync(feishuCatalog)).toMatchObject({
      version: '0.1.4',
      previous_version: '0.1.1',
      rollback_available: true,
    })

    // Out-of-range active version is ignored and falls back to compatible version or undefined
    await store.writeActiveVersion('crabot-channel-feishu', '0.2.0', '0.1.4')
    expect(store.resolveActiveSync(feishuCatalog)?.version).toBe('0.1.4')
    await fs.rm(path.join(directory, 'crabot-channel-feishu', '0.1.1'), { recursive: true, force: true })
    await fs.rm(path.join(directory, 'crabot-channel-feishu', '0.1.4'), { recursive: true, force: true })
    expect(store.resolveActiveSync(feishuCatalog)).toBeUndefined()
  })

  it('rejects host_api: 2 in installedSync and cleans up older versions while surviving EPERM on Windows locks', async () => {
    const { directory, store } = await fixture()
    const v1 = path.dirname(path.dirname(store.packagePath({ name: 'crabot-channel-feishu', version: '0.1.1' })))
    const v2 = path.dirname(path.dirname(store.packagePath({ name: 'crabot-channel-feishu', version: '0.1.2' })))
    const v3 = path.dirname(path.dirname(store.packagePath({ name: 'crabot-channel-feishu', version: '0.1.3' })))
    for (const d of [v1, v2, v3]) await fs.mkdir(d, { recursive: true })
    await writeInstalledVersion(store, '0.1.4', { host_api: 2 })
    expect(store.installedSync({ name: 'crabot-channel-feishu', version: '0.1.4' })).toBeUndefined()

    await store.cleanupOldVersions('crabot-channel-feishu', ['0.1.3', '0.1.2'])
    const remaining = (await fs.readdir(path.join(directory, 'crabot-channel-feishu'))).sort()
    expect(remaining).toEqual(['0.1.2', '0.1.3'])

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const rmSpy = vi.spyOn(fs, 'rm').mockRejectedValueOnce(Object.assign(new Error('EPERM locked'), { code: 'EPERM' }))
    await expect(store.cleanupOldVersions('crabot-channel-feishu', ['0.1.3'])).resolves.toBeUndefined()
    expect(warn).toHaveBeenCalled()
    rmSpy.mockRestore()
  })

  it('supports scoped packages, validates implementation_id, blocks traversal, and filters revoked_versions', async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'channel-package-scoped-'))
    directories.push(directory)
    const scopedItem = {
      platform: 'sample',
      name: 'Sample Scoped',
      implementation_id: 'channel-sample',
      package_name: '@crabot/channel-sample',
      baseline_version: '0.1.0',
      compatible_range: '>=0.1.0 <0.2.0',
      host_api: 1,
      version: '0.1.0',
    }
    const store = new ChannelPackageStore(directory, () => [...CHANNEL_CATALOG, scopedItem])

    expect(() => store.packagePath({ name: '../evil', version: '0.1.0' })).toThrow('Unsupported Channel package')
    expect(() => store.packagePath({ name: '@crabot/../../evil', version: '0.1.0' })).toThrow('Unsupported Channel package')

    const def1 = { name: '@crabot/channel-sample', version: '0.1.0' }
    const def2 = { name: '@crabot/channel-sample', version: '0.1.2' }
    const execute = vi.fn(async (_command: string, args: string[]) => {
      const stage = args[args.indexOf('--prefix') + 1]
      const spec = args.at(-1)!
      const ver = spec.slice(spec.lastIndexOf('@') + 1)
      const mod = path.join(stage, 'node_modules', '@crabot', 'channel-sample')
      await fs.mkdir(path.join(mod, 'dist'), { recursive: true })
      await fs.writeFile(path.join(mod, 'package.json'), JSON.stringify({
        name: '@crabot/channel-sample', version: ver, main: 'dist/main.js', crabot: { host_api: 1 },
      }))
      await fs.writeFile(path.join(mod, 'dist/main.js'), 'exports.apply=()=>{};exports.createConfig=()=>({})')
      await fs.writeFile(path.join(mod, 'crabot-module.yaml'), 'module_id: channel-sample')
      await fs.writeFile(path.join(stage, 'package-lock.json'), JSON.stringify({ packages: {} }))
      return { stdout: '', stderr: '' }
    })

    const installed1 = await store.ensure(def1, { execute: execute as any })
    expect(installed1).toBe(store.packagePath(def1))
    expect(store.installedSync(def1)).toBe(installed1)
    expect(store.installationRecordPath(def1)).toBe(path.join(directory, '@crabot', 'channel-sample', '0.1.0', 'installation.json'))

    await store.ensure(def2, { execute: execute as any })
    await store.writeActiveVersion('@crabot/channel-sample', '0.1.2', '0.1.0')
    expect(store.resolveActiveSync(scopedItem)).toMatchObject({
      version: '0.1.2',
      previous_version: '0.1.0',
      rollback_available: true,
    })

    // Revoking previous version 0.1.0 disables rollback; revoking active 0.1.2 skips it cleanly
    expect(store.resolveActiveSync(scopedItem, ['0.1.0'])).toMatchObject({
      version: '0.1.2',
      rollback_available: false,
    })
    expect(store.resolveActiveSync(scopedItem, ['0.1.2'])).toMatchObject({
      version: '0.1.0',
      rollback_available: false,
    })
    expect(store.resolveActiveSync(scopedItem, ['0.1.0', '0.1.2'])).toBeUndefined()
    expect(selectLatestCompatibleVersion({ '0.1.0': {}, '0.1.1': {}, '0.1.2': {} }, scopedItem, ['0.1.2'])).toBe('0.1.1')

    await store.cleanupOldVersions('@crabot/channel-sample', ['0.1.2'])
    expect(await fs.readdir(path.join(directory, '@crabot', 'channel-sample'))).toEqual(['0.1.2'])
  })
})
