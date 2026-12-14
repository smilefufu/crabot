import fs from 'node:fs'
import { TextDecoder, isDeepStrictEqual } from 'node:util'
import { RuntimeRpcError } from 'crabot-shared'
import type { MacUserSandboxVmTerminalBinding, MacUserSandboxVmTerminalRecord } from './macos-user-vm-types.js'

interface TerminalHost {
  assertOwner(): void
  /** Independent OS proof for the exact producer captured by the original trusted owner. */
  originalExited(): boolean
  /** Synchronous confirmation of the original record directory, under the same ownership. */
  confirmDurable(): void
}
const unavailable = () => new RuntimeRpcError('NOT_READY', '收尾记录无法验证；请保留原执行环境，从原入口重新核验。')
const closed = (value: unknown, fields: string) => !!value && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).sort().join(',') === fields
const uuid = (value: unknown) => typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value)
const born = (value: unknown) => typeof value === 'string' && /^[1-9][0-9]{0,19}:(?:0|[1-9][0-9]{0,5})$/.test(value)
const positive = (value: number) => Number.isSafeInteger(value) && value > 0 && value <= 0xfffffffe
const fileId = (value: unknown) => typeof value === 'string' && /^[1-9][0-9]{0,19}$/.test(value)

// Parses and binds bytes only. Each caller independently proves origin, ownership and effect.
export function macVmTerminalContent(bytes: Buffer, original: MacUserSandboxVmTerminalBinding): MacUserSandboxVmTerminalRecord {
  let value: MacUserSandboxVmTerminalRecord
  try { value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) }
  catch { throw unavailable() }
  if (!closed(value, 'event,host_boot_id,started,subject,version,vm_id') || value.version !== 1
    || !['stopped', 'not_started'].includes(value.event) || value.vm_id !== original.vm_id && !(value.event === 'not_started' && value.vm_id === null)
    || !isDeepStrictEqual(value.subject, original.subject) || value.started !== original.started || value.host_boot_id !== original.host_boot_id) throw unavailable()
  return value
}

/** Validates one original physical fact only. Core close, cold ownership and guest accounting remain separate. */
export function readMacUserSandboxVmTerminal(fd: number, binding: MacUserSandboxVmTerminalBinding,
  host: TerminalHost): MacUserSandboxVmTerminalRecord {
  try {
    const uid = process.getuid?.(), subject = binding?.subject
    if (process.platform !== 'darwin' || !uid || process.geteuid?.() !== uid || !Number.isSafeInteger(fd) || fd <= 2 || fd > 2147483647
      || !closed(binding, 'host_boot_id,started,subject,terminal,vm_id') || !uuid(binding.vm_id) || !uuid(binding.host_boot_id) || !born(binding.started)
      || !closed(subject, 'owner_uid,parent_pid,parent_started,pid') || !positive(subject.pid) || !positive(subject.parent_pid)
      || subject.owner_uid !== uid || !born(subject.parent_started) || !closed(binding.terminal, 'device,inode')
      || !fileId(binding.terminal.device) || !fileId(binding.terminal.inode)) throw unavailable()
    const original = structuredClone(binding)
    const current = () => {
      if (host.assertOwner() !== undefined || host.originalExited() !== true) throw unavailable()
    }
    const inspect = () => {
      const info = fs.fstatSync(fd, { bigint: true })
      if (!info.isFile() || info.uid !== BigInt(uid) || info.nlink !== 1n || (info.mode & 0o7777n) !== 0o600n
        || info.size <= 0n || info.size > 8192n || String(info.dev) !== original.terminal.device
        || String(info.ino) !== original.terminal.inode) throw unavailable()
      return info
    }
    current()
    const before = inspect(), bytes = Buffer.alloc(8193)
    let size = 0, count = 0
    while (size < bytes.length && (count = fs.readSync(fd, bytes, size, bytes.length - size, size)) > 0) size += count
    if (size !== Number(before.size)) throw unavailable()
    const value = macVmTerminalContent(bytes.subarray(0, size), original)
    fs.fsyncSync(fd)
    if (host.confirmDurable() !== undefined) throw unavailable()
    current()
    const after = inspect()
    if (!isDeepStrictEqual(binding, original) || (['dev', 'ino', 'uid', 'mode', 'nlink', 'size', 'mtimeNs', 'ctimeNs'] as const)
      .some(key => before[key] !== after[key])) throw unavailable()
    return value
  } catch { throw unavailable() }
}
