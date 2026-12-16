import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { expect, it, vi } from 'vitest'
import { LspClient } from '../src/lsp/lsp-client.js'
import { LspServerManager } from '../src/lsp/lsp-server-manager.js'
import { createLspServer } from '../src/lsp/server.js'

it('keeps literal # and %23 paths distinct through open, parallel queries and returned locations', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'crabot #lsp-'))
  const files = ['文档#A.ts', '文档#B.ts', '文档%23A.ts'].map(name => path.join(root, name))
  vi.spyOn(LspClient.prototype, 'start').mockResolvedValue()
  const opened = vi.spyOn(LspClient.prototype, 'sendNotification').mockImplementation(() => {})
  const queries = vi.spyOn(LspClient.prototype, 'sendRequest').mockResolvedValue([])
  const { server, stopAll } = createLspServer(root)
  const client = new Client({ name: 'lsp-test', version: '1' })
  const [outgoing, incoming] = InMemoryTransport.createLinkedPair()
  try {
    for (const file of files) fs.writeFileSync(file, 'export const value = 1')
    await Promise.all([client.connect(outgoing), server.connect(incoming)])
    await Promise.all(files.map(file_path => client.callTool({ name: 'document_symbols', arguments: { file_path } })))
    for (const calls of [opened.mock.calls, queries.mock.calls]) {
      expect(calls.map(([, params]) => fileURLToPath((params as { textDocument: { uri: string } }).textDocument.uri)).sort())
        .toEqual([...files].sort())
    }
    queries.mockResolvedValueOnce([{ uri: pathToFileURL(files[2]).href, range: { start: { line: 0, character: 0 } } }])
    const result = await client.callTool({ name: 'get_definition', arguments: { file_path: files[0], line: 1, character: 1 } })
    expect(result.content).toEqual([{ type: 'text', text: JSON.stringify({ definitions: [{ file: files[2], line: 1, column: 1 }] }) }])
  } finally {
    await stopAll()
    await Promise.all([client.close(), server.close()])
    vi.restoreAllMocks()
    fs.rmSync(root, { recursive: true, force: true })
  }
})

it('reports a denied document as an MCP tool error and keeps an empty allowed document successful', async () => {
  const request = vi.spyOn(LspServerManager.prototype, 'sendRequest')
    .mockRejectedValueOnce(new Error('EPERM: operation not permitted'))
    .mockResolvedValueOnce([])
  const { server, stopAll } = createLspServer('.')
  const client = new Client({ name: 'lsp-test', version: '1' })
  const [outgoing, incoming] = InMemoryTransport.createLinkedPair()
  const lookup = (file_path: string) => client.callTool({ name: 'document_symbols', arguments: { file_path } })
  try {
    await Promise.all([client.connect(outgoing), server.connect(incoming)])
    expect(await lookup('denied.ts')).toMatchObject({
      isError: true, content: [{ type: 'text', text: JSON.stringify({ error: 'Document symbols failed: EPERM: operation not permitted' }) }],
    })
    const empty = await lookup('empty.ts')
    expect(empty.isError).not.toBe(true)
    expect(empty.content).toEqual([{ type: 'text', text: '{"symbols":[]}' }])
  } finally {
    request.mockRestore()
    await stopAll()
    await Promise.all([client.close(), server.close()])
  }
})
