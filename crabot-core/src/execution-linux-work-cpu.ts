import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { performance } from 'node:perf_hooks'
import { isDeepStrictEqual } from 'node:util'
import { ExecutionControlError } from './execution-control-protocol.js'
import { executionWorkPoolCpuWeights } from './execution-work-pool-cpu-policy.js'
import type { LinuxExecutionResourcePoolSlot } from './execution-control-pool-types.js'
import type { ExecutionResourcePoolLease } from './execution-resource-types.js'

type Source = { slots: ReadonlyArray<LinuxExecutionResourcePoolSlot>; leases: ReadonlyArray<ExecutionResourcePoolLease> }
type Weight = ReturnType<typeof executionWorkPoolCpuWeights>[number]
interface Native {
  observe(slot: LinuxExecutionResourcePoolSlot, deadline: number): { kernel: number; manager: string }
  write(slot: LinuxExecutionResourcePoolSlot, weight: number, deadline: number): void
}
const matchesWeight = (facts: ReturnType<Native['observe']>, weight: number) => facts.kernel === weight
  && (facts.manager === String(weight) || weight === 100 && facts.manager === '[not set]')
const environment = { PATH: '/usr/bin:/bin', LANG: 'C', SYSTEMD_COLORS: '0', SYSTEMD_PAGER: 'cat' }
function command(program: string, args: string[], deadline: number): string {
  const remaining = Math.floor(deadline - performance.now())
  if (remaining < 1) throw new Error('CPU policy deadline expired')
  return execFileSync(program, args, { env: environment, timeout: Math.min(5000, remaining), maxBuffer: 16384, encoding: 'utf8' }).trim()
}
const native: Native = {
  observe(slot, deadline) {
    if (process.platform !== 'linux' || process.getuid?.() !== 0
      || fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim() !== slot.identity.boot_id) throw new Error('Original CPU parent boot differs')
    const directory = path.join('/sys/fs/cgroup', slot.parent.cgroup_path)
    const info = fs.lstatSync(directory, { bigint: true })
    if (!info.isDirectory() || info.uid !== 0n || info.mode & 0o022n || String(info.ino) !== slot.identity.cgroup_inode
      || fs.realpathSync(directory) !== directory) throw new Error('Original CPU parent inode differs')
    const facts = Object.fromEntries(command('/usr/bin/systemctl', ['show', slot.parent.parent, '-p', 'Id', '-p', 'ControlGroup',
      '-p', 'InvocationID', '-p', 'ActiveState', '-p', 'Job', '-p', 'Transient', '-p', 'CPUWeight'], deadline)
      .split('\n').map(line => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]))
    if (facts.Id !== slot.parent.parent || facts.ControlGroup !== slot.parent.cgroup_path || facts.InvocationID !== slot.identity.invocation_id
      || facts.ActiveState !== 'active' || facts.Job !== '' || facts.Transient !== 'yes') throw new Error('Original CPU parent manager identity differs')
    const kernel = fs.readFileSync(path.join(directory, 'cpu.weight'), 'utf8').trim()
    if (!/^[1-9][0-9]{0,4}$/.test(kernel) || Number(kernel) > 10000) throw new Error('Invalid CPU parent weight')
    return { kernel: Number(kernel), manager: facts.CPUWeight }
  },
  write(slot, weight, deadline) {
    if (weight !== 50 && weight !== 100) throw new Error('Invalid fixed CPU policy')
    command('/usr/bin/busctl', ['--system', 'call', 'org.freedesktop.systemd1', '/org/freedesktop/systemd1',
      'org.freedesktop.systemd1.Manager', 'SetUnitProperties', 'sba(sv)', slot.parent.parent, 'true', '1', 'CPUWeight', 't', String(weight)], deadline)
  },
}

/** Root-only policy housekeeping; it neither returns credits nor grants business execution. */
export class LinuxExecutionWorkCpu {
  private verified = false
  private failure: string | null = null
  constructor(private readonly source: () => Source, private readonly assertOwner: () => void, private readonly io: Native = native) {}
  get ready(): boolean { this.assertOwner();return this.verified }
  get lastFailure(): string | null { this.assertOwner();return this.failure }

  apply(): void {
    this.verified = false
    this.failure = null
    const deadline = performance.now() + 30000
    const capture = () => { this.assertOwner();const value = this.source();return executionWorkPoolCpuWeights(value.slots, value.leases) }
    let original: Weight[]
    let stage = 'capture_policy'
    const current = () => {
      stage = 'verify_policy'
      if (performance.now() >= deadline || !isDeepStrictEqual(capture(), original)) throw new ExecutionControlError('OUTCOME_UNKNOWN')
    }
    try {
      original = capture()
      for (const row of original) {
        current()
        stage = 'observe_parent'
        const before = this.io.observe(row.slot, deadline)
        current()
        if (!matchesWeight(before, row.weight)) {
          stage = 'write_weight';this.io.write(row.slot, row.weight, deadline)
        }
        current()
        stage = 'verify_weight'
        const after = this.io.observe(row.slot, deadline)
        current()
        if (!matchesWeight(after, row.weight)) {
          stage = 'verify_weight';throw new ExecutionControlError('OUTCOME_UNKNOWN')
        }
      }
      this.verified = true
    } catch {
      this.failure = performance.now() >= deadline ? 'deadline_exceeded' : stage
      throw new ExecutionControlError('NOT_READY')
    }
  }
}
