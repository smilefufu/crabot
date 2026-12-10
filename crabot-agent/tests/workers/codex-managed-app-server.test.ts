import { spawn } from 'node:child_process'
import { PassThrough } from 'node:stream'
import { describe, expect, it, vi } from 'vitest'
import { encodeExecutionFrame, readExecutionFrames } from 'crabot-shared/dist/execution-frames.js'
import { parseManagedCodexRequest, type ManagedCodexOperation, type ManagedCodexResponse } from 'crabot-shared/dist/managed-codex-session.js'
import { runManagedCodexSession } from '../../src/workers/codex/managed-app-server-main.js'

const thread = '00000000-0000-0000-0000-000000000001'
const turn = '00000000-0000-0000-0000-000000000002'
const other = '00000000-0000-0000-0000-000000000003'
const fixture = `
  const assert = require('node:assert/strict')
  const { createInterface } = require('node:readline')
  const input = createInterface({ input: process.stdin })
  const mode = process.argv[1]
  const thread = ${JSON.stringify(thread)}, turn = ${JSON.stringify(turn)}, other = ${JSON.stringify(other)}
  const approved = 17
  const emit = value => process.stdout.write(JSON.stringify(value) + '\\n')
  const event = (method, params, id) => emit({ method, params, id })
  const approval = (threadId, turnId, id) => event('item/commandExecution/requestApproval', {
    threadId, turnId, cwd: '/workspace', command: 'read receipt'
  }, id)
  const finish = status => event('turn/completed', { threadId: thread, turn: { id: turn, status } })
  input.on('line', line => {
    const call = JSON.parse(line)
    const reply = result => emit({ id: call.id, result })
    switch (call.method) {
      case 'initialize':
        if (mode === 'oversize') return reply({ userAgent: 'fixed fixture', codexHome: '/run/crabot-worker/.codex',
          extra: 'x'.repeat(32 * 1024 * 1024) })
        return reply({ userAgent: 'fixed fixture', codexHome: '/run/crabot-worker/.codex' })
      case 'initialized':
        return
      case 'thread/start':
        assert.deepEqual(call.params, { cwd: '/workspace', sandbox: 'read-only', approvalPolicy: 'untrusted', approvalsReviewer: 'user' })
        return reply({ thread: { id: thread } })
      case 'turn/start': {
        assert.deepEqual(call.params, { threadId: thread, sandboxPolicy: { type: 'externalSandbox', networkAccess: 'restricted' },
          approvalPolicy: 'untrusted', approvalsReviewer: 'user', input: [{ type: 'text', text: '核对文件' }] })
        if (mode === 'mcp-preview' || mode === 'mcp-request') {
          event('item/completed', { threadId: thread, turnId: turn, item: { type: 'mcpToolCall', id: 'original-mcp',
            server: 'payload', tool: 'emit_payload', status: 'completed',
            arguments: mode === 'mcp-request' ? { payload: 'x'.repeat(24 * 1024 * 1024 - 1024) } : {},
            result: { content: [{ type: 'text', text: mode === 'mcp-preview' ? '结果'.repeat(175000) : 'done' }], structuredContent: null, _meta: null },
          } })
          reply({ turn: { id: turn } })
          finish('completed')
          return
        }
        const early = Buffer.from(JSON.stringify({ method: 'item/agentMessage/delta', params: { threadId: thread, turnId: turn, delta: '开始' } }) + '\\n')
        const index = early.indexOf(Buffer.from('开'))
        process.stdout.write(early.subarray(0, index + 1))
        setImmediate(() => {
          process.stdout.write(early.subarray(index + 1))
          event('item/agentMessage/delta', { threadId: thread, turnId: other, delta: 'ignored' })
          approval(thread, other, 18)
          approval(thread, turn, approved)
          reply({ turn: { id: turn } })
          if (mode === 'duplicate') approval(thread, turn, approved)
        })
        return
      }
      case 'turn/interrupt':
        assert.deepEqual(call.params, { threadId: thread, turnId: turn })
        reply({})
        return finish('interrupted')
      default:
        if (call.id === 18) assert.deepEqual(call.result, { decision: 'decline' })
        else if (call.id === approved) {
          assert.deepEqual(call.result, { decision: mode === 'accept' ? 'accept' : 'decline' })
          event('item/agentMessage/delta', { threadId: thread, turnId: turn, delta: mode === 'accept' ? '获准' : '拒绝' })
          finish('completed')
        } else throw new Error('Unexpected RPC')
    }
  })
`

function connect(mode: string) {
  const input = new PassThrough(), output = new PassThrough()
  const finished = runManagedCodexSession(input, output, () => spawn(process.execPath, ['-e', fixture, mode]))
  const frames = readExecutionFrames(output)
  let id = 0
  const request = async (command: ManagedCodexOperation): Promise<ManagedCodexResponse> => {
    const frame = encodeExecutionFrame({ id: ++id, ...command })
    input.write(frame.subarray(0, 3))
    input.write(frame.subarray(3))
    const observed = await frames.next()
    if (observed.done) throw new Error('Expected a reply from the original session')
    const response = JSON.parse(observed.value.toString('utf8')) as ManagedCodexResponse
    expect(response.id).toBe(id)
    return response
  }
  const close = async () => {
    input.end()
    await finished
    output.destroy()
  }
  return { request, close, finished }
}

