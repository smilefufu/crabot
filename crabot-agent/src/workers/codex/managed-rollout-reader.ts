import type { FileHandle } from 'node:fs/promises'
import { TextDecoder } from 'node:util'
import type { NormalizedTraceEvent, TraceCursor } from '../types.js'

const maxSourceBytes = 2 * 1024 * 1024 * 1024
const maxLineBytes = 32 * 1024 * 1024
const maxDetailBytes = 128 * 1024
const maxResultBytes = 16 * 1024 * 1024 - 1024
const maxEvents = 32768
const reasons = {
  busy: '原生记录观察正忙，请稍后重试。',
  timeout: '原生记录读取超过时间预算，原读取正在收尾。',
  source: '原生记录超过本次观察的扫描预算，原文件仍保留。',
  line: '原生记录单行超过观察预算，原文件仍保留。',
  result: '原生记录观察结果超过返回预算，原文件仍保留。',
  incomplete: '原生记录短于已消费位置，保留原游标与已有活动。',
  cleanup: '原生记录读取收尾尚未核实，当前观察暂不可用。',
  closed: '原生记录观察已关闭。',
} as const

export class ManagedRolloutReadUnavailable extends Error {
  constructor(reason: keyof typeof reasons) {
    super(reasons[reason])
  }
}
const unavailable = (reason: keyof typeof reasons): never => { throw new ManagedRolloutReadUnavailable(reason) }
const unverified = () => new Error('无法核对原受管 Codex 的会话记录。')

// One charged Agent, one active large parser. Queue entries contain no file or payload buffer.
let active = false
let cleanupUnknown = false
const waiting: Array<{ accept(): void; reject(error: Error): void; timer: NodeJS.Timeout }> = []
function release(): void {
  if (cleanupUnknown) {
    for (const entry of waiting.splice(0)) {
      clearTimeout(entry.timer)
      entry.reject(new ManagedRolloutReadUnavailable('cleanup'))
    }
    return
  }
  const next = waiting.shift()
  if (next) {
    clearTimeout(next.timer)
    next.accept()
  } else active = false
}
async function acquire(): Promise<void> {
  if (cleanupUnknown) return unavailable('cleanup')
  if (!active) {
    active = true
    return
  }
  if (waiting.length >= 8) return unavailable('busy')
  await new Promise<void>((accept, reject) => {
    const entry = {
      accept, reject,
      timer: setTimeout(() => {
        const index = waiting.indexOf(entry)
        if (index !== -1) waiting.splice(index, 1)
        reject(new ManagedRolloutReadUnavailable('busy'))
      }, 5000),
    }
    waiting.push(entry)
  })
}

function projectDetail(event: NormalizedTraceEvent): NormalizedTraceEvent {
  if (event.detail === undefined || event.kind === 'message' && event.role === 'assistant') return event
  try {
    let text = 0, nodes = 0
    const json = JSON.stringify(event.detail, (key, value: unknown) => {
      text += key.length + (typeof value === 'string' ? value.length : 0)
      if (text > maxDetailBytes || ++nodes > maxEvents) throw new Error('detail budget')
      return value
    })
    if (json === undefined || Buffer.byteLength(json) <= maxDetailBytes) return event
  } catch { /* The optional detail can exceed either serialization or structural work. */ }
  const { detail: _detail, ...compact } = event
  let summary = event.summary.slice(0, 160)
  if (/[\uD800-\uDBFF]$/.test(summary)) summary = summary.slice(0, -1)
  return { ...compact, summary: summary + '（详情超出观察预算，原生记录保留）' }
}

async function verifyHeader(file: FileHandle, size: number, expected: string, check: () => void): Promise<void> {
  const bytes = Buffer.alloc(Math.min(size, 256 * 1024))
  let filled = 0
  while (filled < bytes.length) {
    check()
    const { bytesRead } = await file.read(bytes, filled, bytes.length - filled, filled)
    check()
    if (!bytesRead) throw unverified()
    filled += bytesRead
    const end = bytes.subarray(0, filled).indexOf(0x0a)
    if (end === -1) continue
    let value
    try { value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, end))) }
    catch { throw unverified() }
    if (value?.type !== 'session_meta' || (value.payload?.session_id ?? value.payload?.id) !== expected) throw unverified()
    return
  }
  throw unverified()
}

