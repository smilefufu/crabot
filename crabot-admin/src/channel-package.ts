import fs from 'node:fs/promises'
import path from 'node:path'
import fsSync from 'node:fs'
import { createRequire } from 'node:module'
import yaml from 'js-yaml'
import semver from 'semver'
import {
  CHANNEL_CATALOG,
  CHANNEL_HOST_API,
  isValidChannelPackageName,
  type ChannelCatalogItem,
} from './channel-catalog.js'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

export const CHANNEL_NPM_REGISTRY = 'https://registry.npmmirror.com'
const DEFAULT_METADATA_TIMEOUT_MS = 15_000
const execute = promisify(execFile)

interface PackageDefinition { name: string; version: string }
export interface InstallOptions {
  specification?: string
  registry?: string
  cache?: string
  execute?: typeof execute
}
export interface FetchMetadataOptions {
  registry?: string
  fetch?: typeof globalThis.fetch
  timeoutMs?: number
  revokedVersions?: readonly string[]
}
export interface ActivePluginRecord {
  active_version: string
  previous_version?: string
  updated_at: string
}
export interface ActiveVersionsState {
  schema_version: 1
  plugins: Record<string, ActivePluginRecord>
}
export interface ResolvedActivePackage {
  version: string
  directory: string
  previous_version?: string
  rollback_available: boolean
}

/** 校验 npm 请求或下载重定向来源域名，仅允许目标源及国内 npmmirror 专属 CDN。 */
export function assertTrustedRegistryOrigin(actualUrl: string | undefined, allowedOrigin: string, message = 'Channel metadata escaped its registry'): void {
  if (!actualUrl) return
  const actualOrigin = new URL(actualUrl).origin
  if (actualOrigin !== allowedOrigin && !(allowedOrigin === CHANNEL_NPM_REGISTRY && actualOrigin === 'https://cdn.npmmirror.com')) {
    throw new Error(message)
  }
}

function isHostApiCompatible(manifest: unknown, expectedHostApi: number): boolean {
  if (!manifest || typeof manifest !== 'object') return false
  const crabot = (manifest as { crabot?: unknown }).crabot
  if (crabot === undefined) return expectedHostApi === CHANNEL_HOST_API
  if (typeof crabot !== 'object' || crabot === null) return false
  const hostApi = (crabot as { host_api?: unknown }).host_api
  if (hostApi === undefined) return expectedHostApi === CHANNEL_HOST_API
  return Number.isInteger(hostApi) && hostApi === expectedHostApi
}

function isStableVersionInRange(version: string, item: Pick<ChannelCatalogItem, 'baseline_version' | 'compatible_range'>): boolean {
  const parsed = semver.parse(version)
  if (!parsed || parsed.version !== version || parsed.prerelease.length > 0) return false
  if (semver.lt(version, item.baseline_version)) return false
  return semver.satisfies(version, item.compatible_range, { includePrerelease: false })
}

/** 从 packument versions 字典中筛选满足兼容线、非预发布、未废弃、未吊销且宿主代际匹配的最高版本。 */
export function selectLatestCompatibleVersion(
  versions: Record<string, unknown>,
  item: Pick<ChannelCatalogItem, 'baseline_version' | 'compatible_range' | 'host_api'>,
  revokedVersions?: readonly string[],
): string | undefined {
  if (!versions || typeof versions !== 'object') return undefined
  const revoked = revokedVersions && revokedVersions.length > 0 ? new Set(revokedVersions) : undefined
  const candidates: string[] = []
  for (const [version, metadata] of Object.entries(versions)) {
    if (revoked?.has(version)) continue
    if (!isStableVersionInRange(version, item)) continue
    if (!metadata || typeof metadata !== 'object') continue
    if ((metadata as { deprecated?: unknown }).deprecated) continue
    if (!isHostApiCompatible(metadata, item.host_api)) continue
    candidates.push(version)
  }
  candidates.sort(semver.rcompare)
  return candidates[0]
}

/** One exact package per directory; installation failure preserves cache and previous versions. */
export class ChannelPackageStore {
  private readonly pending = new Map<string, Promise<string>>()
  private activeStateWrites: Promise<unknown> = Promise.resolve()

