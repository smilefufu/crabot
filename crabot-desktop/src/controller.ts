import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { existsSync, realpathSync } from 'node:fs'
import { lstat } from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { ActivityClient, HttpClient, type DesktopHostState, type SupportedLocale } from 'crabot-client'
import { tDesktop } from './i18n.js'
import { SessionHost, sameHostContext } from './session-host.js'
import type { UpdateDownload } from './update-dialog.js'
import type { PreparedInstallation } from './installation-entries.js'
import type { LoginStartup, StartupState } from './login-startup.js'
import { LoginStartupUpdateStore } from './login-startup-update.js'

export type PreparedDesktopPair = PreparedInstallation & { source: PreparedInstallation['selection']; proof: { file: string; sha256: string } }

export class DesktopController {
  readonly host: SessionHost
  private operation: Promise<void> = Promise.resolve()
  private busy = 0
  private polling?: ReturnType<typeof setInterval>
  private checking = false
  private retries = 0
  constructor(private readonly options: { coreRoot: string; dataRoot: string; appVersion: string; platform: 'darwin' | 'win32' | 'linux'; packaged?: boolean; verifyBinding?: () => void;
    loginStartup?: Pick<LoginStartup, 'captureForUpdate' | 'restoreForUpdate'>; loginStartupRecovered?: (state: StartupState | null) => void;
    getLocale?: () => SupportedLocale }) {
    this.host = new SessionHost(options)
  }
  private t(key: Parameters<typeof tDesktop>[1], params?: Record<string, string | number>): string {
    return tDesktop(this.options.getLocale?.() ?? 'zh-CN', key, params)
  }
  private load(file: string, root = this.options.coreRoot): Promise<any> { return import(pathToFileURL(path.join(root, file)).href) }
  private async verifyInstallation() {
    this.options.verifyBinding?.()
  }
  private async connect(operation: Promise<void>) {
    await this.verifyInstallation()
    if (this.busy || this.operation !== operation) return
    await this.host.reconnect()
  }
  private report(error: unknown) {
    const value = error as { code?: string; port?: number; reason?: string; message?: string; detail?: string; pid?: number }
    const code = typeof value?.code === 'string' && /^[A-Z0-9_]{1,128}$/.test(value.code) ? value.code : 'DESKTOP_UNAVAILABLE'
    const migration = ['CRABOT_DESKTOP_TAKEOVER_REQUIRED', 'CRABOT_LEGACY_INSTANCE'].includes(code)
    let message = this.t('ctrl.defaultError')
    if (code === 'CRABOT_PORT_BUSY') {
      const port = Number.isInteger(value.port) && value.port! > 0 && value.port! <= 65535 ? ` ${value.port}` : ''
      message = value.reason === 'EACCES'
        ? this.t('ctrl.portBusyEacces', { port })
        : this.t('ctrl.portBusy', { port })
    } else if (code === 'CRABOT_PORT_INVALID') message = this.t('ctrl.portInvalid')
    else if (code === 'CRABOT_START_FAILED') message = this.t('ctrl.startFailed')
    else if (code === 'CRABOT_DATA_NOT_PRIVATE') message = this.t('ctrl.dataNotPrivate')
    else if (migration) message = this.t('ctrl.migration')
    else if (['CRABOT_CORE_INTEGRITY', 'CRABOT_RUNTIME_INVALID'].includes(code)) message = this.t('ctrl.coreIntegrity')
    else if (['CRABOT_PYTHON_ENV_INVALID', 'CRABOT_PYTHON_ENV_MIGRATION_REQUIRED', 'CRABOT_PYTHON_ENV_SELECTION_INVALID'].includes(code)) message = this.t('ctrl.pythonEnvInvalid')
    else if (['CRABOT_BACKUP_SPACE', 'CRABOT_UPDATE_SPACE', 'ENOSPC'].includes(code)) message = this.t('ctrl.space')
    else if (code === 'CRABOT_BACKUP_SCOPE_UNVERIFIED') message = this.t('ctrl.backupScope')
    else if (code === 'CRABOT_MIGRATION_INTERRUPTED') message = this.t('ctrl.migrationInterrupted')
    else if (['CRABOT_PREFLIGHT_BUSY', 'CRABOT_PREFLIGHT_INTERRUPTED', 'CRABOT_PREFLIGHT_TIMEOUT'].includes(code)) message = this.t('ctrl.preflightBusy')
    else if (code === 'CRABOT_PREFLIGHT_FAILED') {
      message = this.t('ctrl.preflightFailed')
      console.error(JSON.stringify({
        component: 'desktop-startup',
        phase: 'preflight-failed',
        code,
        ...(typeof value?.detail === 'string' && value.detail ? { detail: value.detail.slice(0, 512) } : {}),
      }))
    }
    else if (['CRABOT_STOP_INCOMPLETE', 'CRABOT_STOP_UNKNOWN', 'CRABOT_PROCESS_IDENTITY', 'CRABOT_PROCESS_SIGNAL'].includes(code)) message = typeof value.message === 'string' ? value.message.slice(0, 512) : this.t('ctrl.stopFallback')
    else if (code === 'CRABOT_INSTANCE_ELEVATED') message = this.t('ctrl.instanceElevated', { pid: Number.isInteger(value.pid) && value.pid! > 0 ? value.pid! : '?' })
    else if (code === 'CRABOT_INSTANCE_STARTING') message = this.t('ctrl.instanceStarting')
    else if (code === 'CRABOT_LOGIN_STARTUP_UPDATE') message = this.t('ctrl.loginStartupUpdate')
    else if (code === 'CRABOT_MAINTENANCE_PENDING') message = this.t('ctrl.maintenancePending')
    this.host.status(migration ? 'migration_required' : 'error', message, code)
  }
  fail(error: unknown) { this.report(error) }
  async updateActivity(root = this.options.coreRoot): Promise<'idle' | 'active' | 'unknown'> {
    try {
      const current = await this.current(root)
      if (this.host.snapshot().phase === 'stopped' && current.state === 'stopped') {
        const { hasRunningModuleProcesses } = await this.load('scripts/lib/instance-controller.mjs', root)
        return await hasRunningModuleProcesses(this.options.dataRoot) ? 'unknown' : 'idle'
      }
      const credential = await this.host.credential()
      if (!credential || !current.mmAlive || credential.generation !== current.record?.generation) return 'unknown'
      const activity = await new ActivityClient(new HttpClient({ endpoint: new URL('/api', credential.admin_url).href,
        token: () => {
          const context = this.host.context()
          if (!context || !sameHostContext(credential, context)) throw new Error('Instance changed')
          return credential.token
        } })).read()
      const context = this.host.context()
      return context && sameHostContext(credential, context) ? activity : 'unknown'
    } catch { return 'unknown' }
  }
  async prepareUpdate(update: UpdateDownload, install: () => Promise<void>): Promise<void> {
    this.busy++
    const pending = this.operation.then(async () => {
      const { acquireCliLock, releaseCliLock } = await this.load('scripts/lib/cli-lock.mjs')
      const maintenance = await this.load('scripts/lib/version-maintenance.mjs')
      const { stopInstance } = await this.load('scripts/lib/instance-controller.mjs')
      const { createMaintenanceBackup } = await this.load('scripts/lib/maintenance-backup.mjs')
      const lock = await acquireCliLock(this.options.dataRoot, 'desktop-update')
      try {
        await this.current()
        if (await this.updateActivity() !== 'idle') throw Object.assign(new Error('Current activity cannot be confirmed idle'), { code: 'CRABOT_UPDATE_BUSY' })
        const record = await maintenance.beginVersionMaintenance(this.options.dataRoot, this.options.coreRoot, update.version, this.options.appVersion)
        this.host.status('stopping', this.t('ctrl.updateStopping'))
        await stopInstance(this.options.dataRoot)
        this.host.status('stopped', this.t('ctrl.updateStopped'))
        const backup = await createMaintenanceBackup(this.options.dataRoot)
        await maintenance.recordVersionMaintenanceBackup(this.options.dataRoot, record.id, backup)
        await maintenance.markVersionMaintenanceInstalling(this.options.dataRoot, record.id)
        await install()
      } finally { releaseCliLock(lock) }
    }).catch(error => { this.report(error); throw error })
    this.operation = pending.catch(() => {}).finally(() => { this.busy-- })
    return pending
  }
  async applyPreparedPair(prepared: PreparedDesktopPair, replaceEntries: (source: PreparedInstallation, target: PreparedInstallation) => Promise<void>): Promise<{ executable: string; dataDir: string }> {
    this.busy++
    const pending = this.operation.then(async () => {
      this.options.verifyBinding?.()
      const { verifyPreparedDesktopPair } = await this.load('scripts/lib/desktop-pair-preparation.mjs')
      const installation = await verifyPreparedDesktopPair(prepared)
      if (installation.coreRoot !== this.options.coreRoot || installation.dataDir !== this.options.dataRoot
        || installation.selection.version !== this.options.appVersion || JSON.stringify(installation.selection) !== JSON.stringify(prepared.source)) {
        throw Object.assign(new Error('The prepared update belongs to another source installation'), { code: 'CRABOT_DESKTOP_INSTALLATION' })
      }
      // Target code executes only after its complete immutable payload is verified.
      const root = prepared.coreRoot
      const { acquireCliLock, releaseCliLock } = await this.load('scripts/lib/cli-lock.mjs', root)
      const maintenance = await this.load('scripts/lib/version-maintenance.mjs', root)
      const { stopInstance } = await this.load('scripts/lib/instance-controller.mjs', root)
      const core = await this.load('scripts/lib/core-preparation.mjs', root)
      const { inspectLocalMigrationData } = await this.load('scripts/lib/maintenance-backup.mjs', root)
      const { previewMigrations } = await this.load('scripts/upgrade-lib/migrate.mjs', root)
      const { default: selection } = await this.load('scripts/lib/desktop-installation.cjs')
      const checkSource = () => {
        this.options.verifyBinding?.()
        const current = selection.readDesktopSelection(prepared.installRoot)
        if (current.record.installation_id !== prepared.installation_id || JSON.stringify(current.selection) !== JSON.stringify(prepared.source)) {
          throw Object.assign(new Error('The source pair changed'), { code: 'CRABOT_DESKTOP_INSTALLATION' })
        }
      }
      const verifyData = async () => {
        if (core.verifyDataCompatibility(root, this.options.dataRoot).length) return false
        const preview = await previewMigrations(root, this.options.dataRoot)
        return preview.modules.length === 0 && ['ready', 'not_applicable'].includes(preview.shared.status)
      }
      const lock = await acquireCliLock(this.options.dataRoot, 'desktop-paired-update')
      let record
      try {
        checkSource(); await this.current(root)
        record = maintenance.readVersionMaintenance(this.options.dataRoot)
        if (record && (record.schema_version !== 3 || record.data_protection !== 'scoped' || record.system_operation_id !== undefined
          || record.data_dir !== this.options.dataRoot || record.install_root !== this.options.coreRoot
          || record.source_version !== prepared.source.version || record.source_inventory_sha256 !== prepared.source.core_id
          || record.target_version !== prepared.selection.version || !['preparing', 'prepared', 'installing', 'verifying'].includes(record.phase)
          || (record.target_core ? record.target_core.root !== root || record.target_core.inventory_sha256 !== prepared.selection.core_id : record.phase !== 'preparing'))) {
          throw Object.assign(new Error('The pending update belongs to another source or target'), { code: 'CRABOT_MAINTENANCE_PENDING' })
        }
        if (!record || record.phase === 'preparing') await inspectLocalMigrationData(this.options.dataRoot, core.verifyDataCompatibility(root, this.options.dataRoot), root)
        if (await this.updateActivity(root) !== 'idle') throw Object.assign(new Error('Current activity cannot be confirmed idle'), { code: 'CRABOT_UPDATE_BUSY' })
        checkSource(); await this.current(root)
        if (!record) record = await maintenance.beginVersionMaintenance(this.options.dataRoot, this.options.coreRoot, prepared.selection.version, this.options.appVersion, { dataProtection: 'scoped' })
        if (record.phase === 'preparing') {
          record = await maintenance.bindVersionMaintenanceTarget(this.options.dataRoot, record.id, root)
          if (this.options.loginStartup) {
            await this.captureLoginStartup(prepared, record.id)
            checkSource(); await this.current(root); checkSource()
          }
        }
        this.host.status('stopping', this.t('ctrl.pairStopping'))
        await stopInstance(this.options.dataRoot)
        checkSource()
        this.host.status('stopped', this.t('ctrl.pairStopped'))
        if (record.phase === 'preparing') record = await maintenance.prepareScopedVersionMaintenance(this.options.dataRoot, record.id)
        if (record.phase === 'prepared') {
          await maintenance.markVersionMaintenanceInstalling(this.options.dataRoot, record.id)
          record = maintenance.readVersionMaintenance(this.options.dataRoot)
        }
        if (record.phase === 'installing') {
          await maintenance.migrateStoppedVersionMaintenance({ dataDir: this.options.dataRoot, root, id: record.id,
            migrate: () => core.applyStartupMigrations(root, this.options.dataRoot, { ...process.env,
              DATA_DIR: this.options.dataRoot, CRABOT_HOME: root, CRABOT_PRODUCT_REQUIRED: '1' }),
            verifyComplete: async () => { if (!await verifyData()) throw Object.assign(new Error('Target data completion is unconfirmed'), { code: 'CRABOT_MIGRATION_INTERRUPTED' }) } })
        } else {
          // A lost selection/entry reply can be retried, but an unknown or
          // interrupted conversion must never execute its scripts again.
          if (!await verifyData()) throw Object.assign(new Error('Target data completion is unconfirmed'), { code: 'CRABOT_MIGRATION_INTERRUPTED' })
        }
      } finally { releaseCliLock(lock) }
      this.host.status('stopped', this.t('ctrl.pairCommitting'))
      const { commitPreparedDesktopPair } = await this.load('scripts/lib/desktop-pair-commit.mjs')
      return commitPreparedDesktopPair(prepared, { maintenanceId: record.id, verifyData, replaceEntries })
    }).catch(error => { this.report(error); throw error })
    this.operation = pending.then(() => {}, () => {}).finally(() => { this.busy-- })
    return pending
  }
  private async loginStartupStore(prepared: PreparedDesktopPair, id: string, phase: 'preparing' | 'verifying') {
    const { cliLockToken } = await this.load('scripts/lib/cli-lock.mjs', prepared.coreRoot)
    const maintenance = await this.load('scripts/lib/version-maintenance.mjs', prepared.coreRoot)
    const guard = () => {
      this.options.verifyBinding?.()
      const record = maintenance.readVersionMaintenance(this.options.dataRoot)
      if (!cliLockToken(path.join(this.options.dataRoot, 'cli.lock')) || record?.schema_version !== 3 || record.id !== id
        || record.phase !== phase || record.data_protection !== 'scoped' || record.system_operation_id !== undefined
        || record.data_dir !== this.options.dataRoot || record.install_root !== path.join(prepared.installRoot, 'releases', prepared.source.core_id)
        || record.source_version !== prepared.source.version || record.source_inventory_sha256 !== prepared.source.core_id
        || record.target_version !== prepared.selection.version || record.target_core?.root !== prepared.coreRoot
        || record.target_core.inventory_sha256 !== prepared.selection.core_id) {
        throw Object.assign(new Error('Login startup maintenance binding changed'), { code: 'CRABOT_LOGIN_STARTUP_UPDATE' })
      }
    }
    guard()
    return new LoginStartupUpdateStore({ installRoot: prepared.installRoot, installation_id: prepared.installation_id,
      maintenance_id: id, source: prepared.source, target: prepared.selection }, guard)
  }
  private async captureLoginStartup(prepared: PreparedDesktopPair, id: string) {
    try {
      const store = await this.loginStartupStore(prepared, id, 'preparing')
      await store.capture(await this.options.loginStartup!.captureForUpdate())
    } catch {
      throw Object.assign(new Error('Login startup intent could not be confirmed before stop'), { code: 'CRABOT_LOGIN_STARTUP_UPDATE' })
    }
  }
  private async recoverLoginStartup(): Promise<StartupState | null | undefined> {
    if (!this.options.loginStartup) return
    try {
      const maintenance = await this.load('scripts/lib/version-maintenance.mjs')
      const record = maintenance.readVersionMaintenance(this.options.dataRoot)
      // Source recovery and old jobs without this sidecar retain their original path.
      if (record?.schema_version !== 3 || record.phase !== 'verifying' || record.install_root === this.options.coreRoot
        || record.target_core?.root !== this.options.coreRoot) return
      this.options.verifyBinding?.()
      const { default: installation } = await this.load('scripts/lib/desktop-installation.cjs')
      const own = installation.locateDesktopCore(this.options.coreRoot)
      if (!own || own.dataDir !== this.options.dataRoot) throw new Error('Login startup installation changed')
      const sidecar = path.join(own.root, 'app/updates', record.id, 'login-startup.json')
      const present = await lstat(sidecar).catch(error => { if (error.code === 'ENOENT') return null; throw error })
      if (!present) return
      const { readCommittedDesktopPair } = await this.load('scripts/lib/desktop-pair-commit.mjs')
      const prepared = await readCommittedDesktopPair(own.root, record.id)
      const store = await this.loginStartupStore(prepared, record.id, 'verifying')
      const intent = await store.read()
      if (!intent || intent.phase === 'consumed') return
      const sourceGui = path.join(prepared.installRoot, 'app/releases', prepared.source.gui_id)
      const sourceExecutable = path.join(sourceGui, this.options.platform === 'darwin' ? 'Crabot.app/Contents/MacOS/Crabot'
        : this.options.platform === 'win32' ? 'Crabot.exe' : 'crabot-desktop')
      const state = await this.options.loginStartup.restoreForUpdate(intent.intent, sourceExecutable)
      await store.consume(intent)
      return state
    } catch {
      // This capability cannot clear maintenance, bypass health or mask a data error.
      return null
    }
  }
  private async verifyLegacyCli(): Promise<void> {
    const before = await this.current(), state = this.host.snapshot()
    if (state.phase !== 'ready' || !before.mmAlive || before.record?.generation !== state.generation) {
      throw Object.assign(new Error('Legacy takeover service health is unconfirmed'), { code: 'CRABOT_MAINTENANCE_PENDING' })
    }
    const { default: installation } = await this.load('scripts/lib/desktop-installation.cjs')
    let own = installation.locateDesktopCore(this.options.coreRoot)
    if (!own && this.options.platform === 'darwin') {
      const { default: macBinding } = await this.load('scripts/lib/mac-app-binding.cjs')
      const bound = macBinding.applyMacAppEnvironment(this.options.coreRoot)
      if (bound) own = { dataDir: bound.data_dir, coreRoot: this.options.coreRoot, command: path.join(this.options.coreRoot, 'bin/crabot') }
    }
    if (!own || own.dataDir !== this.options.dataRoot) throw new Error('Legacy takeover installation changed')
    const env: NodeJS.ProcessEnv = { ...process.env, DATA_DIR: own.dataDir, CRABOT_HOME: own.coreRoot, CRABOT_DEV: 'false', CRABOT_PORT_OFFSET: '0', CRABOT_PRODUCT_REQUIRED: '1' }
    for (const name of ['NODE_OPTIONS', 'NODE_PATH', 'ELECTRON_RUN_AS_NODE']) delete env[name]
    const { stdout } = await promisify(execFile)(own.command, ['status', '--json'], { env, encoding: 'utf8', timeout: 15_000, maxBuffer: 1024 * 1024, windowsHide: true })
    const status = JSON.parse(stdout), after = await this.current(), afterState = this.host.snapshot()
    this.options.verifyBinding?.()
    if (status.running !== true || typeof status.data_dir !== 'string' || realpathSync(status.data_dir) !== own.dataDir
      || !after.mmAlive || after.record?.generation !== before.record.generation || afterState.phase !== 'ready' || afterState.generation !== state.generation) {
      throw Object.assign(new Error('Legacy takeover CLI does not confirm this healthy instance'), { code: 'CRABOT_MAINTENANCE_PENDING' })
    }
  }
  recoverVersion(): Promise<boolean> {
    this.busy++
    const pending = this.operation.then(async () => {
      const maintenance = await this.load('scripts/lib/version-maintenance.mjs')
      const record = maintenance.readVersionMaintenance(this.options.dataRoot)
      if (!record) return false
      const { verifyDataCompatibility } = await this.load('scripts/lib/core-preparation.mjs')
      const { assertLocalMigrationData } = await this.load('scripts/lib/maintenance-backup.mjs')
      let startupState: StartupState | null | undefined
      try {
        const recover = record.schema_version === 4 ? maintenance.recoverLegacyUserVersionMaintenance : maintenance.recoverVersionMaintenance
        await recover({ dataDir: this.options.dataRoot, root: this.options.coreRoot, appVersion: this.options.appVersion,
          ...(record.schema_version === 4 ? { verifyTakeover: async () => { this.options.verifyBinding?.() } } : {}),
          verifyCompatible: async () => {
            const pending = verifyDataCompatibility(this.options.coreRoot, this.options.dataRoot)
            if (pending.length && maintenance.readVersionMaintenance(this.options.dataRoot)?.phase === 'verifying') {
              throw Object.assign(new Error('An earlier migration attempt has an unconfirmed result'), { code: 'CRABOT_MIGRATION_INTERRUPTED' })
            }
            await assertLocalMigrationData(this.options.dataRoot, pending, this.options.coreRoot)
          },
          run: async () => {
            startupState = await this.recoverLoginStartup()
            await this.startCore()
            if (record.schema_version === 4) await this.verifyLegacyCli()
            return this.host.snapshot().phase === 'ready'
          } })
      } finally {
        // A macOS app-modal notice can block even before showMessageBox returns.
        // Present it only after actual service recovery and maintenance settlement.
        if (startupState !== undefined) {
          try { this.options.loginStartupRecovered?.(startupState) }
          catch { /* Presentation cannot replace the service recovery result. */ }
        }
      }
      return true
    })
    this.operation = pending.then(() => {}, () => {}).finally(() => { this.busy-- })
    return pending
  }
  private run(operation: () => Promise<void>): Promise<DesktopHostState> {
    this.busy++
    const pending = this.operation.then(operation).catch(error => { this.report(error) }).finally(() => { this.busy-- })
    this.operation = pending
    return pending.then(() => this.host.snapshot())
  }
  private async current(runtimeRoot = this.options.coreRoot, stopping = false) {
    const { inspectInstance, identity } = await this.load('scripts/lib/instance-runtime.mjs', runtimeRoot)
    const current = inspectInstance(this.options.dataRoot)
    if (current.state === 'legacy') throw Object.assign(new Error('An existing installation requires explicit takeover'), { code: 'CRABOT_DESKTOP_TAKEOVER_REQUIRED' })
    if (current.record && path.resolve(current.record.install_root) !== realpathSync(this.options.coreRoot)) {
      const { default: installation } = await this.load('scripts/lib/desktop-installation.cjs', runtimeRoot)
      const own = installation.locateDesktopCore(this.options.coreRoot)
      const relative = own ? path.relative(own.root, current.record.install_root).split(path.sep).join('/') : ''
      const { hasRunningModuleProcesses } = await this.load('scripts/lib/instance-controller.mjs', runtimeRoot)
      if (!own || !installation.isFixedDesktopInstallation(own.record)
        || own.dataDir !== this.options.dataRoot || !/^releases\/[a-f0-9]{64}$/.test(relative)
        || !stopping && (current.state !== 'stopped' || await hasRunningModuleProcesses(this.options.dataRoot))) {
        throw Object.assign(new Error('An existing installation requires explicit takeover'), { code: 'CRABOT_DESKTOP_TAKEOVER_REQUIRED' })
      }
    }
    return {
      ...current,
      mmAlive: typeof current.mmAlive === 'boolean'
        ? current.mmAlive
        : Boolean(current.record?.mm && identity.sameProcess(current.record.mm, identity.inspectProcess(current.record.mm.pid))),
    }
  }
  private async startCore(): Promise<void> {
    this.retries = 0
    await this.verifyInstallation()
    const current = await this.current()
    if (current.state === 'running' && current.mmAlive) { await this.host.reconnect(); return }
    this.host.status('starting', this.t('ctrl.starting'))
    if (!this.options.packaged && process.env.CRABOT_DEV === 'true') {
      const node = process.env.CRABOT_DEVELOPMENT_NODE
      if (!node) throw new Error(this.t('ctrl.devLaunchHint'))
      // Standalone Node owns the dev producer; Electron never acts as Core Node.
      await promisify(execFile)(node, [path.join(this.options.coreRoot, 'scripts/dev-background.mjs')], {
        env: process.env, timeout: 180_000, maxBuffer: 1024 * 1024, windowsHide: true })
      await this.host.reconnect(); return
    }
    const { startDesktopCore } = await this.load('scripts/desktop/start-core.mjs')
    const started = Date.now()
    await startDesktopCore({ root: this.options.coreRoot, dataDir: this.options.dataRoot,
      onStage: (phase: string) => console.info(JSON.stringify({ component: 'desktop-startup', phase, at: new Date().toISOString(), elapsed_ms: Date.now() - started })) })
    await this.host.reconnect()
  }
  start(): Promise<DesktopHostState> { return this.run(() => this.startCore()) }
  stop(): Promise<DesktopHostState> {
    return this.run(async () => {
      this.host.status('stopping', this.t('ctrl.stopping'))
      const { acquireCliLock, releaseCliLock } = await this.load('scripts/lib/cli-lock.mjs')
      const { stopInstance } = await this.load('scripts/lib/instance-controller.mjs')
      const lock = await acquireCliLock(this.options.dataRoot, 'desktop-stop')
      try { await this.current(this.options.coreRoot, true); await stopInstance(this.options.dataRoot) } finally { releaseCliLock(lock) }
      this.host.status('stopped', this.t('ctrl.stopped'))
    })
  }
  reconnect(): Promise<DesktopHostState> {
    return this.run(async () => {
      this.retries = 0
      await this.verifyInstallation()
      const current = await this.current()
      if (current.state === 'running' && current.mmAlive) await this.host.reconnect()
      else this.host.status('stopped', this.t('ctrl.stoppedNoAutoStart'))
    })
  }
  recoverStaleRuntime(confirm?: () => Promise<boolean>): Promise<DesktopHostState> {
    return this.run(async () => {
      const currentState = this.host.snapshot()
      if (currentState.phase !== 'error' || currentState.code !== 'CRABOT_PROCESS_IDENTITY') return
      if (confirm && !(await confirm())) return
      await this.verifyInstallation()
      const { acquireCliLock, releaseCliLock } = await this.load('scripts/lib/cli-lock.mjs')
      const { archiveUnverifiedInstanceRuntime } = await this.load('scripts/lib/instance-runtime.mjs')
      const lock = await acquireCliLock(this.options.dataRoot, 'desktop-recover-stale-runtime')
      try { archiveUnverifiedInstanceRuntime(this.options.dataRoot) }
      finally { releaseCliLock(lock) }
      await this.startCore()
    })
  }
  watch() {
    this.polling ??= setInterval(() => {
      if (this.busy || this.checking) return
      this.checking = true
      void this.reconnectIfChanged().finally(() => { this.checking = false })
    }, 5000)
  }
  private async reconnectIfChanged() {
    const operation = this.operation
    try {
      const current = await this.current(), state = this.host.snapshot()
      if (this.busy) return
      if (!current.mmAlive) {
        if (state.phase === 'ready' || state.phase === 'disconnected') this.host.status('stopped', this.t('ctrl.stoppedNow'))
      } else if (state.phase === 'stopped') {
        this.retries = 0
        this.host.status('disconnected', this.t('ctrl.reconnecting'))
        await this.connect(operation)
      } else if (state.phase === 'ready' && current.record.generation !== state.generation) {
        this.host.status('disconnected', this.t('ctrl.restartedReconnecting'))
        await this.connect(operation)
      } else if (state.phase === 'ready') {
        if (await this.host.check()) this.retries = 0
      } else if (state.phase === 'disconnected' && this.retries < 3) { this.retries++; await this.connect(operation) }
    } catch (error) {
      if (!this.busy && this.operation === operation && !['error', 'migration_required'].includes(this.host.snapshot().phase)) this.report(error)
    }
  }
  close() { clearInterval(this.polling); this.host.close() }
}
