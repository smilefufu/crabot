const path = require('node:path')
const fs = require('node:fs')
// Both standalone Node and Electron use this Node-API-only helper. It has no V8/libuv ABI dependency.
const native = require(require('./native-build.cjs').resolveNative(path.resolve(__dirname, '../..')))

function sameProcess(expected, actual) {
  return Boolean(expected && actual && expected.pid === actual.pid
    && expected.started === actual.started && expected.owner === actual.owner
    && path.normalize(expected.executable) === path.normalize(actual.executable))
}

// One known target only. A successful submission is never an exit/whole-tree receipt.
function terminateKnownProcess(expected) {
  const pid = value => Number.isInteger(value) && value > 0 && value <= 2147483647
  const text = value => typeof value === 'string' && value.length > 0 && !value.includes('\0')
  if (!expected || typeof expected !== 'object' || Array.isArray(expected) || Object.keys(expected).length !== 5
    || !['pid', 'parent', 'owner', 'started', 'executable'].every(key => Object.hasOwn(expected, key))
    || !pid(expected.pid) || expected.parent !== 0 && !pid(expected.parent)
    || !text(expected.owner) || !text(expected.started) || !text(expected.executable)) {
    throw Object.assign(new Error('进程身份无法核验，未发送终止请求。'), { code: 'CRABOT_PROCESS_SIGNAL' })
  }
  return native.terminateProcessGeneration(expected.pid, expected.started, expected.owner)
}

function isAccessDeniedIdentityError(error) {
  if (!error || error.code !== 'CRABOT_PROCESS_IDENTITY') return false
  if (error.accessDenied === true) return true
  const message = String(error.message || '')
  return /\bWindows error 5\b|\bmacOS errno (?:1|13)\b|\bLinux errno (?:1|13)\b|Cannot inspect process executable\b|ACCESS_DENIED|EACCES|EPERM/i.test(message)
}

function isStartedBeforeBoot(started, bootIdentity, platform = process.platform) {
  if (typeof started !== 'string' || typeof bootIdentity !== 'string') return false
  if (platform === 'linux') {
    const match = /^([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})\n?:([0-9]+)$/i.exec(started)
    const boot = bootIdentity.trim()
    return Boolean(match && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(boot)
      && match[1].toLowerCase() !== boot.toLowerCase())
  }
  if (platform === 'win32') {
    if (!/^\d+$/.test(started) || !/^\d+$/.test(bootIdentity)) return false
    return BigInt(started) < BigInt(bootIdentity)
  }
  if (platform === 'darwin') {
    const actual = /^(\d+):(\d+)$/.exec(started), boot = /^(\d+):(\d+)$/.exec(bootIdentity)
    if (!actual || !boot) return false
    const actualSec = BigInt(actual[1]), bootSec = BigInt(boot[1])
    if (actualSec !== bootSec) return actualSec < bootSec
    return BigInt(actual[2]) < BigInt(boot[2])
  }
  return false
}

// Classify a failed inspectProcess(expected.pid) using boot identity and lightweight
// kernel birth metadata without weakening inspectProcess's strict five-tuple contract.
function classifyUnreadableRecordedProcess(expected, error, api = module.exports) {
  if (!error || error.code !== 'CRABOT_PROCESS_IDENTITY') return { status: 'unknown', error }
  if (process.platform === 'linux' && typeof api.getSystemBootIdentity === 'function') {
    try {
      if (isStartedBeforeBoot(expected?.started, api.getSystemBootIdentity(), 'linux')) return { status: 'gone' }
    } catch { /* Fall through to lightweight birth probe. */ }
  }
  if (typeof api.inspectProcessBirth === 'function') {
    try {
      const birth = api.inspectProcessBirth(expected.pid)
      if (!birth || birth.started !== expected.started) return { status: 'gone' }
      if (expected.owner && birth.owner && birth.owner !== expected.owner) return { status: 'gone' }
      return { status: 'same_generation', elevated: isAccessDeniedIdentityError(error), error }
    } catch { /* Fall through to system boot identity fallback. */ }
  }
  if (typeof api.getSystemBootIdentity === 'function') {
    try {
      if (isStartedBeforeBoot(expected?.started, api.getSystemBootIdentity())) return { status: 'gone' }
    } catch { /* Keep failure unknown when OS boot proof is also unavailable. */ }
  }
  return { status: 'unknown', error }
}

// Native Win32 private ACL APIs need extended paths; retain the exact text/body arguments.
const filesystemPath = method => process.platform === 'win32'
  ? (file, ...args) => method(path.toNamespacedPath(file), ...args) : method

