import * as fs from 'node:fs/promises'
import { join } from 'node:path'
import type { Readable, Writable } from 'node:stream'
import { setTimeout as wait } from 'node:timers/promises'
import {
  encodeExecutionTerminalFrame,
  parseExecutionTerminalRequest,
  readExecutionTerminalFrames,
  type ExecutionTerminalRequest,
  type ExecutionTerminalResponse,
} from 'crabot-shared/dist/execution-terminal.js'
import { TmuxDriver, type TmuxProcessCarrier, type TmuxSession } from './driver.js'

const root = '/opt/crabot-runtime'
const entry = root + '/crabot-agent/dist/workers/tmux/managed-terminal-main.js'
const name = 'crabot-w-managed'
const workspace = '/workspace'
const inside = (dir: string, path: string): boolean => path === dir || path.startsWith(dir + '/')
const invalid = (): Error => new Error('INVALID_REQUEST')
const unknown = (): Error => new Error('OUTCOME_UNKNOWN')

interface OriginalTerminal {
  driver: TmuxDriver
  session: TmuxSession
  carrier: TmuxProcessCarrier
  socket: string
  inode: bigint
  device: bigint
  serverStart: string
  paneStart: string
}

async function start(request: Extract<ExecutionTerminalRequest, { operation: 'start' }>): Promise<OriginalTerminal> {
  const { argv, cwd, env } = request.workload
  const initial = await fs.realpath(process.cwd())
  const actual = await fs.realpath(cwd).catch(() => { throw invalid() })
  if (!inside(workspace, initial) || !inside(initial, actual) || !(await fs.stat(actual)).isDirectory() || argv[0].startsWith('-')) {
    throw invalid()
  }
  const privateDirectory = await fs.mkdtemp('/tmp/crabot-managed-tmux-')
  const directory = await fs.lstat(privateDirectory)
  if (!directory.isDirectory() || directory.uid !== process.getuid?.() || (directory.mode & 0o777) !== 0o700) throw unknown()
  const socket = join(privateDirectory, 'tmux.sock')
  const driver = new TmuxDriver({ tmuxBin: root + '/tmux/bin/tmux', commandTimeoutMs: 3000,
    privateScope: { socketPath: socket, libraryPath: root + '/tmux/lib' } })
  const session = await driver.newSession({ name, cwd: actual, argv, env })
  const carrier = await driver.readProcessCarrier(name)
  const stat = await fs.lstat(socket, { bigint: true })
  const [serverStart, paneStart] = await Promise.all([liveStart(carrier.server_pid), liveStart(carrier.pane_pid)])
  if (carrier.dead || !serverStart || !paneStart || !stat.isSocket() || stat.uid !== BigInt(directory.uid)) throw unknown()
  return { driver, session, carrier, socket, inode: stat.ino, device: stat.dev, serverStart, paneStart }
}

/** Exit observation in this Work PID namespace only. Never signal a bare PID. */
async function liveStart(pid: number): Promise<string | undefined> {
  let value: string
  try { value = await fs.readFile('/proc/' + pid + '/stat', 'utf8') } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    // procfs can lose the task after opening stat and before returning its bytes.
    if (code === 'ENOENT' || code === 'ESRCH') return
    throw error
  }
  const end = value.lastIndexOf(') ')
  const fields = value.slice(end + 2).trim().split(/\s+/)
  if (end < 0 || !value.startsWith(pid + ' (') || !/^[1-9][0-9]*$/.test(fields[19] ?? '')) throw unknown()
  return fields[0] === 'Z' ? undefined : fields[19]
}

async function assertSocket(terminal: OriginalTerminal): Promise<void> {
  const stat = await fs.lstat(terminal.socket, { bigint: true })
  if (!stat.isSocket() || stat.uid !== BigInt(process.getuid!()) || stat.ino !== terminal.inode || stat.dev !== terminal.device) {
    throw unknown()
  }
}

async function originalCarrier(terminal: OriginalTerminal): Promise<TmuxProcessCarrier | null> {
  const prior = terminal.carrier
  if (await liveStart(prior.server_pid) !== terminal.serverStart) {
    if (await liveStart(prior.pane_pid) === terminal.paneStart) throw unknown()
    return null
  }
  await assertSocket(terminal)
  const current = await terminal.driver.readProcessCarrier(name)
  if (current.session_id !== prior.session_id || current.pane_id !== prior.pane_id
    || current.server_pid !== prior.server_pid || current.pane_pid !== prior.pane_pid
    || (!current.dead && await liveStart(current.pane_pid) !== terminal.paneStart)) throw unknown()
  return current
}

