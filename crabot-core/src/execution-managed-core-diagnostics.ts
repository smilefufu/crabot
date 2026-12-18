import fs from 'node:fs'
import path from 'node:path'
import type { LinuxExecutionManagedCoreDiagnostic } from './execution-managed-core-types.js'
import { controlUuid } from './execution-control-protocol.js'
import { PrivateExecutionJournal } from './private-execution-journal.js'

type Diagnostic = LinuxExecutionManagedCoreDiagnostic
interface Saved { at: string; diagnostic: Diagnostic; repair: string }
interface Snapshot { version: 1; entries: Saved[] }
const file = 'core-diagnostics.json', maximum = 262144, records = 100
const phases = ['idle', 'starting', 'running', 'stopping']
const reasons = ['NOT_READY', 'CAPACITY_WAIT', 'OUTCOME_UNKNOWN', 'DEADLINE_EXCEEDED', 'PERSISTENCE_FAILED', 'IDENTITY_UNVERIFIED', 'OPERATION_FAILED']
const repairs: Record<Diagnostic['stage'], string> = {
  verify_installation: '核对当前选中的完整 system 发行、文件清单及只读权限，使用匹配安装包修复后重新核验。',
  verify_capacity: '检查平台/本人已承诺额度、原控制位硬限额和未收口操作；额度不足先等待真实释放，不删除原记录或挤占兄弟实例。',
  prepare_parent: '检查原 control/helper 单元、原回收操作及实际内存占用；确认原操作收口后再重试，不强行缩额或放宽限额。',
  verify_programs: '核对固定 Node/controller/Core 的归属、路径和安装完整性，使用匹配发行修复，不能改为员工可写程序。',
  persist_starting: '检查管理员私有状态目录权限、可用空间和原数据库/journal；保留原库及备份，不建立空库或重复启动。',
  dispatch_start: '先检查原 transient 单元和控制进程是否已出现；未确认前保留 starting，不再次派发启动。',
  observe_controller: '核对原单元、controller 的 UID/程序/进程代际及控制组限额；不能根据同名进程补造原身份。',
  persist_controller: '检查 Root 私有状态写入条件；原 controller 可能已运行，原身份尚未可靠保存，不授予准备/业务权限。',
  observe_core: '查看本人 system-control/system-startup.log 和原 controller 单元，核对安装、启动前检查及 Core 出生握手；等待超时本身不证明唯一根因。',
  persist_running: '检查 Root 私有状态写入条件，原 Core 可能已运行；保留原启动记录，不再启动第二份。',
  persist_stopping: '检查 Root 私有状态写入条件；停止意图未确认落盘前不发送停止动作，不删除或重建原记录。',
  observe_original: '核对原 boot、InvocationID、控制组 inode 及进程代际；身份不符时不操作 replacement，先由管理员核验原启动。',
  dispatch_stop: '核对原单元是否已经停止；停止回执未知不能再次派发停止，后续只观察原效果。',
  observe_stopped: '检查原 controller 整树、原控制组和 transient 定义是否都已消失；未确认继续保留 stopping 和基础占用。',
  persist_idle: '原退出可能已核实，但收口状态未可靠保存；检查 Root 私有状态写入条件，保留原记录，不直接重启或重分配。',
}
const invalid = (): never => { throw new Error('Execution diagnostic unavailable') }

function diagnostic(value: Diagnostic): Diagnostic {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).sort().join(',') !== 'operation,phase,reason,stage,startup_id,uid'
    || !['start_core', 'stop_core'].includes(value.operation) || !phases.includes(value.phase)
    || !reasons.includes(value.reason) || !Object.prototype.hasOwnProperty.call(repairs, value.stage)
    || !Number.isSafeInteger(value.uid) || value.uid < 1 || value.uid > 0xfffffffe
    || value.startup_id !== null && !controlUuid(value.startup_id)) return invalid()
  return structuredClone(value)
}

function repair(value: Diagnostic): string {
  const unit = value.startup_id ? 'crabot-core-' + value.startup_id.replace(/-/g, '') + '.service' : 'crabot-execution.service'
  return repairs[value.stage] + '\n只读检查：systemctl show ' + unit + ' --property=MainPID,ControlGroup,Job,InvocationID\n'
    + '修复后先查状态，再显式重试原管理命令；不自动重做业务。'
}

function snapshot(value: Snapshot): Snapshot {
  if (!value || Object.keys(value).sort().join(',') !== 'entries,version' || value.version !== 1
    || !Array.isArray(value.entries) || value.entries.length > records) return invalid()
  const seen = new Set<number>()
  for (const entry of value.entries) {
    if (!entry || Object.keys(entry).sort().join(',') !== 'at,diagnostic,repair'
      || typeof entry.at !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(entry.at)
      || !Number.isFinite(Date.parse(entry.at))) return invalid()
    const item = diagnostic(entry.diagnostic)
    if (seen.has(item.uid) || entry.repair !== repair(item)) return invalid()
    seen.add(item.uid)
  }
  return structuredClone(value)
}

/** Private latest-failure log only. It cannot authorize work, prove exit or recover the resource ledger. */
export class ExecutionManagedCoreDiagnostics {
  private journal?: PrivateExecutionJournal<Snapshot>
  private current?: Snapshot
  private failed = false
  constructor(private readonly directory: string, private readonly assertOwner: () => void) {}

  get available(): boolean { return !this.failed }

  /** Never replace the caller's original operation result with a logging failure. */
  report = (input: Diagnostic): void => {
    if (this.failed) return
    try {
      this.assertOwner()
      const item = diagnostic(input)
      if (!this.journal) {
        try { fs.lstatSync(path.join(this.directory, file)) } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
          // Diagnostic creation is independent of execution-state initialization.
          PrivateExecutionJournal.initialize(this.directory, file, { version: 1, entries: [] })
        }
        this.journal = new PrivateExecutionJournal(this.directory, file, maximum)
        this.current = snapshot(this.journal.initial)
      }
      const next: Snapshot = { version: 1, entries: [...this.current!.entries.filter(entry => entry.diagnostic.uid !== item.uid),
        { at: new Date().toISOString(), diagnostic: item, repair: repair(item) }].slice(-records) }
      this.assertOwner();this.journal.write(next);this.current = next
    } catch { this.failed = true }
  }

  latest(uid: number): Saved | null {
    this.assertOwner()
    if (!Number.isSafeInteger(uid) || uid < 1 || uid > 0xfffffffe) return invalid()
    try { fs.lstatSync(path.join(this.directory, file)) } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw error
    }
    const value = snapshot(new PrivateExecutionJournal<Snapshot>(this.directory, file, maximum).initial)
    this.assertOwner();return value.entries.find(entry => entry.diagnostic.uid === uid) ?? null
  }
}
