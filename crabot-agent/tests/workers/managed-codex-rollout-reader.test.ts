import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { promises as fs } from 'node:fs'
import type { FileHandle } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type { NormalizedTraceEvent, TraceCursor } from '../../src/workers/types.js'

const session = '11111111-1111-4111-8111-111111111111'
const header = JSON.stringify({ type: 'session_meta', payload: { id: session } }) + '\n'
const message = (text: string) => JSON.stringify({ type: 'message', text }) + '\n'
let root: string, file: string, reader: typeof import('../../src/workers/codex/managed-rollout-reader.js')
const normalize = (line: string): NormalizedTraceEvent[] => {
  let value
  try { value = JSON.parse(line) } catch { return [] }
  return value.type === 'message' ? [{ ts: '2026-12-11T00:00:00Z', kind: 'message', role: 'assistant',
    summary: value.text.slice(0, 200), detail: { text: value.text } }] : []
}
const read = (open = () => fs.open(file, 'r'), cursor?: TraceCursor, current = () => true) =>
  reader.readManagedRolloutTrace(open, session, cursor, normalize, current)
const outcome = <T>(promise: Promise<T>) => promise.then(value => ({ value }), error => ({ error: error as Error }))
async function until(check: () => boolean): Promise<void> {
  for (let n = 0; n < 1000 && !check(); n++) await new Promise<void>(resolve => setImmediate(resolve))
  expect(check()).toBe(true)
}

beforeEach(async () => {
  vi.resetModules()
  reader = await import('../../src/workers/codex/managed-rollout-reader.js')
  root = await fs.mkdtemp(join(tmpdir(), 'crabot-managed-rollout-read-'))
  file = join(root, 'rollout.jsonl')
  await fs.writeFile(file, header, { mode: 0o600 })
})
afterEach(async () => {
  vi.useRealTimers(); vi.restoreAllMocks()
  await fs.rm(root, { recursive: true, force: true })
})

it('keeps complete UTF-8 across chunk boundaries, nonempty source positions, and an unfinished tail', async () => {
  const skipped = '\ninvalid JSON\n \n{"type":"unknown"}\n'
  const prefix = header + skipped + '{"type":"message","text":"'
  const text = 'a'.repeat(1024 * 1024 - Buffer.byteLength(prefix) - 1) + '🐈后续完整文字'
  const pending = message('tail finished')
  await fs.writeFile(file, header + skipped + message(text) + pending.slice(0, -3))
  const first = await read()
  expect(first.nextCursor).toEqual({ offset: 5 })
  expect(first.events).toEqual([expect.objectContaining({ source_offset: 4, detail: { text } })])
  await fs.appendFile(file, pending.slice(-3))
  expect(await read(undefined, first.nextCursor)).toEqual({
    events: [expect.objectContaining({ source_offset: 5, detail: { text: 'tail finished' } })], nextCursor: { offset: 6 },
  })
})

it('does not read newly appended complete rows as part of an earlier snapshot', async () => {
  await fs.appendFile(file, message('original'))
  const handle = await fs.open(file, 'r'), originalRead = handle.read.bind(handle)
  let calls = 0
  vi.spyOn(handle, 'read').mockImplementation(async (...args: unknown[]) => {
    const result = await (originalRead as (...args: unknown[]) => Promise<unknown>)(...args)
    if (++calls === 2) await fs.appendFile(file, message('later'))
    return result as never
  })
  expect(await read(async () => handle)).toMatchObject({ nextCursor: { offset: 2 }, events: [{ detail: { text: 'original' } }] })
  expect(await read(undefined, { offset: 2 })).toMatchObject({ nextCursor: { offset: 3 }, events: [{ detail: { text: 'later' } }] })
})

it('rejects source shrink during the original descriptor read instead of publishing partial success', async () => {
  await fs.appendFile(file, message('original'))
  const handle = await fs.open(file, 'r'), originalRead = handle.read.bind(handle)
  let calls = 0
  vi.spyOn(handle, 'read').mockImplementation(async (...args: unknown[]) => {
    const result = await (originalRead as (...args: unknown[]) => Promise<unknown>)(...args)
    if (++calls === 2) await fs.truncate(file, header.length)
    return result as never
  })
  await expect(read(async () => handle)).rejects.toThrow('短于')
  expect(handle.fd).toBe(-1)
})

it('rechecks the same file identity before returning records', async () => {
  const handle = await fs.open(file, 'r'), originalStat = handle.stat.bind(handle)
  let calls = 0
  vi.spyOn(handle, 'stat').mockImplementation(async (...args: unknown[]) => {
    const result = await (originalStat as (...args: unknown[]) => Promise<Record<string, unknown>>)(...args)
    return ++calls === 2 ? { ...result, ino: BigInt(result.ino as bigint) + 1n } as never : result as never
  })
  await expect(read(async () => handle)).rejects.toThrow('会话记录')
  expect(handle.fd).toBe(-1)
})

it.each(['hardlink', 'writable'])('rejects a changed %s boundary before returning records', async kind => {
  const handle = await fs.open(file, 'r'), originalRead = handle.read.bind(handle)
  let calls = 0
  vi.spyOn(handle, 'read').mockImplementation(async (...args: unknown[]) => {
    const result = await (originalRead as (...args: unknown[]) => Promise<unknown>)(...args)
    if (++calls === 2) {
      if (kind === 'hardlink') await fs.link(file, join(root, 'second-link'))
      else await fs.chmod(file, 0o622)
    }
    return result as never
  })
  await expect(read(async () => handle)).rejects.toThrow('会话记录')
  expect(handle.fd).toBe(-1)
})