async function retire(terminal: OriginalTerminal): Promise<void> {
  if (!(await originalCarrier(terminal))) return
  await terminal.driver.killSession(name)
  const deadline = Date.now() + 1500
  do {
    const [server, pane] = await Promise.all([liveStart(terminal.carrier.server_pid), liveStart(terminal.carrier.pane_pid)])
    if (server !== terminal.serverStart && pane !== terminal.paneStart) return
    await wait(25)
  } while (Date.now() < deadline)
  throw unknown()
}

async function run(input: Readable, output: Writable): Promise<number> {
  let terminal: OriginalTerminal | undefined
  let stopping = false
  let id = 0
  const deadline = setTimeout(() => input.destroy(unknown()), 10000)
  const reply = (bytes: Buffer) => new Promise<void>((resolve, reject) =>
    output.write(bytes, error => error ? reject(error) : resolve()))
  const send = (message: ExecutionTerminalResponse) => reply(encodeExecutionTerminalFrame(message))
  const error = (kind: Extract<ExecutionTerminalResponse, { ok: false }>['error']) => send({ id, ok: false, error: kind })
  try {
    for await (const frame of readExecutionTerminalFrames(input)) {
      id++
      if (id === 1) clearTimeout(deadline)
      let request: ExecutionTerminalRequest
      try {
        request = parseExecutionTerminalRequest(frame)
        if (request.id !== id || (request.operation === 'start') !== (id === 1)) throw invalid()
      } catch { await error('INVALID_REQUEST'); return 125 }
      try {
        if (request.operation === 'start') {
          terminal = await start(request)
          await send({ id, ok: true, result: { started: true } })
          continue
        }
        if (!terminal) throw unknown()
        if (request.operation === 'stop') {
          stopping = true
          await retire(terminal)
          await send({ id, ok: true, result: { retired: true } })
          return 0
        }
        const carrier = await originalCarrier(terminal)
        const alive = carrier !== null && !carrier.dead
        if (request.operation === 'readiness') {
          const readiness = alive ? await terminal.driver.getPasteReadiness(terminal.session) : { state: 'unknown' as const }
          await send({ id, ok: true, result: { readiness } })
          continue
        }
        if (request.operation === 'read') {
          const capture = alive ? await terminal.driver.capturePane(name) : undefined
          const viewport = { text: capture?.text ?? '', styled_text: capture?.styled_text ?? '',
            cursor: capture?.cursor ?? { x: 0, y: 0 }, alive: alive && capture?.dead === false }
          let bytes: Buffer
          try { bytes = encodeExecutionTerminalFrame({ id, ok: true, result: { viewport } }) }
          catch { await error('NOT_READY'); continue }
          await reply(bytes)
          continue
        }
        if (!alive || (request.operation === 'paste' && (await terminal.driver.getPasteReadiness(terminal.session)).state !== 'ready')) {
          await error('NOT_READY')
          continue
        }
        if (request.operation === 'paste') await terminal.driver.pasteText(name, request.text)
        else if (request.operation === 'keys') await terminal.driver.sendKeys(name, request.keys)
        else await terminal.driver.sendKeys(name, [request.operation === 'enter' ? 'Enter' : 'C-c'])
        await send({ id, ok: true, result: { accepted: true } })
      } catch (failure) {
        await error(failure instanceof Error && failure.message === 'INVALID_REQUEST' ? 'INVALID_REQUEST' : 'OUTCOME_UNKNOWN')
        return 125
      }
    }
    return 0
  } finally {
    clearTimeout(deadline)
    if (terminal && !stopping) await retire(terminal)
  }
}

/** This is an in-image entry. Root alone admits the Work domain and proves its retirement. */
async function main(): Promise<void> {
  if (process.platform !== 'linux' || !process.getuid?.() || process.argv.length !== 2 || process.argv[1] !== entry
    || process.env.CRABOT_SANDBOX !== '1') throw unknown()
  process.stdout.on('error', () => {})
  process.exitCode = await run(process.stdin, process.stdout)
}

if (require.main === module) void main().catch(() => {
  process.stdin.destroy()
  process.stderr.write('MANAGED_TERMINAL_FAILED\n')
  process.exitCode = 125
})