  constructor(
    private readonly directory: string,
    private readonly catalogProvider: () => readonly ChannelCatalogItem[] = () => CHANNEL_CATALOG,
  ) {}

  private resolveSafePackageRoot(packageName: string): string {
    if (!isValidChannelPackageName(packageName)) {
      throw new Error('Unsupported Channel package')
    }
    const base = path.resolve(this.directory)
    const resolved = path.resolve(base, ...packageName.split('/'))
    if (!resolved.startsWith(base + path.sep)) {
      throw new Error('Unsupported Channel package')
    }
    return resolved
  }

  private packageRoot(packageName: string): string {
    if (!this.catalogProvider().some(item => item.package_name === packageName)) {
      throw new Error('Unsupported Channel package')
    }
    return this.resolveSafePackageRoot(packageName)
  }

  private versionRoot(definition: PackageDefinition): string {
    if (!/^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/.test(definition.version)) {
      throw new Error('Unsupported Channel package')
    }
    const pkgRoot = this.packageRoot(definition.name)
    const resolved = path.resolve(pkgRoot, definition.version)
    if (!resolved.startsWith(pkgRoot + path.sep)) {
      throw new Error('Unsupported Channel package')
    }
    return resolved
  }

  packagePath(definition: PackageDefinition): string {
    const verRoot = this.versionRoot(definition)
    const modulesRoot = path.resolve(verRoot, 'node_modules')
    const resolved = path.resolve(modulesRoot, ...definition.name.split('/'))
    if (!resolved.startsWith(modulesRoot + path.sep)) {
      throw new Error('Unsupported Channel package')
    }
    return resolved
  }

  installationRecordPath(definition: PackageDefinition): string {
    return path.join(this.versionRoot(definition), 'installation.json')
  }

  private activeStatePath(): string {
    return path.join(this.directory, 'active-versions.json')
  }

