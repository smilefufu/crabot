import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { expect, it, vi } from 'vitest'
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
