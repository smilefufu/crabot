import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { WorkerProcessIdentity } from 'crabot-shared'
import { assertExecutionInstallBinding, linuxUserBaseSteps, parseExecutionPlatformInstallRecord,
  type ExecutionInstallBinding, type ExecutionPlatformInstallRecord } from './execution-platform-install.js'
import { ExecutionPlatformRecordFile } from './execution-platform-record-file.js'

export const linuxUserBaseFile = '/var/lib/crabot-execution/user-base.json'
export interface LinuxUserBaseAnchorFacts extends WorkerProcessIdentity {
  invocation_id: string
  cgroup_inode: string
  boot_id: string
}
export interface LinuxUserExecutionBaseRecord {
  version: 1
  operation_id: string
  binding: ExecutionInstallBinding
  prefix_sha256: string
  anchor: { status: 'dispatching' } | { status: 'completed'; facts: LinuxUserBaseAnchorFacts }
}
interface Driver {
  assertIdle(): Promise<void>
  start(): Promise<LinuxUserBaseAnchorFacts>
  observe(): Promise<LinuxUserBaseAnchorFacts>
}
const invalid = (): never => { throw Object.assign(new Error('个人启动底座与原先准备的设施不符。'),
  { code: 'CRABOT_EXECUTION_INSTALL_UNVERIFIED', install_reason: 'user_base_anchor_unverified' }) }
const unknown = (): never => { throw Object.assign(new Error('个人网络单元原启动结果尚未核实。'),
  { code: 'CRABOT_EXECUTION_INSTALL_UNKNOWN', install_reason: 'user_base_anchor_unknown' }) }
const keys = (v: unknown, names: string) => !!v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).sort().join(',') === names
function anchorFacts(value: unknown, boot: string): LinuxUserBaseAnchorFacts {
  if (!keys(value, 'boot_id,cgroup_inode,executable,invocation_id,owner,parent,pid,started')) return invalid()
  const f = value as LinuxUserBaseAnchorFacts
  if (f.owner !== '0' || f.executable !== '/usr/bin/sleep' || !Number.isSafeInteger(f.pid) || f.pid <= 1
    || f.parent !== 1 || f.boot_id !== boot || typeof f.started !== 'string'
    || ![boot, boot + '\n'].includes(f.started.split(':')[0]) || !/^[^:]+:[1-9][0-9]{0,19}$/.test(f.started)
    || typeof f.invocation_id !== 'string' || !/^[a-f0-9]{32}$/.test(f.invocation_id) || /^0+$/.test(f.invocation_id)
    || typeof f.cgroup_inode !== 'string' || !/^[1-9][0-9]{0,19}$/.test(f.cgroup_inode)) return invalid()
  return structuredClone(f)
}
function decode(r: LinuxUserExecutionBaseRecord): LinuxUserExecutionBaseRecord {
  if (!keys(r, 'anchor,binding,operation_id,prefix_sha256,version') || r.version !== 1
    || typeof r.operation_id !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(r.operation_id)
    || typeof r.prefix_sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(r.prefix_sha256)) return invalid()
  assertExecutionInstallBinding(r.binding)
  if (r.anchor?.status === 'completed' && keys(r.anchor, 'facts,status')) anchorFacts(r.anchor.facts, r.binding.boot_id)
  else if (r.anchor?.status !== 'dispatching' || !keys(r.anchor, 'status')) return invalid()
  return structuredClone(r)
}

function originalPrefix(current: ExecutionPlatformInstallRecord | null, binding: ExecutionInstallBinding) {
  if (!current) return invalid()
  const original = parseExecutionPlatformInstallRecord(current)
  const prefix = original.steps.slice(0, linuxUserBaseSteps.length)
  if (!isDeepStrictEqual(original.binding, binding) || prefix.length !== linuxUserBaseSteps.length
    || prefix.some(row => row.status !== 'completed')) return invalid()
  return { operation_id: original.operation_id, binding: original.binding,
    prefix_sha256: createHash('sha256').update(JSON.stringify(prefix)).digest('hex'),
    originalAnchor: original.steps.find(row => row.step === 'anchor') }
}

/** A service reader cannot create, recover or complete an anchor. An existing receipt must match the original install. */
export function readLinuxUserBaseAnchor(file: string, readOriginal: () => ExecutionPlatformInstallRecord | null,
  binding: ExecutionInstallBinding, assertOwner: () => void): LinuxUserBaseAnchorFacts | null {
  const journal = new ExecutionPlatformRecordFile(file, 8192, assertOwner, decode, invalid)
  const record = journal.read()
  if (!record) return null
  const { originalAnchor, ...identity } = originalPrefix(readOriginal(), binding)
  const { version, anchor, ...saved } = record
  if (version !== 1 || !isDeepStrictEqual(saved, identity)) return invalid()
  if (anchor.status !== 'completed' || originalAnchor?.status === 'dispatching') return unknown()
  if (originalAnchor && !isDeepStrictEqual(anchor.facts, originalAnchor.facts)) return invalid()
  assertOwner()
  return anchor.facts
}

/** The initial user-mode writer owns both journals and the fixed service start. No backend readiness follows from this receipt. */
export async function prepareLinuxUserBaseAnchor(file: string, readOriginal: () => ExecutionPlatformInstallRecord | null,
  binding: ExecutionInstallBinding, driver: Driver, assertOwner: () => void): Promise<LinuxUserBaseAnchorFacts> {
  const source = () => { assertOwner();return originalPrefix(readOriginal(), binding) }
  const { originalAnchor, ...identity } = source()
  const assertCurrent = () => {
    const { originalAnchor: currentAnchor, ...current } = source()
    if (!isDeepStrictEqual(current, identity) || !isDeepStrictEqual(currentAnchor, originalAnchor)) invalid()
  }
  const journal = new ExecutionPlatformRecordFile(file, 8192, assertCurrent, decode, invalid, true)
  const existing = journal.confirmDurable()
  if (existing) {
    const { version, anchor, ...saved } = existing
    if (version !== 1 || !isDeepStrictEqual(saved, identity)) return invalid()
    if (anchor.status !== 'completed') return unknown()
    if (originalAnchor?.status === 'completed' && !isDeepStrictEqual(anchor.facts, originalAnchor.facts)) return invalid()
    if (!isDeepStrictEqual(anchor.facts, await driver.observe())) return invalid()
    journal.read()
    return anchor.facts
  }
  let facts: LinuxUserBaseAnchorFacts
  if (originalAnchor) {
    if (originalAnchor.status !== 'completed') return unknown()
    facts = anchorFacts(originalAnchor.facts, binding.boot_id)
  } else {
    await driver.assertIdle()
    journal.write({ version: 1, ...identity, anchor: { status: 'dispatching' } })
    facts = anchorFacts(await driver.start(), binding.boot_id)
  }
  assertCurrent()
  if (!isDeepStrictEqual(facts, await driver.observe())) return invalid()
  journal.write({ version: 1, ...identity, anchor: { status: 'completed', facts } })
  return facts
}
