import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { expect, it, vi } from 'vitest'
import { LspServerManager } from '../src/lsp/lsp-server-manager.js'
import { createLspServer } from '../src/lsp/server.js'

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