  readActiveStateSync(): ActiveVersionsState {
    try {
      const raw = fsSync.readFileSync(this.activeStatePath(), 'utf8')
      const parsed = JSON.parse(raw) as Partial<ActiveVersionsState>
      if (parsed?.schema_version === 1 && parsed.plugins && typeof parsed.plugins === 'object' && !Array.isArray(parsed.plugins)) {
        return { schema_version: 1, plugins: parsed.plugins }
      }
      console.warn('[ChannelPackageStore] Invalid active-versions.json schema, falling back to empty state')
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        console.warn('[ChannelPackageStore] Failed to read active-versions.json, falling back to empty state')
      }
    }
    return { schema_version: 1, plugins: {} }
  }

  /** 原子更新指定插件的当前激活版本与上一可回滚版本指针。 */
  async writeActiveVersion(packageName: string, activeVersion: string, previousVersion?: string): Promise<void> {
    const operation = this.activeStateWrites.then(async () => {
      await fs.mkdir(this.directory, { recursive: true })
      const state = this.readActiveStateSync()
      const record: ActivePluginRecord = {
        active_version: activeVersion,
        ...(previousVersion && previousVersion !== activeVersion ? { previous_version: previousVersion } : {}),
        updated_at: new Date().toISOString(),
      }
      const next: ActiveVersionsState = {
        schema_version: 1,
        plugins: { ...state.plugins, [packageName]: record },
      }
      const target = this.activeStatePath()
      const tmp = `${target}.tmp-${process.pid}-${Date.now()}`
      try {
        await fs.writeFile(tmp, JSON.stringify(next, null, 2), 'utf8')
        await fs.rename(tmp, target)
      } finally {
        await fs.rm(tmp, { force: true })
      }
    })
    this.activeStateWrites = operation.catch(() => {})
    return operation
  }

  /** 离线解析某官方插件当前激活且合法的未吊销安装版本；无激活记录或记录落出兼容线时按兼容线最高本地版兜底。 */
  resolveActiveSync(item: ChannelCatalogItem, revokedVersions?: readonly string[]): ResolvedActivePackage | undefined {
    const revoked = revokedVersions && revokedVersions.length > 0 ? new Set(revokedVersions) : undefined
    const record = this.readActiveStateSync().plugins[item.package_name]
    const verify = (version: string): string | undefined => {
      if (revoked?.has(version)) return undefined
      if (!isStableVersionInRange(version, item)) return undefined
      return this.installedSync({ name: item.package_name, version })
    }

    let activeVersion: string | undefined
    let activeDir: string | undefined
    if (record?.active_version) {
      const dir = verify(record.active_version)
      if (dir) {
        activeVersion = record.active_version
        activeDir = dir
      }
    }

    if (!activeVersion || !activeDir) {
      try {
        const packageDir = this.packageRoot(item.package_name)
        const candidates = fsSync.readdirSync(packageDir, { withFileTypes: true })
          .filter(entry => entry.isDirectory() && !entry.name.startsWith('.'))
          .map(entry => entry.name)
          .filter(version => !revoked?.has(version) && isStableVersionInRange(version, item))
          .sort(semver.rcompare)
        for (const version of candidates) {
          const dir = this.installedSync({ name: item.package_name, version })
          if (dir) {
            activeVersion = version
            activeDir = dir
            break
          }
        }
      } catch { /* 包目录尚不存在 */ }
    }

    if (!activeVersion || !activeDir) return undefined

    const previous = record?.previous_version
    const rollbackValid = Boolean(previous && previous !== activeVersion && verify(previous))
    return {
      version: activeVersion,
      directory: activeDir,
      ...(rollbackValid ? { previous_version: previous, rollback_available: true } : { rollback_available: false }),
    }
  }

  /** 查询国内 npm 源包元数据并选出兼容当前宿主的最高未吊销稳定版本。 */
  async fetchLatestCompatibleVersion(item: ChannelCatalogItem, options: FetchMetadataOptions = {}): Promise<string | undefined> {
    const registry = (options.registry ?? CHANNEL_NPM_REGISTRY).replace(/\/+$/, '')
    const allowedOrigin = new URL(registry).origin
    const url = `${registry}/${encodeURIComponent(item.package_name)}`
    const fetchFn = options.fetch ?? globalThis.fetch
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? DEFAULT_METADATA_TIMEOUT_MS)
    try {
      const response = await fetchFn(url, {
        headers: { Accept: 'application/json' },
        signal: controller.signal,
      })
      assertTrustedRegistryOrigin(response.url, allowedOrigin, 'Channel metadata escaped its registry')
      if (!response.ok) throw new Error(`Metadata HTTP ${response.status}`)
      const payload = await response.json() as { versions?: Record<string, unknown> }
      if (!payload || typeof payload !== 'object' || !payload.versions || typeof payload.versions !== 'object') {
        throw new Error('Invalid Channel package metadata')
      }
      return selectLatestCompatibleVersion(payload.versions, item, options.revokedVersions)
    } finally {
      clearTimeout(timer)
    }
  }

  /** 清理除保留集合外的更早闲置版本目录；文件被占用时仅警告跳过。 */
  async cleanupOldVersions(packageName: string, keepVersions: readonly string[]): Promise<void> {
    const keep = new Set(keepVersions.filter(Boolean))
    let packageDir: string
    try {
      packageDir = this.resolveSafePackageRoot(packageName)
    } catch {
      return
    }
    let entries: fsSync.Dirent[]
    try {
      entries = await fs.readdir(packageDir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith('.') || keep.has(entry.name)) continue
      const target = path.join(packageDir, entry.name)
      try {
        await fs.rm(target, { recursive: true, force: true })
      } catch (error) {
        console.warn(`[ChannelPackageStore] Failed to remove old version ${packageName}@${entry.name}:`, error instanceof Error ? error.message : String(error))
      }
    }
  }

  installedSync(definition: PackageDefinition): string | undefined {
    try {
      const directory = this.packagePath(definition)
      const record = JSON.parse(fsSync.readFileSync(this.installationRecordPath(definition), 'utf8'))
      if (record.name !== definition.name || record.version !== definition.version) return undefined
      return this.validateDirectory(directory, definition)
    } catch { return undefined }
  }

  private validateDirectory(directory: string, definition: PackageDefinition): string | undefined {
    try {
      const catalogItem = this.catalogProvider().find(item => item.package_name === definition.name)
      if (!catalogItem) return undefined
      const expectedHostApi = catalogItem.host_api ?? CHANNEL_HOST_API
      const manifest = JSON.parse(fsSync.readFileSync(path.join(directory, 'package.json'), 'utf8'))
      if (manifest.name !== definition.name || manifest.version !== definition.version || manifest.main !== 'dist/main.js') return undefined
      if (!isHostApiCompatible(manifest, expectedHostApi)) return undefined
      fsSync.accessSync(path.join(directory, manifest.main))
      const metadata = yaml.load(fsSync.readFileSync(path.join(directory, 'crabot-module.yaml'), 'utf8')) as { module_id?: string; onboarding_methods?: { handler: string }[] }
      if (metadata.module_id !== catalogItem.implementation_id) return undefined
      const resolvedRoot = path.resolve(directory)
      for (const method of metadata.onboarding_methods ?? []) {
        const handler = path.resolve(resolvedRoot, method.handler)
        if (!handler.startsWith(resolvedRoot + path.sep)) return undefined
        fsSync.accessSync(handler)
      }
      const requirePackage = createRequire(path.join(directory, 'package.json'))
      for (const dependency of Object.keys(manifest.dependencies ?? {})) requirePackage.resolve(dependency.startsWith('@types/') ? dependency + '/package.json' : dependency)
      return directory
    } catch { return undefined }
  }

  async installed(definition: PackageDefinition): Promise<string | undefined> {
    return this.installedSync(definition)
  }

  ensure(definition: PackageDefinition, options: InstallOptions = {}): Promise<string> {
    definition = { ...definition }
    options = { ...options }
    const destination = this.versionRoot(definition)
    const previous = this.pending.get(destination)
    if (previous) return previous
    const installation = this.install(definition, destination, options)
    this.pending.set(destination, installation)
    void installation.finally(() => this.pending.delete(destination)).catch(() => {})
    return installation
  }

  private async install(definition: PackageDefinition, destination: string, options: InstallOptions): Promise<string> {
    const installed = await this.installed(definition)
    if (installed) return installed
    const catalogItem = this.catalogProvider().find(item => item.package_name === definition.name)
    if (!catalogItem) throw new Error('Unsupported Channel package')
    const expectedHostApi = catalogItem.host_api ?? CHANNEL_HOST_API
    const registry = options.registry ?? CHANNEL_NPM_REGISTRY
    const origin = new URL(registry).origin
    const cache = options.cache ?? path.join(this.directory, '.npm-cache')
    await fs.mkdir(path.dirname(destination), { recursive: true })
    await fs.mkdir(cache, { recursive: true })
    const stage = await fs.mkdtemp(path.join(path.dirname(destination), '.install-'))
    try {
      await fs.writeFile(path.join(stage, 'package.json'), JSON.stringify({ name: 'crabot-channel-installation', version: '0.0.0', private: true }))
      await fs.writeFile(path.join(stage, 'user.npmrc'), '')
      await fs.writeFile(path.join(stage, 'global.npmrc'), '')
      const env = { ...process.env }
      for (const key of Object.keys(env)) {
        if (!/^(?:PATH|HOME|USERPROFILE|APPDATA|LOCALAPPDATA|SYSTEMROOT|WINDIR|TEMP|TMP|TMPDIR|SHELL|USER|LOGNAME|USERDOMAIN|COMSPEC|PATHEXT|LANG|LC_[A-Z_]+|HTTP_PROXY|HTTPS_PROXY|ALL_PROXY|NO_PROXY|NODE_EXTRA_CA_CERTS|SSL_CERT_FILE|SSL_CERT_DIR)$/i.test(key)) delete env[key]
      }
      const candidates = [path.resolve(path.dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js'),
        path.resolve(path.dirname(process.execPath), '../lib/node_modules/npm/bin/npm-cli.js'),
        path.resolve(path.dirname(process.execPath), '../libexec/lib/node_modules/npm/bin/npm-cli.js')]
      let npm: string | undefined
      for (const candidate of candidates) { try { await fs.access(candidate); npm = candidate; break } catch {} }
      if (!npm) throw new Error('Current Node runtime is missing npm')
      const args = [npm, 'install', '--prefix', stage, '--registry', registry,
        '--userconfig', path.join(stage, 'user.npmrc'), '--globalconfig', path.join(stage, 'global.npmrc'),
        '--cache', cache, '--ignore-scripts', '--no-audit', '--no-fund', '--save-exact',
        '--fetch-retries=2', '--fetch-timeout=30000', '--fetch-retry-mintimeout=1000', '--fetch-retry-maxtimeout=10000',
        '--loglevel=http', 'cordis@4.0.0-rc.12', options.specification ?? `${definition.name}@${definition.version}`]
      console.log(`[ChannelPackageStore] Installing ${definition.name}@${definition.version} from ${origin}`)
      const result = await (options.execute ?? execute)(process.execPath, args, { cwd: stage, env,
        timeout: 10 * 60_000, maxBuffer: 4 * 1024 * 1024, windowsHide: true })
      const lock = JSON.parse(await fs.readFile(path.join(stage, 'package-lock.json'), 'utf8'))
      for (const dependency of Object.values(lock.packages) as { resolved?: string }[]) {
        if (!dependency.resolved || dependency.resolved.startsWith('file:')) continue
        if (new URL(dependency.resolved).origin !== origin) throw new Error('Channel dependency escaped its registry')
      }
      const downloads = new Set<string>()
      for (const match of String(result.stderr).matchAll(/npm http fetch [^\n]*?(https?:\/\/\S+)/g)) {
        const actual = new URL(match[1]).origin
        if (actual !== origin && !(origin === CHANNEL_NPM_REGISTRY && actual === 'https://cdn.npmmirror.com')) throw new Error('Channel download escaped its registry')
        downloads.add(actual)
      }
      const packageDirectory = path.join(stage, 'node_modules', ...definition.name.split('/'))
      const manifest = JSON.parse(await fs.readFile(path.join(packageDirectory, 'package.json'), 'utf8'))
      if (manifest.name !== definition.name || manifest.version !== definition.version || manifest.main !== 'dist/main.js') throw new Error('Installed Channel package does not match the catalog')
      if (!isHostApiCompatible(manifest, expectedHostApi)) throw new Error('Installed Channel host_api is incompatible')
      await fs.access(path.join(packageDirectory, manifest.main))
      await fs.access(path.join(packageDirectory, 'crabot-module.yaml'))
      if (!this.validateDirectory(packageDirectory, definition)) throw new Error('Incomplete Channel package')
      // Validate the stage itself before making it visible at the version destination.
      const check = `const { createRequire } = require('node:module');
        const path = require('node:path');
        const root = process.argv[1]; const load = createRequire(path.join(root, 'package.json'));
        const p = load('./package.json'); const plugin = load('./' + p.main);
        const expectedHostApi = Number(process.argv[3]);
        const hostApi = p.crabot?.host_api;
        if (hostApi !== undefined && (!Number.isInteger(hostApi) || hostApi !== expectedHostApi)) throw new Error('Incompatible host_api');
        if (typeof plugin.apply !== 'function' || typeof plugin.createConfig !== 'function') throw new Error('Invalid Channel exports');
        for (const name of Object.keys(p.dependencies || {})) load.resolve(name.startsWith('@types/') ? name + '/package.json' : name);
        for (const handler of JSON.parse(process.argv[2])) { if (typeof load('./' + handler).createOnboarder !== 'function') throw new Error('Invalid onboarder'); }`
      const metadata = yaml.load(await fs.readFile(path.join(packageDirectory, 'crabot-module.yaml'), 'utf8')) as { onboarding_methods?: { handler: string }[] }
      const handlers = JSON.stringify((metadata.onboarding_methods ?? []).map(method => method.handler))
      await execute(process.execPath, ['-e', check, packageDirectory, handlers, String(expectedHostApi)], { cwd: stage, env, timeout: 15000, maxBuffer: 65536, windowsHide: true })
      await fs.writeFile(path.join(stage, 'installation.json'), JSON.stringify({ ...definition, registry, download_origins: [...downloads] }))
      await fs.rename(stage, destination)
      console.log(`[ChannelPackageStore] Installed ${definition.name}@${definition.version}`)
      return (await this.installed(definition))!
    } catch (cause) {
      throw Object.assign(new Error(`Channel 插件安装失败，下载或安装校验未通过；下载缓存已保留，请检查安装日志后重试。`), { cause })
    } finally { await fs.rm(stage, { recursive: true, force: true }) }
  }
}
