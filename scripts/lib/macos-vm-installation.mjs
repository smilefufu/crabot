import fs from 'node:fs'
import path from 'node:path'
import { homedir } from 'node:os'
import { createRequire } from 'node:module'
import { isDeepStrictEqual } from 'node:util'
import location from './cli-location.cjs'
import mac from './mac-app-binding.cjs'
import management from './desktop-management.cjs'
import release from './macos-vm-release.cjs'
import { cliLockToken } from './cli-lock.mjs'

const require = createRequire(import.meta.url)
function entries(name) { try { return fs.readdirSync(name) } catch (error) { if (error.code === 'ENOENT') return []; throw error } }
function present(name) { try { fs.lstatSync(name); return true } catch (error) { if (error.code === 'ENOENT') return false; throw error } }
export function freshMacVmData(dataDir) { return entries(dataDir).every(name => name === 'cli.lock' || name === '.DS_Store') }
export function freshMacVmCli(installRoot, dataDir) {
  return installRoot !== dataDir && freshMacVmData(dataDir) && entries(installRoot).every(name => name === '.DS_Store'
    || path.join(installRoot, name) === dataDir)
}
export function pendingMacVmInstallation(dataDir, registrationDir) {
  return !present(path.join(registrationDir, 'macos-vm-installation.json')) && (
    ['macos-vm-initialization.json', 'macos-vm-initialization.json.tmp', '.macos-user-vm-preparing', 'macos-user-vm'].some(name => present(path.join(dataDir, name)))
    || present(path.join(registrationDir, 'macos-vm-installation.pending')))
}
const invalid = () => { throw Object.assign(Error('所选原安装、本人数据位置或本次安装操作无法核实。'), { code: 'CRABOT_MAC_VM_INITIALIZATION' }) }
function stamp(name) {
  const s = fs.lstatSync(name, { bigint: true })
  if (!s.isFile() || s.nlink !== 1n || (s.mode & 0o022n) || fs.realpathSync(name) !== name) invalid()
  return [s.dev, s.ino, s.uid, s.mode, s.size, s.ctimeNs, s.mtimeNs]
}

/** Called under the original installer lock immediately after selecting its verified release and data. */
export async function prepareInstalledMacVm({ scope, coreRoot, dataDir, installRoot, lock, fresh, verifiedCliId, home = homedir() }) {
  if (process.platform !== 'darwin') return
  const app = scope === 'desktop', registrationDir = app ? path.dirname(mac.bindingFile(home)) : installRoot
  try {
    if (!fresh && !pendingMacVmInstallation(dataDir, registrationDir)) return
    const token = cliLockToken(lock)
    const selection = () => {
      if (!token || lock !== path.join(dataDir, 'cli.lock') || cliLockToken(lock) !== token || !process.getuid() || process.geteuid() !== process.getuid()
        || fs.realpathSync(installRoot) !== installRoot || fs.realpathSync(coreRoot) !== coreRoot || management.requireExistingDataRoot(dataDir) !== dataDir) invalid()
      if (app) {
        const bound = mac.readMacAppBinding({ home })
        if (home !== homedir() || mac.macAppForCore(coreRoot) !== installRoot || bound?.app_path !== installRoot || bound.data_dir !== dataDir) invalid()
      } else {
        const selected = location.assertSelectedCli(coreRoot)
        if (scope !== 'user' || selected?.scope !== 'user' || selected.root !== installRoot || selected.id !== verifiedCliId) invalid()
      }
    }
    selection()
    const { program } = await release.verifyMacUserVmProgram(coreRoot)
    const fixed = [path.join(coreRoot, 'core-release.json'), path.join(coreRoot, 'core-files.json'), program,
      path.join(path.dirname(program), 'macos-user-vm-build.json'), app ? mac.bindingFile(home) : path.join(dataDir, 'cli-managed.json')]
    const initial = fixed.map(stamp)
    let releaseId = verifiedCliId
    if (app) releaseId = (await release.verifyMacUserVmRelease({ coreRoot, dataDir, installRoot, scope })).inventory_sha256
    else {
      // selectCliPayload just verified every file and published this inventory under this same operation lock.
      const { readStandaloneCliBinding } = await import('./standalone-cli-install.mjs')
      if (!await readStandaloneCliBinding(dataDir, installRoot)) invalid()
    }
    const assertCurrent = () => {
      selection()
      if (!isDeepStrictEqual(fixed.map(stamp), initial)) invalid()
    }
    assertCurrent()
    const { initializeMacUserVm } = require(path.join(coreRoot, 'crabot-core/dist/macos-user-vm-enrollment.js'))
    return await initializeMacUserVm({ scope, coreRoot, dataDir, installRoot, registrationDir, releaseId, assertCurrent }, fresh)
  } catch (error) {
    const code = typeof error?.code === 'string' && /^[A-Z0-9_]{1,64}$/.test(error.code) ? error.code : 'CRABOT_MAC_VM_INITIALIZATION'
    const reason = code === 'ENOSPC' ? '磁盘空间不足，请先释放空间。' : ''
    const retry = app ? '请退出后重新打开原应用。' : '请先停止 Crabot，用同版本安装包在原安装目录重试，再重新启动 Crabot。'
    console.warn(`[Crabot] 个人沙盒准备未完成（${code}）。${reason}请保留原数据目录和沙盒磁盘。${retry}只有能核实原准备记录时才能继续。若仍失败，请到管理后台「执行保护」复制脱敏诊断，联系支持人员核查。`)
  }
}
