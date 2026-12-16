import fs from 'node:fs'
import path from 'node:path'
import { homedir } from 'node:os'
import { createRequire } from 'node:module'
import { isDeepStrictEqual } from 'node:util'
import { cliLockToken } from './cli-lock.mjs'
import location from './cli-location.cjs'
import mac from './mac-app-binding.cjs'
import management from './desktop-management.cjs'
import release from './macos-managed-release.cjs'

const require = createRequire(import.meta.url)
const fail = () => { throw Error('Unverified original macOS installation operation') }
function present(file) {
  try { fs.lstatSync(file); return true } catch (error) { if (error.code === 'ENOENT') return false; throw error }
}
function entries(dir) {
  try { return fs.readdirSync(dir) } catch (error) { if (error.code === 'ENOENT') return []; throw error }
}
export function freshMacAccountData(dataDir) {
  return entries(dataDir).every(name => name === 'cli.lock' || name === '.DS_Store')
}
export function freshMacAccountCli(installRoot, dataDir) {
  return installRoot !== dataDir && freshMacAccountData(dataDir)
    && entries(installRoot).every(name => name === '.DS_Store' || path.join(installRoot, name) === dataDir)
}
export function pendingMacAccount(dataDir, control) {
  return !present(path.join(control, 'macos-native-installation.json')) && present(path.join(dataDir, 'macos-native-initialization.json'))
}
function stamp(file) {
  const s = fs.lstatSync(file, { bigint: true })
  if (!s.isFile() || s.nlink !== 1n || s.mode & 0o022n || fs.realpathSync(file) !== file) fail()
  return [s.dev, s.ino, s.uid, s.mode, s.size, s.ctimeNs, s.mtimeNs]
}

/** Invoked by the selecting installer while it still owns the same local lifecycle lock. */
export async function prepareInstalledMacAccount({ scope, coreRoot, dataDir, installRoot, lock, fresh,
  verifiedCliId, home = homedir() }) {
  if (process.platform !== 'darwin') return
  const app = scope === 'desktop', control = app ? path.dirname(mac.bindingFile(home)) : installRoot
  try {
    const token = cliLockToken(lock), uid = process.getuid()
    const program = path.join(coreRoot, 'crabot-core/dist/macos-seatbelt-enrollment.js')
    const files = [path.join(coreRoot, 'core-release.json'), path.join(coreRoot, 'core-files.json'), program,
      app ? mac.bindingFile(home) : path.join(dataDir, 'cli-managed.json')]
    const selection = () => {
      if (!uid || process.getuid() !== uid || process.geteuid() !== uid || !token || cliLockToken(lock) !== token
        || lock !== path.join(dataDir, 'cli.lock') || management.requireExistingDataRoot(dataDir) !== dataDir
        || fs.realpathSync(coreRoot) !== coreRoot || fs.realpathSync(installRoot) !== installRoot) fail()
      if (app) {
        const bound = mac.readMacAppBinding({ home })
        if (home !== homedir() || bound?.data_dir !== dataDir || bound.app_path !== installRoot || mac.macAppForCore(coreRoot) !== installRoot
          || !management.readDesktopManagement(dataDir)) fail()
      } else {
        const cli = location.assertSelectedCli(coreRoot)
        if (scope !== 'user' || cli?.scope !== 'user' || cli.root !== installRoot || cli.id !== verifiedCliId) fail()
      }
    }
    selection()
    const before = files.map(stamp)
    // The standalone installer has just sealed and selected the exact payload under this lock.
    const releaseId = app ? (await release.verifySelectedMacRelease({ coreRoot, dataDir, installRoot, scope })).inventory_sha256 : verifiedCliId
    if (!app && !await (await import('./standalone-cli-install.mjs')).readStandaloneCliBinding(dataDir, installRoot)) fail()
    const assertCurrent = () => {
      selection()
      if (!isDeepStrictEqual(files.map(stamp), before)) fail()
    }
    assertCurrent()
    require(program).enrollMacSeatbeltAccount({ scope, dataDir, installRoot, registrationDir: control, releaseId, assertCurrent }, fresh)
  } catch (error) {
    const reason = error?.code === 'ENOSPC' ? '磁盘空间不足，请先释放空间。' : ''
    const retry = app ? '退出后重新打开原应用' : '停止 Crabot 后用原安装包重试'
    console.warn(`[Crabot] 无法核实原生执行额度（CONTROL_UNVERIFIED）。${reason}请保留原安装和数据目录。若已保存首次准备记录，可${retry}。若首次准备没有留下记录，反复重启无法补建。请到管理后台「执行保护」复制脱敏诊断，交给管理员核对。`)
  }
}
