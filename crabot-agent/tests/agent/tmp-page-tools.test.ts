import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import net from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createTmpPageTools } from '../../src/agent/tmp-page-tools.js'
import * as protection from '../../src/engine/execution-protection.js'

let currentDataDir = ''
let ensureServer: (() => Promise<void> | void) | undefined

function getTool(name: string) {
  const tools = createTmpPageTools({
    dataDir: currentDataDir,
    getTmpPageBaseUrl: () => 'http://localhost:3000',
    taskId: 'task-123',
    now: () => new Date('2026-07-10T00:00:00.000Z'),
    randomBytes: () => Buffer.from('00112233445566778899aabbccddeeff', 'hex'),
    ensureServer,
  })
  const tool = tools.find((t) => t.name === name)
  if (!tool) throw new Error(`missing tool ${name}`)
  return tool
}

async function callTool(name: string, input: Record<string, unknown>) {
  const result = await getTool(name).call(input, {} as never)
  expectNoRuntimeLeak(result.output)
  return { ...result, json: JSON.parse(result.output) as Record<string, unknown> }
}

function expectNoRuntimeLeak(output: string) {
  if (currentDataDir) expect(output).not.toContain(currentDataDir)
  expect(output).not.toContain('$DATA_DIR')
  expect(output).not.toContain('.crabot/data/tmp-pages')
  expect(output).not.toContain('events.jsonl')
  expect(output).not.toContain('CRABOT_TMP_PAGE_PORT')
  expect(output).not.toContain('_manage')
}

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      if (!address || typeof address === 'string') {
        server.close(() => reject(new Error('no port assigned')))
        return
      }
      const { port } = address
      server.close(() => resolve(port))
    })
  })
}

function canConnect(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port })
    const done = (open: boolean) => {
      socket.removeAllListeners()
      socket.destroy()
      resolve(open)
    }
    socket.once('connect', () => done(true))
    socket.once('error', () => done(false))
    socket.setTimeout(500, () => done(false))
  })
}

