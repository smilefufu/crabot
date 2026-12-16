import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { afterEach, expect, it } from 'vitest'
import { createMacSeatbeltReceipt, readMacSeatbeltReceipt, macSeatbeltOriginalExit, macSeatbeltUnsentExit, type MacSeatbeltPhysicalProcess } from './macos-seatbelt-receipt.js'

const temporary: string[] = []
afterEach(() => {
  for (const dir of temporary.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})
const darwin = it.skipIf(process.platform !== 'darwin' || !process.getuid?.())
function fixture() {
  const directory = fs.realpathSync(fs.mkdtempSync('/private/tmp/crabot-mac-receipt-')); temporary.push(directory)
  const domain = randomUUID(), binding = '9'.repeat(64)
  const receipt = createMacSeatbeltReceipt(directory, domain, binding)
  fs.closeSync(receipt.fd)
  const file = path.join(directory, domain + '.receipt')
  const uid = process.getuid!(), core = 70996
  const owner = { pid: 70997, parent: core, uid, started: '1755534118:600' }
  const root = { pid: 70998, parent: owner.pid, uid, started: '1755534118:800' }
  const prepared = { stage: 'prepared', owner, root }
  const terminal = { stage: 'terminal', exit_code: 37, timed_out: false, native_cleanup_ok: true,
    core_disconnected: true, original_root_ended: true, output_complete: false }
  const append = (...stages: unknown[]) => fs.appendFileSync(file, stages.map(stage => JSON.stringify(stage) + '\n').join(''))
  const read = () => readMacSeatbeltReceipt(directory, domain, binding, receipt.identity, core)
  return { directory, domain, binding, receipt, file, owner, root, core, prepared, terminal, append, read }
}

darwin('retains a replaced, malformed, partial or ambiguous statement from the original writer', () => {
  const f = fixture()
  expect(f.read()).toEqual({ prepared: null, dispatched: false, terminal: null })
  f.append(f.prepared)
  const before = fs.readFileSync(f.file)
  fs.renameSync(f.file, f.file + '.original')
  fs.writeFileSync(f.file, before, { mode: 0o600 })
  expect(f.read).toThrow()
  fs.unlinkSync(f.file); fs.renameSync(f.file + '.original', f.file)
  expect(f.read().prepared).toEqual(f.prepared)
  fs.appendFileSync(f.file, '{"stage":"dispatch')
  expect(f.read).toThrow()
  fs.writeFileSync(f.file, before)
  f.append({ stage: 'dispatching' }, { stage: 'dispatching' })
  expect(f.read).toThrow()
})

darwin('verifies both undispatched original processes and never treats dispatched root exit as a refund', () => {
  const f = fixture()
  f.append(f.prepared)
  const p = f.read()
  const actual = (v: MacSeatbeltPhysicalProcess) => ({ ...v, owner: String(v.uid), executable: '/test' })
  expect(macSeatbeltUnsentExit(p, false, () => null, () => true)).toBe(true)
  expect(macSeatbeltUnsentExit(p, true, () => null)).toBe(false)
  expect(macSeatbeltUnsentExit(p, false, pid => pid === f.root.pid ? actual(f.root) : null, () => true)).toBe(false)
  expect(macSeatbeltUnsentExit(p, false, pid => pid === f.owner.pid ? actual(f.owner) : null)).toBe(false)
  expect(macSeatbeltUnsentExit(p, false, () => { throw Error('unavailable') })).toBe(false)
  const replacement = { ...actual(f.root), started: '1755534119:100' }
  expect(macSeatbeltUnsentExit(p, false, pid => pid === f.root.pid ? replacement : null, () => true)).toBe(true)
  expect(macSeatbeltUnsentExit(p, false, () => null, () => { throw Error('unavailable') })).toBe(false)
  f.append({ stage: 'dispatching' }, f.terminal)
  const dispatched = f.read()
  expect(dispatched.terminal).toEqual(f.terminal)
  expect(macSeatbeltUnsentExit(dispatched, true, () => null)).toBe(false)
})

darwin('keeps an undispatched commitment when original process details are missing but the kernel still sees the work', async () => {
  const f = fixture()
  const native = require(require('../../scripts/lib/native-build.cjs').resolveNative(path.resolve(__dirname, '../..')))
  const program = "const c = require('node:child_process').spawn('/bin/cat', [], {stdio:['pipe','ignore','ignore']}); process.stdout.write(String(c.pid)); process.stdin.pipe(c.stdin)"
  const holder = spawn(process.execPath, ['-e', program], { stdio: ['pipe', 'pipe', 'ignore'], env: {} })
  const finished = once(holder, 'close')
  const read = () => readMacSeatbeltReceipt(f.directory, f.domain, f.binding, f.receipt.identity, process.pid)
  try {
    const [bytes] = await once(holder.stdout, 'data')
    const member = (pid: number) => {
      const p = native.inspectProcess(pid)
      return { pid, parent: p.parent, uid: Number(p.owner), started: p.started }
    }
    f.append({ stage: 'prepared', owner: member(holder.pid!), root: member(Number(bytes)) })
    // A missing executable description alone cannot establish absence of either real process.
    expect(macSeatbeltUnsentExit(read(), false, () => null)).toBe(false)
  } finally { holder.stdin.end(); await finished }
  expect(macSeatbeltUnsentExit(read(), false, native.inspectProcess)).toBe(true)
})

darwin('requires positive childless evidence and both original exits after work was offered', () => {
  const f = fixture(), done = { ...f.terminal, root_never_forked: true }
  f.append(f.prepared, { stage: 'dispatching' }, done)
  const receipt = f.read()
  expect(macSeatbeltOriginalExit(receipt, true, () => null, () => true)).toBe(true)
  expect(macSeatbeltOriginalExit(receipt, false, () => null, () => true)).toBe(false)
  expect(macSeatbeltOriginalExit(receipt, true, () => null, pid => pid !== f.owner.pid)).toBe(false)
  expect(macSeatbeltOriginalExit(receipt, true, () => null, pid => pid !== f.root.pid)).toBe(false)
  for (const terminal of [f.terminal, { ...done, native_cleanup_ok: false }, { ...done, root_never_forked: false }]) {
    fs.writeFileSync(f.file, f.binding + '\n'); f.append(f.prepared, { stage: 'dispatching' }, terminal)
    if (terminal === f.terminal) expect(macSeatbeltOriginalExit(f.read(), true, () => null, () => true)).toBe(false)
    else expect(f.read).toThrow()
  }
})

darwin('rejects borrowed Core, root, content and work bindings before returning any terminal facts', () => {
  const f = fixture()
  f.append(f.prepared, f.terminal)
  expect(f.read().terminal).toEqual(f.terminal)
  const otherCore = () => readMacSeatbeltReceipt(f.directory, f.domain, f.binding, f.receipt.identity, f.core + 1)
  const otherBinding = () => readMacSeatbeltReceipt(f.directory, f.domain, 'a'.repeat(64), f.receipt.identity, f.core)
  expect(otherCore).toThrow(); expect(otherBinding).toThrow()
  fs.writeFileSync(f.file, f.binding + '\n')
  f.append({ ...f.prepared, root: { ...f.root, parent: f.core } })
  expect(f.read).toThrow()
})
