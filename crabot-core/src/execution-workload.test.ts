import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir, constants } from 'node:os'
import path from 'node:path'
import { PassThrough, Readable } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import ts from 'typescript'
import { encodeExecutionWorkloadRequest, parseExecutionWorkloadRequest, readExecutionWorkloadRequest, runExecutionWorkload } from './execution-workload.js'
import type { ExecutionWorkloadRequest } from './execution-workload-types.js'

const request = (): ExecutionWorkloadRequest => ({ version: 1, argv: ['node', 'one'], cwd: '/workspace', env: {} })
const frame = (body: Buffer): Buffer => {
  const header = Buffer.alloc(4)
  header.writeUInt32BE(body.length)
  return Buffer.concat([header, body])
}
const directories: string[] = []
afterEach(() => {
  vi.useRealTimers()
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

describe('structured in-domain workload launch', () => {
  it('encodes a bounded binary frame and preserves literal arguments and environment', async () => {
    const value = { ...request(), argv: ['node', '中文', '\n', "'\"`$(touch marker)"], env: { SECRET: 'literal\n$()`' } }
    const bytes = encodeExecutionWorkloadRequest(value)
    expect(bytes.readUInt32BE()).toBe(bytes.length - 4)
    expect(bytes.length).toBeLessThanOrEqual(32768)
    expect(await readExecutionWorkloadRequest(Readable.from([bytes], { objectMode: false }))).toEqual(value)
  })

  it.each([
    null, [], { ...request(), version: 2 }, { ...request(), uid: 0 },
    { ...request(), argv: [] }, { ...request(), argv: ['', 'x'] },
    { ...request(), argv: ['node', 4] }, { ...request(), argv: Array(257).fill('x') },
    { ...request(), argv: Array(1) }, { ...request(), argv: ['node', '\ud800'] },
    { ...request(), argv: ['node\0'] }, { ...request(), cwd: 'relative' },
    { ...request(), cwd: '/\0secret' }, { ...request(), cwd: '/' + '中'.repeat(1366) },
    { ...request(), env: [] }, { ...request(), env: { 'BAD-NAME': 'x' } },
    { ...request(), env: { '1NAME': 'x' } }, { ...request(), env: { KEY: 2 } },
    { ...request(), env: { KEY: 'x\0' } },
    { ...request(), env: Object.fromEntries(Array.from({ length: 257 }, (_, i) => ['K' + i, 'x'])) },
    { ...request(), argv: ['node', 'x'.repeat(32768)] },
  ])('rejects malformed or authority-bearing request %# without echoing it', value => {
    expect(() => parseExecutionWorkloadRequest(value)).toThrow(/^WORKLOAD_START_FAILED$/)
  })

  it('rejects a JSON frame that exceeds the encoded limit through escaping', () => {
    expect(() => encodeExecutionWorkloadRequest({ ...request(), argv: ['node', '\\'.repeat(17000)] })).toThrow(/^WORKLOAD_START_FAILED$/)
  })

  it('accepts the exact maximum frame without an off-by-four allowance', async () => {
    const value = { ...request(), argv: ['node', ''] }
    value.argv[1] = 'x'.repeat(32764 - Buffer.byteLength(JSON.stringify(value)))
    const bytes = encodeExecutionWorkloadRequest(value)
    expect(bytes.length).toBe(32768)
    expect(await readExecutionWorkloadRequest(Readable.from([bytes], { objectMode: false }))).toEqual(value)
  })

  it('reads fragmented headers and JSON without consuming subsequent stdin bytes', async () => {
    const input = new PassThrough()
    const bytes = encodeExecutionWorkloadRequest(request())
    const reading = readExecutionWorkloadRequest(input)
    input.write(bytes.subarray(0, 2))
    input.write(bytes.subarray(2, 7))
    input.write(Buffer.concat([bytes.subarray(7), Buffer.from([0, 10, 255, 13])]))
    expect(await reading).toEqual(request())
    expect(input.read()).toEqual(Buffer.from([0, 10, 255, 13]))
    input.destroy()
  })

  it.each([Buffer.alloc(4), Buffer.from([0, 0, 128, 0]), Buffer.from([0, 0, 0]), frame(Buffer.from('{')),
    frame(Buffer.from([0xff])), frame(Buffer.from('null'))])('rejects invalid or incomplete framing %#', async bytes => {
    await expect(readExecutionWorkloadRequest(Readable.from([bytes], { objectMode: false }))).rejects.toThrow(/^WORKLOAD_START_FAILED$/)
  })

  it('has a finite initial-frame wait and releases its listeners on failure', async () => {
    vi.useFakeTimers()
    const input = new PassThrough()
    const reading = expect(readExecutionWorkloadRequest(input)).rejects.toThrow(/^WORKLOAD_START_FAILED$/)
    await vi.advanceTimersByTimeAsync(10000)
    await reading
    expect(input.listenerCount('readable')).toBe(0)
    expect(input.listenerCount('end')).toBe(0)
    input.destroy()
  })

  it('rejects closed, object-mode and text-decoded streams', async () => {
    const closed = new PassThrough(); closed.destroy()
    const text = new PassThrough(); text.setEncoding('utf8')
    for (const input of [closed, new PassThrough({ objectMode: true }), text]) {
      await expect(readExecutionWorkloadRequest(input)).rejects.toThrow(/^WORKLOAD_START_FAILED$/)
      input.destroy()
    }
  })

  it('executes literal argv in the requested cwd with clean env, separate output and exact stdin', async () => {
    const directory = mkdtempSync(path.join(tmpdir(), "workload 中文 '$`-")); directories.push(directory)
    const script = "const chunks=[];process.stdin.on('data',x=>chunks.push(x));process.stdin.on('end',()=>{process.stdout.write(JSON.stringify({argv:process.argv.slice(1),cwd:process.cwd(),env:process.env,input:Buffer.concat(chunks).toString('base64')}));process.stderr.write('child-stderr');process.exitCode=7})"
    const args = ['中文', "'\"`$(touch marker)", 'line\nnext', '']
    const payload = Buffer.from([0, 10, 255, 13, 123, 125])
    const result = await run({ version: 1, argv: [process.execPath, '-e', script, ...args], cwd: directory, env: { EXPLICIT: 'private\n$()`' } }, payload)
    expect(result.code).toBe(7)
    expect(result.stderr).toBe('child-stderr')
    const observed = JSON.parse(result.stdout)
    expect(observed.argv).toEqual(args)
    expect(observed.cwd).toBe(directory.replace(/^\/var\//, '/private/var/'))
    expect(observed.input).toBe(payload.toString('base64'))
    // macOS adds this key to the Node process itself; it was not passed by the launcher.
    if (process.platform === 'darwin') delete observed.env.__CF_USER_TEXT_ENCODING
    expect(observed.env).toEqual({ PATH: '/opt/crabot-runtime/bin:/usr/local/bin:/usr/bin:/bin', HOME: '/workspace', LANG: 'C.UTF-8', CRABOT_SANDBOX: '1', EXPLICIT: 'private\n$()`' })
    expect(existsSync(path.join(directory, 'marker'))).toBe(false)
  })

  it('does not start a program from an invalid frame or expose its private request', async () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'workload-rejected-')); directories.push(directory)
    const invalid = { ...request(), cwd: directory, argv: [process.execPath, '-e', "require('fs').writeFileSync('marker','executed')"], env: { PRIVATE_KEY: 'never-print-this' }, uid: 0 }
    const result = await run(frame(Buffer.from(JSON.stringify(invalid))))
    expect(result).toEqual({ code: 125, stdout: '', stderr: 'WORKLOAD_START_FAILED\n' })
    expect(existsSync(path.join(directory, 'marker'))).toBe(false)
  })

  it('refuses legacy shell bytes without interpreting them or falling back', async () => {
    const result = await run(Buffer.from("printf 'private-shell-output\\n'\n"))
    expect(result).toEqual({ code: 125, stdout: '', stderr: 'WORKLOAD_START_FAILED\n' })
  })

  it('pipes a larger stdin body with backpressure without treating it as another launch frame', async () => {
    const script = "let bytes=0;process.stdin.on('data',x=>bytes+=x.length);process.stdin.on('end',()=>process.stdout.write(String(bytes)))"
    const result = await run({ ...request(), cwd: tmpdir(), argv: [process.execPath, '-e', script] }, Buffer.alloc(1024 * 1024, 255))
    expect(result).toEqual({ code: 0, stdout: '1048576', stderr: '' })
  })

  it.each([0, 65536])('closes only the child stdin after %s declared bytes with the transport still open', async size => {
    const payload = Buffer.alloc(size, 0xa5)
    const script = "const hash=require('node:crypto').createHash('sha256');process.stdin.on('data',x=>hash.update(x));process.stdin.on('end',()=>process.stdout.write(hash.digest('hex')))"
    const result = await run({ ...request(), version: 2, stdin_bytes: size, cwd: tmpdir(), argv: [process.execPath, '-e', script] },
      Buffer.concat([payload, Buffer.from('unconsumed')]), true)
    expect(result).toEqual({ code: 0, stdout: createHash('sha256').update(payload).digest('hex'), stderr: '' })
  })

  it.each([-1, 1.1, 65537, '64', null])('rejects an invalid finite stdin length %s', size => {
    expect(() => parseExecutionWorkloadRequest({ ...request(), version: 2, stdin_bytes: size })).toThrow(/^WORKLOAD_START_FAILED$/)
  })

  it('keeps the original streaming frame strict', () => {
    expect(() => parseExecutionWorkloadRequest({ ...request(), stdin_bytes: 0 })).toThrow(/^WORKLOAD_START_FAILED$/)
  })

  it('does not start a child if finite stdin ends before the declared byte count', async () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'workload-short-')); directories.push(directory)
    const value = { ...request(), version: 2 as const, stdin_bytes: 5, cwd: directory,
      argv: [process.execPath, '-e', "require('fs').writeFileSync('marker','executed')"] }
    const result = await run(value, Buffer.from('abc'))
    expect(result).toEqual({ code: 125, stdout: '', stderr: 'WORKLOAD_START_FAILED\n' })
    expect(existsSync(path.join(directory, 'marker'))).toBe(false)
  })

  it('waits for fragmented finite stdin and releases listeners when the input deadline expires', async () => {
    vi.useFakeTimers()
    const input = new PassThrough()
    const frame = encodeExecutionWorkloadRequest({ ...request(), version: 2, stdin_bytes: 4 })
    const outcome = expect(runExecutionWorkload(input)).rejects.toThrow(/^WORKLOAD_START_FAILED$/)
    input.write(frame.subarray(0, 3))
    input.write(Buffer.concat([frame.subarray(3), Buffer.from([0, 255])]))
    await vi.advanceTimersByTimeAsync(0)
    input.write(Buffer.from([13]))
    await vi.advanceTimersByTimeAsync(10000)
    await outcome
    expect(input.listenerCount('readable')).toBe(0)
    expect(input.listenerCount('end')).toBe(0)
    input.destroy()
  })

  it('settles early child exit while input is still being written', async () => {
    const result = await run({ ...request(), cwd: tmpdir(), argv: [process.execPath, '-e', 'process.exit(4)'] }, Buffer.alloc(1024 * 1024, 255))
    expect(result).toEqual({ code: 4, stdout: '', stderr: '' })
  })

  it('keeps signals as failure and does not fabricate success', async () => {
    const result = await run({ ...request(), cwd: tmpdir(), argv: [process.execPath, '-e', "process.kill(process.pid,'SIGTERM')"] })
    expect(result.code).toBe(128 + constants.signals.SIGTERM)
    expect(result.stdout).toBe('')
    expect(result.stderr).toBe('')
  })

  it('does not print argv, cwd, credentials or original errors on spawn failure', async () => {
    const result = await run({ ...request(), argv: ['/missing/private-secret-executable'], cwd: tmpdir(), env: { PRIVATE_KEY: 'never-print-this' } })
    expect(result).toEqual({ code: 125, stdout: '', stderr: 'WORKLOAD_START_FAILED\n' })
  })
})

