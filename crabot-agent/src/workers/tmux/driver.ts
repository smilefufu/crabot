/**
 * TmuxDriver — 驱动 tmux 会话的最小封装,供外部 CLI worker adapter(claude-code/codex)复用。
 *
 * newSession 把 `new-session` 与 `pipe-pane` 合并进同一次 tmux 调用(用 `;` 分隔的批处理),
 * 而不是发两条独立的进程调用。原因:pipe-pane 只捕获挂上之后的新输出,不补历史;pane 内命令
 * 一旦创建就可能立即产生输出(如 `echo`),两次独立调用之间的进程启动开销就足以让这段输出在
 * pipe-pane 挂上前漏掉。批处理让 tmux server 在同一事务内背靠背执行两条子命令,消除这个竞态。
 */
import { execFile, spawn } from 'node:child_process'
import { promisify } from 'node:util'
import * as fs from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { buildChildEnv, CORE_AGENT_RUNTIME_BEARER_ENV, scrubChildEnv } from '../../core/runtime-env.js'
import { assertHostExecutionAllowed } from '../../engine/execution-protection.js'
import os from 'node:os'
import { join, dirname } from 'node:path'
import type { WorkerProcessIdentity } from 'crabot-shared'
import { isTerminalControlKey } from 'crabot-shared/dist/terminal-control-key.js'
import { CODEX_ADMIN_PROVIDER_KEY_ENV } from 'crabot-shared/dist/agent-worker-terminal.js'
import { currentWorkerLaunch } from '../harness/personal-worker-presence.js'
import { originalExecutionRestriction } from '../execution-policy.js'
import type { IncarnationHandle, WorkerImplId } from '../types.js'
import { buildScrubbedChildEnv } from '../connections/secret-env.js'
import {
  appendTmuxControlDiagnostic,
  controlMonitorPipeCommand,
  createTmuxControlEndpoint,
  readTmuxControlState,
  removeTmuxControlEndpoint,
  type PasteReadiness,
  type TmuxControlEndpoint,
} from './control-monitor.js'

const execFileAsync = promisify(execFile)

/** tmux client commands must never hold a Manager tool open indefinitely. */
export const DEFAULT_TMUX_COMMAND_TIMEOUT_MS = 15_000
const CARRIER_CHANGED = 'crabot-worker-unverified-' + randomUUID()
// tmux replaces tabs with underscores outside UTF-8 locales. No valid identity field contains a pipe.
const CARRIER_FORMAT = '#{session_name}|#{session_id}|#{pane_id}|#{pane_pid}|#{pane_dead}|#{pid}'

function normalizedPaneTerm(value: string | undefined): string {
  const term = value?.trim()
  return term && term.toLowerCase() !== 'dumb' ? term : 'xterm-256color'
}

export type TmuxSessionSpec = {
  name: string // 约定 crabot-w-<worker_id>-<seq>
  cwd: string
  env?: Record<string, string>
  /** Durable lifecycle log for the control monitor; raw pane output is never persisted here. */
  control_log_path?: string
} & ({ command: string; argv?: never } | { argv: readonly string[]; command?: never })

export interface PaneSnapshot {
  text: string
  /** Raw viewport with terminal styling, used only for local TUI classification. */
  styled_text?: string
  /** Current tmux cursor location, zero-based display columns/rows. */
  cursor?: { readonly x: number; readonly y: number }
  /** tmux 已用自己的 dead-pane 提示替换 viewport，text 不再是 worker 画面。 */
  dead?: boolean
  captured_at?: string
}

/** Internal carrier metadata only; a dead pane's PID is never a new process target. */
export interface TmuxProcessCarrier {
  readonly session_name: string
  readonly session_id: string
  readonly pane_id: string
  readonly pane_pid: number
  readonly dead: boolean
  readonly server_pid: number
}

export type TmuxSession = TmuxControlEndpoint & {
  /** 仅在 adapter 已持久化可重建 meta 后调用，避免无主 dead pane。 */
  enableRemainOnExit?: () => Promise<void>
}

interface PrivateStart {
  command: string[]
  handoff(original: TmuxProcessCarrier, env: Record<string, string>, verify: () => Promise<WorkerProcessIdentity>): Promise<void>
  close(): Promise<void>
}

