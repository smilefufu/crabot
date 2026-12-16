// Build-time input from https://github.com/microsoft/mxc/releases/tag/v1.1.0.
// mxc-release-binaries.zip SHA-256: 31a44963e288e3af23bc2e7e350608ed28f7c76b922ee7a7f1758a486dda37b3, member x64/wxc-exec.exe.
import { createHash } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'

const directory = 'crabot-native/vendor/mxc/1.1.0/win32-x64'
export const windowsMxcImage = Object.freeze({
  relative: directory + '/wxc-exec.exe', size: 12700472, sha256: 'cb8f9253a2288bbb5e980d63216068ea3b640ebaf845ba3fccc0d3fe822f7a0d',
})
const files = [
  ['wxc-exec.exe', windowsMxcImage.size, windowsMxcImage.sha256],
  ['LICENSE', 1140, 'd9a1b1e30d633d5732ea18e3cba9538d293ebc53e1a9e4e96ab739e0c5c4f1cb'],
  ['THIRD-PARTY-NOTICES.txt', 492327, '595c973b4a4cf9e3ef235444e0abc2a8aecf4786ea6d0de592877a3289a5547f'],
]

// JS adapters can still exist when an older native addon lacks the operation.
export function verifyWindowsExecutionBindings(native, binding) {
  for (const method of ['pinDirectory', 'releaseDirectoryPin', 'isPrivateDirectory', 'isPrivateFile',
    'openWindowsSandboxSettings', 'inspectWindowsSandboxSettings', 'pinWindowsSandboxSettingHelper',
    'bindWindowsSandboxSettingHelper', 'windowsSandboxSettingLogon', 'closeWindowsSandboxSettings',
    'createPrivateDirectory', 'inspectDirectoryFileId', 'isOwnerOnlyFile',
    'openWindowsWorkJournal', 'inspectWindowsWorkJournal', 'closeWindowsWorkJournal',
    'startWindowsWorkObserver', 'readWindowsWorkObservation', 'retireWindowsWorkObservation',
    'isWindowsExecutionStandardUser', 'createWindowsExecutionScope', 'reserveWindowsExecutionWork',
    'prepareWindowsExecutionWork', 'observeWindowsExecutionWork', 'resumeWindowsExecutionWork',
    'terminateWindowsExecutionWork', 'closeWindowsExecutionWork', 'closeWindowsExecutionScope',
    'createPipeServer', 'acceptPipe', 'closePipeServer', 'inspectPeer', 'readPipe', 'writePipe',
    'prepareWindowsMxcHandoff', 'bindWindowsMxcHandoff', 'verifyWindowsMxcHandoff', 'windowsMxcLauncherExited',
    'readWindowsMxcPipe', 'writeWindowsMxcPipe', 'closeWindowsMxcPipe']) {
    if (typeof native[method] !== 'function') throw new Error('Release Windows native addon is missing ' + method)
    if (typeof binding[method] !== 'function') throw new Error('Release Windows execution binding is missing ' + method)
  }
}

// Check the product copies against the build host's receipt, never a receipt from the archive.
export async function verifyWindowsExecutionPrograms(root, output) {
  const release = 'crabot-native/build/Release'
  const receipt = JSON.parse(await fs.readFile(path.join(root, release, 'native-build.json'), 'utf8'))
  const staged = await fs.realpath(output)
  for (const name of ['bin/crabot.exe', release + '/crabot-user-sandbox-owner.exe', release + '/crabot-native.node']) {
    const file = path.join(staged, name), stat = await fs.lstat(file)
    if (!stat.isFile() || !stat.size || await fs.realpath(file) !== file
      || createHash('sha256').update(await fs.readFile(file)).digest('hex') !== receipt.files?.[path.basename(name)]) {
      throw new Error('Invalid Windows execution program: ' + name)
    }
  }
}

export async function verifyWindowsMxcPayload(root) {
  const target = path.join(await fs.realpath(root), directory)
  if (await fs.realpath(target) !== target || (await fs.readdir(target)).length !== files.length) {
    throw new Error('Unexpected Windows x64 MXC payload directory')
  }
  for (const [name, size, sha256] of files) {
    const file = path.join(target, name), stat = await fs.lstat(file)
    if (!stat.isFile() || stat.size !== size || createHash('sha256').update(await fs.readFile(file)).digest('hex') !== sha256) {
      throw new Error('Incomplete Windows x64 MXC release payload: ' + name)
    }
  }
}

export async function stageWindowsMxcPayload(root, output) {
  await verifyWindowsMxcPayload(root)
  const target = path.join(output, directory)
  await fs.mkdir(path.dirname(target), { recursive: true })
  await fs.mkdir(target)
  try {
    for (const [name] of files) await fs.copyFile(path.join(root, directory, name), path.join(target, name))
    await verifyWindowsMxcPayload(output)
  } catch (error) {
    await fs.rm(target, { recursive: true, force: true })
    throw error
  }
}
