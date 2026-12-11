// Same-UID operational diagnostics only; no employee file is opened by root.
import fs from 'node:fs'
import path from 'node:path'
import management from './desktop-management.cjs'
import { createBoundedStartupLog } from './bounded-startup-log.mjs'
import { systemError } from './system-registry.mjs'
function openSystemUserLog(entry, name, append) {
  if (!entry || entry.uid <= 0 || process.getuid?.() !== entry.uid) throw systemError('本人操作日志的OS身份不一致，未读取目录。')
  const dataDir = management.requirePrivateDataRoot(entry.data_dir)
  const logs = management.ensurePrivateDataRoot(path.join(dataDir, 'system-control'))
  const fd = fs.openSync(path.join(logs, name), fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK
    | (append ? fs.constants.O_APPEND : 0), 0o600)
  try {
    const stat = fs.fstatSync(fd)
    if (!stat.isFile() || stat.uid !== entry.uid || stat.nlink !== 1 || (stat.mode & 0o777) !== 0o600) throw systemError('本人操作日志无法安全打开，未派发操作。')
    return fd
  } catch (error) { fs.closeSync(fd); throw error }
}

export function openSystemUserMaintenanceLog(entry) { return openSystemUserLog(entry, 'system-maintenance.log', true) }

/** One bounded current-attempt diagnostic, never an execution/exit or authorization receipt. */
export function openSystemUserStartupLog(entry) {
  const fd = openSystemUserLog(entry, 'system-startup.log', false)
  return createBoundedStartupLog(fd, 'system startup')
}
