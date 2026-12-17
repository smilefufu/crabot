import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { freemem } from 'node:os'

type Pressure = 'normal' | 'pressure' | 'unknown'

function readMemory(platform: NodeJS.Platform): number | string {
  if (platform === 'darwin') return execFileSync('/usr/sbin/sysctl', ['-n', 'kern.memorystatus_vm_pressure_level'],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 1000, maxBuffer: 256, env: { LANG: 'C' } }).trim()
  if (platform === 'linux') return readFileSync('/proc/meminfo', 'utf8')
  return freemem()
}

export function memoryPressure(platform = process.platform, read = readMemory): Pressure {
  try {
    const value = read(platform)
    if (platform === 'darwin') return value === '1' ? 'normal' : value === '2' || value === '4' ? 'pressure' : 'unknown'
    let available: number
    if (platform === 'linux' && typeof value === 'string') {
      const rows = value.split('\n').filter(row => row.startsWith('MemAvailable:'))
      const match = rows.length === 1 && /^MemAvailable:\s+(\d+)\s+kB\s*$/.exec(rows[0])
      if (!match) return 'unknown'
      available = Number(match[1]) * 1024
    } else if (platform === 'win32' && typeof value === 'number' && value > 0) {
      available = value
    } else return 'unknown'
    if (!Number.isSafeInteger(available)) return 'unknown'
    return available < 1024 ** 3 ? 'pressure' : 'normal'
  } catch { return 'unknown' }
}

export class PersonalTaskBusy extends Error {
  constructor(reason: string) { super(reason + '，本次工作尚未启动，请稍后重试。') }
}

/** Count mainlines, not RPCs or resident vendor processes. A pending dispatch pins its own place across handoff. */
export class PersonalTaskAdmission {
  private readonly work = new Map<string, { running: boolean; pending: number }>()

  constructor(
    private readonly limit: () => number,
    private readonly sample: () => Pressure = memoryPressure,
    private readonly hasMainlineShell?: (workerId: string) => Promise<boolean>,
  ) {}

  get count(): number { return this.work.size }

  checkPressure(): void {
    const pressure = this.sample()
    if (pressure === 'pressure') throw new PersonalTaskBusy('当前电脑内存紧张')
    if (pressure === 'unknown') console.warn('[personal-task] 暂时无法读取系统内存压力，仍限制同时工作的主任务数。')
  }

  observe(workerId: string, running: boolean): void {
    const entry = this.work.get(workerId)
    if (entry) entry.running = running
    if (!running && !entry?.pending) this.work.delete(workerId)
    if (running && !entry) this.work.set(workerId, { running, pending: 0 })
  }

  async observeBuiltinIdle(workerId: string): Promise<void> {
    // An idle model may still own shell work. A fork or a child alone does not occupy this place.
    try { this.observe(workerId, await this.hasMainlineShell?.(workerId) ?? false) }
    catch { console.warn('[personal-task] 暂时无法核实主任务的后台命令，保留原并发占用。') }
  }

  async run<T>(workerId: string, action: () => Promise<T>, accepted = false): Promise<T> {
    let entry = this.work.get(workerId)
    if (!entry) {
      if (!accepted) {
        if (this.count >= this.limit()) throw new PersonalTaskBusy('同时工作的主任务已达到上限')
        this.checkPressure()
      }
      entry = { running: false, pending: 0 }
      this.work.set(workerId, entry)
    }
    entry.pending++
    try { return await action() }
    catch (error) {
      if ((error as { code?: string } | null)?.code === 'OUTCOME_UNKNOWN') entry.running = true
      throw error
    } finally {
      if (--entry.pending === 0 && !entry.running) this.work.delete(workerId)
    }
  }
}
