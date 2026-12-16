import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { expect, it } from 'vitest'
import { createGitServer } from '../src/git/server'

it('reports failed Git reads and writes as tool errors and still accepts valid requests', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'crabot-git-mcp-'))
  const server = createGitServer(cwd)
  const client = new Client({ name: 'git-test', version: 'test' })
  const [incoming, outgoing] = InMemoryTransport.createLinkedPair()
  try {
    await server.connect(outgoing)
    await client.connect(incoming)
    const status = () => client.callTool({ name: 'git_status', arguments: {} })
    const failedRead = await status()
    expect(failedRead.isError).toBe(true)
    expect(failedRead.content).toMatchObject([{ text: expect.stringMatching(/^git (status|branch) failed/) }])

    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd })
    const failedWrite = await client.callTool({
      name: 'git_branch', arguments: { action: 'checkout', name: 'missing' },
    })
    expect(failedWrite.isError).toBe(true)
    expect(failedWrite.content).toMatchObject([{ text: expect.stringContaining('git checkout failed') }])
    const valid = await status()
    expect(valid.isError).not.toBe(true)
    expect(valid.content).toMatchObject([{ text: expect.stringContaining('"branch":"main"') }])
  } finally {
    await client.close()
    await server.close()
    rmSync(cwd, { recursive: true, force: true })
  }
})