/** Reads a complete snapshot with the existing nonempty source-line cursor; never creates or executes a session. */
export async function readManagedRolloutTrace(
  open: () => Promise<FileHandle>, expectedSession: string, cursor: TraceCursor | undefined,
  normalize: (line: string) => NormalizedTraceEvent[], isCurrent: () => boolean,
): Promise<{ events: NormalizedTraceEvent[]; nextCursor: TraceCursor }> {
  await acquire()
  const deadline = performance.now() + 8000
  const check = () => {
    if (!isCurrent()) return unavailable('closed')
    if (performance.now() >= deadline) return unavailable('timeout')
  }
  const operation = (async () => {
    let file: FileHandle | undefined
    try {
      check()
      file = await open()
      check()
      const original = await file.stat({ bigint: true })
      check()
      if (!original.isFile() || original.size < 0n || original.size > BigInt(maxSourceBytes)) return unavailable('source')
      const size = Number(original.size), start = cursor?.offset ?? 0
      if (!Number.isSafeInteger(start) || start < 0) throw unverified()
      await verifyHeader(file, size, expectedSession, check)
      const input = Buffer.alloc(Math.min(size, 1024 * 1024)), utf8 = new TextDecoder('utf-8', { fatal: true })
      let row: Buffer | undefined, filled = 0, hasBytes = false, position = 0, consumed = 0, completed = 0, resultBytes = 2
      const events: NormalizedTraceEvent[] = []
      while (position < size) {
        check()
        const { bytesRead } = await file.read(input, 0, Math.min(input.length, size - position), position)
        check()
        if (!bytesRead) return unavailable('incomplete')
        position += bytesRead
        let offset = 0
        while (offset < bytesRead) {
          const end = input.indexOf(0x0a, offset), stop = end === -1 || end >= bytesRead ? bytesRead : end
          const piece = input.subarray(offset, stop)
          if (piece.length) {
            hasBytes = true
            if (consumed >= start) {
              if (filled + piece.length > maxLineBytes) return unavailable('line')
              row ??= Buffer.alloc(Math.min(size, maxLineBytes))
              piece.copy(row, filled)
              filled += piece.length
            }
          }
          if (stop === bytesRead) break
          if (hasBytes) {
            if (consumed >= start) {
              check()
              for (const event of normalize(utf8.decode(row!.subarray(0, filled)))) {
                const projected = { ...projectDetail(event), source_offset: consumed }
                resultBytes += Buffer.byteLength(JSON.stringify(projected)) + 1
                if (events.length >= maxEvents || resultBytes > maxResultBytes) return unavailable('result')
                events.push(projected)
              }
            }
            consumed++
          }
          if (++completed % 128 === 0) {
            await new Promise<void>(resolve => setImmediate(resolve))
            check()
          }
          filled = 0
          hasBytes = false
          offset = stop + 1
        }
      }
      if (consumed < start) return unavailable('incomplete')
      const after = await file.stat({ bigint: true })
      check()
      if (after.dev !== original.dev || after.ino !== original.ino || after.uid !== original.uid
        || after.nlink !== 1n || after.mode & 0o022n) throw unverified()
      if (after.size < original.size) return unavailable('incomplete')
      await verifyHeader(file, size, expectedSession, check)
      check()
      return { events, nextCursor: { offset: consumed } }
    } finally {
      try { await file?.close() }
      catch {
        cleanupUnknown = true
        unavailable('cleanup')
      }
      finally { release() }
    }
  })()
  let timer: NodeJS.Timeout | undefined
  try {
    return await Promise.race([operation, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new ManagedRolloutReadUnavailable('timeout')), 8000)
    })])
  } finally { clearTimeout(timer) }
}
