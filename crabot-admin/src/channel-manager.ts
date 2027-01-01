/**
 * Channel 管理器
 *
 * 负责 Channel 实现（Implementation）、实例（Instance）和配置（Config）的管理
 */

import crypto from 'node:crypto'
import fs from 'fs/promises'
import fsSync from 'fs'
import path from 'path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import yaml from 'js-yaml'
import semver from 'semver'
import { generateTimestamp, readJsonDurable, renameWithRetry, RpcError, RpcCallError, writeFileDurable, type DurableReadCorruptionEvent, type RpcClient, type SupportedLocale, validateInstanceId, voiceSetupStatus, type VoiceSetupMetadata } from 'crabot-shared'
import type {
  ChannelImplementation,
  ChannelPluginCatalogEntry,
  ChannelPluginCatalogResponse,
  ChannelPluginRefreshCatalogResult,
  ChannelPluginUpdateCheckItem,
  ChannelPluginUpdateCheckResult,
  ChannelPluginUpgradeResult,
  ChannelInstance,
  ChannelConfig,
  CreateChannelInstanceParams,
  UpdateChannelInstanceParams,
  UpdateChannelConfigParams,
  ListChannelImplementationsParams,
  ListChannelInstancesParams,
  ChannelOnboardingMethod,
} from './types.js'
import { ChannelPackageStore, type FetchMetadataOptions, type InstallOptions } from './channel-package.js'
import { type ChannelCatalogItem } from './channel-catalog.js'
import { ChannelRegistryStore, type EffectiveChannelCatalog } from './channel-registry.js'
import { adminMsg, localizeChannelCatalogItem } from './i18n.js'
import type { OnConflict } from './backup/import/import-types.js'

const DEFAULT_POLL_INTERVAL_MS = 200
const DEFAULT_START_TIMEOUT_MS = 45_000
export const DEFAULT_STOP_TIMEOUT_MS = 35_000
const DEFAULT_CATALOG_REFRESH_COOLDOWN_MS = 5 * 60_000
const DEFAULT_UPDATE_CHECK_COOLDOWN_MS = 10 * 60_000

export interface ChannelManagerOptions {
  registry?: string
  fetch?: typeof globalThis.fetch
  execute?: InstallOptions['execute']
  metadataTimeoutMs?: number
  pollIntervalMs?: number
  startTimeoutMs?: number
  stopTimeoutMs?: number
  registryPublicKeys?: Readonly<Record<string, string>>
  registryPackageName?: string
  catalogRefreshCooldownMs?: number
  updateCheckCooldownMs?: number
  now?: () => number
}

interface MmModuleRuntimeSummary {
  module_id: string
  status: string
}

function getNestedProperty(obj: unknown, dotPath: string): unknown {
  let cursor: unknown = obj
  for (const part of dotPath.split('.')) {
    if (!part || part === '__proto__' || part === 'constructor' || part === 'prototype') return undefined
    if (!cursor || typeof cursor !== 'object' || Array.isArray(cursor) || !Object.prototype.hasOwnProperty.call(cursor, part)) return undefined
    cursor = (cursor as Record<string, unknown>)[part]
  }
  return cursor
}

// ============================================================================
// ChannelManager
// ============================================================================

export class ChannelManager {
  private implementations: Map<string, ChannelImplementation> = new Map()
  private readonly startupErrors = new Map<string, string>()
  private instances: Map<string, ChannelInstance> = new Map()
  private instanceWrites: Promise<unknown> = Promise.resolve()
  private readonly instanceConfigUpdates = new Map<string, Promise<unknown>>()
  private readonly activePluginOps = new Set<string>()
  private readonly pendingInstalls = new Map<string, Promise<ChannelImplementation>>()
  private pendingCatalogRefresh?: Promise<ChannelPluginRefreshCatalogResult>
  private readonly pendingAutoUpdateChecks = new Map<SupportedLocale, Promise<ChannelPluginUpdateCheckResult>>()
  private lastCatalogRefreshAt?: number
  private readonly cachedUpdateChecks = new Map<SupportedLocale, { checkedAt: number; result: ChannelPluginUpdateCheckResult }>()
  private updateCheckEpoch = 0

  private readonly dataDir: string
  private readonly implementationsFilePath: string
  private readonly instancesFilePath: string
  private readonly configsDir: string
  private readonly rpcClient: RpcClient
  private readonly registryStore: ChannelRegistryStore
  private readonly packageStore: ChannelPackageStore
  private readonly options: ChannelManagerOptions
  private readonly catalogRefreshCooldownMs: number
  private readonly updateCheckCooldownMs: number
  private readonly now: () => number

  constructor(dataDir: string, rpcClient: RpcClient, options: ChannelManagerOptions = {}) {
    this.dataDir = dataDir
    const packagesDir = path.join(dataDir, 'channel-packages')
    this.registryStore = new ChannelRegistryStore(packagesDir, {
      publicKeys: options.registryPublicKeys,
      packageName: options.registryPackageName,
    })
    this.packageStore = new ChannelPackageStore(packagesDir, () => this.registryStore.getEffectiveCatalogSync().items)
    this.implementationsFilePath = path.join(dataDir, 'channel-implementations.json')
    this.instancesFilePath = path.join(dataDir, 'channel-instances.json')
    this.configsDir = path.join(dataDir, 'channel-configs')
    this.rpcClient = rpcClient
    this.options = options
    this.catalogRefreshCooldownMs = options.catalogRefreshCooldownMs ?? DEFAULT_CATALOG_REFRESH_COOLDOWN_MS
    this.updateCheckCooldownMs = options.updateCheckCooldownMs ?? DEFAULT_UPDATE_CHECK_COOLDOWN_MS
    this.now = options.now ?? (() => Date.now())
  }

  private onWarning?: (event: DurableReadCorruptionEvent) => void

  setStorageWarningHandler(handler: (event: DurableReadCorruptionEvent) => void): void {
    this.onWarning = handler
  }

  async initialize(): Promise<void> {
    await fs.mkdir(this.dataDir, { recursive: true })
    await fs.mkdir(this.configsDir, { recursive: true })
    await this.loadData()
  }

  getStartupError(id: string): string | undefined { return this.startupErrors.get(id) }

  private effectiveCatalog(): EffectiveChannelCatalog {
    return this.registryStore.getEffectiveCatalogSync()
  }

  private catalogItem(id: string, catalog = this.effectiveCatalog()): ChannelCatalogItem {
    const item = catalog.items.find(entry => entry.implementation_id === id)
    if (!item) throw new RpcError('NOT_FOUND', `Unknown Channel: ${id}`)
    return item
  }

  private metadataOptions(): FetchMetadataOptions {
    return {
      ...(this.options.registry ? { registry: this.options.registry } : {}),
      ...(this.options.fetch ? { fetch: this.options.fetch } : {}),
      ...(this.options.metadataTimeoutMs !== undefined ? { timeoutMs: this.options.metadataTimeoutMs } : {}),
    }
  }

  private installOptions(): InstallOptions {
    return {
      ...(this.options.registry ? { registry: this.options.registry } : {}),
      ...(this.options.execute ? { execute: this.options.execute } : {}),
    }
  }

  private assertNoPluginOpConflict(id: string, locale: SupportedLocale = 'zh-CN'): void {
    if (this.activePluginOps.has(id) || this.pendingInstalls.has(id)) {
      throw new RpcError('CHANNEL_UPGRADE_CONFLICT', adminMsg(locale, 'channel.pluginOpConflict'))
    }
  }