const PRIVATE_WORKER_KEYS = [CODEX_ADMIN_PROVIDER_KEY_ENV, 'ANTHROPIC_AUTH_TOKEN', 'CRABOT_TOKEN', 'CRABOT_COMPUTER_USE_TOKEN']
export function privateWorkerStart(env: Record<string, string>): boolean {
  return !!currentWorkerLaunch() && PRIVATE_WORKER_KEYS.some(key => key in env)
}

type OriginalTerminal = (name: string) => Promise<TmuxProcessCarrier | null | undefined>

export class TmuxDriver {
  private readonly original?: OriginalTerminal
  private readonly tmuxBin: string
  private readonly commandTimeoutMs: number
  private readonly privateScope?: { socketPath: string; libraryPath: string }

  constructor(opts?: {
    original?: OriginalTerminal
    tmuxBin?: string
    commandTimeoutMs?: number
    privateScope?: { socketPath: string; libraryPath: string }
  }) {
    this.original = opts?.original
    this.tmuxBin = opts?.tmuxBin ?? 'tmux'
    this.commandTimeoutMs = opts?.commandTimeoutMs ?? DEFAULT_TMUX_COMMAND_TIMEOUT_MS
    this.privateScope = opts?.privateScope
    if (!Number.isFinite(this.commandTimeoutMs) || this.commandTimeoutMs <= 0) {
      throw new Error('TmuxDriver commandTimeoutMs must be a positive finite number')
    }
  }

  static originalRestriction(terminal: TmuxDriver, impl: WorkerImplId, handle: IncarnationHandle) {
    return originalExecutionRestriction(impl, async () => {
      if (handle.impl !== impl || !handle.incarnation_id) return false
      const name = `crabot-w-${handle.worker_id}-${handle.seq}`
      // The original owner checks the live server, pane, PID, start time and account.
      const verified = await terminal.original?.(name)
      return verified?.session_name === name
    })
  }

  async available(): Promise<boolean> {
    try {
      assertHostExecutionAllowed()
      await this.run(['-V'])
      return true
    } catch {
      return false
    }
  }

