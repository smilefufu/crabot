import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { LspClient } from '../src/lsp/lsp-client.js'
import { getDefaultServerConfigs, LspServerManager } from '../src/lsp/lsp-server-manager.js'

it('uses the same packaged Windows Node to invoke the offline npx JavaScript entry', () => {
  const node = path.resolve(__dirname, '../../.product-runtime/node/node.exe')
  const windows = (execPath: string) => Object.create(process, { platform: { value: 'win32' }, execPath: { value: execPath } })
  try {
    vi.stubGlobal('process', windows(node))
    expect(getDefaultServerConfigs()[0]).toMatchObject({
      command: node,
      args: [path.join(path.dirname(node), 'node_modules/npm/bin/npx-cli.js'), '--offline', '--yes=false', 'typescript-language-server', '--stdio'],
    })
    vi.stubGlobal('process', windows(path.resolve(__dirname, '../../other/.product-runtime/node/node.exe')))
    expect(getDefaultServerConfigs()[0]).toMatchObject({ command: 'npx', args: ['typescript-language-server', '--stdio'] })
  } finally {
    vi.unstubAllGlobals()
  }
})

it('uses the bundled offline npx for protected Linux symbol queries without extending PATH', () => {
  const originalPath = process.env.PATH
  try {
    vi.stubGlobal('process', Object.create(process, { platform: { value: 'linux' } }))
    vi.stubEnv('CRABOT_SANDBOX', '1')
    expect(getDefaultServerConfigs()[0]).toMatchObject({
      command: process.execPath,
      args: [path.join(path.dirname(process.execPath), 'npx'), '--offline', '--yes=false', 'typescript-language-server', '--stdio'],
    })
    expect(process.env.PATH).toBe(originalPath)
    vi.stubEnv('CRABOT_SANDBOX', undefined)
    expect(getDefaultServerConfigs()[0]).toMatchObject({ command: 'npx', args: ['typescript-language-server', '--stdio'] })
  } finally {
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
  }
})

function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (error: Error) => void
  const promise = new Promise<T>((ok, fail) => { resolve = ok; reject = fail })
  return { promise, resolve, reject }
}
const config = { name: 'test-language', command: 'isolated-language', args: [], extensions: ['.ts', '.tsx'],
  languageIds: { '.ts': 'typescript', '.tsx': 'typescriptreact' } }
afterEach(() => vi.restoreAllMocks())

it('shares one initialization for two first symbol requests, preserving both open documents', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'crabot-lsp-symbols-'))
  const manager = new LspServerManager(root), wait = deferred<void>()
  const start = vi.spyOn(LspClient.prototype, 'start').mockImplementation(() => wait.promise)
  const notify = vi.spyOn(LspClient.prototype, 'sendNotification').mockImplementation(() => {})
  const symbols = vi.spyOn(LspClient.prototype, 'sendRequest').mockImplementation(async (_method, params) => params)
  const stop = vi.spyOn(LspClient.prototype, 'stop').mockResolvedValue()
  manager.registerServer(config)
  try {
    const files = ['one.ts', 'two.tsx'].map(name => path.join(root, name))
    for (const file of files) fs.writeFileSync(file, path.basename(file))
    const asks = files.map(file => manager.sendRequest(file, 'textDocument/documentSymbol', { uri: file }))
    wait.resolve()
    expect(await Promise.all(asks)).toEqual(files.map(file => ({ uri: file })))
    expect(start).toHaveBeenCalledTimes(1)
    expect(symbols).toHaveBeenCalledTimes(2)
    expect(notify.mock.calls.map(([, params]) => (params as { textDocument: { text: string } }).textDocument.text).sort()).toEqual(['one.ts', 'two.tsx'])
    await manager.sendRequest(files[0], 'textDocument/documentSymbol', { uri: files[0] })
    expect(notify).toHaveBeenCalledTimes(2)
  } finally {
    await manager.stopAll()
    fs.rmSync(root, { recursive: true, force: true })
  }
  expect(stop).toHaveBeenCalledTimes(1)
})

it('propagates the shared initialization failure and allows the next lookup to retry once', async () => {
  const manager = new LspServerManager('.'), wait = deferred<void>()
  const start = vi.spyOn(LspClient.prototype, 'start').mockImplementation(() => wait.promise)
  vi.spyOn(LspClient.prototype, 'stop').mockResolvedValue()
  manager.registerServer(config)
  const first = Promise.allSettled([manager.getServerForFile('one.ts'), manager.getServerForFile('two.tsx')])
  const error = Error('initialization failed')
  wait.reject(error)
  expect(await first).toEqual([{ status: 'rejected', reason: error }, { status: 'rejected', reason: error }])
  start.mockResolvedValue()
  const [one, two] = await Promise.all([manager.getServerForFile('one.ts'), manager.getServerForFile('two.tsx')])
  expect(one).toBeInstanceOf(LspClient)
  expect(one).toBe(two)
  expect(start).toHaveBeenCalledTimes(2)
  await manager.stopAll()
})

it('drains the in-flight language startup once and rejects late access to the stopped registration', async () => {
  const manager = new LspServerManager('.'), wait = deferred<void>(), closing = deferred<void>()
  const start = vi.spyOn(LspClient.prototype, 'start').mockImplementation(() => wait.promise)
  const stop = vi.spyOn(LspClient.prototype, 'stop').mockImplementation(() => closing.promise)
  manager.registerServer(config)
  const pending = manager.getServerForFile('one.ts')
  let finished = false
  const drained = manager.stopAll().then(() => { finished = true })
  const otherStop = manager.stopAll()
  const late = manager.getServerForFile('late.ts')
  wait.resolve()
  expect(await pending).toBeNull()
  expect(await late).toBeNull()
  expect(finished).toBe(false)
  closing.resolve()
  await Promise.all([drained, otherStop])
  expect(stop).toHaveBeenCalledTimes(1)
  expect(start).toHaveBeenCalledTimes(1)
  expect(await manager.getServerForFile('after.ts')).toBeNull()
})
