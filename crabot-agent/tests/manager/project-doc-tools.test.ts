import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { promises as fs } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

import { buildProjectDocTools, authorizeProjectRoot, checkProjectFileAccess } from '../../src/manager/tools/project-doc-tools.js'
import type { WakeEvent } from '../../src/manager/loop.js'
import type { ManagerKey } from '../../src/manager/types.js'
import type { ResolvedPermissions } from '../../src/types.js'
import type { WorkerContext } from '../../src/workers/harness/context-store.js'
import type { LedgerWorker } from '../../src/workers/harness/ledger-types.js'
import type { LedgerStore } from '../../src/workers/harness/ledger-store.js'
import type { ProjectDocSummarizer } from '../../src/manager/project-doc-summarizer.js'

const KEY = 'feishu::cotton-candy' as ManagerKey
const OTHER_KEY = 'feishu::other' as ManagerKey

function permissions(overrides: Partial<ResolvedPermissions> = {}): ResolvedPermissions {
  return {
    tool_access: {
      memory: false,
      messaging: false,
      task: false,
      mcp_skill: false,
      file_io: true,
      browser: false,
      shell: false,
      remote_exec: false,
      desktop: false,
    },
    cli_access: {
      provider: 'none', agent: 'none', mcp: 'none', skill: 'none', schedule: 'none',
      channel: 'none', friend: 'none', permission: 'none', config: 'none', undo: 'none',
    },
    storage: null,
    memory_scopes: [],
    ...overrides,
  }
}

function worker(workerId: string, managerKey: ManagerKey, workspace: string): LedgerWorker {
  return {
    worker_id: workerId,
    manager_key: managerKey,
    task: {
      id: workerId,
      title: `任务 ${workerId}`,
      status: 'running',
      created_at: '2026-09-04T00:00:00.000Z',
    },
    origin: { trigger_type: 'message' },
    report_to: { channel_id: 'feishu', session_id: 'cotton-candy' },
    incarnations: [{
      incarnation_id: `${workerId}-inc`,
      seq: 1,
      impl: 'builtin',
      state: 'running',
      workspace,
      session_ref: `${workerId}-session`,
      started_at: '2026-09-04T00:00:00.000Z',
    }],
    updated_at: '2026-09-04T00:00:00.000Z',
  }
}

function humanWake(perms?: ResolvedPermissions): WakeEvent {
  return {
    kind: 'human_messages',
    messages: [],
    ...(perms ? { principalPermissions: perms } : {}),
  }
}

function workerWake(workerId: string): WakeEvent {
  return {
    kind: 'worker_event',
    event: {
      ts: '2026-09-04T00:00:00.000Z',
      kind: 'turn_completed',
      worker_id: workerId,
      seq: 1,
    },
  }
}