  private mergeManifestI18n(
    catalogI18n: ChannelCatalogItem['i18n'],
    manifestI18n: unknown,
  ): ChannelImplementation['i18n'] | undefined {
    const merged: Record<string, { name?: string; description?: string }> = {}
    if (catalogI18n) {
      for (const [localeKey, value] of Object.entries(catalogI18n)) {
        merged[localeKey] = { ...value }
      }
    }
    if (manifestI18n && typeof manifestI18n === 'object' && !Array.isArray(manifestI18n)) {
      for (const [localeKey, raw] of Object.entries(manifestI18n as Record<string, unknown>)) {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue
        const entry = raw as Record<string, unknown>
        const next = { ...(merged[localeKey] ?? {}) }
        if (typeof entry.name === 'string') next.name = entry.name
        if (typeof entry.description === 'string') next.description = entry.description
        if (next.name !== undefined || next.description !== undefined) merged[localeKey] = next
      }
    }
    return Object.keys(merged).length > 0 ? merged : undefined
  }

  private readImplementationFromPackage(item: ChannelCatalogItem, version: string, directory: string): ChannelImplementation {
    const metadata = yaml.load(fsSync.readFileSync(path.join(directory, 'crabot-module.yaml'), 'utf8')) as Record<string, unknown>
    const previous = this.implementations.get(item.implementation_id)
    const installedAt = fsSync.statSync(this.packageStore.installationRecordPath({ name: item.package_name, version })).mtime.toISOString()
    const i18n = this.mergeManifestI18n(item.i18n, metadata.i18n)
    return {
      id: item.implementation_id,
      name: item.name,
      ...(i18n ? { i18n } : {}),
      platform: item.platform,
      type: 'installed',
      installed_path: directory,
      version,
      config_schema: metadata.config_schema as ChannelImplementation['config_schema'],
      onboarding_methods: metadata.onboarding_methods as ChannelOnboardingMethod[] | undefined,
      created_at: previous?.created_at ?? installedAt,
      updated_at: installedAt,
    }
  }

  async listPlugins(locale: SupportedLocale = 'zh-CN'): Promise<ChannelPluginCatalogResponse> {
    const catalog = this.effectiveCatalog()
    const items: ChannelPluginCatalogEntry[] = catalog.items.map(item => {
      const revoked = catalog.revokedVersions[item.package_name]
      const active = this.packageStore.resolveActiveSync(item, revoked)
      const localized = localizeChannelCatalogItem(item, locale)
      return {
        implementation_id: item.implementation_id,
        name: localized.name,
        platform: item.platform,
        package_name: item.package_name,
        version: active?.version ?? item.baseline_version,
        installed: Boolean(active),
        baseline_version: item.baseline_version,
        rollback_available: active?.rollback_available ?? false,
        ...(localized.description !== undefined ? { description: localized.description } : {}),
        ...(item.experimental !== undefined ? { experimental: item.experimental } : {}),
        ...(active ? {
          installed_version: active.version,
          ...(active.previous_version ? { previous_version: active.previous_version } : {}),
        } : {}),
      }
    })
    return {
      items,
      ...(catalog.serial !== undefined ? { registry_serial: catalog.serial } : {}),
      ...(catalog.refreshedAt ? { refreshed_at: catalog.refreshedAt } : {}),
    }
  }

  private invalidateUpdateCheckCache(): void {
    this.updateCheckEpoch += 1
    this.cachedUpdateChecks.clear()
  }

  /** 从国内 npm 源刷新 @crabot/channel-registry 官方签名目录并原子更新本地缓存；force=false 时在冷却窗口内复用已验签缓存。 */
  async refreshCatalog(options: { force?: boolean; locale?: SupportedLocale } = {}): Promise<ChannelPluginRefreshCatalogResult> {
    const force = options.force !== false
    const locale = options.locale ?? 'zh-CN'
    if (!force) {
      const catalog = this.effectiveCatalog()
      if (catalog.serial !== undefined && catalog.refreshedAt) {
        const refreshedMs = this.lastCatalogRefreshAt ?? Date.parse(catalog.refreshedAt)
        const age = this.now() - refreshedMs
        if (Number.isFinite(age) && age >= 0 && age < this.catalogRefreshCooldownMs) {
          const listed = await this.listPlugins(locale)
          return {
            items: listed.items,
            registry_serial: catalog.serial,
            refreshed_at: catalog.refreshedAt,
          }
        }
      }
    }
    if (this.pendingCatalogRefresh) {
      await this.pendingCatalogRefresh
      const catalog = this.effectiveCatalog()
      const listed = await this.listPlugins(locale)
      return {
        items: listed.items,
        registry_serial: catalog.serial ?? 1,
        refreshed_at: catalog.refreshedAt ?? new Date().toISOString(),
      }
    }
    const pending = (async (): Promise<ChannelPluginRefreshCatalogResult> => {
      try {
        const refreshed = await this.registryStore.refresh(this.metadataOptions())
        this.lastCatalogRefreshAt = this.now()
        this.invalidateUpdateCheckCache()
        const listed = await this.listPlugins(locale)
        return {
          items: listed.items,
          registry_serial: refreshed.serial ?? 1,
          refreshed_at: refreshed.refreshedAt ?? new Date().toISOString(),
        }
      } catch {
        throw new RpcError(
          'CHANNEL_REGISTRY_REFRESH_FAILED',
          adminMsg(locale, 'channel.registryRefreshFailed'),
        )
      } finally {
        this.pendingCatalogRefresh = undefined
      }
    })()
    this.pendingCatalogRefresh = pending
    return pending
  }

  async installPlugin(id: string, locale: SupportedLocale = 'zh-CN'): Promise<ChannelImplementation> {
    const catalog = this.effectiveCatalog()
    const item = this.catalogItem(id, catalog)
    const revokedVersions = catalog.revokedVersions[item.package_name]
    if (this.activePluginOps.has(id)) {
      throw new RpcError('CHANNEL_UPGRADE_CONFLICT', adminMsg(locale, 'channel.pluginOpConflict'))
    }
    const existing = this.getImplementation(id)
    if (existing) return existing
    const pending = this.pendingInstalls.get(id)
    if (pending) return pending

    const installation = (async () => {
      try {
        const version = await this.packageStore.fetchLatestCompatibleVersion(item, {
          ...this.metadataOptions(),
          revokedVersions,
        })
        if (!version) {
          throw new RpcError('CHANNEL_INSTALL_FAILED', adminMsg(locale, 'channel.installNoCompatibleVersion'))
        }
        await this.packageStore.ensure({ name: item.package_name, version }, this.installOptions())
        await this.packageStore.writeActiveVersion(item.package_name, version)
        this.invalidateUpdateCheckCache()
        const implementation = this.getImplementation(id)
        if (!implementation) throw new RpcError('CHANNEL_INSTALL_FAILED', adminMsg(locale, 'channel.installIncomplete'))
        return implementation
      } catch (error) {
        if (error instanceof RpcError) throw error
        throw new RpcError('CHANNEL_INSTALL_FAILED', adminMsg(locale, 'channel.installFailed'))
      }
    })()

    this.pendingInstalls.set(id, installation)
    try { return await installation }
    finally { this.pendingInstalls.delete(id) }
  }