function run(value: ExecutionWorkloadRequest | Buffer, tail = Buffer.alloc(0), keepInputOpen = false): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const directory = mkdtempSync(path.join(tmpdir(), 'workload-fixture-')); directories.push(directory)
  const source = readFileSync(path.join(__dirname, 'execution-workload.ts'), 'utf8')
  const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } }).outputText
  const compiled = path.join(directory, 'execution-workload.cjs')
  writeFileSync(compiled, code)
  const bytes = Buffer.concat([Buffer.isBuffer(value) ? value : encodeExecutionWorkloadRequest(value), tail])
  const bootstrap = `const {runExecutionWorkload}=require(${JSON.stringify(compiled)});runExecutionWorkload(process.stdin).then(code=>{process.exitCode=code},()=>{process.stderr.write('WORKLOAD_START_FAILED\\n');process.exitCode=125})`
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', bootstrap], {
      cwd: path.resolve(__dirname, '..'),
      env: { ...process.env, CRABOT_BRIDGE_TOKEN: 'fake-bridge-secret', CRABOT_EXECD_TOKEN: 'fake-execd-secret', NODE_OPTIONS: '',
        NODE_PATH: path.resolve(__dirname, '../node_modules') },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let stdout = '', stderr = ''
    const timeout = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('workload fixture timed out')) }, 10000)
    child.on('error', reject)
    child.stdout.on('data', bytes => { stdout += bytes.toString() })
    child.stderr.on('data', bytes => { stderr += bytes.toString() })
    child.stdin.on('error', () => {})
    child.once('close', code => { clearTimeout(timeout); resolve({ code, stdout, stderr }) })
    if (keepInputOpen) child.stdin.write(bytes)
    else child.stdin.end(bytes)
  })
}
