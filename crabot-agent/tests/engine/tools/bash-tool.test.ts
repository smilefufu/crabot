import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import {
  createBashTool,
  MAX_FOREGROUND_TIMEOUT_MS,
  FOREGROUND_GRACE_PERIOD_MS,
} from '../../../src/engine/tools/bash-tool'
import { BG_SHELL_MAX_ACTIVE_PER_OWNER } from '../../../src/engine/bg-entities/bg-shell-governance'
import { killShellTree } from '../../../src/engine/bg-entities/bg-shell'
import { BgEntityRegistry } from '../../../src/engine/bg-entities/registry'
import type { BashBgContext } from '../../../src/engine/tools/bash-tool'
import type { BgShellRegistryRecord } from '../../../src/engine/bg-entities/types'
import * as os from 'os'
import * as fs from 'fs'
import * as path from 'path'
import type { ToolCallContext } from '../../../src/engine/types'

describe('createBashTool', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bash-tool-test-'))
  const tool = createBashTool(() => tmpDir)

  it('returns ToolDefinition with correct name and schema', () => {
    expect(tool.name).toBe('Bash')
    expect(tool.isReadOnly).toBe(false)
    expect(tool.permissionLevel).toBe('dangerous')
    expect(tool.inputSchema).toMatchObject({
      type: 'object',
      properties: {
        command: { type: 'string', description: 'The bash command to execute' },
      },
      required: ['command'],
    })
    // run_in_background / timeout 参数已移除（后台与否由 10s 宽限期自动决定）
    const props = (tool.inputSchema as { properties: Record<string, unknown> }).properties
    expect(props.run_in_background).toBeUndefined()
    expect(props.timeout).toBeUndefined()
  })

  it('executes simple command', async () => {
    const result = await tool.call({ command: 'echo hello' }, {})
    expect(result.isError).toBe(false)
    expect(result.output).toContain('hello')
  })

  it('formats stdout and stderr with exit_code fields', async () => {
    const result = await tool.call({ command: 'printf "out"; printf "err" >&2' }, {})
    expect(result.isError).toBe(false)
    expect(result.output).toContain('exit_code: 0')
    expect(result.output).toContain('stdout:\nout')
    expect(result.output).toContain('stderr:\nerr')
  })

  it('returns command result for non-zero exit without tool error', async () => {
    const result = await tool.call({ command: 'printf "out"; printf "err" >&2; exit 1' }, {})
    expect(result.isError).toBe(false)
    expect(result.output).toContain('exit_code: 1')
    expect(result.output).toContain('stdout:\nout')
    expect(result.output).toContain('stderr:\nerr')
  })

  it('respects cwd', async () => {
    const result = await tool.call({ command: 'pwd' }, {})
    expect(result.isError).toBe(false)
    // Resolve symlinks (macOS /tmp -> /private/tmp)
    const resolvedTmpDir = fs.realpathSync(tmpDir)
    expect(result.output).toContain('exit_code: 0')
    expect(result.output).toContain(`stdout:\n${resolvedTmpDir}`)
  })

  it('returns a tool error when cwd is missing', async () => {
    const missingCwd = path.join(tmpDir, 'missing-cwd')
    const missingTool = createBashTool(() => missingCwd)

    const result = await missingTool.call({ command: 'echo hi' }, {})

    expect(result.isError).toBe(true)
    expect(result.output).toMatch(/Command execution failed|ENOENT/)
  })

  it('respects abort signal', async () => {
    const controller = new AbortController()
    // Abort immediately
    controller.abort()

    const context: ToolCallContext = { abortSignal: controller.signal }
    const result = await tool.call({ command: 'sleep 10' }, context)
    expect(result.isError).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// 输出截断：>50K 保留尾部 + 完整 stdout/stderr 落盘 tmp/tool-outputs/，
// 返回文本附全文路径；≤50K 行为不变、不落盘。
// ---------------------------------------------------------------------------

describe('createBashTool — 输出截断与全文落盘', () => {
  let tmpDataDir: string
  let tool: ReturnType<typeof createBashTool>
  const cwd = os.tmpdir()

  beforeEach(() => {
    tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bash-trunc-test-'))
    // 落盘目录从 CRABOT_AGENT_DATA_DIR 推导（优先级高于 DATA_DIR）
    process.env.CRABOT_AGENT_DATA_DIR = tmpDataDir
    tool = createBashTool(() => cwd)
  })

  afterEach(() => {
    fs.rmSync(tmpDataDir, { recursive: true, force: true })
    delete process.env.CRABOT_AGENT_DATA_DIR
  })

  it('>50K 输出：保留尾部，全文落盘且路径出现在返回文本中', async () => {
    const result = await tool.call(
      { command: `echo HEAD_MARKER; printf 'x%.0s' {1..60000}; echo; echo TAIL_MARKER` },
      {} as ToolCallContext,
    )
    expect(result.isError).toBe(false)
    // 尾部保留：结尾的标记在，开头的标记被截掉
    expect(result.output).toContain('TAIL_MARKER')
    expect(result.output).not.toContain('HEAD_MARKER')
    expect(result.output).toContain('[Showing last')
    expect(result.output).toContain('bytes of')

    // 返回文本带全文路径，落盘文件包含被截掉的头部
    const match = result.output.match(/Full output: ([^\]]+)\]/)
    expect(match).not.toBeNull()
    const fullPath = match![1]
    expect(fullPath.startsWith(path.join(tmpDataDir, 'tmp', 'tool-outputs'))).toBe(true)
    const full = fs.readFileSync(fullPath, 'utf8')
    expect(full).toContain('HEAD_MARKER')
    expect(full).toContain('TAIL_MARKER')
  })

  it('CJK 多字节输出：按字节截断（不切字符），自截产物恒 < 编排层 100KB 兜底', async () => {
    // 20000 个"中" = 60000 字节 > 50000 字节阈值；按字符口径会保留 ~150KB 字节
    const result = await tool.call(
      { command: `printf '中%.0s' {1..20000}; echo; echo CJK_TAIL` },
      {} as ToolCallContext,
    )
    expect(result.isError).toBe(false)
    expect(result.output).toContain('CJK_TAIL')
    expect(result.output).toContain('[Showing last')
    // 尾部 hint 带落盘路径，且就在返回文本末尾（不会被编排层二次截断切掉）
    expect(result.output).toMatch(/Full output: [^\]]+\]\s*$/)
    // 不出现 UTF-8 截断产生的替换字符
    expect(result.output).not.toContain('�')
    // 关键不变量：自截产物字节数 < 编排层 100KB 兜底阈值
    expect(Buffer.byteLength(result.output, 'utf8')).toBeLessThan(100 * 1024)
  })

  it('>50K 失败输出：exit_code 状态头不被尾部截断切掉', async () => {
    // 非零退出 + 超 50KB 输出：exit_code 是模型判断成败的唯一信号（isError 为 false）
    const result = await tool.call(
      { command: `printf 'x%.0s' {1..60000}; echo; echo TAIL_MARKER; exit 3` },
      {} as ToolCallContext,
    )
    expect(result.isError).toBe(false)
    expect(result.output).toContain('[Showing last')
    // 状态头必须在截断范围之外
    expect(result.output.startsWith('exit_code: 3\n')).toBe(true)
    // 落盘全文也带状态头
    const match = result.output.match(/Full output: ([^\]]+)\]/)
    const full = fs.readFileSync(match![1], 'utf8')
    expect(full.startsWith('exit_code: 3\n')).toBe(true)
  })

  it('≤50K 输出：行为不变，不落盘', async () => {
    const result = await tool.call({ command: 'echo small-output' }, {} as ToolCallContext)
    expect(result.isError).toBe(false)
    expect(result.output).toContain('small-output')
    expect(result.output).not.toContain('Full output:')
    expect(result.output).not.toContain('Showing last')
    expect(fs.existsSync(path.join(tmpDataDir, 'tmp', 'tool-outputs'))).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// createBashTool with bgCtx：统一前台/后台模型
//   - 宽限期内结束 → inline 同步返回，不入 bgRegistry
//   - 超期仍在跑 → 转后台（注册 bgRegistry，命令不中断）+ 引导 end_turn
//   - 转后台后退出 → onShellExit 触发（唤醒挂起 worker + 持久通知）
// ---------------------------------------------------------------------------

describe('createBashTool with bgCtx', () => {
  let tmpDataDir: string
  let registry: BgEntityRegistry
  const cwd = os.tmpdir()

  beforeEach(() => {
    tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bash-bg-test-'))
    // bg-shell / registry 默认路径都从 DATA_DIR 推导
    process.env.DATA_DIR = tmpDataDir
    registry = new BgEntityRegistry()
  })

  afterEach(() => {
    fs.rmSync(tmpDataDir, { recursive: true, force: true })
    delete process.env.DATA_DIR
  })

  // 等 bg 命令真正退出（onShellExit 触发）后再断言
  const settle = (ms = 700) => new Promise((r) => setTimeout(r, ms))

  type ExitInfo = Parameters<NonNullable<BashBgContext['onShellExit']>>[0]
  function makeBgCtx(taskId: string, onShellExit?: (info: ExitInfo) => void): BashBgContext {
    return {
      registry,
      owner: { friend_id: 'friend-master' },
      taskId,
      ...(onShellExit ? { onShellExit } : {}),
    }
  }

  it('MAX_FOREGROUND_TIMEOUT_MS constant is 600_000', () => {
    expect(MAX_FOREGROUND_TIMEOUT_MS).toBe(600_000)
  })

  it('FOREGROUND_GRACE_PERIOD_MS constant is 10_000', () => {
    expect(FOREGROUND_GRACE_PERIOD_MS).toBe(10_000)
  })

  it('synchronous path still works when bgCtx is provided', async () => {
    const tool = createBashTool(() => cwd, undefined, makeBgCtx('task-sync'))
    const result = await tool.call({ command: 'echo sync-ok' }, {} as ToolCallContext)
    expect(result.isError).toBe(false)
    expect(result.output).toContain('sync-ok')
  })

  it('grace 快路径：命令在宽限期内完成 → 同步内联返回，不残留进 bgRegistry', async () => {
    const tool = createBashTool(() => cwd, undefined, makeBgCtx('task-grace-fast'))
    const result = await tool.call({ command: 'echo grace-fast' }, {} as ToolCallContext)
    expect(result.isError).toBe(false)
    expect(result.output).toContain('grace-fast')
    expect(result.output).not.toContain('转后台')
    // 宽限期内结束 → 不入账
    const all = await registry.list()
    expect(all.filter((e) => e.spawned_by_task_id === 'task-grace-fast')).toHaveLength(0)
  })

  it('grace 快路径：非零退出码是命令结果，不是 tool error', async () => {
    const tool = createBashTool(() => cwd, undefined, makeBgCtx('task-grace-fail'))
    const result = await tool.call(
      { command: 'printf "oops"; printf "bad" >&2; exit 3' },
      {} as ToolCallContext,
    )
    expect(result.isError).toBe(false)
    expect(result.output).toContain('exit_code: 3')
    expect(result.output).toContain('stdout:\noops')
    expect(result.output).toContain('stderr:\nbad')
  })

  it('grace 慢路径：转后台返回 entity_id 与当前活跃后台列表，不包含禁止的重试引导语', async () => {
    const pushed: ExitInfo[] = []
    // 注入 50ms 短 grace，命令 sleep 0.4s 必然超期
    const tool = createBashTool(() => cwd, undefined, makeBgCtx('task-grace-slow', (info) => pushed.push(info)), 50)

    const result = await tool.call(
      { command: 'sleep 0.4 && echo slow-done' },
      {} as ToolCallContext,
    )
    expect(result.isError).toBe(false)
    expect(result.output).toMatch(/^命令已转后台（entity_id: shell_[0-9a-f]+）/)
    expect(result.output).toContain(`当前活跃后台 shell（1/${BG_SHELL_MAX_ACTIVE_PER_OWNER}）`)
    expect(result.output).toContain('Kill')
    expect(result.output).not.toContain('自然结束当前回合')
    expect(result.output).not.toContain('block=true')
    expect(result.output).not.toContain('exit_code:')
    const match = result.output.match(/shell_[0-9a-f]+/)
    expect(match).not.toBeNull()
    const shellId = match![0]

    // 转后台即注册进 bgRegistry，状态 running（此刻命令仍在 sleep）
    const rec = await registry.get(shellId)
    expect(rec).not.toBeNull()
    expect(rec?.type).toBe('shell')
    expect(rec?.spawned_by_task_id).toBe('task-grace-slow')
    expect(rec?.status).toBe('running')

    // 命令真正退出 → onShellExit 触发 + registry 标 completed
    await settle(1200)
    expect(pushed.map((i) => i.entity_id)).toContain(shellId)
    expect(pushed.find((i) => i.entity_id === shellId)?.status).toBe('completed')
    const rec2 = await registry.get(shellId)
    expect(rec2?.status).toBe('completed')
    expect(rec2?.exit_code).toBe(0)
  })

  it('硬拦截整盘/根目录/家目录 find 与 grep -r，但放行管道 grep 与窄子目录', async () => {
    const tool = createBashTool(() => cwd, undefined, makeBgCtx('task-scan-guard'), 50)

    const blockedFind = await tool.call({ command: 'find / -name "*.py"' }, {} as ToolCallContext)
    expect(blockedFind.isError).toBe(true)
    expect(blockedFind.output).toContain('Glob')

    const blockedGrep = await tool.call({ command: 'grep -rl "secret" /d/' }, {} as ToolCallContext)
    expect(blockedGrep.isError).toBe(true)
    expect(blockedGrep.output).toContain('Grep')

    const allowedPipe = await tool.call({ command: 'echo "passed" | grep -E "passed"' }, {} as ToolCallContext)
    expect(allowedPipe.isError).toBe(false)
    expect(allowedPipe.output).toContain('passed')
  })

  it('拦截同 owner 重复 sleep 轮询；原命令结束后可重新运行', async () => {
    const ctx = makeBgCtx('task-dup-sleep')
    const fastGraceTool = createBashTool(() => cwd, undefined, ctx, 50)
    const first = await fastGraceTool.call({ command: 'sleep 0.4 && echo tick' }, {} as ToolCallContext)
    expect(first.isError).toBe(false)
    const shellId = first.output.match(/shell_[0-9a-f]+/)![0]

    const dup = await fastGraceTool.call({ command: 'sleep 300 && echo tick' }, {} as ToolCallContext)
    expect(dup.isError).toBe(true)
    expect(dup.output).toContain(shellId)
    expect(dup.output).toContain('Output')

    await vi.waitFor(async () => {
      const current = await registry.get(shellId)
      expect(current?.status).toBe('completed')
    }, { timeout: 4_000 })

    const normalGraceTool = createBashTool(() => cwd, undefined, ctx, 2_000)
    const afterDone = await normalGraceTool.call({ command: 'sleep 0.01 && echo tick' }, {} as ToolCallContext)
    expect(afterDone.isError).toBe(false)
    expect(afterDone.output).toContain('tick')
  })

  it('活跃后台 shell 达到上限时，短命令仍内联执行，超过宽限期拟转第 N+1 个时熔断终止并返回活跃列表', async () => {
    expect(BG_SHELL_MAX_ACTIVE_PER_OWNER).toBe(10)
    const ctx: BashBgContext = { ...makeBgCtx('task-limit'), maxActivePerOwner: 2 }
    const fastTool = createBashTool(() => cwd, undefined, ctx, 60)
    const inlineTool = createBashTool(() => cwd, undefined, ctx, 2_000)

    try {
      const bg1 = await fastTool.call({ command: 'sleep 5 && echo one' }, {} as ToolCallContext)
      const bg2 = await fastTool.call({ command: 'sleep 5 && echo two' }, {} as ToolCallContext)
      expect(bg1.isError).toBe(false)
      expect(bg2.isError).toBe(false)

      // 满额时短命令仍能正常内联执行
      const shortRes = await inlineTool.call({ command: 'echo fast-still-works' }, {} as ToolCallContext)
      expect(shortRes.isError).toBe(false)
      expect(shortRes.output).toContain('fast-still-works')

      // 超过 60ms 宽限期试图转第 3 个后台 → 熔断
      const overLimit = await fastTool.call({ command: 'sleep 5 && echo three' }, {} as ToolCallContext)
      expect(overLimit.isError).toBe(true)
      expect(overLimit.output).toContain('熔断上限（2/2）')
      const id1 = bg1.output.match(/shell_[0-9a-f]+/)![0]
      const id2 = bg2.output.match(/shell_[0-9a-f]+/)![0]
      expect(overLimit.output).toContain(id1)
      expect(overLimit.output).toContain(id2)

      const running = (await registry.list({ type: 'shell', status: ['running'] })) as BgShellRegistryRecord[]
      expect(running.map((r) => r.entity_id).sort()).toEqual([id1, id2].sort())
    } finally {
      const running = (await registry.list({ type: 'shell', status: ['running'] })) as BgShellRegistryRecord[]
      for (const r of running) killShellTree(r)
    }
  })

  it('工作区内扫描类命令转后台时点名提示 Kill 并改用 Grep / Glob', async () => {
    const tool = createBashTool(() => cwd, undefined, makeBgCtx('task-ws-scan-hint'), 40)
    // 让 find 执行超过 40ms 宽限期触发转后台提示
    const res = await tool.call({ command: 'sleep 0.25 && find . -maxdepth 1 -name "never_match_xyz"' }, {} as ToolCallContext)
    expect(res.isError).toBe(false)
    expect(res.output).toContain('命令已转后台')
    expect(res.output).toContain('Grep / Glob')
    const id = res.output.match(/shell_[0-9a-f]+/)![0]
    expect(res.output).toContain(`Kill("${id}")`)
    await settle(600)
  })

  it('无 bgCtx（legacy/sub-agent）：退回旧同步前台执行', async () => {
    const tool = createBashTool(() => cwd) // 没传 bgCtx
    const result = await tool.call({ command: 'echo legacy-sync' }, {} as ToolCallContext)
    expect(result.isError).toBe(false)
    expect(result.output).toContain('legacy-sync')
    expect(result.output).not.toContain('转后台')
  })
})