  /** 向国内 npm 源检查单个或全部官方插件的兼容新版本；全量检查且 force=false 时复用按语言隔离的冷却缓存，先刷新官方目录并优雅降级。 */
  async checkPluginUpdates(
    implementationId?: string,
    options: { force?: boolean; locale?: SupportedLocale } = {},
  ): Promise<ChannelPluginUpdateCheckResult> {
    const force = options.force !== false
    const locale = options.locale ?? 'zh-CN'
    if (implementationId === undefined) {
      if (!force) {
        const cached = this.cachedUpdateChecks.get(locale)
        if (cached) {
          const age = this.now() - cached.checkedAt
          if (age >= 0 && age < this.updateCheckCooldownMs) {
            return structuredClone(cached.result)
          }
        }
        const pending = this.pendingAutoUpdateChecks.get(locale)
        if (pending) return pending
      }
      const run = this.performPluginUpdateCheck(undefined, force, locale)
      if (!force) {
        const wrapped = run.finally(() => {
          if (this.pendingAutoUpdateChecks.get(locale) === wrapped) {
            this.pendingAutoUpdateChecks.delete(locale)
          }
        })
        this.pendingAutoUpdateChecks.set(locale, wrapped)
        return wrapped
      }
      return run
    }
    return this.performPluginUpdateCheck(implementationId, force, locale)
  }

  private async performPluginUpdateCheck(
    implementationId: string | undefined,
    force: boolean,
    locale: SupportedLocale = 'zh-CN',
  ): Promise<ChannelPluginUpdateCheckResult> {
    const epoch = this.updateCheckEpoch
    let registryRefreshError: string | undefined
    if (implementationId === undefined) {
      try {
        await this.refreshCatalog({ force, locale })
      } catch {
        registryRefreshError = adminMsg(locale, 'channel.registryRefreshFallback')
      }
    }
    const catalog = this.effectiveCatalog()
    const targets = implementationId !== undefined ? [this.catalogItem(implementationId, catalog)] : catalog.items
    const items = await Promise.all(targets.map(async (item): Promise<ChannelPluginUpdateCheckItem> => {
      const revokedVersions = catalog.revokedVersions[item.package_name]
      const installed_version = this.packageStore.resolveActiveSync(item, revokedVersions)?.version
      try {
        const latest = await this.packageStore.fetchLatestCompatibleVersion(item, {
          ...this.metadataOptions(),
          revokedVersions,
        })
        if (!latest) {
          return {
            implementation_id: item.implementation_id,
            package_name: item.package_name,
            ...(installed_version ? { installed_version } : {}),
            update_available: false,
            error: adminMsg(locale, 'channel.updateNoStableVersion'),
          }
        }
        return {
          implementation_id: item.implementation_id,
          package_name: item.package_name,
          ...(installed_version ? { installed_version } : {}),
          latest_compatible_version: latest,
          update_available: Boolean(installed_version && semver.gt(latest, installed_version)),
        }
      } catch {
        return {
          implementation_id: item.implementation_id,
          package_name: item.package_name,
          ...(installed_version ? { installed_version } : {}),
          update_available: false,
          error: adminMsg(locale, 'channel.updateCheckFailed'),
        }
      }
    }))
    const result: ChannelPluginUpdateCheckResult = {
      items,
      ...(registryRefreshError ? { registry_refresh_error: registryRefreshError } : {}),
    }
    if (
      implementationId === undefined
      && epoch === this.updateCheckEpoch
      && !result.registry_refresh_error
      && result.items.some(item => !item.error)
    ) {
      this.cachedUpdateChecks.set(locale, { checkedAt: this.now(), result: structuredClone(result) })
    }
    return result
  }

  /** 升级已安装的官方插件至同兼容线最高稳定版；运行中实例重启失败时自动回滚至上一版本。 */
  async upgradePlugin(
    id: string,
    hooks?: { onReload?: (implementation: ChannelImplementation) => Promise<void>; locale?: SupportedLocale },
  ): Promise<ChannelPluginUpgradeResult> {
    const locale = hooks?.locale ?? 'zh-CN'
    const catalog = this.effectiveCatalog()
    const item = this.catalogItem(id, catalog)
    const revokedVersions = catalog.revokedVersions[item.package_name]
    this.assertNoPluginOpConflict(id, locale)
    this.activePluginOps.add(id)
    try {
      const current = this.getImplementation(id)
      const activeBefore = this.packageStore.resolveActiveSync(item, revokedVersions)
      if (!current || !activeBefore) throw new RpcError('CHANNEL_NOT_INSTALLED', adminMsg(locale, 'channel.notInstalled'))

      let latest: string | undefined
      try {
        latest = await this.packageStore.fetchLatestCompatibleVersion(item, {
          ...this.metadataOptions(),
          revokedVersions,
        })
      } catch {
        throw new RpcError('CHANNEL_UPGRADE_FAILED', adminMsg(locale, 'channel.upgradeCheckFailed'))
      }
      if (!latest || !semver.gt(latest, current.version)) {
        return { implementation: current, previous_version: current.version, restarted_instances: [] }
      }

      try {
        await this.packageStore.ensure({ name: item.package_name, version: latest }, this.installOptions())
      } catch {
        throw new RpcError('CHANNEL_UPGRADE_FAILED', adminMsg(locale, 'channel.upgradeDownloadFailed'))
      }

      await this.packageStore.writeActiveVersion(item.package_name, latest, current.version)
      this.invalidateUpdateCheckCache()
      const nextImpl = this.getImplementation(id)
      if (!nextImpl) {
        await this.packageStore.writeActiveVersion(item.package_name, current.version, activeBefore.previous_version)
        this.invalidateUpdateCheckCache()
        throw new RpcError('CHANNEL_UPGRADE_FAILED', adminMsg(locale, 'channel.upgradeVerifyFailed'))
      }
      try {
        await hooks?.onReload?.(nextImpl)
      } catch {
        await this.packageStore.writeActiveVersion(item.package_name, current.version, activeBefore.previous_version)
        this.invalidateUpdateCheckCache()
        await hooks?.onReload?.(current).catch(() => {})
        throw new RpcError('CHANNEL_UPGRADE_FAILED', adminMsg(locale, 'channel.upgradeReloadFailed'))
      }

      const restarted_instances = await this.applyImplementationToInstances(item, nextImpl, {
        rollbackImpl: current,
        rollbackPreviousVersion: activeBefore.previous_version,
        onReload: hooks?.onReload,
      })
      await this.packageStore.cleanupOldVersions(item.package_name, [latest, current.version])
      this.invalidateUpdateCheckCache()
      return { implementation: nextImpl, previous_version: current.version, restarted_instances }
    } finally {
      this.activePluginOps.delete(id)
    }
  }

  /** 将已安装的官方插件人工回滚到上一已保留的兼容未吊销版本。 */
  async rollbackPlugin(
    id: string,
    hooks?: { onReload?: (implementation: ChannelImplementation) => Promise<void>; locale?: SupportedLocale },
  ): Promise<ChannelPluginUpgradeResult> {
    const locale = hooks?.locale ?? 'zh-CN'
    const catalog = this.effectiveCatalog()
    const item = this.catalogItem(id, catalog)
    const revokedVersions = catalog.revokedVersions[item.package_name]
    this.assertNoPluginOpConflict(id, locale)
    this.activePluginOps.add(id)
    try {
      const current = this.getImplementation(id)
      const active = this.packageStore.resolveActiveSync(item, revokedVersions)
      if (!current || !active || !active.rollback_available || !active.previous_version) {
        throw new RpcError('CHANNEL_ROLLBACK_UNAVAILABLE', adminMsg(locale, 'channel.rollbackUnavailable'))
      }
      const previousVersion = active.previous_version
      if (revokedVersions?.includes(previousVersion)) {
        throw new RpcError('CHANNEL_ROLLBACK_UNAVAILABLE', adminMsg(locale, 'channel.rollbackRevoked'))
      }
      const previousDirectory = this.packageStore.installedSync({ name: item.package_name, version: previousVersion })
      if (!previousDirectory) {
        throw new RpcError('CHANNEL_ROLLBACK_UNAVAILABLE', adminMsg(locale, 'channel.rollbackMissingDir'))
      }
      const previousImpl = this.readImplementationFromPackage(item, previousVersion, previousDirectory)
      await this.packageStore.writeActiveVersion(item.package_name, previousVersion, current.version)
      this.invalidateUpdateCheckCache()
      try {
        await hooks?.onReload?.(previousImpl)
      } catch {
        await this.packageStore.writeActiveVersion(item.package_name, current.version, previousVersion)
        this.invalidateUpdateCheckCache()
        await hooks?.onReload?.(current).catch(() => {})
        throw new RpcError('CHANNEL_UPGRADE_FAILED', adminMsg(locale, 'channel.rollbackReloadFailed'))
      }

      const restarted_instances = await this.applyImplementationToInstances(item, previousImpl, {
        onReload: hooks?.onReload,
      })
      this.invalidateUpdateCheckCache()
      return { implementation: previousImpl, previous_version: current.version, restarted_instances }
    } finally {
      this.activePluginOps.delete(id)
    }
  }

