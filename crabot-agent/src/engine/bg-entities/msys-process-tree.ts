import { execFile } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { promisify } from 'node:util'
import { buildChildEnv } from '../../core/runtime-env.js'
import { resolveBashPath } from '../../utils/resolve-bash-path.js'
import { terminateHostProcessTree } from '../host-process.js'

const execFileAsync = promisify(execFile)
const WIN_HELPER_TIMEOUT_MS = 5_000
const MAX_WIN_PID = 2_147_483_647

export interface MsysProcessMeta {
  readonly msysPid: number
  readonly msysPgid: number
  readonly msysRootWinpid: number
}

export interface MsysPsRow {
  readonly pid: number
  readonly ppid: number
  readonly pgid: number
  readonly winpid: number
  readonly command: string
}

export interface BgShellKillTarget {
  readonly pid: number
  readonly pgid: number
  readonly log_file?: string
  readonly msys_pgid?: number
  readonly msys_root_winpid?: number
}

export type ExecCommandFn = (
  file: string,
  args: ReadonlyArray<string>,
) => Promise<{ stdout: string; stderr: string }>

export interface WindowsMsysKillDeps {
  readonly resolveBashPath?: () => string | null
  readonly existsSync?: (targetPath: string) => boolean
  readonly execCommand?: ExecCommandFn
  readonly fallbackKill?: (pid: number) => void
}

export function msysPgidFileForLog(logFile: string): string {
  return logFile.replace(/\.log$/, '.msyspgid')
}

export function buildWindowsMsysMetadataSnippet(
  msysPgidFile: string,
  shSingleQuoteFn: (value: string) => string,
): string {
  return (
    `{ read -r __crabot_winpid < /proc/$$/winpid; } 2>/dev/null || __crabot_winpid=''\n` +
    `{ read -r __crabot_pgid < /proc/$$/pgid; } 2>/dev/null || __crabot_pgid=''\n` +
    `printf '%s %s %s\\n' "$$" "\${__crabot_pgid:-$$}" "$__crabot_winpid" > ${shSingleQuoteFn(msysPgidFile)} 2>/dev/null || true\n`
  )
}

function parsePositiveInt(token: string | undefined): number | null {
  if (!token || !/^\d+$/.test(token)) return null
  const num = Number.parseInt(token, 10)
  return Number.isSafeInteger(num) && num >= 1 && num <= MAX_WIN_PID ? num : null
}

export function parseMsysPgidFile(raw: string): MsysProcessMeta | null {
  const tokens = raw.trim().split(/\s+/)
  if (tokens.length < 3) return null
  const msysPid = parsePositiveInt(tokens[0])
  const msysPgid = parsePositiveInt(tokens[1])
  const msysRootWinpid = parsePositiveInt(tokens[2])
  if (msysPid === null || msysPgid === null || msysRootWinpid === null) return null
  return { msysPid, msysPgid, msysRootWinpid }
}

export async function readMsysPgidFileQuiet(file: string): Promise<MsysProcessMeta | null> {
  try {
    const raw = await fs.promises.readFile(file, 'utf8')
    return parseMsysPgidFile(raw)
  } catch {
    return null
  }
}

