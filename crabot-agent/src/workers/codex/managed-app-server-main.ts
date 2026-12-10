import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readFileSync, realpathSync, statSync } from 'node:fs'
import type { Readable, Writable } from 'node:stream'
import { TextDecoder } from 'node:util'
import { CODEX_ADMIN_PROVIDER_KEY_ENV, managedWorkerExecutable } from 'crabot-shared/dist/agent-worker-terminal.js'
import { encodeExecutionFrame, readExecutionFrames } from 'crabot-shared/dist/execution-frames.js'
import { isManagedCodexId, parseManagedCodexRequest, type ManagedCodexObservation,
  type ManagedCodexOperation, type ManagedCodexResponse } from 'crabot-shared/dist/managed-codex-session.js'

type JsonObject = Record<string, unknown>
type NativeId = string | number
type Observation = ManagedCodexObservation
type Result = Extract<ManagedCodexResponse, { ok: true }>['result']
const workspace = '/workspace'
const home = '/run/crabot-worker'
// Includes a bounded 24 MiB MCP message and its native notification envelope inside this Work.
const maxNativeLine = 32 * 1024 * 1024
const replyMs = 8_000
const invalid = () => new Error('INVALID_REQUEST')
const notReady = () => new Error('NOT_READY')
const unknown = () => new Error('OUTCOME_UNKNOWN')

function object(value: unknown): JsonObject {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as JsonObject : {}
}
function nativeId(value: unknown): value is NativeId {
  return typeof value === 'string' && value.length > 0 && value.length <= 128
    || typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}
function send(stream: Writable, bytes: Buffer): Promise<void> {
  if (!stream.writable) return Promise.reject(unknown())
  return new Promise((resolve, reject) => {
    stream.write(bytes, error => error ? reject(unknown()) : resolve())
  })
}
async function within<T>(promise: Promise<T>, waitMs: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  try {
    return await Promise.race([promise, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(unknown()), waitMs)
    })])
  } finally { clearTimeout(timer) }
}

class NativeAppServer {
  private sequence = 0
  private failure = false
  private waiting?: { id: number; receive: (value: unknown) => void; fail: (error: Error) => void;
    observe?: (value: JsonObject) => Promise<void> }
  private readonly exited: Promise<number | null>

  constructor(private readonly child: ChildProcessWithoutNullStreams, private readonly event: (value: JsonObject) => Promise<void>) {
    this.exited = new Promise(resolve => {
      child.once('close', code => { this.fail(); resolve(code) })
      child.once('error', () => { this.fail(); resolve(null) })
    })
    child.stdin.on('error', () => this.fail())
    child.stderr.resume()
    void this.consume().catch(() => this.fail())
  }

  assertAlive(): void {
    if (this.failure) throw unknown()
  }

  async call(method: string, params: JsonObject, observe?: (value: JsonObject) => Promise<void>): Promise<JsonObject> {
    this.assertAlive()
    if (this.waiting) throw unknown()
    const id = ++this.sequence
    const received = new Promise<unknown>((receive, fail) => { this.waiting = { id, receive, fail, observe } })
    try {
      const [value] = await within(Promise.all([received, this.write({ id, method, params })]), replyMs)
      return object(value)
    } catch {
      this.fail()
      throw unknown()
    } finally { this.waiting = undefined }
  }

  write(value: JsonObject): Promise<void> {
    this.assertAlive()
    const bytes = Buffer.from(JSON.stringify(value) + '\n')
    if (bytes.length > maxNativeLine) throw invalid()
    return within(send(this.child.stdin, bytes), replyMs)
  }

  async retire(): Promise<void> {
    this.child.stdin.end()
    if (await within(this.exited, 4_000) !== 0) throw unknown()
  }

  dispose(): void {
    this.fail()
    this.child.stdin.destroy()
    this.child.stdout.destroy()
    this.child.stderr.destroy()
  }

  private fail(): void {
    this.failure = true
    this.waiting?.fail(unknown())
  }

  private async consume(): Promise<void> {
    const utf8 = new TextDecoder('utf-8', { fatal: true })
    const line = Buffer.alloc(maxNativeLine)
    let filled = 0
    for await (const chunk of this.child.stdout) {
      if (!Buffer.isBuffer(chunk)) throw unknown()
      let offset = 0
      while (offset < chunk.length) {
        const end = chunk.indexOf(0x0a, offset)
        const piece = chunk.subarray(offset, end === -1 ? chunk.length : end)
        if (filled + piece.length > line.length) throw unknown()
        piece.copy(line, filled)
        filled += piece.length
        if (end === -1) break
        if (filled) await this.receive(object(JSON.parse(utf8.decode(line.subarray(0, filled)))))
        filled = 0
        offset = end + 1
      }
    }
    this.fail()
  }