  requireInstalled(id: string): ChannelImplementation {
    this.catalogItem(id)
    const implementation = this.getImplementation(id)
    if (!implementation) throw new RpcError('CHANNEL_NOT_INSTALLED', '请先在模块页安装此 Channel 插件')
    return implementation
  }

  async prepareOnboarding(implementationId: string, methodId: string): Promise<ChannelImplementation | undefined> {
    const implementation = this.requireInstalled(implementationId)
    return implementation.onboarding_methods?.some(method => method.id === methodId) ? implementation : undefined
  }

  async onboardingImplementations(): Promise<ChannelImplementation[]> { return this.listImplementations().items }

  // ============================================================================
  // Implementation CRUD
  // ============================================================================

  listImplementations(params?: ListChannelImplementationsParams): {
    items: ChannelImplementation[]
    pagination: { page: number; page_size: number; total_items: number; total_pages: number }
  } {
    const catalog = this.effectiveCatalog()
    let items = catalog.items.flatMap(item => {
      const installed = this.getImplementation(item.implementation_id, catalog)
      return installed ? [installed] : []
    })

    if (params?.type) {
      items = items.filter((i) => i.type === params.type)
    }
    if (params?.platform) {
      items = items.filter((i) => i.platform === params.platform)
    }

    const page = params?.page ?? 1
    const pageSize = params?.page_size ?? 50
    const totalItems = items.length
    const totalPages = Math.ceil(totalItems / pageSize)
    const start = (page - 1) * pageSize

    return {
      items: items.slice(start, start + pageSize),
      pagination: { page, page_size: pageSize, total_items: totalItems, total_pages: totalPages },
    }
  }

  getImplementation(id: string, catalog = this.effectiveCatalog()): ChannelImplementation | undefined {
    const item = catalog.items.find(entry => entry.implementation_id === id)
    if (!item) return undefined
    const active = this.packageStore.resolveActiveSync(item, catalog.revokedVersions[item.package_name])
    if (!active) return undefined
    return this.readImplementationFromPackage(item, active.version, active.directory)
  }

  async addImplementation(impl: ChannelImplementation): Promise<void> {
    this.implementations.set(impl.id, impl)
    await this.saveImplementations()
  }

  async removeImplementation(id: string): Promise<void> {
    this.implementations.delete(id)
    await this.saveImplementations()
  }

  // ============================================================================
  // Instance CRUD
  // ============================================================================

  listInstances(params?: ListChannelInstancesParams): {
    items: ChannelInstance[]
    pagination: { page: number; page_size: number; total_items: number; total_pages: number }
  } {
    let items = Array.from(this.instances.values())

    if (params?.platform) {
      items = items.filter((i) => i.platform === params.platform)
    }

    const page = params?.page ?? 1
    const pageSize = params?.page_size ?? 50
    const totalItems = items.length
    const totalPages = Math.ceil(totalItems / pageSize)
    const start = (page - 1) * pageSize

    return {
      items: items.slice(start, start + pageSize),
      pagination: { page, page_size: pageSize, total_items: totalItems, total_pages: totalPages },
    }
  }

  getInstance(id: string): ChannelInstance | undefined {
    return this.instances.get(id)
  }

  private findInstanceIdConflict(id: string): ChannelInstance | undefined {
    const key = id.normalize('NFC').toLowerCase()
    return Array.from(this.instances.values()).find(instance => instance.id.normalize('NFC').toLowerCase() === key)
  }

  async createInstance(params: CreateChannelInstanceParams): Promise<ChannelInstance> {
    if ('voice_setup' in params) throw new Error('voice_setup 只能由语音向导维护')
    const impl = this.requireInstalled(params.implementation_id)

    // 实例名即 module_id：校验 + NFC 归一化（crabot-module-spec.md §4.3），确保唯一性
    const validated = validateInstanceId(params.name)
    if (!validated.ok) {
      throw new Error(`Invalid instance name: ${validated.reason}`)
    }
    const instanceId = validated.id
    if (this.findInstanceIdConflict(instanceId)) {
      throw new Error(`Instance name already exists: ${params.name}`)
    }

    const now = generateTimestamp()
    const platform = params.platform ?? impl.platform

    const instance: ChannelInstance = {
      id: instanceId,
      implementation_id: params.implementation_id,
      name: instanceId,
      platform,
      auto_start: impl.id === 'channel-voice' ? false : params.auto_start ?? false,
      ...(impl.id === 'channel-voice' ? { voice_setup: { status: 'draft' as const, owner_activation_required: true } } : {}),
      start_priority: 30,
      module_registered: false,
      created_at: now,
      updated_at: now,
    }

    this.instances.set(instance.id, instance)
    await this.saveInstances()

    // 保存初始环境变量配置
    if (params.env && Object.keys(params.env).length > 0) {
      try { await this.saveLocalConfig(instance.id, params.env) }
      catch (error) {
        if (impl.id === 'channel-slack') { this.instances.delete(instance.id); await this.saveInstances() }
        throw error
      }
    }

    // 已安装 npm 实现：注册到 Module Manager
    if (impl.installed_path) {
      try {
        await this.registerBuiltinModule(impl, instance)
        const registered: ChannelInstance = { ...instance, module_registered: true }
        this.instances.set(registered.id, registered)
        await this.saveInstances()

        console.log(`[ChannelManager] ${impl.id} instance registered: ${instance.id}`)

        // MM 的 register_module_definition 仅注册定义（status=stopped），
        // 运行时新建实例需要显式 startModule 才能拉起进程。
        await this.startInstanceIfAutoStart(registered)

        return registered
      } catch (error) {
        console.error(`[ChannelManager] Failed to register ${impl.id} module:`, error)
        // Voice 草稿已持久化；保留它供同名继续配置。
        if (impl.id !== 'channel-voice') { this.instances.delete(instance.id); await this.saveInstances() }
        throw error
      }
    }

    return instance
  }

  /**
   * 若实例配置了 auto_start，调用 MM startModule 拉起进程。
   *
   * 启动失败不抛错（实例已落盘 + 注册成功），仅记日志，与 reRegisterInstances 行为一致。
   * ALREADY_RUNNING 视为成功。
   */
  private async startInstanceIfAutoStart(instance: ChannelInstance): Promise<void> {
    if (!instance.auto_start) return
    try {
      await this.rpcClient.startModule(instance.id, 'admin')
      console.log(`[ChannelManager] Auto-started: ${instance.id}`)
    } catch (error: any) {
      if (error?.message?.includes('ALREADY_RUNNING')) {
        console.log(`[ChannelManager] Already running: ${instance.id}`)
        return
      }
      console.error(`[ChannelManager] Failed to auto-start ${instance.id}:`, error)
    }
  }