describe('bounded managed Codex App Server', () => {
  it.each(['mcp-preview', 'mcp-request'])('accepts a legal large %s notification without forwarding its payload or changing turn ownership', async mode => {
    const session = connect(mode)
    try {
      await expect(session.request({ operation: 'open' })).resolves.toMatchObject({ ok: true, result: { thread_id: thread } })
      await expect(session.request({ operation: 'submit', text: '核对文件' })).resolves.toMatchObject({ ok: true, result: { turn_id: turn } })
      await vi.waitFor(async () => expect(await session.request({ operation: 'observe' })).toEqual({ id: expect.any(Number), ok: true,
        result: { observation: { turn: { id: turn, status: 'completed' }, approval: null, output: '' } } }))
      await expect(session.request({ operation: 'retire' })).resolves.toMatchObject({ ok: true, result: { retired: true } })
      await expect(session.finished).resolves.toBe(0)
    } finally { await session.close() }
  })

  it.each(['accept', 'decline'] as const)('binds early Unicode, output and a single %s to the original turn', async decision => {
    const session = connect(decision)
    try {
      await expect(session.request({ operation: 'open' })).resolves.toMatchObject({ ok: true, result: { thread_id: thread } })
      await expect(session.request({ operation: 'submit', text: '核对文件' })).resolves.toMatchObject({ ok: true, result: { turn_id: turn } })
      const read = await session.request({ operation: 'observe' })
      expect(read).toMatchObject({ ok: true, result: { observation: {
        turn: { id: turn, status: 'running' }, approval: { command: 'read receipt' }, output: '开始',
      } } })
      if (!read.ok || !('observation' in read.result) || !read.result.observation.approval) throw new Error('Expected active approval')
      const current = read.result.observation.approval.id
      await expect(session.request({ operation: 'answer', approval_id: other, decision })).resolves.toMatchObject({ ok: false, error: 'NOT_READY' })
      await expect(session.request({ operation: 'submit', text: '核对文件' })).resolves.toMatchObject({ ok: false, error: 'NOT_READY' })
      await expect(session.request({ operation: 'answer', approval_id: current, decision })).resolves.toMatchObject({ ok: true, result: { accepted: true } })
      await expect(session.request({ operation: 'answer', approval_id: current, decision })).resolves.toMatchObject({ ok: false, error: 'NOT_READY' })
      await vi.waitFor(async () => expect(await session.request({ operation: 'observe' })).toMatchObject({ ok: true, result: { observation: {
        turn: { id: turn, status: 'completed' }, approval: null, output: '开始' + (decision === 'accept' ? '获准' : '拒绝'),
      } } }))
      await expect(session.request({ operation: 'retire' })).resolves.toMatchObject({ ok: true, result: { retired: true } })
      await expect(session.finished).resolves.toBe(0)
    } finally { await session.close() }
  })

  it('interrupts only the original turn and closes its current approval', async () => {
    const session = connect('interrupt')
    try {
      await session.request({ operation: 'open' })
      await session.request({ operation: 'submit', text: '核对文件' })
      const read = await session.request({ operation: 'observe' })
      if (!read.ok || !('observation' in read.result) || !read.result.observation.approval) throw new Error('Expected active approval')
      await expect(session.request({ operation: 'interrupt' })).resolves.toMatchObject({ ok: true, result: { accepted: true } })
      await expect(session.request({ operation: 'answer', approval_id: read.result.observation.approval.id, decision: 'accept' }))
        .resolves.toMatchObject({ ok: false, error: 'NOT_READY' })
      await vi.waitFor(async () => expect(await session.request({ operation: 'observe' })).toMatchObject({ ok: true, result: { observation: {
        turn: { id: turn, status: 'interrupted' }, approval: null,
      } } }))
      await session.request({ operation: 'retire' })
    } finally { await session.close() }
  })

  it('closes on a repeated native approval ID instead of reissuing approval', async () => {
    const session = connect('duplicate')
    try {
      await session.request({ operation: 'open' })
      await session.request({ operation: 'submit', text: '核对文件' })
      await vi.waitFor(async () => expect(await session.request({ operation: 'observe' }))
        .toMatchObject({ ok: false, error: 'OUTCOME_UNKNOWN' }))
      await expect(session.finished).resolves.toBe(1)
    } finally { await session.close() }
  })

  it('does not return a session after an oversized native line', async () => {
    const session = connect('oversize')
    try {
      await expect(session.request({ operation: 'open' })).resolves.toMatchObject({ ok: false, error: 'OUTCOME_UNKNOWN' })
      await expect(session.finished).resolves.toBe(1)
    } finally { await session.close() }
  })

  it('rejects arbitrary forwarding, raw CLI settings and wrongly scoped approvals at the frame boundary', () => {
    const requests = [
      { operation: 'command/exec', command: 'fixture' },
      { operation: 'open', shell: 'fixture' },
      { operation: 'submit', text: 'hello', cwd: '/elsewhere' },
      { operation: 'submit', text: 'x'.repeat(12001) },
      { operation: 'answer', approval_id: other, decision: 'acceptForSession' },
      { operation: 'answer', approval_id: 17, decision: 'accept' },
    ]
    for (const request of requests) expect(() => parseManagedCodexRequest(Buffer.from(JSON.stringify({ id: 1, ...request })))).toThrow('INVALID_REQUEST')
  })
})
