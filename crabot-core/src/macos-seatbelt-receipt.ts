import fs from 'node:fs'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import type { WorkerProcessIdentity } from 'crabot-shared'
import { syncPrivateExecutionJournalDirectory, verifyPrivateExecutionJournalDirectory } from './private-execution-journal.js'

export interface MacSeatbeltFileIdentity {
  device: string
  inode: string
  persistent: { volume_uuid: string; link_id: string; birth_seconds: string; birth_nanoseconds: number } | null
}
export interface MacSeatbeltPhysicalProcess { pid: number; parent: number; uid: number; started: string }
export interface MacSeatbeltPrepared { stage: 'prepared'; owner: MacSeatbeltPhysicalProcess; root: MacSeatbeltPhysicalProcess }
export interface MacSeatbeltTerminal {
  stage: 'terminal'; exit_code: number; timed_out: boolean; native_cleanup_ok: boolean
  core_disconnected: boolean; original_root_ended: boolean; output_complete: boolean
  root_never_forked?: true
}
export interface MacSeatbeltReceipt {
  prepared: MacSeatbeltPrepared | null
  dispatched: boolean
  terminal: MacSeatbeltTerminal | null
}

const invalid = (): never => { throw Error('MAC_SEATBELT_RECEIPT_UNVERIFIED') }
const birth = (value: unknown) => typeof value === 'string' && /^[1-9][0-9]{0,16}:(?:0|[1-9][0-9]{0,5})$/.test(value)
const positive = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0
const keys = (value: unknown, expected: string): value is Record<string, unknown> => value !== null
  && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).sort().join(',') === expected
const flags = fs.constants.O_NONBLOCK | fs.constants.O_NOFOLLOW
function name(directory: string, domain: string): string {
  if (process.platform !== 'darwin' || !process.getuid?.() || process.getuid() !== process.geteuid?.()
    || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(domain)) return invalid()
  verifyPrivateExecutionJournalDirectory(directory)
  return path.join(directory, domain + '.receipt')
}
function originalNative(): { inspectMacOriginalFile(fd: number): MacSeatbeltFileIdentity; isProcessExited(pid: number): boolean } {
  return require(require('../../scripts/lib/native-build.cjs').resolveNative(path.resolve(__dirname, '../..')))
}
export function inspectMacOriginalFile(fd: number): MacSeatbeltFileIdentity {
  return originalNative().inspectMacOriginalFile(fd)
}

/** Only the original creator can identify a partial first write, after closing its unshared FD. */
export function createMacSeatbeltReceipt(directory: string, domain: string, bind: string | ((identity: MacSeatbeltFileIdentity) => string),
  interrupted?: (identity: MacSeatbeltFileIdentity, partial: boolean) => void) {
  if (typeof bind !== 'function' && (typeof bind !== 'string' || !/^[a-f0-9]{64}$/.test(bind))) return invalid()
  const file = name(directory, domain)
  const fd = fs.openSync(file, flags | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_RDWR, 0o600)
  let writing: MacSeatbeltFileIdentity | undefined, complete = false
  try {
    const identity = inspectMacOriginalFile(fd)
    const binding = typeof bind === 'function' ? bind(identity) : bind
    if (typeof binding !== 'string' || !/^[a-f0-9]{64}$/.test(binding)) return invalid()
    writing = identity
    fs.writeFileSync(fd, binding + '\n')
    complete = true
    fs.fsyncSync(fd); syncPrivateExecutionJournalDirectory(directory)
    const state = fs.lstatSync(file, { bigint: true })
    if (identity.device !== String(state.dev) || identity.inode !== String(state.ino) || state.size !== 65n) return invalid()
    return { identity, fd }
  } catch (error) {
    fs.closeSync(fd)
    if (writing) interrupted?.(writing, !complete)
    throw error
  }
}