  private async receive(value: JsonObject): Promise<void> {
    if (typeof value.method === 'string') {
      await this.event(value)
      return
    }
    const waiting = this.waiting
    if (!waiting || value.id !== waiting.id || !('result' in value) || 'error' in value) throw unknown()
    await waiting.observe?.(object(value.result))
    this.assertAlive()
    this.waiting = undefined
    waiting.receive(value.result)
  }
}

type Approval = NonNullable<Observation['approval']> & { native_id: NativeId }
const policy = { approvalPolicy: 'untrusted', approvalsReviewer: 'user' } as const

class ManagedCodexSession {
  private native?: NativeAppServer
  private thread?: string
  private turn: Observation['turn'] = null
  private approval?: Approval
  private early?: JsonObject[]
  private earlyBytes = 0
  private readonly nativeRequests = new Set<NativeId>()
  private interrupting = false
  private output = ''

  constructor(private readonly launch: () => ChildProcessWithoutNullStreams) {}

  async call(request: ManagedCodexOperation): Promise<Result> {
    if (request.operation === 'open') return this.open()
    if (!this.native || !this.thread) throw notReady()
    const native = this.native
    native.assertAlive()
    switch (request.operation) {
      case 'observe':
        return { observation: { turn: this.turn, approval: this.approval ? { id: this.approval.id, command: this.approval.command } : null, output: this.output } }
      case 'submit':
        return this.submit(native, this.thread, request.text)
      case 'answer': {
        const original = this.approval
        if (!original || original.id !== request.approval_id || this.turn?.status !== 'running') throw notReady()
        this.approval = undefined
        await native.write({ id: original.native_id, result: { decision: request.decision } })
        return { accepted: true }
      }
      case 'interrupt':
        if (this.turn?.status !== 'running' || this.interrupting) throw notReady()
        this.interrupting = true
        this.approval = undefined
        await native.call('turn/interrupt', { threadId: this.thread, turnId: this.turn.id })
        return { accepted: true }
      case 'retire':
        await native.retire()
        return { retired: true }
    }
  }

  dispose(): void { this.native?.dispose() }

  private async open(): Promise<Result> {
    if (this.native) throw notReady()
    const native = new NativeAppServer(this.launch(), event => this.event(event))
    this.native = native
    const hello = await native.call('initialize', { clientInfo: { name: 'crabot', version: '1' } })
    if (typeof hello.userAgent !== 'string' || hello.codexHome !== home + '/.codex') throw unknown()
    await native.write({ method: 'initialized', params: {} })
    const reply = await native.call('thread/start', { cwd: workspace, sandbox: 'read-only', ...policy })
    const thread = object(reply.thread)
    if (!isManagedCodexId(thread.id)) throw unknown()
    this.thread = thread.id
    return { thread_id: thread.id }
  }

  private async submit(native: NativeAppServer, thread: string, text: string): Promise<Result> {
    if (this.turn?.status === 'running' || this.early) throw notReady()
    this.early = []
    this.earlyBytes = 0
    this.output = ''
    this.approval = undefined
    this.interrupting = false
    this.nativeRequests.clear()
    const reply = await native.call('turn/start', { threadId: thread, input: [{ type: 'text', text }],
      sandboxPolicy: { type: 'externalSandbox', networkAccess: 'restricted' }, ...policy }, async response => {
      const id = object(response.turn).id
      if (!isManagedCodexId(id)) throw unknown()
      this.turn = { id, status: 'running' }
      const early = this.early ?? []
      this.early = undefined
      for (const event of early) await this.event(event)
    })
    const id = object(reply.turn).id
    if (!isManagedCodexId(id)) throw unknown()
    return { turn_id: id }
  }

