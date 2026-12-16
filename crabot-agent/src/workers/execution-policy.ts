import { isStoragePermission, RuntimeRpcError } from 'crabot-shared'
import path from 'node:path'
import { realpathSync } from 'node:fs'
import type { ResolvedPermissions } from '../types.js'
import type { IncarnationHandle, WorkerImplId } from './types.js'
import { assertHostExecutionAllowed, installedPersonalExecutionPlatform, requiresManagedSystemExecution } from '../engine/execution-protection.js'

export function externalExecutionRestriction(impl: WorkerImplId): string | undefined {
  if (impl === 'builtin') return
  try {
    if (requiresManagedSystemExecution()) return '本版本 system mode 只支持内置 Worker，不提供外部执行器。'
    const platform = installedPersonalExecutionPlatform()
    if (platform) {
      const reason = platform === 'darwin'
        ? '当前 macOS 安装尚未核实外部 Worker 及其子进程的资源用量和退出回收。'
        : '此安装尚未核实外部 Worker 及全部子进程的资源限额、退出回收与执行器自身沙盒。'
      const coverage = impl === 'codex'
        ? 'Codex 的工作区写保护仍可能允许读取其他目录，命令联网与 MCP 的权限须分别核验。'
        : (platform === 'win32' ? 'Claude Code 在 Windows 上使用 Bash 沙盒需要 WSL2。' : 'Claude Code 的 Bash 沙盒限制命令写入和联网。')
          + '内置文件工具、钩子及本地 MCP 使用各自的权限。'
      return reason + '请使用内置 Worker。' + coverage
    }
  } catch { return '部署模式无法核验，外部 Worker 暂不可用。' }
}

export function assertOriginalExternalStop(impl: WorkerImplId, handle: IncarnationHandle,
  runtime: Pick<IncarnationHandle, 'worker_id' | 'incarnation_id' | 'seq'> | undefined, holdsNativeHandle: boolean): void {
  if (!holdsNativeHandle || !runtime || handle.impl !== impl || !handle.incarnation_id
    || runtime.incarnation_id !== handle.incarnation_id || runtime.seq !== handle.seq || runtime.worker_id !== handle.worker_id) {
    throw new RuntimeRpcError('OUTCOME_UNKNOWN', '无法核实原外部 Worker 的进程，已保留其退出责任。请在管理后台查看执行保护状态。')
  }
}

export function executionAdmission(impl: WorkerImplId, principal?: ResolvedPermissions | null, platform = process.platform): { status: 'allowed' | 'blocked' | 'unknown'; reasons: string[] } {
  const restriction = externalExecutionRestriction(impl)
  if (restriction) return { status: 'blocked', reasons: [restriction] }
  if (!principal) return { status: 'unknown', reasons: ['缺少可信主体授权'] }
  if (impl === 'builtin') return { status: 'allowed', reasons: [] }
  try { assertHostExecutionAllowed() } catch {
    return { status: 'blocked', reasons: ['该执行器的宿主运行条件未通过保护检查'] }
  }
  return externalWorkerPrincipalAdmission(principal, platform)
}

/** Business permission for a native CLI. Platform and process ownership are verified independently. */
export function externalWorkerPrincipalAdmission(principal: ResolvedPermissions, platform = process.platform): { status: 'allowed' | 'blocked'; reasons: string[] } {
  if (!isStoragePermission(principal.storage)) return { status: 'blocked', reasons: ['目录范围格式无法核验'] }
  const reasons: string[] = []
  if (!principal.tool_access.file_io || !principal.tool_access.shell) reasons.push('原生 CLI 需要 file_io 与 shell 授权')
  let fullHost = !!principal.storage && 'scope' in principal.storage && principal.storage.scope === 'all'
    && principal.storage.access === 'readwrite' && ['linux', 'darwin', 'win32'].includes(platform)
  if (!fullHost && (platform === 'linux' || platform === 'darwin') && principal.storage && 'workspace_path' in principal.storage) {
    try { fullHost = principal.storage?.access === 'readwrite' && path.isAbsolute(principal.storage.workspace_path) && realpathSync(principal.storage.workspace_path) === '/' } catch { /* Unverifiable scope is not admission. */ }
  }
  if (!fullHost) reasons.push('原生 CLI 需要显式全目录或可核实的 Linux/macOS 主机根目录读写范围；当前范围不受原生执行器约束')
  return { status: reasons.length ? 'blocked' : 'allowed', reasons }
}

export function assertExecutionPolicy(impl: WorkerImplId, principal?: ResolvedPermissions | null, newWorker = false): void {
  if (impl === 'builtin' && !newWorker) return
  const admission = executionAdmission(impl, principal)
  if (admission.status === 'allowed') return
  const code = admission.status === 'unknown' ? 'CAPABILITY_UNKNOWN' : 'EXECUTION_POLICY_UNSUPPORTED'
  throw Object.assign(new Error(`${code}: ${admission.reasons.join('；')}`), { code })
}
