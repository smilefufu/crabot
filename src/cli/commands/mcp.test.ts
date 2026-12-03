import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { Command } from 'commander'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { registerMcpCommands } from './mcp.js'
import { executeReverse } from './undo.js'
import type { CliContext } from '../main.js'
import type { UndoEntry } from '../undo-log.js'

describe('CLI mcp update / restart / add --env', () => {
  let tmpDir: string

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'crabot-cli-mcp-'))
  })

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true })
  })

  it('registers mcp update and mcp restart subcommands', () => {
    const program = new Command()
    registerMcpCommands(program)
    const mcp = program.commands.find((c) => c.name() === 'mcp')!
    const names = mcp.commands.map((c) => c.name())
    expect(names).toEqual(expect.arrayContaining(['list', 'show', 'add', 'update', 'restart', 'import', 'delete']))
  })

  it('executeReverse supports mcp update --restore-snapshot via PATCH /api/mcp-servers/:id', async () => {
    let patchedPath: string | undefined
    let patchedBody: unknown
    const ctx = {
      dataDir: tmpDir,
      mode: 'ai',
      actor: 'human',
      client: {
        getList: async <T>(): Promise<T[]> => [{ id: 'mcp-1', name: 'lineage-collab' }] as T[],
        patch: async <T>(url: string, body: unknown): Promise<T> => {
          patchedPath = url
          patchedBody = body
          return { id: 'mcp-1', name: 'lineage-collab' } as T
        },
      },
    } as unknown as CliContext

    const entry: UndoEntry = {
      id: 'undo-mcp-1',
      executed_at: '2026-12-03T00:00:00Z',
      expires_at: '2026-12-04T00:00:00Z',
      actor: 'human',
      original_command: 'mcp update lineage-collab',
      reverse: {
        command: 'mcp update mcp-1 --restore-snapshot',
        preview_description: 'restore MCP server lineage-collab',
      },
      snapshot: {
        name: 'lineage-collab',
        transport: 'stdio',
        command: 'python3',
        args: ['-I', 'old.py'],
        env: { LINEAGE_AGENT: 'crabot' },
      },
    }

    await executeReverse(ctx, entry)
    expect(patchedPath).toBe('/api/mcp-servers/mcp-1')
    expect(patchedBody).toEqual(entry.snapshot)
  })
})
