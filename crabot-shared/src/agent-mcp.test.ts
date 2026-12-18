import test from 'node:test'
import assert from 'node:assert/strict'
import { parseAgentMcpRequest, parseAgentMcpResult, decodeAgentMcpBytes } from './agent-mcp.js'
import { isSensitiveRpcCall } from './module-base.js'

const id = 'a0000000-0000-4000-8000-000000000001'
const open = { operation: 'open' as const, preparation_id: id, server_name: 'service', command: 'node', args: ['server.js'], env: {} }
test('managed MCP requests are strict, bounded, copied and sensitive', () => {
  assert.equal(isSensitiveRpcCall('agent_mcp', {}), true)
  assert.deepEqual(parseAgentMcpRequest(open), open)
  assert.deepEqual(parseAgentMcpRequest({ ...open, require_idle: true }), { ...open, require_idle: true })
  const copy = parseAgentMcpRequest(open);assert.notEqual(copy, open)
  for (const value of [{ ...open, require_idle: false }, { ...open, require_idle: 'true' }, { ...open, require_idle: undefined },
    { ...open, owner: 'forged' }, { ...open, preparation_id: '../file' }, { ...open, command: 'x\0y' },
    { ...open, args: Array(256).fill('x') }, { ...open, env: { X: 'x'.repeat(32764) } },
    { operation: 'write', handle_id: id, input_sequence: 1, data_base64: 'eB==' },
    { operation: 'write', handle_id: id, input_sequence: 0, data_base64: 'eA==' },
    { operation: 'read', handle_id: id, offset: -1, max_bytes: 1 }, { operation: 'read', handle_id: id, offset: 0, max_bytes: 32769 }]) {
    assert.throws(() => parseAgentMcpRequest(value))
  }
  assert.throws(() => decodeAgentMcpBytes(Buffer.alloc(32769).toString('base64')))
})
test('managed MCP replies bind byte offsets, sequence, channel and exact fields', () => {
  const read = { operation: 'read' as const, handle_id: id, offset: 9, max_bytes: 3 }
  const result = { chunks: [{ stream: 'stdout', data_base64: Buffer.from('中').toString('base64') }], next_offset: 12, eof: false }
  assert.deepEqual(parseAgentMcpResult(read, result), result)
  for (const value of [{ ...result, next_offset: 10 }, { ...result, eof: 'yes' }, { ...result, token: 'secret' },
    { ...result, chunks: [{ stream: 'stdin', data_base64: 'eA==' }] }, { ...result, chunks: [{ stream: 'stdout', data_base64: 'eB==' }] }]) {
    assert.throws(() => parseAgentMcpResult(read, value))
  }
  assert.throws(() => parseAgentMcpResult({ operation: 'write', handle_id: id, input_sequence: 3, data_base64: 'eA==' }, { accepted: true, input_sequence: 2 }))
  assert.throws(() => parseAgentMcpResult(open, { opened: true, handle_id: 'forged' }))
  for (const call_concurrency of [1, 2] as const) {
    const reply = { opened: true, handle_id: id, call_concurrency }
    assert.deepEqual(parseAgentMcpResult(open, reply), reply)
  }
  for (const call_concurrency of [undefined, 0, 3, '2']) {
    assert.throws(() => parseAgentMcpResult(open, { opened: true, handle_id: id, call_concurrency }))
  }
})
