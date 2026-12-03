import { describe, it, expect } from 'vitest'
import { createGuidanceTool, guidanceNames, guidanceCatalog, renderGuidance } from '../../src/guidance/catalog.js'
import { MANAGER_IDENTITY, assembleManagerSystemPrompt } from '../../src/manager/prompt.js'
import { BUILTIN_WORKER_PROMPT, assembleBuiltinWorkerPrompt } from '../../src/prompts/builtin-worker.js'
import { narrowWorkerPermissions, BUILTIN_WORKER_PERMISSIONS } from '../../src/workers/builtin/runtime.js'
import { automaticGuidanceForWake } from '../../src/manager/loop.js'

const context = {} as never
const base = { managerKey: 'fixture::user', isSystemThread: false } as const

describe('product guidance boundaries', () => {
  it('反馈职责常驻且退役名称沿原错误契约返回，不保留加载别名', async () => {
    const prompt = assembleManagerSystemPrompt(base)
    for (const rule of ['活动变化、空闲或自报完成不能代替证据', '缺口交给具备相应工具能力的执行器补齐', '投递失败就处理投递问题', '最多一条记忆候选', '先用既有来源标记查询所有状态去重', '重复通知不再触发同一交付或补派']) expect(prompt).toContain(rule)
    expect(guidanceNames('manager')).not.toContain('manager.worker-events')
    const result = await createGuidanceTool('manager').call({ name: 'manager.worker-events' }, context)
    expect(result.isError).toBe(true)
    expect(result.output).toContain('已常驻')
  })
  it('keeps role-specific catalogs; ordinary tasks receive no specialized workflows', () => {
    expect(BUILTIN_WORKER_PROMPT.replace(/\s/g, '').length).toBeLessThanOrEqual(420)
    expect(BUILTIN_WORKER_PROMPT).not.toMatch(/主控|执行器|调用方/)
    expect(guidanceNames('manager')).toHaveLength(4)
    expect(guidanceNames('manager')).toContain('manager.self-management')
    expect(guidanceNames('worker')).toHaveLength(3)
    const manager = assembleManagerSystemPrompt(base)
    expect(manager).toContain(guidanceCatalog('manager'))
    expect(manager).not.toContain('处理：')
    expect(manager).not.toContain('worker.diagnosis')
    const worker = assembleBuiltinWorkerPrompt({ workspaceRoot: '/fixture', imageAvailable: true })
    expect(worker).toContain(guidanceCatalog('worker'))
    expect(worker).not.toContain('manager.delegation')
    expect(worker).not.toContain('处理：')
  })
  it('任务板规范常驻，自省只在自己的入口自动提供', () => {
    const prompt = assembleManagerSystemPrompt(base)
    for (const rule of [
      '任务板是持续工作的管理摘要',
      '实质变化才更新',
      '不按单号逐条镜像',
      '先查摘要去重',
      '完成、交付并转交外部追踪等待复验、已并入其它项、交他人接手或放弃即归档',
      '项目事实由执行器维护文档',
      '内部检查不主动外发',
    ]) {
      expect(prompt).toContain(rule)
    }
    expect(automaticGuidanceForWake({ kind: 'workboard_admin_update', noticeRevision: 1 })).toBeUndefined()
    expect(automaticGuidanceForWake({ kind: 'workboard_idle_review' })).toBe('manager.workboard')
    const workboardGuidance = renderGuidance('manager', 'manager.workboard')
    for (const phrase of [
      '只有确需人类决策、授权或提供系统无法取得的信息时',
      '对没有当前事项的目标，也要结合最新的人类要求和已有结果判断是否应收口',
      '优先核对唤醒索引中的最久未更新事项',
      'detail="summary"',
      '按需派只读执行器核实外部最新状态',
      '不要调用 send_message 对外通报排查进展',
      '其余检查与清理过程内部静默收口',
    ]) {
      expect(workboardGuidance).toContain(phrase)
    }
    expect(prompt).toContain('执行器完成不自动产生对外汇报义务')
  })
  it('正常子任务执行不催办，缺少工作时继续安排而非只补证据', () => {
    const events = assembleManagerSystemPrompt(base)
    expect(events).toContain('不因父执行器结束本轮或处于 idle 而催办')
    expect(events).toContain('仍有已授权且可推进的剩余工作时，沿用成果继续安排')
    for (const name of guidanceNames('manager')) {
      expect(renderGuidance('manager', name)).not.toMatch(/等通知|等待通知/)
    }
  })

  it('loads only one named workflow, independent of user Skills or filesystem paths', async () => {
    const tool = createGuidanceTool('worker')
    expect(await tool.call({ name: 'worker.diagnosis' }, context)).toEqual({ isError: false, output: renderGuidance('worker', 'worker.diagnosis') })
    for (const input of [{ name: 'manager.delegation' }, { name: '../../secret' }, { name: 'worker.diagnosis', path: '/secret' }, {}]) {
      expect((await tool.call(input, context)).isError).toBe(true)
    }
  })
  it('keeps workflow bodies out of the static core and daily reflection independent', () => {
    const text = assembleManagerSystemPrompt(base)
    expect(text).not.toContain('## Guidance: manager.worker-events')
    expect(text).not.toContain('## Guidance: manager.workboard')
    const daily = assembleManagerSystemPrompt({ ...base, isBuiltinDailyReflection: true })
    expect(daily).toContain('本轮是后台每日反思')
    expect(daily).not.toContain('guidance')
    expect(daily).not.toContain(MANAGER_IDENTITY)
  })
  it.each(['lifecycle_changed', 'state_changed', 'activity_available', 'interaction_required', 'turn_completed', 'query_failed'])('event %s uses permanent rules without automatic guidance', kind => {
    expect(automaticGuidanceForWake({ kind: 'worker_event', event: { kind, worker_id: 'w', seq: 0, ts: '', detail: { turn_pending: true, has_error: true } } } as never)).toBeUndefined()
  })
  it('opens desktop only with an affirmative frozen principal; does not mutate the role ceiling', () => {
    expect(narrowWorkerPermissions(BUILTIN_WORKER_PERMISSIONS, null).tool_access.desktop).toBe(false)
    const denied = { ...BUILTIN_WORKER_PERMISSIONS, tool_access: { ...BUILTIN_WORKER_PERMISSIONS.tool_access, desktop: false } }
    expect(narrowWorkerPermissions(BUILTIN_WORKER_PERMISSIONS, denied).tool_access.desktop).toBe(false)
    expect(narrowWorkerPermissions(BUILTIN_WORKER_PERMISSIONS, BUILTIN_WORKER_PERMISSIONS).tool_access.desktop).toBe(true)
    expect(BUILTIN_WORKER_PERMISSIONS.tool_access.desktop).toBe(true)
  })
})


describe('computer-use conditional guidance', () => {
  it('requires an explicitly available product desktop surface and keeps role boundaries', async () => {
    expect(guidanceNames('worker')).not.toContain('worker.computer-use')
    expect(guidanceNames('manager', { computerUse: true })).toContain('manager.computer-use')
    expect(guidanceNames('worker', { computerUse: true })).not.toContain('manager.computer-use')
    expect((await createGuidanceTool('worker').call({ name: 'worker.computer-use' }, context)).isError).toBe(true)
    const result = await createGuidanceTool('worker', { computerUse: true }).call({ name: 'worker.computer-use' }, context)
    expect(result.output).toContain('partial/unknown')
    expect(result.isError).toBe(false)
  })
})
