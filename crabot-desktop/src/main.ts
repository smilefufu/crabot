import { showLegacyProgramCleanup } from './legacy-program-cleanup.js'
import { readRemovalHostRequest } from './removal-request.js'
import { startDesktopRemovalHost } from './removal-host.js'
import { revealWorkspaceFolder, selectWorkspaceDirectory } from './workspace-folder.js'
import { app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, protocol, session, shell, Tray } from 'electron'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import path from 'node:path'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { access, mkdir, readFile, writeFile, rename, rm } from 'node:fs/promises'
import { mkdirSync, readFileSync, existsSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import type { DesktopDiagnostics, DesktopHostState } from 'crabot-client'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { DesktopController } from './controller.js'
import { showStartupPage } from './startup-page.js'
import { attachLocalPages } from './local-pages.js'
import { attachDesktopNetwork } from './desktop-network.js'
import { registerDesktopIpc } from './desktop-ipc.js'
import { collectDiagnostics } from './diagnostics.js'
import { openBootstrapLog, logBootstrapException } from './bootstrap-log.js'
import { ArtifactWindows } from './artifact-window.js'
import { LoginStartup, type StartupState } from './login-startup.js'
import { externalUrl, isAppUrl, isTrustedFrame, allowsDesktopClipboardWrite } from './window-security.js'
import { UpdateDialog } from './update-dialog.js'
import { createUpdateDriver } from './update-driver.js'
import { createPairedUpdateHost } from './paired-update-host.js'
import { createDesktopReleaseTransport } from './release-transport.js'
import { desktopReleasePublicKeys } from './release-trust.js'
import { verifyUpdateDownload } from './update-package.js'

app.setName(app.isPackaged ? 'Crabot' : 'Crabot Dev')
if (process.platform === 'linux') app.setDesktopName('crabot.desktop')
protocol.registerSchemesAsPrivileged([{ scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true } }])
const directory = path.dirname(fileURLToPath(import.meta.url))
let coreRoot = app.isPackaged ? path.join(process.resourcesPath, 'core') : path.resolve(app.getAppPath(), '..')
const loadCore = (file: string) => import(pathToFileURL(path.join(coreRoot, file)).href)
let window: BrowserWindow | undefined, tray: Tray | undefined, controller: DesktopController | undefined
let dataRoot = path.join(homedir(), '.crabot/data'), initialError: unknown, quitting = false
let pendingQuit: Promise<boolean> | undefined
let backgroundStop: Promise<void> | undefined
let artifacts: ArtifactWindows | undefined
let updates: UpdateDialog | undefined
let updateRequested = process.argv.includes('--check-updates')
let installingCli = false
let cleaningLegacyPrograms = false
let verifyBinding: (() => void) | undefined
let cancelRemovalHost: (() => void) | undefined
let uninstallRequested = process.platform === 'win32' && process.argv.includes('--uninstall')
// A removal request raised while this instance was already open and before the
// entry was ready: it is kept until the entry exists.
let uninstallForwarded = false
let requestUninstall: (() => Promise<void>) | undefined
let pendingUninstall: Promise<void> | undefined
// The menus show whether a removal is under way, so they are rebuilt when one
// ends; the one rebuilt when its dialog closed still saw it under way.
let refreshMenus: (() => void) | undefined
let instanceHandlerRegistered = false
let preparingData = false
let startupPage: Awaited<ReturnType<typeof showStartupPage>> | undefined
let mainSession: Electron.Session | undefined