describe('tmp-page tools', () => {
  beforeEach(() => {
    ensureServer = () => {}
  })

  it('creates a page with owner task id and returns no runtime path', async () => {
    currentDataDir = await mkdtemp(path.join(tmpdir(), 'tmp-page-tools-'))
    let ensureCalls = 0
    ensureServer = () => { ensureCalls += 1 }

    const result = await callTool('tmp_page_create', {
      title: 'Choice page',
      html: '<!doctype html><button data-choice="a">A</button>',
      ttl_seconds: 3600,
    })

    expect(result.isError).toBe(false)
    expect(ensureCalls).toBe(1)
    expect(result.json).toMatchObject({
      page_id: '00112233445566778899aabbccddeeff',
      url: 'http://localhost:3000/tmp-pages/00112233445566778899aabbccddeeff',
      title: 'Choice page',
      expires_at: '2026-07-10T01:00:00.000Z',
    })
    expect(result.output).not.toContain(currentDataDir)
    expect(result.output).not.toContain('events.jsonl')
    expect(result.output).not.toContain('CRABOT_TMP_PAGE_PORT')
    expect(result.output).not.toContain('_manage')

    const pageDir = path.join(currentDataDir, 'tmp-pages', '00112233445566778899aabbccddeeff')
    const meta = JSON.parse(await readFile(path.join(pageDir, 'meta.json'), 'utf8'))
    expect(meta.owner_task_id).toBe('task-123')
    expect(meta.mode).toBe('single')
    expect(await readFile(path.join(pageDir, 'page.html'), 'utf8')).toContain('data-choice')
  })

  it('returns a path-free structured error when starting the server fails', async () => {
    currentDataDir = await mkdtemp(path.join(tmpdir(), 'tmp-page-tools-'))
    ensureServer = () => { throw new Error(`cannot start from ${currentDataDir}`) }

    const result = await callTool('tmp_page_create', { title: 'Choice page', html: '<p>x</p>' })

    expect(result.isError).toBe(true)
    expect(result.json).toEqual({ success: false, error_code: 'TMP_PAGE_SERVER_START_FAILED' })
  })

  it('withholds an unqualified publishing service before startup or file creation', async () => {
    currentDataDir = await mkdtemp(path.join(tmpdir(), 'tmp-page-protection-'))
    const gate = vi.spyOn(protection, 'assertHostExecutionAllowed').mockImplementation(() => { throw Error('execution protection denied') })
    const start = vi.fn()
    ensureServer = start
    try {
      const result = await callTool('tmp_page_create', { title: 'Fixture', html: '<p>fixture</p>' })
      expect(result.json).toMatchObject({ success: false, error_code: 'TMP_PAGE_SERVER_START_FAILED' })
      expect(start).not.toHaveBeenCalled()
      await expect(stat(path.join(currentDataDir, 'tmp-pages'))).rejects.toMatchObject({ code: 'ENOENT' })
    } finally {
      gate.mockRestore()
      await rm(currentDataDir, { recursive: true, force: true })
    }
  })

  it('waits until the spawned server is reachable before returning a URL', async () => {
    currentDataDir = await mkdtemp(path.join(tmpdir(), 'tmp-page-tools-'))
    ensureServer = undefined
    const port = await getFreePort()
    const serverScript = path.join(currentDataDir, 'delayed-server.cjs')
    await writeFile(
      serverScript,
      [
        "const http = require('http')",
        "const port = Number(process.env.CRABOT_TMP_PAGE_PORT)",
        'setTimeout(() => {',
        "  const server = http.createServer((req, res) => res.end('ok'))",
        "  server.listen(port, '127.0.0.1')",
        '  setTimeout(() => server.close(() => process.exit(0)), 1500)',
        '}, 150)',
      ].join('\n'),
      'utf8',
    )

    const tool = createTmpPageTools({
      dataDir: currentDataDir,
      getTmpPageBaseUrl: () => 'http://localhost:3000',
      taskId: 'task-123',
      now: () => new Date('2026-07-10T00:00:00.000Z'),
      randomBytes: () => Buffer.from('00112233445566778899aabbccddeeff', 'hex'),
      serverScriptPath: serverScript,
      tmpPagePort: port,
      serverStartupTimeoutMs: 2000,
      serverProbeIntervalMs: 25,
    }).find((t) => t.name === 'tmp_page_create')!

    const result = await tool.call({ title: 'Choice page', html: '<p>x</p>' }, {} as never)

    expect(result.isError).toBe(false)
    expectNoRuntimeLeak(result.output)
    expect(await canConnect(port)).toBe(true)
  })

  it('appends spawned tmp-page server stdout and stderr to the top-level log file', async () => {
    currentDataDir = await mkdtemp(path.join(tmpdir(), 'tmp-page-tools-'))
    ensureServer = undefined
    const port = await getFreePort()
    const serverScript = path.join(currentDataDir, 'logging-server.cjs')
    await writeFile(
      serverScript,
      [
        "const http = require('http')",
        "const port = Number(process.env.CRABOT_TMP_PAGE_PORT)",
        "console.log('server-started-test')",
        "console.error('wake-failed-test')",
        "const server = http.createServer((req, res) => res.end('ok'))",
        "server.listen(port, '127.0.0.1')",
        'setTimeout(() => server.close(() => process.exit(0)), 500)',
      ].join('\n'),
      'utf8',
    )
    const tool = createTmpPageTools({
      dataDir: currentDataDir,
      getTmpPageBaseUrl: () => 'http://localhost:3000',
      taskId: 'task-123',
      now: () => new Date('2026-07-10T00:00:00.000Z'),
      randomBytes: () => Buffer.from('00112233445566778899aabbccddeeff', 'hex'),
      serverScriptPath: serverScript,
      tmpPagePort: port,
      serverStartupTimeoutMs: 2000,
      serverProbeIntervalMs: 25,
    }).find((t) => t.name === 'tmp_page_create')!

    const result = await tool.call({ title: 'Choice page', html: '<p>x</p>' }, {} as never)

    expect(result.isError).toBe(false)
    const log = await readFile(path.join(currentDataDir, 'logs', 'tmp-page-server.log'), 'utf8')
    expect(log).toContain('server-started-test')
    expect(log).toContain('wake-failed-test')
  })

  it('returns a structured error when the spawned server exits before listening', async () => {
    currentDataDir = await mkdtemp(path.join(tmpdir(), 'tmp-page-tools-'))
    ensureServer = undefined
    const port = await getFreePort()
    const serverScript = path.join(currentDataDir, 'failing-server.cjs')
    await writeFile(serverScript, 'process.exit(1)\n', 'utf8')
    const tool = createTmpPageTools({
      dataDir: currentDataDir,
      getTmpPageBaseUrl: () => 'http://localhost:3000',
      taskId: 'task-123',
      serverScriptPath: serverScript,
      tmpPagePort: port,
      serverStartupTimeoutMs: 500,
      serverProbeIntervalMs: 25,
    }).find((t) => t.name === 'tmp_page_create')!

    const result = await tool.call({ title: 'Choice page', html: '<p>x</p>' }, {} as never)

    expect(result.isError).toBe(true)
    expect(JSON.parse(result.output)).toEqual({ success: false, error_code: 'TMP_PAGE_SERVER_START_FAILED' })
    expectNoRuntimeLeak(result.output)
  })

  it('updates page content and keeps the same url', async () => {
    currentDataDir = await mkdtemp(path.join(tmpdir(), 'tmp-page-tools-'))
    let ensureCalls = 0
    ensureServer = () => { ensureCalls += 1 }
    await callTool('tmp_page_create', { title: 'Initial', html: '<h1>old</h1>' })
    expect(ensureCalls).toBe(1)

    const result = await callTool('tmp_page_update', {
      page_id: '00112233445566778899aabbccddeeff',
      html: '<h1>new</h1>',
      title: 'Updated',
      ttl_seconds: 7200,
    })

    expect(result.isError).toBe(false)
    expect(ensureCalls).toBe(2)
    expect(result.json.url).toBe('http://localhost:3000/tmp-pages/00112233445566778899aabbccddeeff')
    const pageDir = path.join(currentDataDir, 'tmp-pages', '00112233445566778899aabbccddeeff')
    expect(await readFile(path.join(pageDir, 'page.html'), 'utf8')).toContain('new')
    const meta = JSON.parse(await readFile(path.join(pageDir, 'meta.json'), 'utf8'))
    expect(meta.title).toBe('Updated')
    expect(meta.expires_at).toBe('2026-07-10T02:00:00.000Z')
  })

  it('rejects invalid update field types instead of reporting a no-op success', async () => {
    currentDataDir = await mkdtemp(path.join(tmpdir(), 'tmp-page-tools-'))
    await callTool('tmp_page_create', { title: 'Initial', html: '<h1>old</h1>' })

    const badHtml = await callTool('tmp_page_update', {
      page_id: '00112233445566778899aabbccddeeff',
      html: 123,
      title: '',
    })
    expect(badHtml.isError).toBe(true)
    expect(badHtml.json).toEqual({
      success: false,
      error_code: 'TMP_PAGE_INVALID_HTML',
      page_id: '00112233445566778899aabbccddeeff',
    })

    const badTtl = await callTool('tmp_page_update', {
      page_id: '00112233445566778899aabbccddeeff',
      ttl_seconds: '3600',
    })
    expect(badTtl.isError).toBe(true)
    expect(badTtl.json).toEqual({
      success: false,
      error_code: 'TMP_PAGE_INVALID_TTL',
      page_id: '00112233445566778899aabbccddeeff',
    })

    const blankHtml = await callTool('tmp_page_update', {
      page_id: '00112233445566778899aabbccddeeff',
      html: '',
    })
    expect(blankHtml.isError).toBe(true)
    expect(blankHtml.json).toEqual({
      success: false,
      error_code: 'TMP_PAGE_INVALID_HTML',
      page_id: '00112233445566778899aabbccddeeff',
    })

    const pageDir = path.join(currentDataDir, 'tmp-pages', '00112233445566778899aabbccddeeff')
    const meta = JSON.parse(await readFile(path.join(pageDir, 'meta.json'), 'utf8'))
    expect(meta.title).toBe('Initial')
    expect(await readFile(path.join(pageDir, 'page.html'), 'utf8')).toContain('old')
  })

  it('reads events incrementally and marks them untrusted', async () => {
    currentDataDir = await mkdtemp(path.join(tmpdir(), 'tmp-page-tools-'))
    await callTool('tmp_page_create', { title: 'Feedback', html: '<button>ok</button>' })
    const pageDir = path.join(currentDataDir, 'tmp-pages', '00112233445566778899aabbccddeeff')
    await writeFile(
      path.join(pageDir, 'events.jsonl'),
      [
        JSON.stringify({ at: '2026-07-10T00:01:00.000Z', data: { choice: 'a' } }),
        '',
        'not-json',
        JSON.stringify({ at: '2026-07-10T00:02:00.000Z', data: null }),
      ].join('\n') + '\n',
    )

    const result = await callTool('tmp_page_read_events', {
      page_id: '00112233445566778899aabbccddeeff',
      after_event_id: 1,
    })

    expect(result.isError).toBe(false)
    expect(result.json.events).toEqual([
      { event_id: 2, at: expect.any(String), data: '', trusted: false },
      { event_id: 3, at: expect.any(String), data: 'not-json', trusted: false },
      { event_id: 4, at: '2026-07-10T00:02:00.000Z', data: null, trusted: false },
    ])
    expect(result.json.next_after_event_id).toBe(4)
    expect(result.json.has_more).toBe(false)
    expect(result.output).not.toContain('events.jsonl')
  })

  it('marks read_events as has_more when limit leaves unread events', async () => {
    currentDataDir = await mkdtemp(path.join(tmpdir(), 'tmp-page-tools-'))
    await callTool('tmp_page_create', { title: 'Feedback', html: '<button>ok</button>' })
    const pageDir = path.join(currentDataDir, 'tmp-pages', '00112233445566778899aabbccddeeff')
    await writeFile(
      path.join(pageDir, 'events.jsonl'),
      [
        JSON.stringify({ at: '2026-07-10T00:01:00.000Z', data: { choice: 'a' } }),
        JSON.stringify({ at: '2026-07-10T00:02:00.000Z', data: { choice: 'b' } }),
      ].join('\n') + '\n',
    )

    const result = await callTool('tmp_page_read_events', {
      page_id: '00112233445566778899aabbccddeeff',
      limit: 1,
    })

    expect(result.isError).toBe(false)
    expect(result.json.events).toHaveLength(1)
    expect(result.json.next_after_event_id).toBe(1)
    expect(result.json.has_more).toBe(true)
  })

  it('marks read_events as has_more when the orchestration output cap leaves unread events', async () => {
    currentDataDir = await mkdtemp(path.join(tmpdir(), 'tmp-page-tools-'))
    await callTool('tmp_page_create', { title: 'Feedback', html: '<button>ok</button>' })
    const pageDir = path.join(currentDataDir, 'tmp-pages', '00112233445566778899aabbccddeeff')
    const bigPayload = 'x'.repeat(35_000)
    await writeFile(
      path.join(pageDir, 'events.jsonl'),
      Array.from({ length: 8 }, (_, i) => JSON.stringify({
        at: `2026-07-10T00:0${i}:00.000Z`,
        data: { payload: bigPayload },
      })).join('\n') + '\n',
    )

    const result = await callTool('tmp_page_read_events', {
      page_id: '00112233445566778899aabbccddeeff',
      limit: 200,
    })

    expect(result.isError).toBe(false)
    expect(Buffer.byteLength(result.output, 'utf8')).toBeLessThan(200_000)
    expect(result.json.has_more).toBe(true)
    expect(result.json.next_after_event_id).toBeLessThan(8)
    expect(result.json.events).toEqual(result.json.events.map((event: any, index: number) => ({
      event_id: index + 1,
      at: `2026-07-10T00:0${index}:00.000Z`,
      data: { payload: bigPayload },
      trusted: false,
    })))
  })

  it('lists and deletes pages without leaking paths', async () => {
    currentDataDir = await mkdtemp(path.join(tmpdir(), 'tmp-page-tools-'))
    await callTool('tmp_page_create', { title: 'List me', html: '<h1>x</h1>', mode: 'multi' })

    const list = await callTool('tmp_page_list', {})
    expect(list.isError).toBe(false)
    expect(list.json.pages).toEqual([expect.objectContaining({
      page_id: '00112233445566778899aabbccddeeff',
      url: 'http://localhost:3000/tmp-pages/00112233445566778899aabbccddeeff',
      title: 'List me',
      owner_task_id: 'task-123',
      mode: 'multi',
    })])
    expect(list.output).not.toContain(currentDataDir)
    expect(list.output).not.toContain('_manage')

    const del = await callTool('tmp_page_delete', { page_id: '00112233445566778899aabbccddeeff' })
    expect(del.isError).toBe(false)
    await expect(stat(path.join(currentDataDir, 'tmp-pages', '00112233445566778899aabbccddeeff'))).rejects.toThrow()
  })

  it('returns structured errors for bad input and missing pages', async () => {
    currentDataDir = await mkdtemp(path.join(tmpdir(), 'tmp-page-tools-'))

    const missingBase = createTmpPageTools({
      dataDir: currentDataDir,
      getTmpPageBaseUrl: () => undefined,
      taskId: 'task-123',
    }).find((t) => t.name === 'tmp_page_create')!
    const noBase = await missingBase.call({ title: 'x', html: '<p>x</p>' }, {} as never)
    expect(noBase.isError).toBe(true)
    expect(noBase.output).toContain('TMP_PAGE_BASE_URL_MISSING')
    expectNoRuntimeLeak(noBase.output)

    const missingRead = await callTool('tmp_page_read_events', { page_id: 'abcdefghijklmnop' })
    expect(missingRead.isError).toBe(true)
    expect(missingRead.json).toEqual({
      success: false,
      error_code: 'TMP_PAGE_NOT_FOUND',
      page_id: 'abcdefghijklmnop',
    })

    await mkdir(path.join(currentDataDir, 'tmp-pages'), { recursive: true })
    const badId = await callTool('tmp_page_delete', { page_id: '../bad' })
    expect(badId.isError).toBe(true)
    expect(badId.output).toContain('TMP_PAGE_INVALID_ID')

    const badCreate = await callTool('tmp_page_create', {
      title: 'Bad',
      html: '<p>x</p>',
      ttl_seconds: '3600',
    })
    expect(badCreate.isError).toBe(true)
    expect(badCreate.output).toContain('TMP_PAGE_INVALID_TTL')

    const badList = await callTool('tmp_page_list', { include_expired: 'yes' })
    expect(badList.isError).toBe(true)
    expect(badList.output).toContain('TMP_PAGE_INVALID_INCLUDE_EXPIRED')
  })

  it('exports exactly the Worker-facing tmp_page tools and no wait tool', async () => {
    currentDataDir = await mkdtemp(path.join(tmpdir(), 'tmp-page-tools-'))
    const names = createTmpPageTools({
      dataDir: currentDataDir,
      getTmpPageBaseUrl: () => 'http://localhost:3000',
      taskId: 'task-123',
    }).map((tool) => tool.name)

    expect(names).toEqual([
      'tmp_page_create',
      'tmp_page_update',
      'tmp_page_read_events',
      'tmp_page_delete',
      'tmp_page_list',
    ])
    expect(names).not.toContain('tmp_page_wait_feedback')
  })
})