function sameProcessShape(p: unknown): p is MacSeatbeltPhysicalProcess {
  return keys(p, 'parent,pid,started,uid') && positive(p.pid) && positive(p.parent) && p.uid === process.getuid!() && birth(p.started)
}
function decode(bytes: Buffer, binding: string, corePid: number): MacSeatbeltReceipt {
  if (!positive(corePid) || bytes.at(-1) !== 10) return invalid()
  const [header, ...lines] = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, -1)).split('\n')
  if (header !== binding || lines.length > 3) return invalid()
  const result: MacSeatbeltReceipt = { prepared: null, dispatched: false, terminal: null }
  for (const line of lines) {
    const row: unknown = JSON.parse(line)
    if (JSON.stringify(row) !== line || result.terminal) return invalid()
    if (!result.prepared) {
      if (!keys(row, 'owner,root,stage') || row.stage !== 'prepared' || !sameProcessShape(row.owner) || !sameProcessShape(row.root)
        || row.owner.parent !== corePid || row.root.parent !== row.owner.pid
        || new Set([corePid, row.owner.pid, row.root.pid]).size !== 3) return invalid()
      result.prepared = { stage: 'prepared', owner: row.owner, root: row.root }
    } else if (keys(row, 'stage') && row.stage === 'dispatching' && !result.dispatched) {
      result.dispatched = true
    } else {
      const legacy = 'core_disconnected,exit_code,native_cleanup_ok,original_root_ended,output_complete,stage,timed_out'
      const witnessed = 'core_disconnected,exit_code,native_cleanup_ok,original_root_ended,output_complete,root_never_forked,stage,timed_out'
      if (!(keys(row, legacy) || (keys(row, witnessed) && row.root_never_forked === true
          && row.native_cleanup_ok === true && row.original_root_ended === true))
        || row.stage !== 'terminal' || !Number.isInteger(row.exit_code) || Number(row.exit_code) < -2147483648
        || Number(row.exit_code) > 2147483647 || ['timed_out','native_cleanup_ok','core_disconnected','original_root_ended','output_complete']
          .some(k => typeof row[k] !== 'boolean')) return invalid()
      result.terminal = row as unknown as MacSeatbeltTerminal
    }
  }
  return result
}

function readOriginalBytes(directory: string, domain: string, identity: MacSeatbeltFileIdentity,
  confirmDurable: boolean, priorBoot: boolean, partial = false): Buffer {
  const file = name(directory, domain)
  const fd = fs.openSync(file, flags | fs.constants.O_RDONLY)
  const stamp = (s: fs.BigIntStats) => [s.dev, s.ino, s.mode, s.uid, s.nlink, s.size, s.mtimeNs, s.ctimeNs]
  try {
    const observed = inspectMacOriginalFile(fd)
    if (priorBoot) {
      if (!identity.persistent || identity.inode !== observed.inode || !isDeepStrictEqual(identity.persistent, observed.persistent)) return invalid()
    } else if (!isDeepStrictEqual(observed, identity)) return invalid()
    const first = fs.fstatSync(fd, { bigint: true })
    if ((!partial && first.size < 65n) || first.size > 4096n) return invalid()
    const bytes = Buffer.alloc(Number(first.size))
    for (let pos = 0; pos < bytes.length;) {
      const size = fs.readSync(fd, bytes, pos, bytes.length - pos, pos)
      if (!size) return invalid()
      pos += size
    }
    if (confirmDurable) { fs.fsyncSync(fd); syncPrivateExecutionJournalDirectory(directory) }
    if (!isDeepStrictEqual(stamp(first), stamp(fs.fstatSync(fd, { bigint: true })))
      || !isDeepStrictEqual(stamp(first), stamp(fs.lstatSync(name(directory, domain), { bigint: true })))) return invalid()
    return bytes
  } finally { fs.closeSync(fd) }
}

export function verifyMacSeatbeltInitialReceipt(directory: string, domain: string, binding: string,
  identity: MacSeatbeltFileIdentity, partial: boolean): void {
  const bytes = readOriginalBytes(directory, domain, identity, true, false, partial)
  if (!bytes.equals(Buffer.from(binding + '\n').subarray(0, bytes.length))) invalid()
}

export function readMacSeatbeltReceipt(directory: string, domain: string, binding: string, identity: MacSeatbeltFileIdentity,
  originalCorePid: number, confirmDurable = false, priorBoot = false): MacSeatbeltReceipt {
  if (typeof binding !== 'string' || !/^[a-f0-9]{64}$/.test(binding)) return invalid()
  return decode(readOriginalBytes(directory, domain, identity, confirmDurable, priorBoot), binding, originalCorePid)
}

/** The fixed pre-input shell, or a root observed to have exited without ever spawning a child. */
export function macSeatbeltOriginalExit(receipt: MacSeatbeltReceipt, sourceWasOffered: boolean,
  inspect: (pid: number) => WorkerProcessIdentity | null, exited = (pid: number) => originalNative().isProcessExited(pid)): boolean {
  if (!receipt.prepared || typeof sourceWasOffered !== 'boolean' || (sourceWasOffered ? receipt.terminal?.root_never_forked !== true : receipt.dispatched)
    || receipt.terminal && (!receipt.terminal.native_cleanup_ok || !receipt.terminal.original_root_ended)) return false
  try {
    return [receipt.prepared.owner, receipt.prepared.root].every(original => {
      const actual = inspect(original.pid)
      if (actual === null) return exited(original.pid) === true
      return actual.pid === original.pid && birth(actual.started) && actual.started !== original.started
    })
  } catch { return false }
}

export function macSeatbeltUnsentExit(receipt: MacSeatbeltReceipt, sourceWasOffered: boolean,
  inspect: (pid: number) => WorkerProcessIdentity | null, exited?: (pid: number) => boolean): boolean {
  return sourceWasOffered === false && macSeatbeltOriginalExit(receipt, false, inspect, exited)
}