  private async event(message: JsonObject): Promise<void> {
    const params = object(message.params)
    const method = message.method
    const approval = method === 'item/commandExecution/requestApproval'
    const delta = method === 'item/agentMessage/delta'
    const done = method === 'turn/completed'
    if (this.early && params.threadId === this.thread && (approval || delta || done)) {
      this.earlyBytes += Buffer.byteLength(JSON.stringify(message))
      if (this.early.length >= 32 || this.earlyBytes > 65536) throw unknown()
      this.early.push(message)
      return
    }
    const id = done ? object(params.turn).id : params.turnId
    const original = this.turn
    const current = original?.status === 'running' && params.threadId === this.thread && id === original.id
      && isManagedCodexId(id)
    if ('id' in message) {
      if (!nativeId(message.id) || this.nativeRequests.has(message.id) || this.nativeRequests.size >= 32) throw unknown()
      this.nativeRequests.add(message.id)
      const command = params.command
      if (approval && current && !this.approval && !this.interrupting && params.cwd === workspace && typeof command === 'string'
        && command.length > 0 && Buffer.byteLength(command) <= 2000 && !/[\u0000-\u001f\u007f]/u.test(command)
        && Buffer.from(command).toString('utf8') === command) {
        this.approval = { id: randomUUID(), native_id: message.id, command }
      } else if (approval) {
        await this.native?.write({ id: message.id, result: { decision: 'decline' } })
      } else {
        await this.native?.write({ id: message.id, error: { code: -32601, message: 'Unsupported request' } })
      }
      return
    }
    if (!current) return
    if (delta && typeof params.delta === 'string') {
      const bytes = Buffer.from(this.output + params.delta)
      let start = Math.max(0, bytes.length - 4000)
      while ((bytes[start] & 0xc0) === 0x80) start++
      this.output = bytes.subarray(start).toString('utf8')
    }
    if (done) {
      const status = object(params.turn).status
      if (status !== 'completed' && status !== 'failed' && status !== 'interrupted') throw unknown()
      this.turn = { id, status }
      this.approval = undefined
    }
  }
}

export async function runManagedCodexSession(input: Readable, output: Writable, launch: () => ChildProcessWithoutNullStreams): Promise<number> {
  let id = 0
  const session = new ManagedCodexSession(launch)
  try {
    for await (const frame of readExecutionFrames(input)) {
      const request = parseManagedCodexRequest(frame)
      if (request.id !== id + 1) throw invalid()
      id = request.id
      let response: ManagedCodexResponse
      try {
        response = { id, ok: true, result: await session.call(request) }
      } catch (error) {
        const message = error instanceof Error ? error.message : ''
        const code = message === 'INVALID_REQUEST' || message === 'NOT_READY' ? message : 'OUTCOME_UNKNOWN'
        response = { id, ok: false, error: code }
      }
      await within(send(output, encodeExecutionFrame(response)), replyMs)
      if (!response.ok && response.error === 'OUTCOME_UNKNOWN') return 1
      if (response.ok && request.operation === 'retire') return 0
    }
    return 1
  } finally { session.dispose() }
}

function launchFixedCodex(): ChildProcessWithoutNullStreams {
  const root = '/opt/crabot-runtime'
  const uid = process.getuid?.()
  const runtime = statSync(home)
  const restrictions = readFileSync('/proc/self/status', 'utf8')
  if (process.platform !== 'linux' || !uid || runtime.uid !== uid || !runtime.isDirectory() || (runtime.mode & 0o777) !== 0o700
    || process.cwd() !== workspace || realpathSync(home) !== home || realpathSync(process.execPath) !== realpathSync(root + '/bin/node')
    || !/^crabot-sandbox-v1 \(enforce\)$/m.test(readFileSync('/proc/self/attr/current', 'utf8').trim())
    || !/^NoNewPrivs:\s+1$/m.test(restrictions) || !/^CapEff:\s+0+$/m.test(restrictions)) throw notReady()
  const providerKey = process.env[CODEX_ADMIN_PROVIDER_KEY_ENV]
  if (!providerKey || Buffer.byteLength(providerKey) > 8192) throw notReady()
  return spawn(managedWorkerExecutable('codex'), ['app-server'], { cwd: workspace, stdio: ['pipe', 'pipe', 'pipe'], env: {
    HOME: home, CODEX_HOME: home + '/.codex', PATH: root + '/bin:/usr/local/bin:/usr/bin:/bin',
    LANG: 'C.UTF-8', CRABOT_ACTOR: 'agent', CRABOT_CLI_EVENTS_FILE: home + '/.codex/events-cli.jsonl',
    [CODEX_ADMIN_PROVIDER_KEY_ENV]: providerKey,
  } })
}

if (require.main === module) {
  void runManagedCodexSession(process.stdin, process.stdout, launchFixedCodex)
    .then(code => { process.exitCode = code })
    .catch(() => { process.exitCode = 1 })
}