  async newSession(spec: TmuxSessionSpec): Promise<TmuxSession> {
    assertHostExecutionAllowed()
    const controlEndpoint = await createTmuxControlEndpoint()

    // Registered personal tools receive model, task or desktop credentials only after the pane is verified.
    // pane 基础环境继承自 tmux server（宿主 shell 的 ANTHROPIC_API_KEY 等会原样进 pane
    //    并发往第三方 endpoint，§6.5 要求显式 scrub）→ wrapper 用 `env -i` 从 scrub 后的
    //    allowlist 基础重建（buildScrubbedChildEnv）再叠加本次连接注入。
    const envEntries = Object.entries(scrubChildEnv(spec.env ?? {}))
    const merged: Record<string, string> = {
      ...buildScrubbedChildEnv(),
      ...Object.fromEntries(envEntries),
    }
    if (this.privateScope) {
      delete merged.TMUX
      delete merged.TMUX_PANE
      delete merged.LD_LIBRARY_PATH
    }
    // `env -i` drops tmux's own pane TERM. A detached Module Manager commonly
    // has TERM=dumb, which makes Codex stop for an interactive confirmation.
    merged.TERM = normalizedPaneTerm(merged.TERM ?? process.env.TERM)
    const opening = currentWorkerLaunch()
    const envArgs: string[] = ['-e', CORE_AGENT_RUNTIME_BEARER_ENV + '=']
    const pipeCmd = controlMonitorPipeCommand(controlEndpoint, spec.control_log_path)
    let wrapperDir: string | undefined, start: PrivateStart | undefined, sessionCreated = false
    try {
      let command: string[]
      if (opening && privateWorkerStart(merged)) {
        if (!spec.argv) throw this.invalidCarrier()
        delete merged.NODE_OPTIONS
        const startup = require('../../../../scripts/lib/personal-worker-start.cjs')
        const original: PrivateStart = await startup.prepare(join(dirname(controlEndpoint.socket_path), 'start.sock'), spec.argv)
        start = original
        command = original.command
      } else {
        wrapperDir = await fs.mkdtemp(join(os.tmpdir(), 'crabot-tmux-env-'))
        await fs.chmod(wrapperDir, 0o700)
        const wrapperPath = join(wrapperDir, 'env.sh')
        // ① `env -i` 在 tmux 命令行（argv 只有 wrapper 路径，无任何值）；② export 行只在
        // wrapper 文件里（0600），连 env 进程 argv 的瞬时窗口都没有（R12）；③ pane 自删除
        //（newSession 返回即删会赶在 exec 之前——竞态实证）。
        const lines = Object.entries(merged).map(([key, value]) => `export ${key}=${shQuote(value)}`)
        const paneCommand = spec.argv ? spec.argv.map(shQuote).join(' ') : spec.command
        await fs.writeFile(
          wrapperPath,
          `#!/bin/sh
rm -f -- "$0"
rmdir -- "$(dirname "$0")" 2>/dev/null
${lines.join('\n')}
exec ${paneCommand}
`,
          // 内层 exec：pane 的最终进程是真实命令本身（pane_current_command/liveness 依赖）
          { mode: 0o600 },
        )
        // Multiple argv entries make scoped tmux start env directly. The script
        // then execs the CLI in the original pane PID without a shell parent.
        command = this.privateScope
          ? ['/usr/bin/env', '-i', '/bin/sh', wrapperPath]
          : [`env -i sh ${shQuote(wrapperPath)}`]
      }
      assertHostExecutionAllowed()
      if (opening) await opening.dispatch()
      const { stdout } = await this.run([
        'new-session',
        ...(opening ? ['-P', '-F', CARRIER_FORMAT] : []),
        '-d',
        '-s',
        spec.name,
        ...(this.privateScope ? ['-x', '80', '-y', '24'] : []),
        '-c',
        spec.cwd,
        ...envArgs,
        ...command,
        ';',
        'pipe-pane',
        '-o',
        '-t',
        spec.name,
        pipeCmd,
      ])
      if (opening) {
        const original = this.parseProcessCarrier(spec.name, stdout)
        await opening.bindTmux(this, original)
        if (start) {
          await start.handoff(original, merged, () => opening.verifyRecipient(this, original))
          await start.close()
          start = undefined
        }
      }
      sessionCreated = true
      await appendTmuxControlDiagnostic(spec.control_log_path, 'pipe_attached', {
        session_name: spec.name,
        pane_pipe: await this.panePipe(spec.name),
      })
      return {
        ...controlEndpoint,
        enableRemainOnExit: async () => {
          try {
            const target = await this.original?.(spec.name)
            if (target === null) return
            if (target) {
              await this.guarded(target, 'set-option -w -t ' + target.pane_id + ' remain-on-exit on')
              return
            }
            await this.run([
              'set-option',
              '-w',
              '-t',
              spec.name,
              'remain-on-exit',
              'on',
            ])
          } catch (error) {
            // meta 已经持久化，但 pane 可能恰好在这一步之前自行退出；目标已消失时让
            // adapter 接管那份 meta 并按 exited 收口，不能把这条正常竞态当成 spawn 失败。
            if (!(await this.hasSession(spec.name))) return
            throw error
          }
        },
      }
    } finally {
      // 成功：wrapper 由 pane 自删除（rm -f $0），本进程不动它（newSession 返回时 pane
      // 可能尚未 exec，提前删目录会让 session 秒退——实测竞态）。
      // 失败：pane 永远不会起来，清掉孤儿 wrapper 目录。
      await start?.close()
      if (!sessionCreated) {
        if (wrapperDir) await fs.rm(wrapperDir, { recursive: true, force: true }).catch(() => {})
        await removeTmuxControlEndpoint(controlEndpoint)
      }
    }
  }