module.exports = { ...native, sameProcess, terminateKnownProcess,
  isAccessDeniedIdentityError, isStartedBeforeBoot, classifyUnreadableRecordedProcess,
  renameDirectoryNoReplace: native.renameDirectoryNoReplace,
  renameFileNoReplace: native.renameFileNoReplace,
  inspectFileMetadata: native.inspectFileMetadata,
  inspectDirectoryWriteAccess: native.inspectDirectoryWriteAccess,
  inspectWorkspaceOwnerAccess: native.inspectWorkspaceOwnerAccess,
  compareWorkspaceOwnerInheritance: native.compareWorkspaceOwnerInheritance,
  createPrivateStagingDirectory: native.createPrivateStagingDirectory,
  enterDirectoryFd: native.enterDirectoryFd,
  copyDirectoryTimesFd: native.copyDirectoryTimesFd,
  inspectDirectoryFileId: native.inspectDirectoryFileId,
  inspectCurrentPrimaryGroup: native.inspectCurrentPrimaryGroup,
  createWorkspaceCopyJob: native.createWorkspaceCopyJob,
  inspectWorkspaceCopyJob: native.inspectWorkspaceCopyJob,
  resumeWorkspaceCopyJob: native.resumeWorkspaceCopyJob,
  closeWorkspaceCopyJob: native.closeWorkspaceCopyJob,
  createProcessJob: native.createProcessJob,
  assignProcessToJob: native.assignProcessToJob,
  terminateProcessJob: native.terminateProcessJob,
  inspectProcessJob: native.inspectProcessJob,
  closeProcessJob: native.closeProcessJob,
  pinDirectory: native.pinDirectory,
  releaseDirectoryPin: native.releaseDirectoryPin,
  copyPinnedDirectoryMetadata: native.copyPinnedDirectoryMetadata,
  syncPinnedWorkspaceTree: native.syncPinnedWorkspaceTree,
  copyPinnedWorkspaceMetadata: native.copyPinnedWorkspaceMetadata,
  inspectProcess: native.inspectProcess,
  inspectProcessBirth: native.inspectProcessBirth,
  getSystemBootIdentity: native.getSystemBootIdentity,
  inspectInstallFilesystem: native.inspectInstallFilesystem,
  inspectProgramReferences: native.inspectProgramReferences,
  listProcessIds: native.listProcessIds,
  listChildProcessIds: native.listChildProcessIds,
  ...(native.captureProcessTreeGeneration ? { captureProcessTreeGeneration: native.captureProcessTreeGeneration } : {}),
  isProcessExited: native.isProcessExited,
  tryFileLock: native.tryFileLock,
  releaseFileLock: native.releaseFileLock,
  isFileLockHeld: native.isFileLockHeld,
  inspectProcessArguments: native.inspectProcessArguments,
  listListeningTcpPorts: native.listListeningTcpPorts,
  isOwnedDirectory: native.isOwnedDirectory ? filesystemPath(native.isOwnedDirectory) : (directory => {
    const stat = fs.lstatSync(directory)
    return stat.isDirectory() && !stat.isSymbolicLink() && String(stat.uid) === native.inspectProcess(process.pid).owner
  }),
  ...(native.inspectPeer ? { inspectPeer: native.inspectPeer } : {}),
  ...(native.inspectPeerCredentials ? { inspectPeerCredentials: native.inspectPeerCredentials } : {}),
  ...(native.createPipeServer ? {
    createPipeServer: native.createPipeServer, acceptPipe: native.acceptPipe,
    closePipeServer: native.closePipeServer, connectPipe: native.connectPipe,
    inspectServerPeer: native.inspectServerPeer,
    readPipe: native.readPipe, readPipeStream: native.readPipeStream, writePipe: native.writePipe, writePipeStream: native.writePipeStream, closePipe: native.closePipe,
  } : {}),
  ...(native.writePrivateFile ? { writePrivateFile: filesystemPath(native.writePrivateFile), isPrivateFile: filesystemPath(native.isPrivateFile),
    isOwnedFile: filesystemPath(native.isOwnedFile), createPrivateDirectory: filesystemPath(native.createPrivateDirectory), isPrivateDirectory: filesystemPath(native.isPrivateDirectory) } : {}),
  ...(native.isExistingDataDirectory ? { isExistingDataDirectory: filesystemPath(native.isExistingDataDirectory) } : {}),
  ...(native.inspectDirectoryAccess ? { inspectDirectoryAccess: filesystemPath(native.inspectDirectoryAccess) } : {}),
  ...(native.isOwnerOnlyFile && native.isOwnerOnlyDirectory ? { isOwnerOnlyFile: filesystemPath(native.isOwnerOnlyFile),
    isOwnerOnlyDirectory: filesystemPath(native.isOwnerOnlyDirectory) } : {}),
  ...(native.replaceDesktopUninstallEntry ? { replaceDesktopUninstallEntry: native.replaceDesktopUninstallEntry } : {}),
  ...(native.removeDesktopUninstallEntry ? { removeDesktopUninstallEntry: native.removeDesktopUninstallEntry } : {}),
  ...(native.inspectDesktopLoginStartup ? { inspectDesktopLoginStartup: native.inspectDesktopLoginStartup } : {}),
  ...(native.retargetDesktopLoginStartup ? { retargetDesktopLoginStartup: native.retargetDesktopLoginStartup } : {}),
  ...(native.removeDesktopLoginStartup ? { removeDesktopLoginStartup: native.removeDesktopLoginStartup } : {}),
  ...(native.readUserPath ? { readUserPath: native.readUserPath, appendUserPathDirectory: native.appendUserPathDirectory,
    removeUserPathDirectory: native.removeUserPathDirectory, notifyUserPathChanged: native.notifyUserPathChanged } : {}),
}
