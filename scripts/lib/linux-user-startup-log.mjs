import fs from 'node:fs'
import path from 'node:path'
import management from './desktop-management.cjs'
import { createBoundedStartupLog } from './bounded-startup-log.mjs'

/** One same-UID diagnostic. It does not read Root registration or change original data permissions. */
export function openLinuxUserStartupLog(entry) {
  if (process.platform !== 'linux' || !entry || !Number.isSafeInteger(entry.uid) || entry.uid <= 0
    || process.getuid?.() !== entry.uid || process.geteuid?.() !== entry.uid) {
    throw Object.assign(new Error('个人启动诊断的本机用户身份无法核验。'), { code: 'CRABOT_USER_DIAGNOSTIC_UNAVAILABLE' })
  }
  const dataDir = management.requireExistingDataRoot(entry.data_dir)
  const directory = management.ensurePrivateDataRoot(path.join(dataDir, 'user-sandbox'))
  const fd = fs.openSync(path.join(directory, 'startup.log'), fs.constants.O_WRONLY | fs.constants.O_CREAT
    | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK, 0o600)
  try {
    const stat = fs.fstatSync(fd)
    if (!stat.isFile() || stat.uid !== entry.uid || stat.nlink !== 1 || (stat.mode & 0o777) !== 0o600) {
      throw Object.assign(new Error('个人启动诊断文件不满足本人私有要求。'), { code: 'CRABOT_USER_DIAGNOSTIC_UNAVAILABLE' })
    }
  } catch (error) { fs.closeSync(fd); throw error }
  return createBoundedStartupLog(fd, 'personal startup')
}