  /**
   * 整段 text 当一条消息注入,走 bracketed paste 路径,而不是逐行 send-keys -l + Enter。
   * 后者对每一行都发一个 Enter,cc/codex TUI 收到 Enter 会把当前行当完整消息立即提交——
   * 多行 prompt(任务简报:标题+背景+验收,多行是常态)第一行就被提交、其余逐条进队列,
   * 语义碎裂。改法:load-buffer 从 stdin 读入整段文本(不经 shell 参数,注入安全)存进一个
   * 临时命名的 buffer,paste-buffer -p 触发 bracketed paste(目标程序若已请求 bracketed
   * paste,tmux 会用 \x1b[200~ ... \x1b[201~ 包裹这段内容,程序会把它当"粘贴的一整块",
   * 内部换行不当提交触发;未请求的程序则原样收到内容,行为等同直接输入),-r 禁用默认的
   * LF→CR 替换以保留原始换行符,-d 用完即删避免 buffer 堆积。最后单独发一个真实 Enter 提交
   * 整条消息。单行文本也走同一路径,不再区分单行/多行。
   */
  async sendText(name: string, text: string): Promise<void> {
    await this.pasteText(name, text)
    assertHostExecutionAllowed()
    await this.sendKeys(name, ['Enter'])
  }

  /** Paste exactly one buffer and deliberately do not commit it. */
  async pasteText(name: string, text: string): Promise<void> {
    if (text.length === 0) return
    assertHostExecutionAllowed()
    const bufferName = `crabot-sendtext-${randomUUID()}`
    const target = await this.original?.(name)
    if (target === null || target?.dead) throw this.invalidCarrier()
    try {
      await this.loadBufferFromStdin(bufferName, text, target)
      if (target) return
      assertHostExecutionAllowed()
      await this.run(['paste-buffer', '-p', '-r', '-d', '-b', bufferName, '-t', name])
    } catch (error) {
      await this.run(['delete-buffer', '-b', bufferName]).catch(() => {})
      throw error
    }
  }

  /** Capture only the current viewport. */
  async capturePane(name: string): Promise<PaneSnapshot> {
    const target = await this.original?.(name)
    if (target === null) throw this.invalidCarrier()
    const capture = async (args: string[], format?: string) => {
      if (target) {
        const command = [...args, '-t', target.pane_id, ...(format ? ["'" + format + "'"] : [])]
        return this.guarded(target, command.join(' '))
      }
      return (await this.run([...args, '-t', name, ...(format ? [format] : [])])).stdout
    }
    const [plain, styled, cursor] = await Promise.all([
      capture(['capture-pane', '-p', '-J']),
      capture(['capture-pane', '-p', '-e']).catch(() => undefined),
      capture(['display-message', '-p'], '#{cursor_x},#{cursor_y}').catch(() => undefined),
    ])
    // The pane can exit while capture-pane is in flight. Check after capture so
    // tmux's replacement dead-pane text never masquerades as a live viewport.
    const dead = !(await this.isAlive(name))
    const coordinates = cursor?.trim().match(/^(\d+),(\d+)$/)
    return {
      text: plain,
      ...(styled !== undefined ? { styled_text: styled } : {}),
      ...(coordinates ? { cursor: { x: Number(coordinates[1]), y: Number(coordinates[2]) } } : {}),
      dead,
    }
  }

  async sendKeys(name: string, keys: string[]): Promise<void> {
    const target = await this.original?.(name)
    if (target === null || target?.dead) throw this.invalidCarrier()
    if (target) {
      // A supported raw key may itself be a command separator or quote in tmux's command language.
      if (keys.some(key => !isTerminalControlKey(key))) throw this.invalidCarrier()
      const quoted = keys.map(key => '"' + key.replace(/[^a-z0-9-]/gi, c => '\\' + c.charCodeAt(0).toString(8).padStart(3, '0')) + '"')
      await this.guarded(target, 'send-keys -t ' + target.pane_id + ' -- ' + quoted.join(' '))
      return
    }
    await this.run(['send-keys', '-t', name, ...(this.privateScope ? ['--'] : []), ...keys])
  }

  async isAlive(name: string): Promise<boolean> {
    const target = await this.original?.(name)
    if (target !== undefined) return !!target && !target.dead
    try {
      const { stdout } = await this.run(['display-message', '-p', '-t', name, '#{pane_dead}'])
      return stdout.trim() === '0'
    } catch {
      return false
    }
  }

  private async hasSession(name: string): Promise<boolean> {
    const target = await this.original?.(name)
    if (target !== undefined) return target !== null
    try {
      await this.run(['has-session', '-t', name])
      return true
    } catch {
      return false
    }
  }