export function parseMsysPsOutput(stdout: string): MsysPsRow[] {
  const rows: MsysPsRow[] = []
  for (const rawLine of stdout.split(/\r?\n/)) {
    const trimmed = rawLine.trim()
    if (!trimmed) continue
    const match = trimmed.match(/^(?:[A-Za-z]\s+)?(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+\S+\s+\S+\s+\S+\s+(.+)$/)
    if (!match) continue
    const pid = parsePositiveInt(match[1])
    const ppid = parsePositiveInt(match[2])
    const pgid = parsePositiveInt(match[3])
    const winpid = parsePositiveInt(match[4])
    if (pid === null || ppid === null || pgid === null || winpid === null) continue
    rows.push({ pid, ppid, pgid, winpid, command: match[5].trim() })
  }
  return rows
}

export function resolveMsysCompanionBinary(
  bashPath: string | null,
  toolName: 'ps.exe' | 'kill.exe',
  existsSyncFn: (targetPath: string) => boolean = fs.existsSync,
): string | null {
  if (!bashPath) return null
  const dir = path.win32.dirname(bashPath)
  const candidates = [
    path.win32.join(dir, toolName),
    path.win32.join(dir, '..', 'usr', 'bin', toolName),
  ]
  for (const candidate of candidates) {
    if (existsSyncFn(candidate)) return candidate
  }
  return null
}

export function selectMsysKillTargets(
  rows: ReadonlyArray<MsysPsRow>,
  target: { readonly rootPid: number; readonly msysPgid: number; readonly msysRootWinpid: number },
): { verified: boolean; msysPids: number[]; winPids: number[] } {
  const verified = rows.some((row) => row.pgid === target.msysPgid && row.winpid === target.msysRootWinpid)
  if (!verified) {
    return { verified: false, msysPids: [], winPids: [target.rootPid] }
  }

  const msysPidSet = new Set<number>()
  const winPidSet = new Set<number>()
  for (const row of rows) {
    if (row.pgid === target.msysPgid) {
      msysPidSet.add(row.pid)
      winPidSet.add(row.winpid)
    }
  }

  let added = true
  while (added) {
    added = false
    for (const row of rows) {
      if (msysPidSet.has(row.ppid) && !msysPidSet.has(row.pid)) {
        msysPidSet.add(row.pid)
        winPidSet.add(row.winpid)
        added = true
      }
    }
  }

  winPidSet.add(target.rootPid)
  return {
    verified: true,
    msysPids: [...msysPidSet],
    winPids: [...winPidSet],
  }
}

async function defaultExecCommand(file: string, args: ReadonlyArray<string>): Promise<{ stdout: string; stderr: string }> {
  const res = await execFileAsync(file, [...args], {
    env: buildChildEnv({ LC_ALL: 'C' }),
    windowsHide: true,
    timeout: WIN_HELPER_TIMEOUT_MS,
  })
  return { stdout: res.stdout, stderr: res.stderr }
}

export async function terminateWindowsMsysShellTree(
  target: BgShellKillTarget,
  deps?: WindowsMsysKillDeps,
): Promise<void> {
  const execFn = deps?.execCommand ?? defaultExecCommand
  const fallback = deps?.fallbackKill ?? ((pid: number) => terminateHostProcessTree(pid, 3000))
  const existsFn = deps?.existsSync ?? fs.existsSync
  const bashPath = (deps?.resolveBashPath ?? resolveBashPath)()

  let msysPgid = target.msys_pgid
  let msysRootWinpid = target.msys_root_winpid
  if ((msysPgid === undefined || msysRootWinpid === undefined) && target.log_file) {
    const fileMeta = await readMsysPgidFileQuiet(msysPgidFileForLog(target.log_file))
    if (fileMeta) {
      msysPgid = msysPgid ?? fileMeta.msysPgid
      msysRootWinpid = msysRootWinpid ?? fileMeta.msysRootWinpid
    }
  }

  const psBin = resolveMsysCompanionBinary(bashPath, 'ps.exe', existsFn)
  const killBin = resolveMsysCompanionBinary(bashPath, 'kill.exe', existsFn)

  if (msysPgid !== undefined && msysRootWinpid !== undefined && psBin) {
    try {
      const { stdout } = await execFn(psBin, ['-a'])
      const rows = parseMsysPsOutput(stdout)
      const selected = selectMsysKillTargets(rows, {
        rootPid: target.pid,
        msysPgid,
        msysRootWinpid,
      })
      if (selected.verified) {
        if (killBin && selected.msysPids.length > 0) {
          await execFn(killBin, ['-9', ...selected.msysPids.map(String)]).catch(() => undefined)
        }
        for (const winPid of selected.winPids) {
          await execFn('taskkill', ['/F', '/T', '/PID', String(winPid)]).catch(() => undefined)
        }
        return
      }
    } catch {
      // Safe fallback below.
    }
  }

  fallback(target.pid)
}
