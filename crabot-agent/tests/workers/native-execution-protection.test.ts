import { afterEach, describe, expect, it, vi } from 'vitest'
import * as protection from '../../src/engine/execution-protection.js'
import { ClaudeCodeAdapter } from '../../src/workers/claude-code/adapter.js'
import { CodexWorkerAdapter } from '../../src/workers/codex/adapter.js'
import { CodexAppServerClient } from '../../src/workers/codex/app-server-client.js'
import { executionAdmission } from '../../src/workers/execution-policy.js'
import { BUILTIN_WORKER_PERMISSIONS } from '../../src/workers/builtin/runtime.js'

const refusal = 'host execution unavailable'
const workspace = { root: '/absent-qualification-fixture' }
const caps = { skills: [], mcp_servers: [] }

afterEach(() => vi.restoreAllMocks())

describe('native Worker execution protection', () => {
  it.each([['claude-code', ClaudeCodeAdapter], ['codex', CodexWorkerAdapter]] as const)(
    'refuses %s detection and work on a persisted session before reaching the native runtime',
    async (impl, Adapter) => {
      vi.spyOn(protection, 'assertHostExecutionAllowed').mockImplementation(() => { throw new Error(refusal) })
      const resolveUserLevelBinary = vi.fn(async () => ({ global_detected: false }))
      const adapter = new Adapter({ dataDir: workspace.root, resolveUserLevelBinary })
      const previous = { worker_id: 'test', seq: 1, impl, session_ref: 'persisted' }
      try {
        const principal = { ...BUILTIN_WORKER_PERMISSIONS, storage: { scope: 'all', access: 'readwrite' } as const }
        expect(executionAdmission(impl, principal).status).toBe('blocked')
        expect(executionAdmission('builtin', principal).status).toBe('allowed')
        await expect(adapter.detect()).resolves.toMatchObject({ installed: false, activated: false })
        expect(resolveUserLevelBinary).not.toHaveBeenCalled()
        await expect(adapter.provision(workspace, caps)).rejects.toThrow(refusal)
        await expect(adapter.resume(previous, 'new input')).rejects.toThrow(refusal)
        await expect(adapter.sendInput(previous, 'new input')).rejects.toThrow(refusal)
        await expect(adapter.respondToUi(previous, { kind: 'keys', keys: ['Enter'] })).rejects.toThrow(refusal)
      } finally {
        await adapter.dispose()
      }
    },
  )

  it('rejects app-server startup before spawning a process', () => {
    vi.spyOn(protection, 'assertHostExecutionAllowed').mockImplementation(() => { throw new Error(refusal) })
    let client: CodexAppServerClient | undefined
    try {
      expect(() => {
        client = new CodexAppServerClient({ command: 'exit 0', cwd: workspace.root, env: {} })
      }).toThrow(refusal)
    } finally { void client?.terminate() }
  })
})