it('rejects a wrong original thread and invalid UTF-8 without returning an event', async () => {
  await fs.writeFile(file, header.replace(session, '22222222-2222-4222-8222-222222222222'))
  await expect(read()).rejects.toThrow('会话记录')
  await fs.writeFile(file, Buffer.concat([Buffer.from(header + '{"type":"message","text":"'), Buffer.from([0xff]), Buffer.from('"}\n')]))
  await expect(read()).rejects.toThrow()
})

it('rejects an oversized source before scanning its sparse payload', async () => {
  await fs.truncate(file, 2 * 1024 * 1024 * 1024 + 1)
  const parse = vi.fn(normalize)
  await expect(reader.readManagedRolloutTrace(() => fs.open(file, 'r'), session, undefined, parse, () => true)).rejects.toThrow('扫描预算')
  expect(parse).not.toHaveBeenCalled()
})

it('rejects a complete valid JSON line above the fixed row budget', async () => {
  await fs.appendFile(file, message('a'.repeat(32 * 1024 * 1024)))
  await expect(read()).rejects.toThrow('单行')
})

it('can skip an already consumed large row without parsing or copying its payload', async () => {
  await fs.appendFile(file, message('a'.repeat(32 * 1024 * 1024)) + message('new text'))
  const parse = vi.fn(normalize)
  const result = await reader.readManagedRolloutTrace(() => fs.open(file, 'r'), session, { offset: 2 }, parse, () => true)
  expect(result).toMatchObject({ nextCursor: { offset: 3 }, events: [{ source_offset: 2, detail: { text: 'new text' } }] })
  expect(parse).toHaveBeenCalledTimes(1)
})

it('does not return a partial cursor when the event count exceeds the observation budget', async () => {
  await fs.appendFile(file, message('event').repeat(32769))
  await expect(read()).rejects.toThrow('返回预算')
})

it('does not open a descriptor after the original observer has closed', async () => {
  const open = vi.fn(() => fs.open(file, 'r'))
  await expect(read(open, undefined, () => false)).rejects.toThrow('已关闭')
  expect(open).not.toHaveBeenCalled()
})

it('closes the original late open without parsing when its observer is no longer current', async () => {
  const handle = await fs.open(file, 'r')
  let deliver!: (file: FileHandle) => void, current = true, opened = false
  const opening = new Promise<FileHandle>(resolve => { deliver = resolve })
  const result = outcome(read(() => { opened = true; return opening }, undefined, () => current))
  await until(() => opened)
  current = false; deliver(handle)
  expect(await result).toMatchObject({ error: { message: expect.stringContaining('已关闭') } })
  expect(handle.fd).toBe(-1)
})

it('bounds waiting observers and expires them without opening more descriptors', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  let deliver!: (file: FileHandle) => void
  const opening = new Promise<FileHandle>(resolve => { deliver = resolve })
  const first = outcome(read(() => opening))
  const open = vi.fn(() => fs.open(file, 'r'))
  const queued = Array.from({ length: 8 }, () => outcome(read(open)))
  expect(await outcome(read(open))).toMatchObject({ error: { message: expect.stringContaining('正忙') } })
  await vi.advanceTimersByTimeAsync(5000)
  for (const result of await Promise.all(queued)) expect(result).toMatchObject({ error: { message: expect.stringContaining('正忙') } })
  expect(open).not.toHaveBeenCalled()
  deliver(await fs.open(file, 'r'))
  expect(await first).toMatchObject({ value: { nextCursor: { offset: 1 } } })
})

it('retains the active charge after timeout until the real descriptor close finishes', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const handle = await fs.open(file, 'r'), originalClose = handle.close.bind(handle)
  let release!: () => void, closing = false, closed = false
  const cleanup = new Promise<void>(resolve => { release = resolve })
  vi.spyOn(handle, 'close').mockImplementation(async () => { closing = true; await cleanup; await originalClose(); closed = true })
  const first = outcome(read(async () => handle))
  await until(() => closing)
  await vi.advanceTimersByTimeAsync(8000)
  expect(await first).toMatchObject({ error: { message: expect.stringContaining('时间预算') } })
  const open = vi.fn(() => fs.open(file, 'r')), queued = outcome(read(open))
  await vi.advanceTimersByTimeAsync(5000)
  expect(await queued).toMatchObject({ error: { message: expect.stringContaining('正忙') } })
  expect(open).not.toHaveBeenCalled(); expect(closed).toBe(false)
  release(); await until(() => closed)
  expect(await read()).toEqual({ events: [], nextCursor: { offset: 1 } })
})

it('stops new observations when the original descriptor cleanup cannot be confirmed', async () => {
  const handle = await fs.open(file, 'r'), originalClose = handle.close.bind(handle)
  let release!: () => void, closing = false
  const cleanup = new Promise<void>(resolve => { release = resolve })
  vi.spyOn(handle, 'close').mockImplementation(async () => { closing = true; await cleanup; await originalClose(); throw new Error('unconfirmed close') })
  const first = outcome(read(async () => handle))
  await until(() => closing)
  const open = vi.fn(() => fs.open(file, 'r')), queued = outcome(read(open))
  release()
  expect(await first).toMatchObject({ error: { message: expect.stringContaining('收尾尚未核实') } })
  expect(await queued).toMatchObject({ error: { message: expect.stringContaining('收尾尚未核实') } })
  await expect(read(open)).rejects.toThrow('收尾尚未核实')
  expect(open).not.toHaveBeenCalled(); expect(handle.fd).toBe(-1)
})
