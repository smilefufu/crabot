import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { expect, it, vi } from 'vitest'
import { LspClient } from '../src/lsp/lsp-client.js'
import { LspServerManager } from '../src/lsp/lsp-server-manager.js'

// A real child with a finite lifetime. A failed handshake must not start an untracked replacement.
it('waits for the failed child to exit before accepting a retry and drains a startup during stop', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'crabot-lsp-exit-'))
  const starts = path.join(root, 'starts'), allow = path.join(root, 'allow')
  const child = `
    const fs = require('node:fs'), [log, allow] = process.argv.slice(1)
    fs.appendFileSync(log, process.pid + '\\n')
    const attempt = fs.readFileSync(log, 'utf8').trim().split('\\n').length
    const rpc = require(process.argv[3])
    const connection = rpc.createMessageConnection(new rpc.StreamMessageReader(process.stdin), new rpc.StreamMessageWriter(process.stdout))
    const watchdog = setTimeout(() => process.exit(2), 3000)
    connection.onRequest('initialize', async () => {
      if (attempt === 1) throw new Error('injected initialization failure')
      while (!fs.existsSync(allow)) await new Promise(done => setTimeout(done, 5))
      return { capabilities: {} }
    })
    connection.onRequest('shutdown', () => null)
    connection.onNotification('exit', () => { clearTimeout(watchdog); process.exit(0) })
    if (attempt === 1) process.on('SIGTERM', () => setTimeout(() => process.exit(0), 300))
    connection.listen()
  `
  const pids = () => fs.existsSync(starts) ? fs.readFileSync(starts, 'utf8').trim().split('\n').map(Number) : []
  const manager = new LspServerManager(root)
  manager.registerServer({ name: 'conditioned', extensions: ['.ts'], languageIds: {'.ts':'typescript'},
    command: process.execPath, args: ['-e',child,starts,allow,require.resolve('vscode-jsonrpc/node')] })
  try {
    const lookup = await Promise.allSettled([manager.getServerForFile('one.ts'), manager.getServerForFile('two.ts')])
    expect(lookup.map(result => result.status)).toEqual(['rejected','rejected'])
    expect(pids()).toHaveLength(1)
    expect(() => process.kill(pids()[0], 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }))
    const retry = manager.getServerForFile('two.ts')
    await vi.waitFor(() => expect(pids()).toHaveLength(2))
    const stopping = manager.stopAll()
    fs.writeFileSync(allow, '')
    expect(await retry).toBeNull()
    await stopping
    for (const pid of pids()) expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }))
  } finally {
    fs.writeFileSync(allow, '')
    await manager.stopAll()
    fs.rmSync(root, { recursive: true, force: true })
  }
}, 15000)

it('refreshes edited files for parallel symbol queries and opens them once on the replacement server', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'crabot-lsp-reopen-'))
  const child = `
    const fs = require('node:fs'), rpc = require(process.argv[1])
    const connection = rpc.createMessageConnection(new rpc.StreamMessageReader(process.stdin), new rpc.StreamMessageWriter(process.stdout))
    const docs = new Map()
    connection.onRequest('initialize', () => ({ capabilities: {} }))
    connection.onNotification('initialized', () => fs.appendFileSync('starts', 'x'))
    connection.onNotification('textDocument/didOpen', ({textDocument: doc}) => {
      docs.set(doc.uri, { text: doc.text, version: doc.version, opens: (docs.get(doc.uri)?.opens ?? 0) + 1 })
    })
    connection.onNotification('textDocument/didChange', ({textDocument: doc, contentChanges}) => {
      Object.assign(docs.get(doc.uri), { text: contentChanges[0].text, version: doc.version })
    })
    connection.onRequest('textDocument/documentSymbol', ({textDocument}) => docs.get(textDocument.uri) ?? null)
    connection.onNotification('test/crash', () => process.exit(17))
    connection.onRequest('shutdown', () => null)
    connection.onNotification('exit', () => process.exit(0))
    connection.listen()
    setTimeout(() => process.exit(31), 5000)
  `
  const manager = new LspServerManager(root)
  manager.registerServer({ name: 'restart', extensions: ['.ts'], languageIds: { '.ts': 'typescript' },
    command: process.execPath, args: ['-e', child, require.resolve('vscode-jsonrpc/node')] })
  const files = ['one.ts', 'two.ts'].map(name => path.join(root, name))
  const query = (file: string) => manager.sendRequest(file, 'textDocument/documentSymbol',
    { textDocument: { uri: pathToFileURL(file).href } })
  try {
    for (const file of files) fs.writeFileSync(file, 'original')
    expect(await Promise.all(files.map(query))).toEqual(files.map(() => ({ text: 'original', version: 1, opens: 1 })))
    fs.writeFileSync(files[0], 'modified')
    const edited = { text: 'modified', version: 2, opens: 1 }
    expect(await Promise.all([query(files[0]), query(files[0])])).toEqual([edited, edited])
    fs.unlinkSync(files[0])
    await expect(query(files[0])).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await query(files[1])).toEqual({ text: 'original', version: 1, opens: 1 })
    fs.writeFileSync(files[0], 'restored')
    expect(await query(files[0])).toEqual({ text: 'restored', version: 3, opens: 1 })
    const client = (await manager.getServerForFile(files[0]))!
    client.sendNotification('test/crash', {})
    await vi.waitFor(() => expect(fs.readFileSync(path.join(root, 'starts'), 'utf8')).toBe('xx'), { timeout: 4000 })
    for (const file of files) fs.writeFileSync(file, path.basename(file))
    const expected = files.map(file => ({ text: path.basename(file), version: 1, opens: 1 }))
    expect(await Promise.all(files.map(query))).toEqual(expected)
    expect(await query(files[0])).toEqual(expected[0])
  } finally {
    await manager.stopAll()
    fs.rmSync(root, { recursive: true, force: true })
  }
}, 15000)

it('bounds automatic restarts even when each replacement finishes its handshake before crashing', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'crabot-lsp-budget-'))
  const starts = path.join(root, 'starts')
  const child = `
    const fs = require('node:fs'), rpc = require(process.argv[1])
    fs.appendFileSync('starts', process.pid + '\\n')
    // Cap the fixture even when the client fails to enforce its own budget.
    if (fs.readFileSync('starts', 'utf8').trim().split('\\n').length > 2) process.exit(19)
    const connection = rpc.createMessageConnection(new rpc.StreamMessageReader(process.stdin), new rpc.StreamMessageWriter(process.stdout))
    connection.onRequest('initialize', () => ({ capabilities: {} }))
    connection.onNotification('initialized', () => process.exit(17))
    connection.listen()
    setTimeout(() => process.exit(31), 3000)
  `
  const client = new LspClient({
    command: process.execPath, args: ['-e', child, require.resolve('vscode-jsonrpc/node')], cwd: root, maxRestarts: 1,
  })
  const pids = () => fs.readFileSync(starts, 'utf8').trim().split('\n').map(Number)
  try {
    await client.start()
    await vi.waitFor(() => {
      expect(pids().length).toBeGreaterThanOrEqual(2)
      expect(client.getState()).toBe('error')
      for (const pid of pids()) expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }))
    }, { timeout: 5000 })
    expect(pids()).toHaveLength(2)
  } finally {
    await client.stop()
    fs.rmSync(root, { recursive: true, force: true })
  }
}, 10000)