// OS entries the removal handoff needs from the running GUI.
type RemovalEntries = { unregisterLoginItem: () => Promise<unknown>; programsMenu: string; desktop: string }
const loadBootstrap = (name: string) => import(new URL('./bootstrap/scripts/lib/' + name, import.meta.url).href)
const startMenuShortcut = () => path.join(process.env.APPDATA || path.join(homedir(), 'AppData/Roaming'), 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Crabot.lnk')

// Everything that must happen while this GUI still runs. The standard removal
// program deletes the programs afterwards; until then any failure leaves the
// installation usable.
function uninstallInstallation(installRoot: string, entries: RemovalEntries): Promise<void> {
  return pendingUninstall ||= (async () => {
    let code = 1
    try {
      if (!app.isPackaged) throw Object.assign(new Error('只有已安装的应用可以卸载。'), { code: 'CRABOT_DESKTOP_INSTALLATION' })
      const { runRemovalFromGui } = await import('./removal-handoff.js')
      const gui = path.join(installRoot, 'program', 'gui', 'Crabot.exe')
      const result = await runRemovalFromGui({ installRoot, home: homedir(), env: process.env, guiPid: process.pid,
        programsMenu: entries.programsMenu, desktop: entries.desktop, load: loadBootstrap,
        identity: createRequire(import.meta.url)('./bootstrap/scripts/lib/process-identity.cjs'),
        shortcutOwned: file => { try { const link = shell.readShortcutLink(file); return !link.args && path.resolve(link.target).toLowerCase() === path.resolve(gui).toLowerCase() } catch { return false } },
        unregisterLoginItem: entries.unregisterLoginItem,
        notifyPathChange: async core => (await loadBootstrap('cli-path-notification.mjs')).notifyCliPathChange(core, process.env),
        uninstallerExists: existsSync,
        confirm: async facts => {
          const answer = await dialog.showMessageBox({ type: 'question', title: facts.continuing ? '继续卸载' : '卸载 CRABOT',
            message: facts.continuing ? '上次卸载尚未完成，现在继续？' : '卸载 CRABOT，并保留数据？',
            detail: facts.resuming
              ? `程序位置：${facts.root}\n数据位置：${facts.dataDir}\n将按上次确定的范围继续移除；共享服务及正在进行的任务将按正常退出停止。`
              : `程序位置：${facts.root}\n数据位置：${facts.dataDir}\n共享服务及正在进行的任务将按正常退出停止。\n勾选下方的删除后，聊天记录、配置、记忆和已安装的任务依赖将一并删除；数据目录中的工作成果保留。`,
            buttons: ['取消', facts.continuing ? '继续卸载' : '卸载'], defaultId: 0, cancelId: 0,
            // A resumed removal keeps the scope chosen before; the box is not offered again.
            ...(facts.resuming ? {} : { checkboxLabel: '同时删除应用数据（不可恢复）', checkboxChecked: false }) })
          return { confirmed: answer.response === 1, deleteData: answer.checkboxChecked }
        },
        // The application is the one that starts the removal program, from every
        // entry: whatever raised the request only hands it over and leaves, so
        // exactly one program ever deletes, however long the user takes to
        // confirm or whether an earlier request was cancelled.
        startUninstaller: async uninstaller => {
          const child = spawn(uninstaller, [], { detached: true, stdio: 'ignore' })
          await once(child, 'spawn'); child.unref()
        } })
      if (result.outcome === 'cancelled') code = 2
      else if (result.outcome === 'handed-off') { bootstrapStage('uninstall-handed-off', { detail: `retained=${result.retained.length}` }); code = 0 }
      else {
        const value = result.error as { code?: unknown; message?: string }
        bootstrapStage('uninstall-not-started', { code: typeof value.code === 'string' && /^[A-Z0-9_]{1,128}$/.test(value.code) ? value.code : 'CRABOT_DESKTOP_INSTALLATION',
          detail: `[${result.stage}] ${(value.message ?? '').slice(0, 480)}` })
        await dialog.showMessageBox({ type: 'error', title: '尚未卸载',
          message: result.stage === 'prepared' ? '卸载程序未能启动。请重新打开 CRABOT 选择继续卸载，或运行安装目录下的 uninstall.exe。'
            : result.stage === 'stopped' ? '未开始删除程序。服务已停止，可从菜单重新启动；登录启动项和 crabot 命令入口如已被移除，可在菜单中重新设置。'
            : '未做任何更改，CRABOT 仍可正常使用。',
          detail: `${(value.message ?? '请核对当前状态后重试。').slice(0, 512)}\n用户数据已保留。`, buttons: ['知道了'] })
      }
    } catch (error) {
      const value = error as { code?: unknown; message?: string }
      bootstrapStage('uninstall-not-started', { code: typeof value.code === 'string' && /^[A-Z0-9_]{1,128}$/.test(value.code) ? value.code : 'CRABOT_DESKTOP_INSTALLATION',
        detail: (value.message ?? '').slice(0, 512) })
      await dialog.showMessageBox({ type: 'error', title: '尚未卸载', message: '未做任何更改，CRABOT 仍可正常使用。',
        detail: `${(value.message ?? '请核对当前状态后重试。').slice(0, 512)}\n用户数据已保留。`, buttons: ['知道了'] })
    } finally {
      if (uninstallRequested) { quitting = true; app.exit(code) }
      else if (code === 0) { quitting = true; app.quit() }
      else void controller?.watch()
    }
  })().finally(() => { pendingUninstall = undefined; if (!quitting) refreshMenus?.() })
}

async function bootUninstall() {
  if (!app.isPackaged) throw new Error('Installed application required')
  const verifier = createRequire(import.meta.url)('./bootstrap/scripts/lib/desktop-installation.cjs')
  const pin = readFileSync(path.join(directory, 'desktop-release.json'), 'utf8')
  const own = verifier.locateDesktopRemovalGui(process.resourcesPath, pin)
  // An unreadable state is still a state: nothing starts until it is resolved.
  createRequire(import.meta.url)('./bootstrap/scripts/lib/desktop-removal-record.cjs').readDesktopRemoval(own.root)
  dataRoot = own.dataDir; configureProfile(dataRoot)
  if (!claimInstance()) return
  await app.whenReady()
  const { resolveWindowsDesktopDir } = await import('./installation-entries.js')
  const startup = new LoginStartup({ platform: process.platform, packaged: app.isPackaged, executable: process.execPath,
    configHome: path.resolve(process.env.XDG_CONFIG_HOME || path.join(homedir(), '.config')), app })
  requestUninstall = () => uninstallInstallation(own.root, { programsMenu: startMenuShortcut(),
    desktop: path.join(resolveWindowsDesktopDir(homedir(), process.env, app), 'Crabot.lnk'),
    unregisterLoginItem: async () => {
      const state = await startup.get()
      if (state.enabled || state.approvalRequired) await startup.set(false)
    } })
  await requestUninstall()
  quitting = true; app.quit()
}

async function quit(): Promise<boolean> {
  if (preparingData) return false
  if (pendingUninstall) return false
  if (backgroundStop) {
    void dialog.showMessageBox({ type: 'info', title: 'CRABOT', message: '有实例正在退出，请稍后再启动。', buttons: ['知道了'] })
    return false
  }
  if (pendingQuit) return pendingQuit
  pendingQuit = (async () => {
    const state = controller?.host.snapshot()
    if (state && state.phase !== 'stopped' && state.phase !== 'migration_required') {
      const answer = await dialog.showMessageBox({ type: 'question', title: '退出 CRABOT', message: '退出将停止共享的 CRABOT 服务。',
        detail: '正在进行的任务和其他客户端连接会受影响。关闭窗口可以继续后台运行。', buttons: ['取消', '停止服务并退出'], defaultId: 0, cancelId: 0 })
      if (answer.response !== 1) return false
    }
    // Hide the app immediately; the verified stop keeps running in this
    // process (single-instance ownership is retained until it exits).
    window?.hide()
    tray?.destroy(); tray = undefined
    app.dock?.hide()
    const needsStop = state !== undefined && state.phase !== 'stopped' && state.phase !== 'migration_required'
    backgroundStop = (async () => {
      try {
        const stopped = needsStop ? await controller!.stop() : { phase: 'stopped' as const }
        if (stopped.phase !== 'stopped') {
          const value = stopped as { message?: string; code?: string }
          console.error(JSON.stringify({ component: 'desktop-quit', phase: 'stop-incomplete', code: value.code ?? 'DESKTOP_UNAVAILABLE' }))
          bootstrapStage('quit-stop-incomplete', { code: value.code, detail: value.message?.slice(0, 512) })
        }
      } catch (error) {
        // A failed stop must not strand a headless process; leftovers are the
        // next start's preflight problem (spec D5.2).
        console.error(JSON.stringify({ component: 'desktop-quit', phase: 'stop-failed', code: 'DESKTOP_STOP_FAILED' }))
        bootstrapStage('quit-stop-failed', { code: 'DESKTOP_STOP_FAILED', detail: error instanceof Error ? error.message.slice(0, 512) : String(error).slice(0, 512) })
      } finally {
        quitting = true; app.quit()
      }
    })().finally(() => { backgroundStop = undefined })
    return true
  })().finally(() => { pendingQuit = undefined })
  return pendingQuit
}
function show() { window?.show(); window?.focus() }
const bootstrapHistory: { phase: string; at: string; code?: string; app_version?: string; detail?: string }[] = []
let bootstrapLog: ReturnType<typeof openBootstrapLog>
process.on('uncaughtExceptionMonitor', error => logBootstrapException(event => bootstrapLog?.(event), error))
function bootstrapErrorCode(error: unknown): string | undefined {
  const code = (error as { code?: unknown })?.code
  return typeof code === 'string' && /^[A-Z0-9_]{1,128}$/.test(code) ? code : undefined
}
function bootstrapStage(phase: string, fields: { code?: string; app_version?: string; detail?: string } = {}) {
  const event = { phase, at: new Date().toISOString(), ...fields }
  const line = JSON.stringify({ component: 'desktop-bootstrap', ...event })
  if (phase === 'failed') console.error(line); else console.info(line)
  if (bootstrapHistory.length < 32) bootstrapHistory.push(event)
  bootstrapLog?.(event)
}

function configureProfile(root: string) {
  const profile = path.join(root, 'desktop-profile'), temporary = path.join(profile, 'tmp')
  mkdirSync(temporary, { recursive: true, mode: 0o700 })
  try {
    const files = createRequire(import.meta.url)(app.isPackaged ? './bootstrap/scripts/lib/process-identity.cjs' : path.join(coreRoot, 'scripts/lib/process-identity.cjs'))
    bootstrapLog = openBootstrapLog(profile, files)
    for (const event of bootstrapHistory) bootstrapLog?.(event)
  } catch { /* Console metadata remains available if the private log is unavailable. */ }
  app.setPath('userData', profile)
  app.setPath('sessionData', profile)
  app.setPath('temp', temporary)
}
function claimInstance() {
  if (!app.requestSingleInstanceLock()) {
    // A removal request raised while the application is open reaches the running
    // instance, which answers in its own time and starts the removal program:
    // 3 tells the program that raised the request that it can leave.
    bootstrapStage('instance-lock-denied'); quitting = true
    if (uninstallRequested) app.exit(3); else app.quit()
    return false
  }
  bootstrapStage('instance-lock-acquired')
  if (instanceHandlerRegistered) return true
  instanceHandlerRegistered = true
  app.on('second-instance', (_event, args) => {
    if (process.platform === 'win32' && args.includes('--uninstall')) {
      // Raised while this instance is open: the program that raised it leaves
      // the removal to this instance. A request that arrives before the entry
      // is ready is kept until the entry exists.
      if (requestUninstall) void requestUninstall(); else uninstallForwarded = true
      return
    }
    if (backgroundStop) {
      void dialog.showMessageBox({ type: 'info', title: 'CRABOT', message: '有实例正在退出，请稍后再启动。', buttons: ['知道了'] })
      return
    }
    if (quitting) return
    show()
    if (args.includes('--check-updates')) { updateRequested = true; if (updates) void updates.open() }
  })
  return true
}

function createMainWindow(privateSession: Electron.Session) {
  const result = new BrowserWindow({ width: 1180, height: 800, minWidth: 800, minHeight: 560, show: false, title: 'CRABOT',
    backgroundColor: '#202127', autoHideMenuBar: process.platform !== 'darwin',
    webPreferences: { session: privateSession, preload: path.join(directory, 'preload.cjs'), nodeIntegration: false,
      contextIsolation: true, sandbox: true, webSecurity: true, webviewTag: false, allowRunningInsecureContent: false } })
  result.on('close', event => { if (!quitting) { event.preventDefault(); result.hide() } })
  return result
}

async function boot() {
  const removal = readRemovalHostRequest(process.argv)
  if (removal) {
    const host = startDesktopRemovalHost(removal)
    cancelRemovalHost = host.cancel
    await host.finished
    cancelRemovalHost = undefined; quitting = true; app.quit(); return
  }
  if (uninstallRequested) { await bootUninstall(); return }
  const installationProbe = process.argv.filter(value => value.startsWith('--installation-sandbox-probe='))
  if (installationProbe.length) {
    if (installationProbe.length !== 1) { app.exit(1); return }
    const { runInstallationSandboxProbe } = await import('./installation-sandbox-probe.js')
    await runInstallationSandboxProbe(installationProbe[0].slice('--installation-sandbox-probe='.length))
    return
  }
  bootstrapStage('binding-installation')
  // Resolve the protected GUI identity before external code or privileged UI.
  // A failed pair binding must not fall back to Resources/core.
  bootstrapStage('loading-installation-verifier')
  const verifier = app.isPackaged ? createRequire(import.meta.url)('./bootstrap/scripts/lib/desktop-installation.cjs') : null
  bootstrapStage('installation-verifier-loaded')
  let pin: string | undefined
  if (verifier) {
    try { pin = readFileSync(path.join(directory, 'desktop-release.json'), 'utf8') }
    catch (error: any) { if (error.code !== 'ENOENT') throw error }
  }
  bootstrapStage('installation-pin-read')
  let windowsInstallation, dataLocationError: unknown
  let preparationAbort: AbortController | undefined
  const guiRoot = path.resolve(process.resourcesPath, '..')
  const windowsRoot = verifier?.guiInstallationRoot(guiRoot)
  const fixedWindows = app.isPackaged && process.platform === 'win32' && pin !== undefined && guiRoot === path.join(windowsRoot, 'program/gui')
  // Any unfinished removal, in either format, resumes here instead of starting.
  if (app.isPackaged && process.platform === 'win32' && pin !== undefined && existsSync(path.join(windowsRoot, '.desktop-removal.json'))) {
    await bootUninstall(); return
  }
  const windowsFirstUse = fixedWindows || app.isPackaged && process.platform === 'win32' && pin !== undefined
    && (existsSync(path.join(windowsRoot, '.desktop-removal.json')) || !existsSync(path.join(windowsRoot, 'current-release.json')) || readFileSync(path.join(windowsRoot, 'current-release.json'), 'utf8') !== pin)
  if (windowsFirstUse) {
    if (fixedWindows) {
      try {
        const management = createRequire(import.meta.url)('./bootstrap/scripts/lib/desktop-management.cjs')
        management.requireExistingDataRoot(windowsRoot, { label: '安装目录' })
        const own = existsSync(path.join(windowsRoot, 'desktop-installation.json')) ? verifier.readDesktopInstallation(windowsRoot) : null
        const profileData = own && management.readDesktopManagement(own.dataDir)
          ? management.requireExistingDataRoot(own.dataDir, { label: '数据目录' })
          : management.ensurePrivateDataRoot(path.join(windowsRoot, 'data'), { label: '数据目录' })
        configureProfile(profileData)
      } catch (error) {
        dataLocationError = error
        configureProfile(path.join(app.getPath('appData'), 'Crabot/bootstrap'))
      }
    } else configureProfile(path.join(app.getPath('appData'), 'Crabot/bootstrap'))
    if (!claimInstance()) return
    await app.whenReady()
    if (fixedWindows) {
      app.setAppUserModelId('com.crabot.desktop')
      mainSession = session.fromPartition('persist:crabot-desktop')
      window = createMainWindow(mainSession)
      startupPage = await showStartupPage(window, app.getVersion(), () => preparationAbort?.abort())
      if (!process.argv.includes('--background')) show()
    }
    if (dataLocationError) {
      bootstrapStage('data-preparation-failed', {
        code: bootstrapErrorCode(dataLocationError),
        detail: dataLocationError instanceof Error ? dataLocationError.message : String(dataLocationError),
      })
      show()
      if (await startupPage!.retry(dataLocationError, path.join(app.getPath('userData'), 'bootstrap.log'))) app.relaunch()
      quitting = true; app.quit(); return
    }
    const { prepareWindowsFirstLaunch } = await import('./windows-first-launch.js')
    const { registerInstallationEntries, resolveWindowsDesktopDir } = await import('./installation-entries.js')
    while (true) {
      preparingData = true
      preparationAbort = new AbortController()
      try {
        windowsInstallation = await prepareWindowsFirstLaunch({
          resources: process.resourcesPath, pinText: pin!, home: homedir(), dialog, signal: preparationAbort.signal,
          progress: (message, cancellable) => { void startupPage?.update(message, '', false, cancellable).catch(() => {}) },
          load: (name, verifiedCore) => import(verifiedCore ? pathToFileURL(path.join(verifiedCore, 'scripts/lib', name)).href : new URL('./bootstrap/scripts/lib/' + name, import.meta.url).href),
          registerEntries: prepared => registerInstallationEntries(prepared, { home: homedir(), platform: process.platform, env: process.env, shell,
            desktopDir: resolveWindowsDesktopDir(homedir(), process.env, app) }),
          repairExisting: async programs => {
            const { repairWindowsRetainedData } = await import('./windows-offline-update.js')
            return repairWindowsRetainedData({ programs, app, dialog, shell, home: homedir(), progress: message => { void startupPage?.update(message).catch(() => {}) } })
          },
          upgradeExisting: async (prepared, source) => {
            const { applyWindowsOfflineUpdate } = await import('./windows-offline-update.js')
            return applyWindowsOfflineUpdate({ prepared, source, app, dialog, shell, home: homedir() })
          } })
        break
      } catch (error) {
        if (!startupPage) throw error
        preparingData = false
        bootstrapStage('data-preparation-failed', {
          code: bootstrapErrorCode(error),
          detail: error instanceof Error ? error.message : String(error),
        })
        show()
        if (!await startupPage.retry(error, path.join(app.getPath('userData'), 'bootstrap.log'))) { quitting = true; app.quit(); return }
      } finally { preparingData = false; preparationAbort = undefined }
    }
    if (!windowsInstallation) { quitting = true; app.quit(); return }
    app.releaseSingleInstanceLock()
  }
  const discovered = verifier?.locateDesktopGui(process.resourcesPath)
  bootstrapStage('installation-discovered')
  const installation = pin !== undefined || discovered ? verifier.locatePinnedDesktopGui(process.resourcesPath, pin) : undefined
  bootstrapStage('installation-validated')
  if (installation) {
    // Electron needs its UI profile and instance lock before the first await.
    // Only protected GUI code touches this profile; installation owns full program verification.
    verifier.applyDesktopEnvironment(installation)
    bootstrapStage('environment-bound')
    const management = createRequire(import.meta.url)('./bootstrap/scripts/lib/desktop-management.cjs')
    dataRoot = management.requireExistingDataRoot(installation.dataDir, { label: '数据目录' })
    configureProfile(dataRoot)
    bootstrapStage('profile-configured')
    if (!claimInstance()) return
    verifyBinding = () => { verifier.locatePinnedDesktopGui(process.resourcesPath, pin) }
    coreRoot = installation.coreRoot
  }
  bootstrapStage('installation-bound')
  const ubuntuBinding = app.isPackaged && process.platform === 'linux' && !installation
    ? createRequire(import.meta.url)('./bootstrap/scripts/lib/ubuntu-app-binding.cjs') : null
  const ubuntuDeb = !!ubuntuBinding?.ubuntuAppForCore(coreRoot)
  if (ubuntuDeb) {
    configureProfile(path.join(path.dirname(ubuntuBinding.bindingFile()), 'bootstrap'))
    if (!claimInstance()) return
    await app.whenReady()
    const { prepareUbuntuAppData } = await import('./ubuntu-first-launch.js')
    let profileRoot: string | undefined
    while (true) {
      preparingData = true
      preparationAbort = new AbortController()
      try {
        const selected = await prepareUbuntuAppData({ coreRoot, home: homedir(), version: app.getVersion(), dialog,
          signal: preparationAbort.signal,
          load: name => ['desktop-data-import.mjs', 'unix-legacy-cli.mjs'].includes(name) ? loadCore('scripts/lib/' + name) : import(new URL('./bootstrap/scripts/lib/' + name, import.meta.url).href),
          onDataSelected: async directory => {
            if (window && profileRoot === directory) return
            startupPage?.close(); startupPage = undefined
            window?.destroy(); window = undefined
            configureProfile(directory)
            // A partition name is cached even when app paths change after a failed choice.
            mainSession = session.fromPath(path.join(directory, 'desktop-profile/Partitions/crabot-desktop'))
            profileRoot = directory
            window = createMainWindow(mainSession)
            startupPage = await showStartupPage(window, app.getVersion(), () => preparationAbort?.abort())
            if (!process.argv.includes('--background')) show()
          },
          progress: (message, cancellable) => { void startupPage?.update(message, '', false, cancellable).catch(() => {}) },
        })
        if (!selected) { quitting = true; app.quit(); return }
        dataRoot = selected
        ubuntuBinding.applyUbuntuAppEnvironment(coreRoot)
        verifyBinding = () => { ubuntuBinding.applyUbuntuAppEnvironment(coreRoot) }
        break
      } catch (error) {
        preparingData = false
        bootstrapStage('data-preparation-failed', {
          code: bootstrapErrorCode(error),
          detail: error instanceof Error ? error.message : String(error),
        })
        const relaunch = !startupPage
        if (!startupPage) {
          mainSession = session.fromPartition('persist:crabot-desktop')
          window = createMainWindow(mainSession)
          startupPage = await showStartupPage(window, app.getVersion())
        }
        show()
        const retry = await startupPage.retry(error, path.join(app.getPath('userData'), 'bootstrap.log'))
        if (!retry || relaunch) { if (retry) app.relaunch(); quitting = true; app.quit(); return }
      } finally { preparingData = false; preparationAbort = undefined }
    }
  }
  const macApp = app.isPackaged && process.platform === 'darwin' && !installation
  if (macApp) {
    // All self-contained Mac launches share this small profile while claiming
    // the GUI lock, even before the first data location has been selected.
    configureProfile(path.join(app.getPath('appData'), 'Crabot/bootstrap'))
    if (!claimInstance()) return
    await app.whenReady()
    const { prepareMacAppData } = await import('./mac-first-launch.js')
    while (true) {
      preparingData = true
      preparationAbort = new AbortController()
      try {
        const selected = await prepareMacAppData({ appPath: path.resolve(path.dirname(process.execPath), '../..'), coreRoot,
          home: homedir(), dialog, version: app.getVersion(),
          load: name => import(new URL('./bootstrap/scripts/lib/' + name, import.meta.url).href),
          onDataSelected: async dataDir => {
            if (!window) {
              configureProfile(dataDir)
              mainSession = session.fromPartition('persist:crabot-desktop')
              window = createMainWindow(mainSession)
            }
            startupPage ??= await showStartupPage(window, app.getVersion(), () => preparationAbort?.abort())
            if (!process.argv.includes('--background')) show()
          },
          discoverLegacy: async root => {
            const { discoverUserSourceDeployment } = await loadCore('scripts/lib/source-installation.mjs')
            if (root === path.join(homedir(), '.crabot') && discoverUserSourceDeployment()) return null
            const { discoverLegacyDesktopTakeover } = await loadCore('scripts/lib/legacy-desktop-discovery.mjs')
            const legacy = await discoverLegacyDesktopTakeover({ root, source: {} })
            if (!legacy && existsSync(path.join(root, 'data')) && !existsSync(path.join(root, 'desktop-installation.json'))) {
              throw Object.assign(new Error('此处有数据，但尚未核实对应的受支持旧发行程序。'), { code: 'CRABOT_LEGACY_UNSUPPORTED' })
            }
            return legacy
          },
          adoptLegacy: async (root, dataDir) => {
            const { runMacLegacyHandoff } = await import('./mac-legacy-handoff.js')
            await runMacLegacyHandoff(coreRoot, root, dataDir, app.getVersion(), {
              signal: preparationAbort!.signal,
              progress: (message, cancellable) => { void startupPage!.update(message, '', false, cancellable).catch(() => {}) },
            })
          } })
        if (!selected) { quitting = true; app.quit(); return }
        dataRoot = selected
        const binding = (await loadCore('scripts/lib/mac-app-binding.cjs')).default
        binding.applyMacAppEnvironment(coreRoot)
        verifyBinding = () => { binding.applyMacAppEnvironment(coreRoot) }
        configureProfile(dataRoot)
        break
      } catch (error) {
        preparingData = false
        bootstrapStage('data-preparation-failed', {
          code: bootstrapErrorCode(error),
          detail: error instanceof Error ? error.message : String(error),
        })
        show()
        const retry = startupPage ? await startupPage.retry(error, path.join(app.getPath('userData'), 'bootstrap.log'))
          : (await dialog.showMessageBox({ type: 'error', title: '选择数据位置', message: error instanceof Error ? error.message : String(error), buttons: ['重试', '退出 Crabot'], cancelId: 1 })).response === 0
        if (!retry) { quitting = true; app.quit(); return }
      } finally { preparingData = false; preparationAbort = undefined }
    }
  }
  try {
    const { resolveCliDataDir } = await loadCore('scripts/lib/instance.mjs')
    const resolved = path.resolve(resolveCliDataDir({ homeDir: path.join(homedir(), '.crabot') }))
    if (installation && resolved !== dataRoot) throw Object.assign(new Error('Installed data binding changed'), { code: 'CRABOT_DESKTOP_INSTALLATION' })
    dataRoot = resolved
    const management = (await loadCore('scripts/lib/desktop-management.cjs')).default
    dataRoot = installation || existsSync(dataRoot) ? management.requireExistingDataRoot(dataRoot, { label: '数据目录' }) : management.ensurePrivateDataRoot(dataRoot, { label: '数据目录' })
    if (!installation) configureProfile(dataRoot)
  } catch (error) { initialError = error }
  bootstrapStage('data-location-checked')
  if (!installation && !macApp && !ubuntuDeb && !claimInstance()) return
  await app.whenReady()
  if (process.platform === 'win32') app.setAppUserModelId('com.crabot.desktop')
  bootstrapStage('app-ready', { app_version: app.getVersion() })
  const startup = new LoginStartup({ platform: process.platform, packaged: app.isPackaged, executable: process.execPath,
    configHome: path.resolve(process.env.XDG_CONFIG_HOME || path.join(homedir(), '.config')), app })
  bootstrapStage('reading-login-startup')
  let startupState: StartupState = await startup.get().catch(() => ({ supported: app.isPackaged, enabled: false, approvalRequired: false }))
  bootstrapStage('login-startup-read')
  const background = process.argv.includes('--background') || startup.launchedAtLogin()
  await access(path.join(coreRoot, 'crabot-admin/dist/web/desktop.html'))
  controller = new DesktopController({ coreRoot, dataRoot, appVersion: app.getVersion(), platform: process.platform as 'darwin' | 'win32' | 'linux', packaged: app.isPackaged, verifyBinding, loginStartup: startup,
    loginStartupRecovered: state => {
      if (state) { startupState = state; updateMenus() }
      else void dialog.showMessageBox({ type: 'warning', message: '登录启动设置尚未恢复。',
        detail: '服务仍按正常流程恢复。请在系统登录项中核对 CRABOT，也可从应用菜单重新设置。更新记录和业务数据已保留。', buttons: ['知道了'] }).catch(() => {})
    } })
  let driver = null, configurationError = false
  const beginUpdateExit = () => { quitting = true; return () => { quitting = false } }
  const { resolveWindowsDesktopDir } = await import('./installation-entries.js')
  try { driver = await createUpdateDriver({ resources: process.resourcesPath, cacheRoot: path.join(dataRoot, 'runtime-cache'), packaged: app.isPackaged,
    beginExit: beginUpdateExit, paired: () => createPairedUpdateHost({ coreRoot, dataRoot, appVersion: app.getVersion(), verifyBinding,
      pinnedPublicKeys: desktopReleasePublicKeys, controller: controller!, transport: createDesktopReleaseTransport, app, beginExit: beginUpdateExit,
      entries: { home: homedir(), platform: process.platform, env: process.env, shell,
        desktopDir: process.platform === 'win32' ? resolveWindowsDesktopDir(homedir(), process.env, app) : undefined } }) }) }
  catch { configurationError = true }
  updates = new UpdateDialog({ version: app.getVersion(), driver, configurationError, show: options => dialog.showMessageBox(options),
    activity: () => controller!.updateActivity(), prepareInstall: async (update, install) => {
      if ('kind' in update) await install()
      else {
        await verifyUpdateDownload(update)
        await controller!.prepareUpdate(update, install)
      }
    } })
  artifacts = new ArtifactWindows(controller.host, () => { if (!quitting) updateMenus() })
  const privateSession = mainSession ?? session.fromPartition('persist:crabot-desktop')
  privateSession.setPermissionRequestHandler((contents, permission, callback, details) =>
    callback(allowsDesktopClipboardWrite(contents, window?.webContents, permission, details)))
  privateSession.setPermissionCheckHandler((contents, permission, origin, details) =>
    isAppUrl(origin) && allowsDesktopClipboardWrite(contents, window?.webContents, permission, details))
  attachLocalPages(privateSession, path.join(coreRoot, 'crabot-admin/dist/web'))
  attachDesktopNetwork(privateSession, controller.host, () => window?.webContents)
  window ??= createMainWindow(privateSession)
  startupPage?.close(); startupPage = undefined
  const reports = new Map<string, DesktopDiagnostics>()
  const diagnostics = async () => {
    const report = await collectDiagnostics(coreRoot, controller!.host.snapshot(), controller!.host.recent())
    reports.set(report.report_id, report)
    while (reports.size > 4) reports.delete(reports.keys().next().value!)
    return report
  }
  registerDesktopIpc({ ipc: ipcMain, contents: () => window?.webContents, controller, quit, diagnostics,
    openUpdateDialog: () => updates!.open(),
    openExternal: url => shell.openExternal(url), revealData: async () => !(await shell.openPath(dataRoot)),
    revealWorkspace: id => revealWorkspaceFolder(controller!.host, id, value => shell.openPath(value)),
    selectWorkspace: () => selectWorkspaceDirectory(controller!.host, async () => {
      const owner = window
      if (!owner || owner.isDestroyed()) return null
      const selected = await dialog.showOpenDialog(owner, { title: '选择工作目录迁移位置', buttonLabel: '选择这个文件夹', properties: ['openDirectory'] })
      if (selected.canceled || selected.filePaths.length !== 1) return null
      return selected.filePaths[0]
    }),
    exportDiagnostics: async id => {
      const report = reports.get(id)
      if (!report) return false
      const chosen = await dialog.showSaveDialog({ title: '导出基础诊断', defaultPath: 'crabot-diagnostics.json', filters: [{ name: 'JSON', extensions: ['json'] }] })
      if (chosen.canceled || !chosen.filePath) return false
      const temporary = chosen.filePath + '.tmp-' + randomUUID()
      let created = false
      try {
        await writeFile(temporary, JSON.stringify(report, null, 2) + '\n', { flag: 'wx', mode: 0o600 }); created = true
        await rename(temporary, chosen.filePath); return true
      } catch { return false }
      finally { if (created) await rm(temporary, { force: true }).catch(() => {}) }
    },
  })
  let sandboxObservation: { generation: string; disabled: boolean } | undefined
  let sandboxReading: DesktopHostState | undefined
  function refreshSandboxStatus(state: DesktopHostState) {
    if (state.phase === 'stopped') sandboxObservation = undefined
    if (!app.isPackaged || state.phase !== 'ready' || state === sandboxReading
      || sandboxObservation?.generation === state.generation) return
    sandboxReading = state
    void loadCore('scripts/lib/user-sandbox-readback.mjs').then(({ readLocalUserSandboxStatus }) =>
      readLocalUserSandboxStatus(dataRoot, state.generation, coreRoot)).then(status => {
      if (!status || quitting || controller?.host.snapshot() !== state) return
      sandboxObservation = { generation: state.generation, disabled: status.user_sandbox.running_policy === 'disabled' }
      updateMenus()
    }).catch(() => {}).finally(() => { if (sandboxReading === state) sandboxReading = undefined })
  }
  controller.host.subscribe(state => {
    refreshSandboxStatus(state)
    console.info(JSON.stringify({ component: 'desktop', phase: state.phase, at: new Date().toISOString(), ...('code' in state && state.code ? { code: state.code } : {}) }))
    if (!window?.isDestroyed() && window?.webContents.mainFrame && isTrustedFrame(window.webContents.mainFrame, window.webContents)) window.webContents.send('desktop:state', state)
    tray?.setToolTip(`CRABOT · ${state.phase === 'ready' ? '运行中' : state.phase === 'stopped' ? '已停止' : '正在检查'}`)
    if (tray) updateMenus()
  })
  const openLink = (url: string) => { if (artifacts!.open(url)) return; const allowed = externalUrl(url); if (allowed) void shell.openExternal(allowed) }
  window.webContents.setWindowOpenHandler(({ url }) => { openLink(url); return { action: 'deny' } })
  window.webContents.on('will-navigate', (event, url) => { if (!isAppUrl(url) || url.startsWith('app://crabot/api/media/')) { event.preventDefault(); openLink(url) } })
  privateSession.on('will-download', (event, item, contents) => {
    event.preventDefault()
    if (contents === window?.webContents && item.getInitiatorOrigin() === 'app://crabot') artifacts!.open(item.getURL(), true)
  })
  window.webContents.on('will-attach-webview', event => event.preventDefault())
  window.once('ready-to-show', () => { if (!background) show() })
  const trayImage = nativeImage.createFromBuffer(await readFile(path.join(directory, 'assets/tray.png')))
  if (trayImage.isEmpty()) throw new Error('Desktop tray asset is invalid')
  tray = new Tray(trayImage.resize({ width: 20, height: 20 }))
  tray.setToolTip('CRABOT')
  async function changeStartup(enabled: boolean) {
    try {
      startupState = await startup.set(enabled)
      if (startupState.approvalRequired) {
        const answer = await dialog.showMessageBox({ type: 'info', message: '登录启动还需要系统允许。', detail: '请在系统设置的“通用 → 登录项”中允许 CRABOT。', buttons: ['知道了', '打开系统设置'] })
        if (answer.response === 1) await shell.openExternal('x-apple.systempreferences:com.apple.LoginItems-Settings.extension')
      }
    } catch (error) { await dialog.showMessageBox({ type: 'error', message: '登录启动设置未完成。', detail: error instanceof Error ? error.message : '请检查系统登录项后重试。' }) }
    finally { updateMenus() }
  }
  async function installCli() {
    if (installingCli || quitting) return
    installingCli = true
    updateMenus()
    try {
      const answer = await dialog.showMessageBox({ type: 'question', title: '安装管理命令', message: '为当前用户安装 crabot 命令？',
        detail: '将添加用户级命令入口并配置 PATH。之后可在新终端中用 crabot status 等命令管理本机共享实例。',
        buttons: ['取消', '安装命令'], defaultId: 0, cancelId: 0 })
      if (answer.response !== 1) return
      const { installDesktopCli } = await loadCore('scripts/lib/desktop-cli-install.mjs')
      const result = await installDesktopCli({ coreRoot, dataDir: dataRoot })
      await dialog.showMessageBox({ type: 'info', title: '管理命令', message: 'crabot 命令入口已安装。',
        detail: result.notification_sent ? '请打开一个新终端使用。' : '系统环境通知尚未完成。新终端若仍未识别命令，请注销并重新登录后使用。', buttons: ['知道了'] })
    } catch (error) {
      const value = error as { code?: string; message?: string }
      await dialog.showMessageBox({ type: 'error', title: '管理命令尚未安装完成',
        message: value.code === 'CRABOT_CLI_INSTALL_REQUIRED' && value.message ? value.message : '命令注册未完成，请检查安装和用户目录的访问权限后重试。',
        detail: '可以再次从此菜单继续安装。服务和业务数据保留。', buttons: ['知道了'] })
    } finally { installingCli = false; if (!quitting) updateMenus() }
  }
  async function cleanupLegacyPrograms() {
    if (!installation || cleaningLegacyPrograms) return
    cleaningLegacyPrograms = true; updateMenus()
    try { await showLegacyProgramCleanup(installation.root, dialog) }
    finally { cleaningLegacyPrograms = false; updateMenus() }
  }
  function updateMenus() {
    const state = controller?.host.snapshot()
    const sandboxItems = sandboxObservation?.disabled ? [{
      label: state?.phase === 'ready' && state.generation === sandboxObservation.generation
        ? '⚠ 沙盒已关闭' : '⚠ 上次核验时沙盒已关闭',
      enabled: state?.phase === 'ready',
      click: () => { show(); void window?.loadURL('app://crabot/settings#execution-protection').catch(() => {}) },
    }] : []
    const legacyCleanupItems = () => installation ? [{ label: cleaningLegacyPrograms ? '正在检查旧程序…' : '清理旧程序…',
      enabled: !cleaningLegacyPrograms && !pendingUninstall && !quitting, click: () => { void cleanupLegacyPrograms() } }] : []
    const cliItems = () => ubuntuDeb ? [] : [{ label: installingCli ? '正在安装 crabot 命令…' : '安装 crabot 命令…',
      enabled: app.isPackaged && !installingCli && controller?.host.snapshot().phase !== 'migration_required', click: () => { void installCli() } }]
    // macOS has no removal at all: the user drops the App from Applications.
    const uninstallItems = () => ubuntuDeb || process.platform === 'darwin' ? [] : [{ label: pendingUninstall ? '正在卸载 CRABOT…' : '卸载 CRABOT…',
      enabled: !!requestUninstall && !pendingUninstall && !cleaningLegacyPrograms && !quitting, click: () => { void requestUninstall?.() } }]
    const startupItem = () => ({ label: '登录后在后台启动' + (startupState.approvalRequired ? '（待系统允许）' : ''), type: 'checkbox' as const,
      checked: startupState.enabled || startupState.approvalRequired, enabled: startupState.supported && controller?.host.snapshot().phase !== 'migration_required',
      click: (item: Electron.MenuItem) => { void changeStartup(item.checked) } })
    tray?.setContextMenu(Menu.buildFromTemplate([{ label: '打开 CRABOT', click: show }, ...sandboxItems, { type: 'separator' },
      { label: '启动服务', click: () => { void controller!.start() } }, { label: '停止服务', click: () => { void controller!.stop() } },
      { type: 'separator' }, startupItem(), ...cliItems(), ...legacyCleanupItems(), ...uninstallItems(), { label: '检查更新…', click: () => { void updates!.open() } }, { label: '退出 CRABOT', click: () => { void quit() } }]))
    Menu.setApplicationMenu(Menu.buildFromTemplate([
      { label: 'CRABOT', submenu: [{ label: '打开 CRABOT', click: show }, ...sandboxItems, startupItem(),
        ...cliItems(), ...legacyCleanupItems(), ...uninstallItems(),
        { label: '检查更新…', click: () => { void updates!.open() } }, { type: 'separator' }, { label: '退出 CRABOT', accelerator: 'CommandOrControl+Q', click: () => { void quit() } }] },
      { label: '文件', submenu: [{ label: '保存当前附件…', accelerator: 'CommandOrControl+S', enabled: artifacts?.hasFocused(), click: () => { artifacts?.saveFocused() } }] },
      { role: 'editMenu' }, { role: 'viewMenu' }, { role: 'windowMenu' },
    ]))
  }
  updateMenus()
  refreshMenus = updateMenus
  window.on('focus', () => {
    updateMenus()
    refreshSandboxStatus(controller!.host.snapshot())
  })
  tray.on('click', show)
  bootstrapStage('loading-local-interface')
  await window.loadURL('app://crabot/')
  bootstrapStage('local-interface-loaded')
  if (installation) {
    requestUninstall = () => uninstallInstallation(installation.root, { programsMenu: startMenuShortcut(),
      desktop: process.platform === 'win32' ? path.join(resolveWindowsDesktopDir(homedir(), process.env, app), 'Crabot.lnk') : '',
      unregisterLoginItem: async () => {
        const state = await startup.get()
        if (state.enabled || state.approvalRequired) await startup.set(false)
      } })
    updateMenus()
  }
  if ((uninstallRequested || uninstallForwarded) && requestUninstall) { uninstallForwarded = false; await requestUninstall(); controller.watch(); return }
  // Program verification belongs to installation; the visible UI now starts/reconnects the service.
  if (initialError) controller.fail(initialError)
  else {
    bootstrapStage('recovering-service')
    void controller.recoverVersion().then(recovered => { if (!recovered) void controller!.start() }).catch(error => controller!.fail(error))
    controller.watch()
  }
  updates.start()
  if (updateRequested) void updates.open()
}
app.on('activate', show)
app.on('before-quit', event => {
  if (quitting) return
  event.preventDefault()
  if (pendingUninstall) return
  if (backgroundStop) return
  if (cancelRemovalHost) cancelRemovalHost()
  else void quit()
})
app.on('window-all-closed', () => { /* Tray owns the application lifetime. */ })
app.on('will-quit', () => { updates?.close(); artifacts?.close(); controller?.close(); tray?.destroy() })
void boot().catch(async error => {
  if (error?.code === 'CRABOT_DESKTOP_REMOVAL_PENDING' && app.isPackaged) {
    try { await bootUninstall(); return } catch (failure) { error = failure }
  }
  const code = typeof error?.code === 'string' && /^[A-Z0-9_]{1,128}$/.test(error.code) ? error.code : 'DESKTOP_BOOT_FAILED'
  bootstrapStage('failed', { code, detail: error instanceof Error ? error.message : String(error) })
  await app.whenReady()
  let message = 'CRABOT 启动失败。'
  console.error(error)
  if (['CRABOT_MAC_APP_BINDING', 'CRABOT_MAC_ADMISSION', 'CRABOT_DATA_MISSING', 'CRABOT_DATA_NOT_PRIVATE', 'CRABOT_DESKTOP_TAKEOVER_REQUIRED'].includes(error?.code)) message = error.message
  if (['CRABOT_DESKTOP_REMOVAL', 'CRABOT_DESKTOP_REMOVAL_PENDING'].includes(error?.code)) message = 'CRABOT 卸载尚未完成。请继续卸载，或使用同版/更高版离线安装器修复。用户数据已保留。'
  else if (['CRABOT_DESKTOP_INSTALLATION', 'CRABOT_CORE_INTEGRITY'].includes(error?.code)) message = 'CRABOT 安装位置、内置文件或版本对未通过校验，请使用同版或更高版安装包修复。已有数据保留。'
  if (error instanceof Error && message !== error.message) message += `\n${error.message}`
  message += `\n日志：${path.join(app.getPath('userData'), 'bootstrap.log')}`
  await dialog.showMessageBox({ type: 'error', message })
  quitting = true; app.quit()
})