  async getPasteReadiness(endpoint: TmuxControlEndpoint): Promise<PasteReadiness> {
    return readTmuxControlState(endpoint)
  }

  // tmux can reuse both IDs after a server restart. Recheck inside the command that acts on
  // the pane, including the server PID. Only validated IDs, generated buffer names and fixed commands enter it.
  private guardedArgs(target: TmuxProcessCarrier, command: string): string[] {
    const observed = '#{pid}.#{pane_pid}.#{session_name}.#{session_id}.#{pane_id}.#{pane_dead}'
    const expected = [target.server_pid, target.pane_pid, target.session_name, target.session_id, target.pane_id, Number(target.dead)].join('.')
    return ['-N', 'if-shell', '-F', '-t', target.pane_id, '#{==:' + observed + ',' + expected + '}',
      command, 'display-message -p ' + CARRIER_CHANGED]
  }

  private async guarded(target: TmuxProcessCarrier, command: string): Promise<string> {
    const { stdout } = await this.run(this.guardedArgs(target, command), true)
    if (stdout.trim() === CARRIER_CHANGED) throw this.invalidCarrier()
    return stdout
  }

  private async paneField(name: string, field: string): Promise<string | null> {
    const target = await this.original?.(name)
    if (target === null) return null
    if (target) {
      const result = await this.guarded(target, "display-message -p -t " + target.pane_id + " '#{" + field + "}'")
      return result.trim() || null
    }
    try {
      const { stdout } = await this.run(['display-message', '-p', '-t', name, '#{' + field + '}'])
      return stdout.trim() || null
    } catch {
      return null
    }
  }

  async paneCommand(name: string): Promise<string | null> {
    return this.paneField(name, 'pane_current_command')
  }

  async panePipe(name: string): Promise<string | null> {
    return this.paneField(name, 'pane_pipe')
  }

  /** No prefix selection, full-server enumeration or terminal contents. Not stop/ownership proof. */
  async readProcessCarrier(name: string): Promise<TmuxProcessCarrier> {
    if (!/^crabot-w-[A-Za-z0-9_-]+$/.test(name)) throw this.invalidCarrier()
    const { stdout } = await this.run(['list-panes', '-s', '-t', '=' + name, '-F', CARRIER_FORMAT])
    return this.parseProcessCarrier(name, stdout)
  }

  private invalidCarrier(): Error {
    return Object.assign(new Error('执行器tmux载体无法唯一核验，已保留维护保护。'), { code: 'WORKER_CARRIER_UNVERIFIED' })
  }

  private parseProcessCarrier(name: string, stdout: string): TmuxProcessCarrier {
    const lines = stdout.replace(/\r?\n$/, '').split(/\r?\n/)
    if (lines.length !== 1) throw this.invalidCarrier()
    const fields = lines[0].split('|')
    const pid = (value: string) => /^[1-9][0-9]*$/.test(value) && Number.isSafeInteger(Number(value)) && Number(value) <= 2147483647
    if (fields.length !== 6 || fields[0] !== name || !/^\$[0-9]+$/.test(fields[1]) || !/^%[0-9]+$/.test(fields[2])
      || !pid(fields[3]) || !['0', '1'].includes(fields[4]) || !pid(fields[5])) throw this.invalidCarrier()
    return Object.freeze({ session_name: name, session_id: fields[1], pane_id: fields[2], pane_pid: Number(fields[3]),
      dead: fields[4] === '1', server_pid: Number(fields[5]) })
  }

