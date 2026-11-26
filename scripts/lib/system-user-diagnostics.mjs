// Same-UID operational diagnostics only; no employee file is opened by root.
import fs from 'node:fs'
import path from 'node:path'
import management from './desktop-management.cjs'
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
  try { fs.ftruncateSync(fd, 0) } catch (error) { fs.closeSync(fd);throw error }
  const header = Buffer.from('=== system startup ' + new Date().toISOString() + ' ===\n')
  const marker = Buffer.from('[diagnostic truncated; latest output follows]\n'), maximum = 65536
  const budget = maximum - header.length - marker.length
  let available = true, closed = false, body = Buffer.alloc(0), truncated = false
  const persist = () => {
    const bytes = Buffer.concat([header, ...(truncated ? [marker] : []), body])
    for (let offset = 0; offset < bytes.length;) {
      const count = fs.writeSync(fd, bytes, offset, bytes.length - offset, offset)
      if (count <= 0) throw new Error('Startup diagnostic write did not advance')
      offset += count
    }
    fs.ftruncateSync(fd, bytes.length)
  }
  const sink = {
    get available() { return available && !closed },
    write(text) {
      if (!available || closed) return
      try {
        const value = String(text), bytes = Buffer.concat([body, Buffer.from(value.slice(-maximum))])
        let start = Math.max(0, bytes.length - budget)
        while (start < bytes.length && (bytes[start] & 0xc0) === 0x80) start++
        truncated ||= value.length > maximum || start > 0
        body = Buffer.from(bytes.subarray(start));persist()
      } catch { available = false }
    },
    close() {
      if (closed) return
      closed = true
      try { fs.fsyncSync(fd) } catch { available = false }
      try { fs.closeSync(fd) } catch { available = false }
    },
  }
  try { persist() } catch { available = false }
  return sink
}
