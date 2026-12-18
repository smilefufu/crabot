import { spawn } from 'node:child_process'
import { constants } from 'node:os'
import type { Readable } from 'node:stream'
import { TextDecoder } from 'node:util'
import { EXECUTION_WORKLOAD_MAX_BODY_BYTES, parseExecutionWorkloadRequest } from 'crabot-shared/dist/execution-workload.js'
import type { ExecutionWorkloadRequest } from './execution-workload-types.js'

export { parseExecutionWorkloadRequest }

const inputWaitMs = 10000
const environment = { PATH: '/opt/crabot-runtime/bin:/usr/local/bin:/usr/bin:/bin', HOME: '/workspace', LANG: 'C.UTF-8', CRABOT_SANDBOX: '1' }
const failure = (): Error => new Error('WORKLOAD_START_FAILED')

/** Constant image entry only. Workload argv/cwd/env never enter execd's shell command. */
export const executionWorkloadCommand = 'exec /usr/bin/env -i PATH=/opt/crabot-runtime/bin:/usr/local/bin:/usr/bin:/bin HOME=/workspace LANG=C.UTF-8 CRABOT_SANDBOX=1 /opt/crabot-runtime/bin/node /opt/crabot-runtime/bridge/execution-workload-main.js'

export function encodeExecutionWorkloadRequest(value: ExecutionWorkloadRequest): Buffer {
  const body = Buffer.from(JSON.stringify(parseExecutionWorkloadRequest(value)))
  const header = Buffer.alloc(4)
  header.writeUInt32BE(body.length)
  return Buffer.concat([header, body])
}

/** Consumes exactly the launch frame, leaving all following bytes for the program's stdin. */
export function readExecutionWorkloadRequest(input: Readable): Promise<ExecutionWorkloadRequest> {
  let length: number | undefined
  return readBeforeDeadline(input, () => {
    if (length === undefined) {
      const header: Buffer | null = input.read(4)
      if (!header) return
      if (header.length !== 4) throw failure()
      length = header.readUInt32BE()
      if (length < 1 || length > EXECUTION_WORKLOAD_MAX_BODY_BYTES) throw failure()
    }
    const body: Buffer | null = input.read(length)
    if (!body) return
    if (body.length !== length) throw failure()
    return parseExecutionWorkloadRequest(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body)))
  })
}

function readFiniteStdin(input: Readable, length: number): Promise<Buffer> {
  if (length === 0) return Promise.resolve(Buffer.alloc(0))
  return readBeforeDeadline(input, () => {
    const bytes: Buffer | null = input.read(length)
    if (!bytes) return
    if (bytes.length !== length) throw failure()
    return bytes
  })
}

function readBeforeDeadline<T>(input: Readable, attempt: () => T | undefined): Promise<T> {
  if (input.destroyed || input.readableEnded || input.readableObjectMode || input.readableEncoding) return Promise.reject(failure())
  return new Promise((resolve, reject) => {
    let settled = false
    const clean = () => {
      clearTimeout(timer)
      input.off('readable', read)
      input.off('end', fail)
      input.off('close', fail)
      input.off('error', fail)
      input.pause()
    }
    const fail = () => {
      if (settled) return
      settled = true
      clean()
      reject(failure())
    }
    const read = () => {
      if (settled) return
      try {
        const result = attempt()
        if (result === undefined) return
        settled = true
        clean()
        resolve(result)
      } catch { fail() }
    }
    const timer = setTimeout(fail, inputWaitMs)
    input.on('readable', read)
    input.once('end', fail)
    input.once('close', fail)
    input.once('error', fail)
    read()
  })
}

/** In-domain byte adapter only. It is not a host executor or an execution-tree supervisor. */
export async function runExecutionWorkload(input: Readable): Promise<number> {
  const request = await readExecutionWorkloadRequest(input)
  const finiteStdin = request.version === 2 ? await readFiniteStdin(input, request.stdin_bytes) : undefined
  return new Promise((resolve, reject) => {
    try {
      const child = spawn(request.argv[0], request.argv.slice(1), {
        cwd: request.cwd, env: { ...environment, ...request.env }, shell: false, stdio: ['pipe', 'inherit', 'inherit'],
      })
      const stopInput = () => { input.unpipe(child.stdin); input.pause(); child.stdin.destroy() }
      input.once('error', stopInput)
      child.stdin.on('error', stopInput)
      child.once('error', () => { stopInput(); input.destroy(); reject(failure()) })
      child.once('close', (code, signal) => {
        stopInput()
        input.off('error', stopInput)
        input.destroy()
        resolve(code ?? (signal ? 128 + constants.signals[signal] : 125))
      })
      if (finiteStdin === undefined) input.pipe(child.stdin)
      else child.stdin.end(finiteStdin)
    } catch { input.destroy(); reject(failure()) }
  })
}
