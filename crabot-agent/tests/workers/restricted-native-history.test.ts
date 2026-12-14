import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import * as protection from '../../src/engine/execution-protection.js'
import { ClaudeCodeAdapter } from '../../src/workers/claude-code/adapter.js'
import { CodexWorkerAdapter } from '../../src/workers/codex/adapter.js'
import { TmuxDriver } from '../../src/workers/tmux/driver.js'

const session = '11111111-1111-4111-8111-111111111111'
const time = '2026-12-14T00:00:00.000Z'
const originalText = 'owner retained message'

describe.each(['claude-code', 'codex'] as const)('restricted original %s history', impl => {
  let dir: string, workspace: string, projects: string, source: string, metaFile: string, contents: string
  let adapter: ClaudeCodeAdapter | CodexWorkerAdapter
  const handle = { worker_id: 'original', incarnation_id: 'original-incarnation', seq: 1, impl, session_ref: session }
  const tmux = new TmuxDriver()
  const verify = vi.fn(async () => {})
  const original = vi.fn(async () => ({ recordedRoot: workspace, workspace: { root: workspace }, verify }))

  beforeEach(async () => {
    vi.spyOn(protection, 'requiresManagedSystemExecution').mockReturnValue(true)
    vi.spyOn(tmux, 'isAlive').mockRejectedValue(Error('reading history must not inspect a terminal'))
    dir = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'restricted-native-history-')))
    workspace = join(dir, 'workspace'); projects = join(dir, 'projects')
    const data = join(dir, 'data')
    metaFile = join(data, handle.worker_id, 'meta-1.json')
    source = impl === 'claude-code' ? join(projects, workspace.replace(/[^a-zA-Z0-9]/g, '-'), session + '.jsonl')
      : join(workspace, '.codex', 'sessions', '2026', '12', '14', 'rollout-2026-12-14T00-00-00-' + session + '.jsonl')
    contents = JSON.stringify(impl === 'claude-code'
      ? { type: 'assistant', timestamp: time, message: {role:'assistant', content:[{type:'text',text:originalText}]} }
      : { type: 'response_item', timestamp: time, payload: {type:'message', role:'assistant', content:[{type:'output_text',text:originalText}]} }) + '\n'
    if (impl === 'codex') contents = JSON.stringify({ type: 'session_meta', timestamp: time, payload: { id: session } }) + '\n' + contents
    await fs.mkdir(workspace); await fs.mkdir(dirname(metaFile), { recursive: true }); await fs.mkdir(dirname(source), { recursive: true })
    await fs.writeFile(source, contents)
    await fs.writeFile(metaFile, JSON.stringify({ seq: 1, workspace_root: workspace, session_id: session, session_discovery: 'discovered' }))
    original.mockClear(); verify.mockClear()
    const deps = { dataDir: data, tmux, readOriginalNativeHistory: original, readWorkspaceHistory: async () => null }
    adapter = impl === 'claude-code' ? new ClaudeCodeAdapter({ ...deps, claudeProjectsDir: projects }) : new CodexWorkerAdapter(deps)
  })
  afterEach(async () => { await adapter.dispose(); vi.restoreAllMocks(); await fs.rm(dir, { recursive: true, force: true }) })

  it('reads the original native file and cursor with no process probe after restart', async () => {
    const before = await fs.readFile(metaFile, 'utf8')
    const trace = await adapter.readTrace(handle)
    expect(trace.events.filter(event => event.kind === 'message').map(event => event.summary)).toEqual([originalText])
    expect(trace.nextCursor).toEqual({ offset: impl === 'codex' ? 2 : 1 })
    expect((await adapter.readTrace(handle, trace.nextCursor)).events).toEqual([])
    expect(original).toHaveBeenCalledWith(handle)
    expect(verify).toHaveBeenCalled()
    expect(tmux.isAlive).not.toHaveBeenCalled()
    expect(await fs.readFile(metaFile, 'utf8')).toBe(before)
    expect(await fs.readFile(source, 'utf8')).toBe(contents)
  })

  it('does not use a missing or changed original binding or a redirected native file', async () => {
    original.mockRejectedValueOnce(Error('original binding unavailable'))
    await expect(adapter.readTrace(handle)).rejects.toThrow()
    const bytes = await fs.readFile(metaFile, 'utf8')
    await fs.writeFile(metaFile, JSON.stringify({ ...JSON.parse(bytes), session_id: 'different' }))
    await expect(adapter.readTrace(handle)).rejects.toThrow()
    await fs.writeFile(metaFile, bytes)
    const elsewhere = join(dir, 'other.jsonl')
    await fs.rename(source, elsewhere); await fs.symlink(elsewhere, source)
    const observed = await adapter.readTrace(handle).catch(() => undefined)
    expect(observed?.events ?? []).toEqual([])
    expect(tmux.isAlive).not.toHaveBeenCalled()
  })

  if (impl === 'claude-code') it('reads original on-disk child history without reviving Claude', async () => {
    const child = 'agent-c0ffee', directory = join(dirname(source), session, 'subagents')
    await fs.mkdir(directory, {recursive:true})
    await fs.writeFile(join(directory, child + '.jsonl'), JSON.stringify({agentId:child,timestamp:time,type:'assistant',message:{content:'answer',stop_reason:'end_turn'}}) + '\n')
    expect(await adapter.listSubagents(handle)).toMatchObject([{subagent_id:child,status:'completed'}])
    expect((await adapter.readSubagentTrace(handle, child)).events[0].summary).toBe('answer')
    expect(tmux.isAlive).not.toHaveBeenCalled()
  })
  if (impl === 'codex') it('does not substitute an unverified legacy Codex home or a managed carrier with a plain file', async () => {
    const bytes = await fs.readFile(metaFile, 'utf8')
    for (const extra of [{codex_home:join(dir,'other-worker')},{managed_runtime_inode:'17',managed_runtime_device:'1'}]) {
      await fs.writeFile(metaFile, JSON.stringify({...JSON.parse(bytes),...extra}))
      await expect(adapter.readTrace(handle)).rejects.toThrow()
    }
    expect(tmux.isAlive).not.toHaveBeenCalled()
  })
})