  /** Exact observation only; null is not an exit/ownership proof and never bypasses legacy evidence checks. */
  async readOptionalProcessCarrier(name: string): Promise<TmuxProcessCarrier | null> {
    const invalid = () => Object.assign(new Error('执行器tmux载体状态无法核验，已保留维护保护。'), { code: 'WORKER_CARRIER_UNVERIFIED' })
    if (!/^crabot-w-[A-Za-z0-9_-]+$/.test(name)) throw invalid()
    let presence: { stdout: string; stderr: string }
    try {
      presence = await this.run(['-N', 'has-session', '-t', '=' + name], true)
    } catch (error) {
      const result = error as { code?: unknown; signal?: unknown; killed?: unknown; stdout?: unknown; stderr?: unknown }
      const message = typeof result.stderr === 'string' ? result.stderr.trim() : ''
      const absent = message === `can't find session: ${name}` || message === `can't find session: =${name}`
        || /^no server running on [^\r\n]+$/.test(message)
        || /^error connecting to [^\r\n]+ \(No such file or directory\)$/.test(message)
      if (result.code === 1 && result.signal == null && result.killed !== true && result.stdout === '' && absent) return null
      throw error
    }
    if (presence.stdout !== '' || presence.stderr !== '') throw invalid()
    return this.readProcessCarrier(name)
  }

  async killSession(name: string): Promise<void> {
    const target = await this.original?.(name)
    if (target === null) return
    if (target) {
      await this.guarded(target, 'kill-pane -t ' + target.pane_id)
      return
    }
    try {
      await this.run(['kill-session', '-t', name])
    } catch {
      // 幂等:会话不存在时不抛错
    }
  }

  private run(args: string[], cLocale = false): Promise<{ stdout: string; stderr: string }> {
    const env = this.clientEnv(args[0] === '-N' && !!this.original)
    return execFileAsync(this.tmuxBin, this.clientArgs(args), {
      env: cLocale ? { ...env, LC_ALL: 'C', LANG: 'C' } : env,
      timeout: this.commandTimeoutMs,
      killSignal: 'SIGKILL',
    })
  }

  private clientArgs(args: string[]): string[] {
    return this.privateScope ? ['-f', '/dev/null', '-S', this.privateScope.socketPath, ...args] : args
  }

  private clientEnv(registered = false): Record<string, string> {
    if (registered || currentWorkerLaunch()) {
      // The first client can create a long-lived tmux server. Do not inherit the caller's execution environment.
      const env: Record<string, string> = {}
      for (const key of ['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LC_ALL', 'TERM', 'TMPDIR', 'TMUX_TMPDIR']) {
        const value = process.env[key]
        if (value !== undefined) env[key] = value
      }
      if (this.privateScope) env.LD_LIBRARY_PATH = this.privateScope.libraryPath
      return env
    }
    return this.privateScope
      ? buildChildEnv({ LD_LIBRARY_PATH: this.privateScope.libraryPath, TMUX: undefined, TMUX_PANE: undefined })
      : buildChildEnv()
  }

  /** `tmux load-buffer -b <name> -` 从 stdin 灌入内容,不把文本经过 shell 参数或临时文件。 */
  private loadBufferFromStdin(bufferName: string, content: string, target?: TmuxProcessCarrier): Promise<void> {
    return new Promise((resolve, reject) => {
      const args = target ? this.guardedArgs(target,
        'load-buffer -b ' + bufferName + ' - ; paste-buffer -p -r -d -b ' + bufferName + ' -t ' + target.pane_id,
      ) : ['load-buffer', '-b', bufferName, '-']
      const child = spawn(this.tmuxBin, this.clientArgs(args), { env: this.clientEnv(!!target) })
      let refused = false
      if (target) child.stdout.on('data', () => { refused = true })
      let stderr = ''
      let settled = false
      let timer: ReturnType<typeof setTimeout>
      const finish = (error?: Error) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        if (error) reject(error)
        else resolve()
      }
      timer = setTimeout(() => {
        child.kill('SIGKILL')
        finish(new Error(`tmux load-buffer timed out after ${this.commandTimeoutMs}ms`))
      }, this.commandTimeoutMs)
      timer.unref?.()
      child.stderr.on('data', (chunk: Buffer) => {
        stderr += chunk.toString('utf-8')
      })
      child.on('error', (error) => finish(error))
      child.stdin.on('error', (error) => finish(error))
      child.on('close', (code) => {
        if (refused) finish(this.invalidCarrier())
        else if (code === 0) finish()
        else finish(new Error(`tmux load-buffer exited with code ${code}: ${stderr}`))
      })
      try {
        child.stdin.write(content)
        child.stdin.end()
      } catch (error) {
        finish(error instanceof Error ? error : new Error(String(error)))
      }
    })
  }
}

function shQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}
