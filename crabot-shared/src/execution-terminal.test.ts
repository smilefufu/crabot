import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { Readable } from 'node:stream'
import { encodeExecutionTerminalFrame, parseExecutionTerminalRequest, readExecutionTerminalFrames } from './execution-terminal.js'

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