  private async buildModuleDefinitionUpdates(impl: ChannelImplementation, instance: ChannelInstance) {
    const resolvedModulePath = impl.installed_path!
    const env = await this.buildModuleEnv(instance)
    const entry = `node "${path.resolve(__dirname, '../../crabot-core/dist/channel-host.js')}"`
    env.CRABOT_CHANNEL_PLUGIN_PATH = path.join(resolvedModulePath, 'dist/main.js')
    return {
      entry,
      cwd: resolvedModulePath,
      env,
      auto_start: instance.auto_start,
      start_priority: instance.start_priority,
    }
  }

  /**
   * 注册已安装实现的模块到 Module Manager
   */
  private async registerBuiltinModule(impl: ChannelImplementation, instance: ChannelInstance): Promise<void> {
    const installed = this.requireInstalled(impl.id)
    const updates = await this.buildModuleDefinitionUpdates(installed, instance)

    await this.rpcClient.registerModuleDefinition(
      {
        module_id: instance.id,
        module_type: 'channel',
        ...updates,
      },
      'admin'
    )
  }

  private async queryChannelModuleStatuses(): Promise<Map<string, MmModuleRuntimeSummary>> {
    if (typeof (this.rpcClient as Partial<RpcClient>).callModuleManager !== 'function') return new Map()
    const result = await this.rpcClient.callModuleManager<{ module_type: string }, { modules: MmModuleRuntimeSummary[] }>(
      'list_modules',
      { module_type: 'channel' },
      'admin',
    )
    return new Map((result.modules ?? []).map(mod => [mod.module_id, mod]))
  }

  private async stopModuleQuietly(moduleId: string): Promise<void> {
    try {
      await this.rpcClient.stopModule(moduleId, 'admin')
    } catch (error) {
      if (error instanceof RpcCallError && (error.code === 'NOT_FOUND' || /NOT_RUNNING|ALREADY_STOPPED/.test(error.message))) return
      if (error instanceof Error && /NOT_RUNNING|ALREADY_STOPPED/.test(error.message)) return
      throw error
    }
  }

  private async waitForModuleStopped(moduleId: string): Promise<void> {
    const pollMs = this.options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS
    const deadline = Date.now() + (this.options.stopTimeoutMs ?? DEFAULT_STOP_TIMEOUT_MS)
    for (;;) {
      const current = (await this.queryChannelModuleStatuses()).get(moduleId)
      if (!current || (current.status !== 'running' && current.status !== 'starting' && current.status !== 'stopping')) return
      if (Date.now() >= deadline) throw new Error(`Module ${moduleId} stop timed out`)
      await new Promise(resolve => setTimeout(resolve, pollMs))
    }
  }

  private async waitForModuleRunning(moduleId: string): Promise<void> {
    const pollMs = this.options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS
    const deadline = Date.now() + (this.options.startTimeoutMs ?? DEFAULT_START_TIMEOUT_MS)
    let sawStarting = false
    for (;;) {
      const current = (await this.queryChannelModuleStatuses()).get(moduleId)
      if (current?.status === 'running') return
      if (current?.status === 'starting') sawStarting = true
      else if (current?.status === 'error' || (sawStarting && (!current || current.status === 'stopped'))) {
        throw new Error(`Module ${moduleId} failed to reach running state (${current?.status ?? 'missing'})`)
      }
      if (Date.now() >= deadline) {
        await this.stopModuleQuietly(moduleId).catch(() => {})
        throw new Error(`Module ${moduleId} start timed out`)
      }
      await new Promise(resolve => setTimeout(resolve, pollMs))
    }
  }

  private async updateInstanceModuleDefinition(impl: ChannelImplementation, instance: ChannelInstance): Promise<void> {
    if (typeof (this.rpcClient as Partial<RpcClient>).updateModuleDefinition !== 'function') return
    const updates = await this.buildModuleDefinitionUpdates(impl, instance)
    try {
      await this.rpcClient.updateModuleDefinition(instance.id, updates, 'admin')
    } catch (error) {
      if (error instanceof RpcCallError && error.code === 'NOT_FOUND') return
      throw error
    }
  }

  private async applyImplementationToInstances(
    item: ChannelCatalogItem,
    targetImpl: ChannelImplementation,
    options: {
      rollbackImpl?: ChannelImplementation
      rollbackPreviousVersion?: string
      onReload?: (implementation: ChannelImplementation) => Promise<void>
    } = {},
  ): Promise<string[]> {
    const platformInstances = [...this.instances.values()]
      .filter(instance => instance.implementation_id === targetImpl.id)
      .sort((a, b) => a.start_priority - b.start_priority)
    if (platformInstances.length === 0) return []

    let statuses = new Map<string, MmModuleRuntimeSummary>()
    const updatedStopped: ChannelInstance[] = []
    const restarted: string[] = []
    const touchedRunning: ChannelInstance[] = []
    try {
      statuses = await this.queryChannelModuleStatuses()
      const runningInstances = platformInstances.filter(inst => {
        const status = statuses.get(inst.id)?.status
        return status === 'running' || status === 'starting'
      })
      const stoppedInstances = platformInstances.filter(inst => !runningInstances.includes(inst))

      for (const instance of stoppedInstances) {
        if (statuses.has(instance.id) || instance.module_registered) {
          updatedStopped.push(instance)
          await this.updateInstanceModuleDefinition(targetImpl, instance)
        }
      }

      for (const instance of runningInstances) {
        touchedRunning.push(instance)
        await this.stopModuleQuietly(instance.id)
        await this.waitForModuleStopped(instance.id)
        await this.updateInstanceModuleDefinition(targetImpl, instance)
        await this.rpcClient.startModule(instance.id, 'admin')
        await this.waitForModuleRunning(instance.id)
        this.startupErrors.delete(instance.id)
        restarted.push(instance.id)
      }
      return restarted
    } catch (error) {
      console.warn(
        `[ChannelManager] Plugin rollout failed for ${targetImpl.id} -> ${targetImpl.version}:`,
        error instanceof Error ? error.message : String(error),
      )
      if (!options.rollbackImpl) {
        for (const instance of touchedRunning) {
          if (!restarted.includes(instance.id)) {
            this.startupErrors.set(instance.id, '插件版本切换后重启失败，请检查模块日志后重试启动；账号配置已保留。')
          }
        }
        throw new RpcError('CHANNEL_UPGRADE_FAILED', '插件回滚后部分运行实例重启失败，请检查模块日志后手动重试启动；账号配置已保留。')
      }

      const rollbackImpl = options.rollbackImpl
      for (const instance of touchedRunning) {
        await this.stopModuleQuietly(instance.id).catch(() => {})
        await this.waitForModuleStopped(instance.id).catch(() => {})
      }

      await this.packageStore.writeActiveVersion(item.package_name, rollbackImpl.version, options.rollbackPreviousVersion)
      await options.onReload?.(rollbackImpl).catch(err => {
        console.warn(`[ChannelManager] Failed to reload onboarding during rollback for ${item.implementation_id}:`, err)
      })

      for (const instance of updatedStopped) {
        await this.updateInstanceModuleDefinition(rollbackImpl, instance).catch(() => {})
      }

      const rollbackFailures: string[] = []
      for (const instance of touchedRunning) {
        try {
          await this.updateInstanceModuleDefinition(rollbackImpl, instance)
          await this.rpcClient.startModule(instance.id, 'admin')
          await this.waitForModuleRunning(instance.id)
          this.startupErrors.delete(instance.id)
        } catch {
          rollbackFailures.push(instance.id)
          this.startupErrors.set(instance.id, '插件升级失败且回滚重启未就绪，请检查模块日志后手动重试启动；账号配置已保留。')
        }
      }

      if (rollbackFailures.length > 0) {
        throw new RpcError('CHANNEL_UPGRADE_ROLLED_BACK', '新版本插件启动失败，已切回上一版本，但部分实例自动重启未就绪，请检查运行状态。')
      }
      throw new RpcError('CHANNEL_UPGRADE_ROLLED_BACK', '新版本插件启动失败，已自动回滚至上一版本并恢复原运行中实例。')
    }
  }

