import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { Readable } from 'node:stream'
import { encodeExecutionTerminalFrame, isExecutionWorkerRuntimeBinding, parseExecutionTerminalRequest,
  parseExecutionTerminalResponse, readExecutionTerminalFrames } from './execution-terminal.js'

const start = { id: 1, operation: 'start' as const, workload: {
  version: 1 as const, argv: ['codex', '多行\n参数'], cwd: '/workspace/task', env: { TERM: 'xterm-256color' },
} }

test('terminal frames retain UTF-8 across arbitrary input chunks', async () => {
  const paste = { id: 2, operation: 'paste' as const, text: '多行\nterminal\r\n\t末行' }
  const bytes = Buffer.concat([encodeExecutionTerminalFrame(start), encodeExecutionTerminalFrame(paste)])
  const input = Readable.from(Array.from(bytes, value => Buffer.from([value])))
  const observed = []
  for await (const frame of readExecutionTerminalFrames(input)) observed.push(parseExecutionTerminalRequest(frame))
  assert.deepEqual(observed, [{
    ...start, workload: { ...start.workload, env: Object.assign(Object.create(null), start.workload.env) },
  }, paste])
})

test('terminal requests reject extra fields, malformed launch data and invalid frame bytes', async () => {
  for (const request of [
    { ...start, runtime_id: 'other' },
    { ...start, workload: { ...start.workload, cwd: '/workspaces/private' } },
    { ...start, workload: { ...start.workload, version: 2, stdin_bytes: 0 } },
    { ...start, workload: { ...start.workload, env: { 'bad-name': 'data' } } },
    { id: 0, operation: 'enter' },
    { id: 2, operation: 'paste', text: '' },
    { id: 2, operation: 'paste', text: '\u0000' },
    { id: 2, operation: 'paste', text: 'line\rnot a line ending' },
    { id: 2, operation: 'paste', text: '\u001b' },
  ]) assert.throws(() => parseExecutionTerminalRequest(Buffer.from(JSON.stringify(request))), /INVALID_REQUEST/)
  assert.throws(() => parseExecutionTerminalRequest(Buffer.from([0xc0, 0xaf])), /INVALID_REQUEST/)
  for (const bytes of [Buffer.from([0, 0, 0, 0]), Buffer.from([0, 0, 0x80, 0]), Buffer.from([0, 0, 0, 6, 0x7b])]) {
    await assert.rejects(async () => {
      for await (const _ of readExecutionTerminalFrames(Readable.from([bytes]))) assert.fail('Ineligible frame')
    }, /INVALID_REQUEST/)
  }
})

test('terminal responses must match the original request and carry only a valid result', () => {
  const read = { id: 2, operation: 'read' as const }
  const viewport = { text: '窗口', styled_text: '\u001b[32m窗口', cursor: { x: 4, y: 1 }, alive: true }
  const success = { id: 2, ok: true, result: { viewport } }
  const bytes = (value: unknown) => Buffer.from(JSON.stringify(value))
  assert.deepEqual(parseExecutionTerminalResponse(bytes(success), read), success)
  assert.deepEqual(parseExecutionTerminalResponse(bytes({ id: 2, ok: false, error: 'NOT_READY' }), read),
    { id: 2, ok: false, error: 'NOT_READY' })
  for (const response of [
    { ...success, id: 3 }, { ...success, result: { retired: true } },
    { ...success, result: { viewport: { ...viewport, cursor: { x: -1, y: 1 } } } },
    { ...success, result: { viewport: { ...viewport, credential: 'private' } } },
    { id: 2, ok: false, error: 'NOT_READY', result: { viewport } },
    { id: 2, ok: false, error: 'unknown detail from Work' },
  ]) assert.throws(() => parseExecutionTerminalResponse(bytes(response), read), /INVALID_REQUEST/)
})

test('private worker runtime accepts only a bounded directory identity', () => {
  assert.equal(isExecutionWorkerRuntimeBinding({ device: '0', inode: '18446744073709551615' }), true)
  for (const value of [
    { device: '2', inode: '18446744073709551616' }, { device: '2', inode: '0' }, { device: '02', inode: '1' },
    { device: '2', inode: '1', owner: 0 }, { device: '2', inode: '1', path: '/home/other' },
  ]) assert.equal(isExecutionWorkerRuntimeBinding(value), false)
})

test('terminal controls preserve the existing key grammar and original paste readiness', () => {
  const request = { id: 4, operation: 'keys', keys: ['Tab', 'Escape', '1', 'Enter', 'C-c'] }
  const bytes = (value: unknown) => Buffer.from(JSON.stringify(value))
  assert.deepEqual(parseExecutionTerminalRequest(bytes(request)), request)
  for (const keys of [[], Array(17).fill('Tab'), ['open a file'], ['-t'], ['\x1b'], ['F25']]) {
    assert.throws(() => parseExecutionTerminalRequest(bytes({ ...request, keys })), /INVALID_REQUEST/)
  }
  const readiness = { id: 5, operation: 'readiness' as const }
  const reply = { id: 5, ok: true, result: { readiness: { state: 'ready', observed_at: '2026-12-04T01:20:00.000Z' } } }
  assert.deepEqual(parseExecutionTerminalResponse(bytes(reply), readiness), reply)
  assert.throws(() => parseExecutionTerminalResponse(bytes({ ...reply, result: { readiness: {
    state: 'ready', observed_at: 'some timestamp',
  } } }), readiness), /INVALID_REQUEST/)
})