describe('project document tools', () => {
  let root: string
  let project: string
  let sibling: string
  let workers: LedgerWorker[]
  let contexts: Map<string, WorkerContext>
  let ledger: LedgerStore

  beforeEach(async () => {
    root = await fs.mkdtemp(join(tmpdir(), 'project-doc-tools-'))
    project = join(root, 'project')
    sibling = join(root, 'sibling')
    await fs.mkdir(join(project, 'docs'), { recursive: true })
    await fs.mkdir(sibling, { recursive: true })
    await fs.writeFile(join(project, 'README.md'), '# 项目\n入口说明\n')
    await fs.writeFile(join(project, 'docs', 'ARCHITECTURE.md'), '# 架构\n关键数据流\n')
    await fs.writeFile(join(project, 'notes.txt'), '白名单文本，list 可见\n第二行\n')
    workers = [worker('w-project', KEY, project), worker('w-sibling', KEY, sibling)]
    contexts = new Map([
      ['w-project', { principal_permissions: permissions() }],
      ['w-sibling', { principal_permissions: permissions() }],
    ])
    ledger = {
      listWorkers: vi.fn(async (key: ManagerKey) => workers.filter((entry) => entry.manager_key === key)),
      findWorker: vi.fn(async (workerId: string) => {
        const found = workers.find((entry) => entry.worker_id === workerId)
        return found ? { managerKey: found.manager_key, worker: found } : undefined
      }),
    } as unknown as LedgerStore
  })

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true })
  })

  function tools(
    wakeEvent: WakeEvent | undefined,
    managerPrincipalPermissions?: ResolvedPermissions,
    supportsVision?: () => boolean | undefined,
    summarizer?: ProjectDocSummarizer,
  ) {
    return buildProjectDocTools({
      ledger,
      readWorkerContext: async (workerId) => contexts.get(workerId),
      managerKey: KEY,
      managerPrincipalPermissions: managerPrincipalPermissions
        ?? (wakeEvent && 'principalPermissions' in wakeEvent ? wakeEvent.principalPermissions : undefined),
      supportsVision,
      ...(summarizer ? { summarizer } : {}),
    })
  }

  function tool(
    wakeEvent: WakeEvent | undefined,
    name: string,
    managerPrincipalPermissions?: ResolvedPermissions,
    summarizer?: ProjectDocSummarizer,
  ) {
    return tools(wakeEvent, managerPrincipalPermissions, undefined, summarizer).find((entry) => entry.name === name)!
  }

  for (const mode of ['managed default', 'explicit read', 'all', 'narrow docs', 'no file entry', 'wrong Manager', 'outside scope']) it('preserves original history read qualification: ' + mode, async () => {
    workers[0].task = { ...workers[0].task, status: 'closed', closed: { by: 'migration', at: '2026-10-21T00:00:00.000Z' } }
    const moved = join(root, 'moved-project')
    await fs.rename(project, moved)
    const actual = await fs.realpath(moved)
    const stored = mode === 'all' ? { scope: 'all' as const, access: 'read' as const }
      : mode === 'managed default' ? null
      : { workspace_path: mode === 'narrow docs' ? join(project, 'docs') : mode === 'outside scope' ? sibling : project, access: 'read' as const }
    const principal = permissions({ storage: stored })
    if (mode === 'no file entry') principal.tool_access = { ...principal.tool_access, file_io: false }
    const beforePermissions = JSON.stringify(principal), beforeWorker = JSON.stringify(workers[0])
    if (mode === 'wrong Manager') workers[0].manager_key = OTHER_KEY
    const historyWorkspace = vi.fn(async (id: string, incarnation: string) => id === 'w-project' && incarnation === 'w-project-inc'
      ? { before_root: project, after_root: actual, verify: async () => {}, managedScope: async () => mode === 'managed default' ? actual : undefined } : null)
    const deps = { ledger, managerKey: KEY, managerPrincipalPermissions: principal,
      readWorkerContext: async (id: string) => contexts.get(id), historyWorkspace }
    const inspect = buildProjectDocTools(deps)[0]
    const logical = mode === 'narrow docs' ? join(project, 'docs') : project
    const result = await inspect.call({ project_root: logical, operation: 'read', path: mode === 'narrow docs' ? 'ARCHITECTURE.md' : 'README.md' }, {} as never)
    const denied = ['no file entry', 'wrong Manager', 'outside scope'].includes(mode)
    expect(result.isError).toBe(denied)
    if (!denied) {
      expect(JSON.parse(result.output).content).toContain(mode === 'narrow docs' ? '关键数据流' : '入口说明')
      await expect(authorizeProjectRoot(deps, logical, true)).rejects.toThrow()
      expect((await checkProjectFileAccess(deps, actual, true)).allowed).toBe(false)
    }
    if (mode === 'narrow docs') await expect(authorizeProjectRoot(deps, project, false)).rejects.toThrow('PERMISSION_DENIED')
    if (mode === 'wrong Manager') expect(historyWorkspace).not.toHaveBeenCalled()
    expect(JSON.stringify(principal)).toBe(beforePermissions)
    if (mode !== 'wrong Manager') expect(JSON.stringify(workers[0])).toBe(beforeWorker)
    expect(await fs.readFile(join(actual, 'README.md'), 'utf8')).toContain('入口说明')
  })

  it('uses verified history when the old root is recreated, and refuses a redirected mapped root', async () => {
    workers[0].task = { ...workers[0].task, status: 'closed', closed: { by: 'migration', at: '2026-10-21T00:00:00.000Z' } }
    const moved = join(root, 'moved-project'); await fs.rename(project, moved)
    const actual = await fs.realpath(moved)
    await fs.mkdir(project); await fs.writeFile(join(project, 'README.md'), 'unrelated replacement')
    const deps = { ledger, managerKey: KEY, managerPrincipalPermissions: permissions(), readWorkerContext: async () => undefined,
      historyWorkspace: async (id: string) => id === 'w-project' ? { before_root: project, after_root: actual, verify: async () => {}, managedScope: async () => actual } : null }
    const inspect = buildProjectDocTools(deps)[0]
    const result = await inspect.call({ project_root: project, operation: 'read', path: 'README.md' }, {} as never)
    expect(result.isError).toBe(false); expect(JSON.parse(result.output).content).toContain('入口说明')
    const kept = moved + '-kept'; await fs.rename(moved, kept)
    try {
      await fs.symlink(kept, moved, process.platform === 'win32' ? 'junction' : 'dir')
      expect((await inspect.call({ project_root: project, operation: 'read', path: 'README.md' }, {} as never)).isError).toBe(true)
    } finally { await fs.unlink(moved); await fs.rename(kept, moved) }
    expect(await fs.readFile(join(project, 'README.md'), 'utf8')).toBe('unrelated replacement')
  })

  it('hasHistoryWorkspace 返回 false 时跳过 history 扫描与 listWorkers', async () => {
    const historyWorkspace = vi.fn(async () => null)
    const hasHistoryWorkspace = vi.fn(async () => false)
    const managedWorkspace = vi.fn((_id: string, workspace: string) => async () => fs.realpath(workspace))
    const realProject = await fs.realpath(project)

    const explicitDeps = {
      ledger,
      managerKey: KEY,
      managerPrincipalPermissions: permissions({ storage: { workspace_path: project, access: 'read' } }),
      readWorkerContext: async () => undefined,
      managedWorkspace,
      historyWorkspace,
      hasHistoryWorkspace,
    }
    await expect(authorizeProjectRoot(explicitDeps as never, project, false)).resolves.toBe(realProject)
    expect(hasHistoryWorkspace).toHaveBeenCalledTimes(1)
    expect(ledger.listWorkers).not.toHaveBeenCalled()
    expect(historyWorkspace).not.toHaveBeenCalled()

    const managedDeps = {
      ledger,
      managerKey: KEY,
      managerPrincipalPermissions: permissions(),
      readWorkerContext: async () => undefined,
      managedWorkspace,
      historyWorkspace,
      hasHistoryWorkspace,
    }
    expect((await checkProjectFileAccess(managedDeps as never, realProject, false)).allowed).toBe(true)
    expect(hasHistoryWorkspace).toHaveBeenCalledTimes(2)
    expect(ledger.listWorkers).toHaveBeenCalledTimes(1)
    expect(historyWorkspace).not.toHaveBeenCalled()
  })

  it('hasHistoryWorkspace 返回 true 时仅筛查已关闭且路径覆盖 logical 的 worker history', async () => {
    workers[0].task = { ...workers[0].task, status: 'closed', closed: { by: 'migration', at: '2026-10-21T00:00:00.000Z' } }
    workers[1].task = { ...workers[1].task, status: 'closed', closed: { by: 'migration', at: '2026-10-21T00:00:00.000Z' } }
    workers.push(
      worker('w-running', KEY, project),
      worker('w-other-closed', OTHER_KEY, project),
    )
    workers[3].task = { ...workers[3].task, status: 'closed', closed: { by: 'migration', at: '2026-10-21T00:00:00.000Z' } }

    const moved = join(root, 'moved-project')
    await fs.rename(project, moved)
    const actual = await fs.realpath(moved)
    await fs.mkdir(project)

    const listWorkers = vi.fn(async (key: ManagerKey, filter?: (entry: LedgerWorker) => boolean) =>
      workers.filter((entry) => entry.manager_key === key && (!filter || filter(entry))),
    )
    const historyWorkspace = vi.fn(async (id: string) => id === 'w-project'
      ? { before_root: project, after_root: actual, verify: async () => {}, managedScope: async () => actual }
      : null)
    const deps = {
      ledger: { ...ledger, listWorkers } as unknown as LedgerStore,
      managerKey: KEY,
      managerPrincipalPermissions: permissions(),
      readWorkerContext: async () => undefined,
      historyWorkspace,
      hasHistoryWorkspace: async () => true,
    }
    await expect(authorizeProjectRoot(deps as never, project, false)).resolves.toBe(actual)
    expect(listWorkers).toHaveBeenCalledTimes(1)
    expect(typeof listWorkers.mock.calls[0][1]).toBe('function')
    expect(historyWorkspace.mock.calls.map(([id]) => id)).toEqual(['w-project'])
  })

  it('只暴露项目文档读取，且没有 worker_id 参数或写入入口', () => {
    const built = tools(humanWake(permissions()))
    expect(built.map((entry) => entry.name)).toEqual(['inspect_project_docs'])
    expect(built[0].isReadOnly).toBe(true)
    expect(JSON.stringify(built.map((entry) => entry.inputSchema))).not.toContain('worker_id')
  })

  it('在 storage 授权根内列举、分段读取和字面搜索 Markdown', async () => {
    const wake = humanWake(permissions({ storage: { workspace_path: root, access: 'readwrite' } }))
    const inspect = tool(wake, 'inspect_project_docs')

    const listed = await inspect.call({ project_root: project, operation: 'list', page: 1, page_size: 1 }, {} as never)
    expect(listed.isError).toBe(false)
    expect(JSON.parse(listed.output)).toMatchObject({
      operation: 'list',
      items: [{ path: 'README.md', kind: 'file' }],
      pagination: { page: 1, page_size: 1, total_items: 3, total_pages: 3 },
    })
    // 白名单文本不再被 list 排除（fixture notes.txt 见 beforeEach）
    const fullList = await inspect.call({ project_root: project, operation: 'list' }, {} as never)
    expect(JSON.parse(fullList.output).items.map((item: { path: string }) => item.path)).toContain('notes.txt')

    const read = await inspect.call({
      project_root: project,
      operation: 'read',
      path: 'docs/ARCHITECTURE.md',
      start_line: 2,
      max_lines: 1,
    }, {} as never)
    expect(JSON.parse(read.output)).toMatchObject({
      operation: 'read',
      path: 'docs/ARCHITECTURE.md',
      start_line: 2,
      end_line: 2,
      total_lines: 2,
      digest: expect.stringMatching(/^[a-f0-9]{64}$/),
      content: '关键数据流',
    })

    const searched = await inspect.call({ project_root: project, operation: 'search', query: '数据流' }, {} as never)
    expect(JSON.parse(searched.output)).toEqual({
      operation: 'search',
      matches: [{ path: 'docs/ARCHITECTURE.md', line: 2, text: '关键数据流' }],
      truncated: false,
    })

    // 白名单文本可 read，行段语义与 Markdown 一致
    const textRead = await inspect.call({ project_root: project, operation: 'read', path: 'notes.txt', start_line: 2, max_lines: 1 }, {} as never)
    expect(JSON.parse(textRead.output)).toMatchObject({
      operation: 'read',
      path: 'notes.txt',
      total_lines: 2,
      content: '第二行',
    })
    // search 范围覆盖文本文件
    const textSearch = await inspect.call({ project_root: project, operation: 'search', query: '白名单' }, {} as never)
    expect(JSON.parse(textSearch.output).matches).toEqual([{ path: 'notes.txt', line: 1, text: '白名单文本，list 可见' }])
  })

  it('read_image 在视觉模型下返回压缩图像块，坏图与非图片扩展拒绝', async () => {
    const wake = humanWake(permissions({ storage: { workspace_path: root, access: 'readwrite' } }))
    const supportsVision = () => true
    const inspect = tools(wake, permissions({ storage: { workspace_path: root, access: 'readwrite' } }), supportsVision)
      .find((entry) => entry.name === 'inspect_project_docs')!
    const sharp = (await import('sharp')).default

    const png = await sharp({ create: { width: 8, height: 8, channels: 3, background: { r: 1, g: 2, b: 3 } } }).png().toBuffer()
    await fs.mkdir(join(project, 'shots'), { recursive: true })
    await fs.writeFile(join(project, 'shots', 'e10.png'), png)

    const good = await inspect.call({ project_root: project, operation: 'read_image', path: 'shots/e10.png' }, {} as never)
    expect(good.isError).toBe(false)
    expect(good.images).toHaveLength(1)
    expect(good.images![0].media_type).toMatch(/^image\/(png|jpeg)$/)
    const payload = JSON.parse(good.output)
    expect(payload).toMatchObject({ operation: 'read_image', path: 'shots/e10.png', size_bytes: png.length })
    expect(payload.digest).toMatch(/^[a-f0-9]{64}$/)

    // 截断图（写入中产物）→ 工具错误，不进对话
    await fs.writeFile(join(project, 'shots', 'truncated.png'), png.subarray(0, Math.floor(png.length / 2)))
    const bad = await inspect.call({ project_root: project, operation: 'read_image', path: 'shots/truncated.png' }, {} as never)
    expect(bad.isError).toBe(true)
    expect(bad.output).toContain('不完整或已损坏')
    expect(bad.images).toBeUndefined()

    // 非图片扩展照常拒绝
    expect((await inspect.call({ project_root: project, operation: 'read_image', path: 'notes.txt' }, {} as never)).isError).toBe(true)

    // 授权外目录（非任何 worker 工作区、本回合无 storage 授权）拒绝
    const stranger = join(root, 'stranger')
    await fs.mkdir(join(stranger, 'shots'), { recursive: true })
    await fs.writeFile(join(stranger, 'shots', 'x.png'), png)
    const noStorage = tools(humanWake(permissions()), undefined, () => true)
      .find((entry) => entry.name === 'inspect_project_docs')!
    expect((await noStorage.call({ project_root: stranger, operation: 'read_image', path: 'shots/x.png' }, {} as never)).isError).toBe(true)
  })

  it('非视觉模型的工具面不含 read_image，调用时 fail-closed', async () => {
    const granted = permissions({ storage: { workspace_path: root, access: 'readwrite' } })
    for (const supportsVision of [undefined, () => false, () => undefined]) {
      const inspect = tools(humanWake(granted), undefined, supportsVision)
        .find((entry) => entry.name === 'inspect_project_docs')!
      expect(JSON.stringify(inspect.inputSchema)).not.toContain('read_image')
      const result = await inspect.call({ project_root: project, operation: 'read_image', path: 'notes.txt' }, {} as never)
      expect(result.isError).toBe(true)
      expect(result.output).toContain('支持视觉')
    }
    const enabled = tools(humanWake(granted), undefined, () => true)
      .find((entry) => entry.name === 'inspect_project_docs')!
    expect(JSON.stringify(enabled.inputSchema)).toContain('read_image')
  })

  it('无 file_io、缺权限快照和无主体系统唤醒均 fail-closed', async () => {
    const denied = [
      humanWake(permissions({ tool_access: { ...permissions().tool_access, file_io: false } })),
      humanWake(),
      { kind: 'media_notification', text: '系统通知' } as WakeEvent,
      undefined,
    ]
    for (const wake of denied) {
      const result = await tool(wake, 'inspect_project_docs').call({ project_root: project, operation: 'list' }, {} as never)
      expect(result.isError).toBe(true)
      expect(result.output).toMatch(/权限|主体|file_io/)
    }
  })

  it('任务板系统输入只可复用现有 Manager 主体权限，缺失时拒绝项目访问', async () => {
    const wakes: WakeEvent[] = [
      { kind: 'workboard_admin_update', noticeRevision: 1 },
      { kind: 'workboard_idle_review' },
    ]
    for (const wake of wakes) {
      const granted = await tool(
        wake,
        'inspect_project_docs',
        permissions({ storage: { workspace_path: root, access: 'readwrite' } }),
      ).call({ project_root: project, operation: 'list' }, {} as never)
      expect(granted.isError).toBe(false)

      const denied = await tool(wake, 'inspect_project_docs').call({ project_root: project, operation: 'list' }, {} as never)
      expect(denied.isError).toBe(true)
      expect(denied.output).toContain('没有可用的主体权限快照')
    }
  })

  it('storage 约束读取范围，read 档位可以读取而不创建文档', async () => {
    const outside = humanWake(permissions({ storage: { workspace_path: sibling, access: 'readwrite' } }))
    expect((await tool(outside, 'inspect_project_docs').call({ project_root: project, operation: 'list' }, {} as never)).isError).toBe(true)

    const readOnly = humanWake(permissions({ storage: { workspace_path: project, access: 'read' } }))
    const result = await tool(readOnly, 'inspect_project_docs').call({
      project_root: project,
      operation: 'read',
      path: 'README.md',
    }, {} as never)
    expect(result.isError).toBe(false)
    expect(JSON.parse(result.output).content).toBe('# 项目\n入口说明')
    await expect(fs.access(join(project, 'docs', 'decisions'))).rejects.toThrow()
  })

  it('拒绝非规范化的 storage 与 Worker workspace 授权根', async () => {
    const nonCanonicalStorage = humanWake(permissions({
      storage: { workspace_path: `${root}/.`, access: 'readwrite' },
    }))
    expect((await tool(nonCanonicalStorage, 'inspect_project_docs').call({
      project_root: project,
      operation: 'list',
    }, {} as never)).isError).toBe(true)

    workers = [worker('w-project', KEY, `${project}/.`)]
    const noStorage = humanWake(permissions({ storage: null }))
    expect((await tool(noStorage, 'inspect_project_docs').call({
      project_root: project,
      operation: 'list',
    }, {} as never)).isError).toBe(true)
    expect((await tool(workerWake('w-project'), 'inspect_project_docs').call({
      project_root: project,
      operation: 'list',
    }, {} as never)).isError).toBe(true)
  })

  it('storage 为空时不借用已有 Worker workspace 授权', async () => {
    const wake = humanWake(permissions({ storage: null }))
    expect((await tool(wake, 'inspect_project_docs').call({ project_root: project, operation: 'list' }, {} as never)).isError).toBe(true)
    expect((await tool(wake, 'inspect_project_docs').call({ project_root: join(project, 'docs'), operation: 'list' }, {} as never)).isError).toBe(true)

    workers = [worker('w-other', OTHER_KEY, sibling)]
    expect((await tool(wake, 'inspect_project_docs').call({ project_root: project, operation: 'list' }, {} as never)).isError).toBe(true)
  })

  it('普通非人类唤醒使用主控权限，Worker 权限不授予或降低主控权限', async () => {
    const wakes: Array<WakeEvent | undefined> = [workerWake('w-project'),
      { kind: 'media_notification', text: '通知' } as WakeEvent, undefined]
    for (const wake of wakes) {
      const manager = permissions({ storage: { workspace_path: root, access: 'readwrite' } })
      contexts.set('w-project', { principal_permissions: permissions({ tool_access: { ...permissions().tool_access, file_io: false } }) })
      expect((await tool(wake, 'inspect_project_docs', manager).call({ project_root: sibling, operation: 'list' }, {} as never)).isError).toBe(false)
      const revoked = { ...manager, tool_access: { ...manager.tool_access, file_io: false } }
      contexts.set('w-project', { principal_permissions: permissions() })
      expect((await tool(wake, 'inspect_project_docs', revoked).call({ project_root: project, operation: 'list' }, {} as never)).isError).toBe(true)
      expect((await tool(wake, 'inspect_project_docs').call({ project_root: project, operation: 'list' }, {} as never)).isError).toBe(true)
    }
  })

  it('拒绝路径逃逸、非白名单格式、生成目录和越界软链接', async () => {
    const wake = humanWake(permissions({ storage: { workspace_path: root, access: 'readwrite' } }))
    const inspect = tool(wake, 'inspect_project_docs')

    expect((await inspect.call({ project_root: project, operation: 'read', path: '../outside.md' }, {} as never)).isError).toBe(true)
    expect((await inspect.call({ project_root: project, operation: 'read', path: 'notes.exe' }, {} as never)).isError).toBe(true)
    expect((await inspect.call({ project_root: project, operation: 'list', path: 'dist' }, {} as never)).isError).toBe(true)

    await fs.writeFile(join(sibling, 'secret.md'), '# secret\n')
    await fs.symlink(join(sibling, 'secret.md'), join(project, 'escape.md'))
    expect((await inspect.call({ project_root: project, operation: 'read', path: 'escape.md' }, {} as never)).isError).toBe(true)

    await fs.mkdir(join(project, 'real-docs'))
    await fs.writeFile(join(project, 'real-docs', 'inside.md'), '# inside\n')
    await fs.symlink('real-docs', join(project, 'linked-docs'), 'dir')
    expect((await inspect.call({
      project_root: project,
      operation: 'read',
      path: 'linked-docs/inside.md',
    }, {} as never)).isError).toBe(true)
    expect((await inspect.call({
      project_root: project,
      operation: 'search',
      path: 'linked-docs',
      query: 'inside',
    }, {} as never)).isError).toBe(true)
  })
  it('read、list 和 search 的上限在工具边界生效', async () => {
    const wake = humanWake(permissions({ storage: { workspace_path: root, access: 'readwrite' } }))
    const inspect = tool(wake, 'inspect_project_docs')
    expect((await inspect.call({ project_root: project, operation: 'read', path: 'README.md', max_lines: 401 }, {} as never)).isError).toBe(true)
    expect((await inspect.call({ project_root: project, operation: 'list', page_size: 101 }, {} as never)).isError).toBe(true)
    expect((await inspect.call({ project_root: project, operation: 'search', query: '项目', limit: 51 }, {} as never)).isError).toBe(true)

    await fs.writeFile(join(project, 'too-large.md'), Buffer.alloc(1024 * 1024 + 1, 97))
    expect((await inspect.call({ project_root: project, operation: 'read', path: 'too-large.md' }, {} as never)).isError).toBe(true)
  })

  describe('summarize', () => {
    const longLines = Array.from({ length: 120 }, (_, index) => `第${index + 1}行 必须遵守流程 ${'x'.repeat(40)}`)
    const longText = longLines.join('\n')
    const granted = () => permissions({ storage: { workspace_path: root, access: 'readwrite' } })

    async function writeLong(name = 'AGENTS.md') {
      await fs.writeFile(join(project, name), longText)
    }

    function inspectTool(summarize?: ProjectDocSummarizer['summarize']) {
      return tool(humanWake(granted()), 'inspect_project_docs', undefined, summarize ? { cacheKey: 'test', summarize } : undefined)
    }

    it('小于 4000 字符时即使是 summary 模式也返回原文，不调用模型', async () => {
      await fs.writeFile(join(project, 'short.md'), '短规则\n第二行\n')
      const summarize = vi.fn()
      const result = await inspectTool(summarize)
        .call({ project_root: project, operation: 'summarize', path: 'short.md', mode: 'summary' }, {} as never)
      expect(result.isError).toBe(false)
      expect(JSON.parse(result.output)).toMatchObject({
        operation: 'summarize',
        mode: 'raw',
        path: 'short.md',
        total_lines: 2,
        chars: 8,
        content: '短规则\n第二行\n',
      })
      expect(summarize).not.toHaveBeenCalled()
    })

    it('达到阈值时返回结构化摘要、原文引用和整文件 digest', async () => {
      await writeLong()
      const summarize = vi.fn(async () => ({
        summary: '部署前必须在 local_verified 阶段留下真实证据。',
        quotes: [{ start_line: 2, end_line: 2, text: longLines[1] }],
      }))
      const result = await inspectTool(summarize)
        .call({ project_root: project, operation: 'summarize', path: 'AGENTS.md', focus: '部署门禁' }, {} as never)
      expect(result.isError).toBe(false)
      const payload = JSON.parse(result.output)
      expect(payload).toMatchObject({
        operation: 'summarize',
        mode: 'summary',
        path: 'AGENTS.md',
        total_lines: 120,
        chars: Array.from(longText).length,
        summary: '部署前必须在 local_verified 阶段留下真实证据。',
        quotes: [{ start_line: 2, end_line: 2, text: longLines[1] }],
        truncated: false,
      })
      expect(payload.digest).toMatch(/^[a-f0-9]{64}$/)
      expect(summarize).toHaveBeenCalledTimes(1)
      expect(summarize.mock.calls[0][0]).toMatchObject({ path: 'AGENTS.md', digest: payload.digest, text: longText, focus: '部署门禁' })
      expect(summarize.mock.calls[0][0].signal).toBeInstanceOf(AbortSignal)
    })

    it('raw 模式强制原文，不调用模型', async () => {
      await writeLong()
      const summarize = vi.fn()
      const result = await inspectTool(summarize)
        .call({ project_root: project, operation: 'summarize', path: 'AGENTS.md', mode: 'raw' }, {} as never)
      expect(JSON.parse(result.output)).toMatchObject({ mode: 'raw', content: longText })
      expect(summarize).not.toHaveBeenCalled()
    })

    it('模型失败、缺失或空结果时回退原文并给出原因', async () => {
      await writeLong()
      const failing = vi.fn(async () => { throw new Error('provider down') })
      const failed = await inspectTool(failing)
        .call({ project_root: project, operation: 'summarize', path: 'AGENTS.md' }, {} as never)
      expect(JSON.parse(failed.output)).toMatchObject({ mode: 'raw', fallback_reason: 'summary_failed: provider down' })

      const missing = await inspectTool()
        .call({ project_root: project, operation: 'summarize', path: 'AGENTS.md' }, {} as never)
      expect(JSON.parse(missing.output)).toMatchObject({ mode: 'raw', fallback_reason: 'summarizer_unavailable' })

      const empty = vi.fn(async () => ({ summary: '   ', quotes: [] }))
      const emptyResult = await inspectTool(empty)
        .call({ project_root: project, operation: 'summarize', path: 'AGENTS.md' }, {} as never)
      expect(JSON.parse(emptyResult.output)).toMatchObject({ mode: 'raw', fallback_reason: 'summary_failed: 摘要为空' })
    })

    it('丢弃行号不匹配的引用并标记 uncertain，超限时截断', async () => {
      await writeLong()
      const summarize = vi.fn(async () => ({
        summary: '长'.repeat(2500),
        quotes: [
          { start_line: 999, end_line: 999, text: '不存在' },
          ...Array.from({ length: 12 }, (_, index) => ({ start_line: index + 1, end_line: index + 1, text: longLines[index] })),
        ],
      }))
      const payload = JSON.parse((await inspectTool(summarize)
        .call({ project_root: project, operation: 'summarize', path: 'AGENTS.md' }, {} as never)).output)
      expect(payload.uncertain).toBe(true)
      expect(payload.truncated).toBe(true)
      expect(payload.summary).toHaveLength(2000)
      expect(payload.quotes).toHaveLength(8)
      expect(payload.quotes[0]).toEqual({ start_line: 1, end_line: 1, text: longLines[0] })
    })

    it('相同 digest 与 focus 命中缓存，focus 或文件内容变化后重新总结', async () => {
      await writeLong()
      const summarize = vi.fn(async () => ({ summary: '摘要', quotes: [] }))
      const inspect = inspectTool(summarize)
      const call = (focus?: string) => inspect.call({ project_root: project, operation: 'summarize', path: 'AGENTS.md', ...(focus ? { focus } : {}) }, {} as never)
      await call('部署')
      await call('部署')
      expect(summarize).toHaveBeenCalledTimes(1)
      await call('合并')
      expect(summarize).toHaveBeenCalledTimes(2)
      await fs.appendFile(join(project, 'AGENTS.md'), '\n新增规则')
      await call('部署')
      expect(summarize).toHaveBeenCalledTimes(3)
    })
  })
})
