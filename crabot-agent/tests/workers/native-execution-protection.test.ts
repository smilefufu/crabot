import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, mkdir, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { TmuxDriver } from '../../src/workers/tmux/driver.js'
import { writeFinalTerminalSnapshot } from '../../src/workers/tmux/terminal-snapshot.js'
import * as protection from '../../src/engine/execution-protection.js'
import { ClaudeCodeAdapter } from '../../src/workers/claude-code/adapter.js'
import { CodexWorkerAdapter } from '../../src/workers/codex/adapter.js'
import { CodexAppServerClient } from '../../src/workers/codex/app-server-client.js'
import { verifyNativeBinding } from '../../src/workers/provision/native-runtime.js'
import { executionAdmission } from '../../src/workers/execution-policy.js'
import { BUILTIN_WORKER_PERMISSIONS } from '../../src/workers/builtin/runtime.js'

const refusal = 'host execution unavailable'
const workspace = { root: '/absent-qualification-fixture' }
const caps = { skills: [], mcp_servers: [] }

afterEach(() => vi.restoreAllMocks())

describe('native Worker execution protection', () => {
  it('refuses to provision a bound Codex project when its private runtime is missing', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'codex-bound-profile-'))
    try {
      const project = join(dir, 'project'), source = join(dir, 'source')
      await mkdir(project); await mkdir(source)
      const adapter = new CodexWorkerAdapter({ dataDir: join(dir, 'data'), codexHomeSource: source })
      const bound = { root: project, workspace_id: 'default' }
      await expect(adapter.provision(bound, caps)).rejects.toThrow(/私有运行目录/)
      expect(await readdir(project)).toEqual([])
      await expect(verifyNativeBinding({ root: project }, bound)).rejects.toThrow()
      await expect(verifyNativeBinding({ root: project }, { root: project })).resolves.toBeUndefined()
    } finally { await rm(dir, { recursive: true, force: true }) }
  })

  it.skipIf(process.platform !== 'darwin')('shows the Mac App resource restriction while its sealed host carrier stays unavailable', () => {
    const app = require('../../../scripts/lib/mac-app-binding.cjs')
    const host = require('../../../scripts/lib/system-host-execution.cjs')
    const shape = vi.spyOn(app, 'macAppPathForCore').mockReturnValue('/fixture/Crabot.app')
    const selected = vi.spyOn(host, 'selectedHostInstallation').mockImplementation(() => { throw new Error('sealed host carrier unavailable') })
    const principal = { ...BUILTIN_WORKER_PERMISSIONS, storage: { scope: 'all', access: 'readwrite' } as const }
    for (const impl of ['claude-code', 'codex'] as const) {
      const admission = executionAdmission(impl, principal)
      expect(admission.status).toBe('blocked')
      expect(admission.reasons.join()).toContain('尚未核实外部 Worker 及其子进程的资源用量和退出回收')
      expect(admission.reasons.join()).toContain('请使用内置 Worker')
    }
    expect(shape).toHaveBeenCalledTimes(2)
    expect(selected).not.toHaveBeenCalled()
  })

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

  it.each([['claude-code', ClaudeCodeAdapter], ['codex', CodexWorkerAdapter]] as const)(
    'reads %s terminal history without reopening the old carrier in restricted system or user mode',
    async (impl, Adapter) => {
      const system = vi.spyOn(protection, 'requiresManagedSystemExecution').mockReturnValue(true)
      vi.spyOn(protection, 'installedPersonalExecutionPlatform').mockReturnValue('linux')
      const dataDir = await mkdtemp(join(tmpdir(), 'crabot-terminal-history-'))
      const workerDir = join(dataDir, 'original'), tmux = new TmuxDriver()
      const probe = vi.spyOn(tmux, 'isAlive').mockRejectedValue(Error('live carrier cannot be inspected'))
      const adapter = new Adapter({ dataDir, tmux })
      const handle = { worker_id: 'original', incarnation_id: 'original-incarnation', seq: 1, impl, session_ref: 'original-session' }
      try {
        await mkdir(workerDir)
        await writeFile(join(workerDir, 'meta-1.json'), JSON.stringify({ seq: 1, workspace_root: dataDir, session_id: 'original-session' }))
        await writeFinalTerminalSnapshot(workerDir, 1, 'saved terminal')
        for (const mode of [true, false]) {
          system.mockReturnValue(mode)
          await expect(adapter.readTerminal(handle)).resolves.toMatchObject({ kind: 'final_terminal', text: 'saved terminal' })
          expect(probe).not.toHaveBeenCalled()
        }
        await rm(join(workerDir, 'terminal-final-1.json'))
        await expect(adapter.readTerminal(handle)).resolves.toEqual({ kind: 'unavailable', unavailable_reason: 'no_final_terminal_snapshot' })
        expect(probe).not.toHaveBeenCalled()
      } finally {
        await adapter.dispose()
        await rm(dataDir, { recursive: true, force: true })
      }
    },
  )

  it.each([['claude-code', ClaudeCodeAdapter], ['codex', CodexWorkerAdapter]] as const)(
    'retains an unknown %s stop when only the old named terminal is known',
    async (impl, Adapter) => {
      vi.spyOn(protection, 'requiresManagedSystemExecution').mockReturnValue(false)
      vi.spyOn(protection, 'installedPersonalExecutionPlatform').mockReturnValue('darwin')
      const dataDir = await mkdtemp(join(tmpdir(), 'crabot-unknown-stop-')), tmux = new TmuxDriver()
      const probe = vi.spyOn(tmux, 'isAlive').mockRejectedValue(Error('a terminal name is not the original process'))
      const kill = vi.spyOn(tmux, 'killSession').mockResolvedValue(undefined)
      const adapter = new Adapter({ dataDir, tmux })
      try {
        await mkdir(join(dataDir, 'original'))
        await writeFile(join(dataDir, 'original', 'meta-1.json'), JSON.stringify({ seq: 1, workspace_root: dataDir, session_id: 'old' }))
        await expect(adapter.kill({ worker_id: 'original', incarnation_id: 'original-incarnation', seq: 1, impl, session_ref: 'old' }))
          .rejects.toHaveProperty('code', 'OUTCOME_UNKNOWN')
        expect(probe).not.toHaveBeenCalled()
        expect(kill).not.toHaveBeenCalled()
      } finally {
        await adapter.dispose()
        await rm(dataDir, { recursive: true, force: true })
      }
    },
  )

  it('does not create a Codex app server for old child history when an earlier probe was successful', async () => {
    vi.spyOn(protection, 'requiresManagedSystemExecution').mockReturnValue(false)
    vi.spyOn(protection, 'installedPersonalExecutionPlatform').mockReturnValue('darwin')
    const dir = await mkdtemp(join(tmpdir(), 'crabot-old-codex-child-')), tmux = new TmuxDriver()
    const adapter = new CodexWorkerAdapter({ dataDir: dir, tmux })
    const handle = { impl: 'codex' as const, worker_id: 'original', incarnation_id: 'original-identity', seq: 1,
      session_ref: '11111111-1111-4111-8111-111111111111' }
    const probe = vi.spyOn(tmux, 'isAlive').mockRejectedValue(Error('child history cannot probe the original terminal'))
    try {
      await mkdir(join(dir, 'original'))
      await writeFile(join(dir, 'original', 'meta-1.json'), JSON.stringify({ seq: 1, workspace_root: dir, session_id: handle.session_ref }))
      Object.assign(adapter, { appServerSubagentSupported: true })
      await expect(adapter.listSubagents(handle)).rejects.toMatchObject({ code: 'NOT_READY' })
      await expect(adapter.getSubagent(handle, 'original-child')).rejects.toMatchObject({ code: 'NOT_READY' })
      await expect(adapter.readSubagentTrace(handle, 'original-child')).rejects.toMatchObject({ code: 'NOT_READY' })
      expect(probe).not.toHaveBeenCalled()
    } finally {
      await adapter.dispose()
      await rm(dir, { recursive: true, force: true })
    }
  })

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
