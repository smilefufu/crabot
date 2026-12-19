// Caller has verified the original same-UID regular private FD. Does not grant execution authority.
import fs from 'node:fs'

export function createBoundedStartupLog(fd, label) {
  try { fs.ftruncateSync(fd, 0) } catch (error) { fs.closeSync(fd);throw error }
  const header = Buffer.from('=== ' + label + ' ' + new Date().toISOString() + ' ===\n')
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