  /**
   * 构建模块启动时的环境变量
   *
   * channel-wechat: CRABOT_MODULE_ID + channel-configs/<id>.json 中的 WECHAT_* 变量
   */
  private async buildModuleEnv(instance: ChannelInstance): Promise<Record<string, string>> {
    const instanceDataDir = path.join(this.dataDir, 'channels', instance.id)
    const env: Record<string, string> = {
      CRABOT_MODULE_ID: instance.id,
      DATA_DIR: instanceDataDir,
    }

    // 从 channel-configs/<id>.json 加载额外环境变量
    const localConfig = await this.loadLocalConfig(instance.id)
    if (localConfig) {
      for (const [key, value] of Object.entries(localConfig)) {
        if (typeof value === 'string') {
          env[key] = value
        }
      }
    }

    env.CRABOT_CHANNEL_IMPLEMENTATION_ID = instance.implementation_id
    return env
  }

  /**
   * 读取 channel-configs/<id>.json 中的本地配置（环境变量格式）
   *
   * 用于 channel-wechat 等需要在启动前配置环境变量的模块。
   * 文件格式：{ "WECHAT_CONNECTOR_URL": "http://...", "WECHAT_API_KEY": "wct_..." }
   */
  async loadLocalConfig(instanceId: string): Promise<Record<string, string> | null> {
    const configPath = path.join(this.configsDir, `${instanceId}.json`)
    try {
      const data = await fs.readFile(configPath, 'utf-8')
      return JSON.parse(data) as Record<string, string>
    } catch {
      return null
    }
  }

  /**
   * 保存本地配置（环境变量格式）到 channel-configs/<id>.json
   */
  async saveLocalConfig(instanceId: string, config: Record<string, string>): Promise<void> {
    const configPath = path.join(this.configsDir, `${instanceId}.json`)
    await this.atomicWriteFile(configPath, JSON.stringify(config, null, 2), 0o600)
  }

  async updateInstance(params: UpdateChannelInstanceParams): Promise<ChannelInstance> {
    const existing = this.instances.get(params.instance_id)
    if (!existing) {
      throw new Error(`Instance not found: ${params.instance_id}`)
    }

    if ('voice_setup' in params) throw new Error('voice_setup 只能由语音向导维护')
    if (existing.implementation_id === 'channel-voice' && voiceSetupStatus(existing.voice_setup) === 'draft' && params.auto_start === true) throw new Error('请先完成语音创建向导')

    // name 即 module_id，不允许通过 updateInstance 修改
    const updated: ChannelInstance = {
      ...existing,
      ...(params.auto_start !== undefined && { auto_start: params.auto_start }),
      updated_at: generateTimestamp(),
    }

    this.instances.set(params.instance_id, updated)
    await this.saveInstances()

    return updated
  }

  async deleteInstance(id: string): Promise<void> {
    const instance = this.instances.get(id)
    if (!instance) {
      throw new Error(`Instance not found: ${id}`)
    }
    const channelsDir = path.resolve(this.dataDir, 'channels')
    const instanceDataDir = path.resolve(channelsDir, id)
    if (path.basename(id) !== id || path.dirname(instanceDataDir) !== channelsDir) {
      throw new Error(`Invalid instance data path: ${id}`)
    }

    if (instance.module_registered) {
      await this.rpcClient.stopModule(id, 'admin')
      // stopModule 只表示已受理；注销失败时必须保留实例/配置，供停止完成后重试。
      try {
        await this.rpcClient.unregisterModuleDefinition(id, 'admin')
      } catch (error) {
        // MM 已明确确认定义不存在时，可以清理遗留实例；连接/权限等错误不能吞掉。
        if (!(error instanceof RpcCallError && error.code === 'NOT_FOUND')) throw error
      }
    }

    // 清理完成前保留在册记录，避免重建同名实例复用残留数据。
    await fs.rm(instanceDataDir, { recursive: true, force: true })
    await this.deleteConfigFile(id)
    this.instances.delete(id)
    await this.saveInstances()
  }

  // ============================================================================
  // Config CRUD（通过 RPC 透传到 Channel 模块，见 protocol-channel §6.1）
  // ============================================================================

  async getConfig(instanceId: string): Promise<{ config: ChannelConfig; schema?: any }> {
    const instance = this.instances.get(instanceId)
    if (!instance) {
      throw new Error(`Instance not found: ${instanceId}`)
    }

    // 解析模块地址
    const modules = await this.rpcClient.resolve({ module_id: instanceId }, 'admin')
    if (modules.length === 0) {
      throw new Error(`Channel module not running: ${instanceId}`)
    }

    const result = await this.rpcClient.call<Record<string, never>, { config: ChannelConfig; schema?: any }>(
      modules[0].port,
      'get_config',
      {},
      'admin'
    )
    return result
  }

  async updateConfig(params: UpdateChannelConfigParams): Promise<{ config: ChannelConfig; requires_restart: boolean }> {
    const previous = this.instanceConfigUpdates.get(params.instance_id) ?? Promise.resolve()
    const update = previous.then(() => this.applyConfig(params))
    const settled = update.catch(() => {})
    this.instanceConfigUpdates.set(params.instance_id, settled)
    void settled.finally(() => {
      if (this.instanceConfigUpdates.get(params.instance_id) === settled) {
        this.instanceConfigUpdates.delete(params.instance_id)
      }
    })
    return update
  }

  private static readonly LEGACY_RUNTIME_PATH_FALLBACKS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
    'channel-telegram': {
      TELEGRAM_BOT_TOKEN: 'credentials.bot_token',
      TELEGRAM_MARKDOWN_FORMAT: 'markdown_format',
    },
  }

  private async syncRuntimeConfigToLocal(
    instance: ChannelInstance,
    params: UpdateChannelConfigParams,
    resultConfig: ChannelConfig,
  ): Promise<void> {
    const impl = this.getImplementation(instance.implementation_id)
    const properties = impl?.config_schema && typeof impl.config_schema === 'object'
      ? (impl.config_schema as { properties?: Record<string, unknown> }).properties
      : undefined
    if (!properties || typeof properties !== 'object') return

    const local = (await this.loadLocalConfig(params.instance_id)) ?? {}
    let changed = false
    for (const [envKey, rawProp] of Object.entries(properties)) {
      if (!rawProp || typeof rawProp !== 'object') continue
      const prop = rawProp as { 'x-runtime-path'?: unknown; format?: unknown }
      const rawRuntimePath = prop['x-runtime-path']
      const runtimePath = typeof rawRuntimePath === 'string' && rawRuntimePath.trim()
        ? rawRuntimePath.trim()
        : ChannelManager.LEGACY_RUNTIME_PATH_FALLBACKS[instance.implementation_id]?.[envKey]
      if (!runtimePath) continue

      if (prop.format === 'password') {
        const raw = getNestedProperty(params.config, runtimePath)
        if (typeof raw === 'string' && raw.length > 0 && raw !== '***' && local[envKey] !== raw) {
          local[envKey] = raw
          changed = true
        }
        continue
      }

      const resolved = getNestedProperty(resultConfig, runtimePath)
      if (typeof resolved === 'string' || typeof resolved === 'number' || typeof resolved === 'boolean') {
        const next = String(resolved)
        if (local[envKey] !== next) {
          local[envKey] = next
          changed = true
        }
      }
    }
    if (changed) {
      await this.saveLocalConfig(params.instance_id, local)
    }
  }

  private async applyConfig(params: UpdateChannelConfigParams): Promise<{ config: ChannelConfig; requires_restart: boolean }> {
    const instance = this.instances.get(params.instance_id)
    if (!instance) {
      throw new Error(`Instance not found: ${params.instance_id}`)
    }

    const modules = await this.rpcClient.resolve({ module_id: params.instance_id }, 'admin')
    if (modules.length === 0) {
      throw new Error(`Channel module not running: ${params.instance_id}`)
    }

    const result = await this.rpcClient.call<{ config: Partial<ChannelConfig> }, { config: ChannelConfig; requires_restart: boolean }>(
      modules[0].port,
      'update_config',
      { config: params.config },
      'admin'
    )
    if (
      instance.implementation_id === 'channel-wechat' &&
      params.config.group?.only_respond_to_mentions !== undefined &&
      typeof result.config.group?.only_respond_to_mentions !== 'boolean'
    ) {
      throw new Error('WeChat returned an invalid group configuration')
    }
    if (instance.implementation_id === 'channel-slack') {
      // Slack persists before applying; keep Admin's stopped-instance form and restart env in sync.
      const local = (await this.loadLocalConfig(params.instance_id)) ?? {}
      if (!result.config.group || !result.config.cache) throw new Error('Slack returned incomplete persisted config')
      local.SLACK_ONLY_RESPOND_TO_MENTIONS = String(result.config.group.only_respond_to_mentions)
      local.SLACK_CACHE_MAX_DAYS = String(result.config.cache.max_days)
      local.SLACK_CACHE_MAX_MESSAGES = String(result.config.cache.max_messages_per_session)
      for (const [key, env] of [['bot_token', 'SLACK_BOT_TOKEN'], ['app_token', 'SLACK_APP_TOKEN']] as const) {
        const value = params.config.credentials?.[key]
        if (value && value !== '***') local[env] = value
      }
      await this.saveLocalConfig(params.instance_id, local)
    } else {
      await this.syncRuntimeConfigToLocal(instance, params, result.config)
    }
    return result
  }

  // ============================================================================
  // Health（通过 RPC 透传到 Channel 模块，见 protocol-channel §7.1）
  // ============================================================================

  async getHealth(instanceId: string): Promise<{ status: string; details: Record<string, unknown> }> {
    const instance = this.instances.get(instanceId)
    if (!instance) {
      throw new Error(`Instance not found: ${instanceId}`)
    }

    const modules = await this.rpcClient.resolve({ module_id: instanceId }, 'admin')
    if (modules.length === 0) {
      throw new Error(`Channel module not running: ${instanceId}`)
    }

    const result = await this.rpcClient.call<Record<string, never>, { status: string; details: Record<string, unknown> }>(
      modules[0].port,
      'health',
      {},
      'admin'
    )
    return result
  }

  // ============================================================================
  // 重新注册 & 自动启动
  // ============================================================================

  /**
   * Admin 启动时重新注册官方 Channel 实例到 MM
   *
   * MM 不持久化 registerModuleDefinition 的结果，重启后动态注册丢失。
   * 此方法在 Admin onStart() 中调用，确保已有实例重新注册。
   * 对 auto_start: true 的实例额外调用 startModule。
   */
  async registerBuiltinInstanceDefinitions(): Promise<ChannelInstance[]> {
    const catalog = this.effectiveCatalog()
    const instances = Array.from(this.instances.values()).filter(instance =>
      catalog.items.some(item => item.implementation_id === instance.implementation_id))

    if (instances.length === 0) {
      return []
    }

    console.log(`[ChannelManager] Re-registering ${instances.length} channel instances to MM`)

    const registered: ChannelInstance[] = []
    for (const instance of instances) {
      try {
        let impl = this.getImplementation(instance.implementation_id)
        if (!impl && instance.auto_start) impl = await this.installPlugin(instance.implementation_id)
        if (!impl) continue
        await this.registerBuiltinModule(impl, instance)
        registered.push(instance)
        this.startupErrors.delete(instance.id)

        // 注册成功，更新标志
        if (!instance.module_registered) {
          const updated: ChannelInstance = { ...instance, module_registered: true }
          this.instances.set(updated.id, updated)
        }

        console.log(`[ChannelManager] Re-registered: ${instance.id} (${impl.id})`)
      } catch (error: any) {
        // 协议重复登记结果表示 MM 仍保留定义；其它错误不得作为成功。
        if (error instanceof RpcCallError && error.code === 'MODULE_MANAGER_DUPLICATE_ID') {
          registered.push(instance)
          this.startupErrors.delete(instance.id)
          console.log(`[ChannelManager] Already registered (DUPLICATE_ID): ${instance.id}`)
        } else {
          this.startupErrors.set(instance.id, 'Channel 插件准备失败，请在模块页检查安装后重试启动；账号配置已保留。')
          console.error(`[ChannelManager] Failed to re-register ${instance.id}:`, error)
        }
      }
    }

    await this.saveInstances()
    return registered
  }

  /** Restore an existing account before an explicit start; do not create a new account. */
  async ensureInstanceDefinition(id: string): Promise<void> {
    const instance = this.instances.get(id)
    if (!instance) return
    try {
      const implementation = await this.installPlugin(instance.implementation_id)
      try { await this.registerBuiltinModule(implementation, instance) }
      catch (error) {
        if (!(error instanceof RpcCallError && error.code === 'MODULE_MANAGER_DUPLICATE_ID')) throw error
      }
      this.startupErrors.delete(id)
    } catch (error) {
      this.startupErrors.set(id, 'Channel 插件准备失败，请在模块页检查安装后重试启动；账号配置已保留。')
      throw error
    }
  }

  /** Ordinary startup retains its original auto_start semantics. */
  async reRegisterInstances(): Promise<void> {
    const instances = await this.registerBuiltinInstanceDefinitions()

    // 自动启动 auto_start 实例
    const autoStartInstances = instances
      .filter((i) => i.auto_start)
      .sort((a, b) => a.start_priority - b.start_priority)

    for (const instance of autoStartInstances) {
      await this.startInstanceIfAutoStart(instance)
    }
  }

  getAutoStartInstances(): ChannelInstance[] {
    return Array.from(this.instances.values())
      .filter((i) => i.auto_start)
      .sort((a, b) => a.start_priority - b.start_priority)
  }

  // ============================================================================
  // 数据持久化
  // ============================================================================

  private async loadData(): Promise<void> {
    await this.loadImplementations()
    await this.loadInstances()
  }

  private async loadImplementations(): Promise<void> {
    const items = await readJsonDurable<ChannelImplementation[]>(this.implementationsFilePath, {
      onCorrupt: 'throw',
      onWarning: this.onWarning,
      validate: Array.isArray,
    })
    if (items) {
      for (const item of items) {
        this.implementations.set(item.id, item)
      }
      console.log(`[ChannelManager] Loaded ${this.implementations.size} implementations`)
    } else {
      console.log('[ChannelManager] No existing implementations data')
    }
  }

  private async loadInstances(): Promise<void> {
    const items = await readJsonDurable<ChannelInstance[]>(this.instancesFilePath, {
      onCorrupt: 'throw',
      onWarning: this.onWarning,
      validate: Array.isArray,
    })
    if (items) {
      for (const item of items) {
        this.instances.set(item.id, item)
      }
      console.log(`[ChannelManager] Loaded ${this.instances.size} instances`)
    } else {
      console.log('[ChannelManager] No existing instances data')
    }
    for (const instance of this.instances.values()) if (instance.implementation_id === 'channel-voice') {
      if (voiceSetupStatus(instance.voice_setup) === 'draft' && instance.auto_start) throw new Error('语音草稿不能自动启动')
    }
  }

  // ============================================================================
  // 原子写入
  // ============================================================================

  /**
   * 原子写入文件：先写临时文件，再 rename（避免进程被杀时文件损坏）
   */
  private async atomicWriteFile(filePath: string, content: string, mode?: number): Promise<void> {
    if (mode !== 0o600 || process.platform !== 'win32') {
      await writeFileDurable(filePath, content, { ...(mode !== undefined ? { mode } : {}) })
      return
    }
    const tempPath = `${filePath}.${process.pid}.${crypto.randomUUID()}.tmp`
    try {
      // Establish the ACL on an empty temporary file before writing Slack credentials.
      await fs.writeFile(tempPath, '', { mode })
      const execute = promisify(execFile)
      const systemRoot = process.env.SystemRoot || process.env.SYSTEMROOT
      if (!systemRoot) throw new Error('Cannot locate native Windows ACL tools')
      const system32 = path.join(systemRoot, 'System32')
      const { stdout } = await execute(path.join(system32, 'whoami.exe'), ['/user', '/fo', 'csv', '/nh'], { windowsHide: true, timeout: 5000 })
      const sid = stdout.match(/S-1-5-[0-9-]+/)?.[0]
      if (!sid) throw new Error('Cannot establish private Slack credential permissions')
      await execute(path.join(system32, 'icacls.exe'), [tempPath, '/reset'], { windowsHide: true, timeout: 5000 })
      await execute(path.join(system32, 'icacls.exe'), [tempPath, '/inheritance:r', '/grant:r', `*${sid}:F`], { windowsHide: true, timeout: 5000 })
      const handle = await fs.open(tempPath, 'r+')
      try {
        await handle.writeFile(content, 'utf-8')
        await handle.sync()
      } finally {
        await handle.close()
      }
      await renameWithRetry(tempPath, filePath)
    }
    finally { await fs.rm(tempPath, { force: true }).catch(() => {}) }
  }

  private async saveImplementations(): Promise<void> {
    const items = Array.from(this.implementations.values())
    await this.atomicWriteFile(this.implementationsFilePath, JSON.stringify(items, null, 2))
  }

  private writeInstances<T>(operation: () => Promise<T>): Promise<T> {
    const pending = this.instanceWrites.then(operation)
    this.instanceWrites = pending.catch(() => {})
    return pending
  }

  private async saveInstances(): Promise<void> {
    await this.writeInstances(() => this.atomicWriteFile(this.instancesFilePath, JSON.stringify([...this.instances.values()], null, 2)))
  }

  /** Persist first: a failed finish must leave the live owner in draft state. */
  async saveVoiceSetup(id: string, setup: VoiceSetupMetadata, autoStart: boolean): Promise<ChannelInstance> {
    if (voiceSetupStatus(setup) === 'draft' && autoStart) throw new Error('语音草稿不能自动启动')
    return this.writeInstances(async () => {
      const instance = this.instances.get(id)
      if (instance?.implementation_id !== 'channel-voice') throw new Error('Voice instance required')
      if (instance.voice_setup?.owner_activation_required === true && setup.owner_activation_required !== true) throw new Error('不能取消首次所有者激活要求')
      const updated = { ...instance, voice_setup: setup, auto_start: autoStart, updated_at: generateTimestamp() }
      const items = [...this.instances.values()].map(item => item.id === id ? updated : item)
      await this.atomicWriteFile(this.instancesFilePath, JSON.stringify(items, null, 2))
      this.instances.set(id, updated)
      return updated
    })
  }

  private async resolveVoice(id: string) {
    try { return await this.rpcClient.resolve({ module_id: id }, 'admin') }
    catch (error) { if ((error as { code?: string }).code === 'NOT_FOUND' || (error instanceof Error && error.message === 'Module not found')) return []; throw error }
  }

  async resumeVoice(id: string): Promise<ChannelInstance> {
    let instance = this.instances.get(id)
    if (instance?.implementation_id !== 'channel-voice') throw new Error('Voice instance required')
    // Absence denotes an existing pre-wizard instance; adoption is explicit.
    if (instance.voice_setup === undefined) instance = await this.saveVoiceSetup(id, { status: 'draft' }, false)
    else if (voiceSetupStatus(instance.voice_setup) !== 'draft') throw new Error('已完成的语音实例请在配置页维护')
    const running = await this.resolveVoice(id)
    if (!running.length) {
      const impl = await this.installPlugin(instance.implementation_id)
      try { await this.registerBuiltinModule(impl, instance) }
      catch (error) { if (!(error instanceof Error && error.message.includes('DUPLICATE_ID')) && (error as { code?: string }).code !== 'DUPLICATE_ID') throw error }
      try { await this.rpcClient.startModule(id, 'admin') }
      catch (error) { if (!(error instanceof Error && error.message.includes('ALREADY_RUNNING'))) throw error }
    }
    const deadline = Date.now() + 15000
    for (;;) {
      const current = (await this.resolveVoice(id))[0]
      if (current) {
        try { await this.rpcClient.call(current.port, 'health', {}, 'admin', undefined, { timeoutMs: 1000 }); break }
        catch { /* The process may be registered before its RPC listener is ready. */ }
      }
      if (Date.now() >= deadline) throw new Error('语音模块启动超时，请继续配置重试')
      await new Promise(resolve => setTimeout(resolve, 100))
    }
    return this.instances.get(id)!
  }

  async pauseVoice(id: string): Promise<ChannelInstance> {
    const instance = this.instances.get(id)
    if (instance?.implementation_id !== 'channel-voice' || voiceSetupStatus(instance.voice_setup) !== 'draft') throw new Error('Voice draft required')
    try { await this.rpcClient.stopModule(id, 'admin') }
    catch (error) { if (!(error instanceof Error && /NOT_RUNNING|ALREADY_STOPPED/.test(error.message))) throw error }
    return instance
  }

  private async deleteConfigFile(instanceId: string): Promise<void> {
    const configPath = path.join(this.configsDir, `${instanceId}.json`)
    await fs.rm(configPath, { force: true })
  }

  async upsertInstanceById(
    instance: ChannelInstance,
    config: Record<string, string> | null,
    onConflict: OnConflict,
  ): Promise<'imported' | 'overwritten' | 'skipped'> {
    // 备份可能来自 macOS（NFD 文件名），归一化后再匹配，防跨平台 id 对不上号
    const id = instance.id.normalize('NFC')
    const normalized: ChannelInstance = { ...instance, id, name: instance.name.normalize('NFC') }
    const conflict = this.findInstanceIdConflict(id)
    if (conflict && onConflict === 'skip') return 'skipped'
    // 导入必须保留 id；仅大小写不同不能当成覆盖，否则会留下断开的会话/好友引用。
    if (conflict && conflict.id !== id) {
      throw new Error(`Instance name already exists: ${instance.id} (${conflict.id})`)
    }
    const exists = conflict !== undefined
    this.instances.set(id, normalized)
    await this.saveInstances()
    if (config !== null) {
      await this.saveLocalConfig(id, config)
    }
    return exists ? 'overwritten' : 'imported'
  }

}
