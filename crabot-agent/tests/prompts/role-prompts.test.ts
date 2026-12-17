import { describe, expect, it } from 'vitest'
import { assembleBuiltinWorkerPrompt } from '../../src/prompts/builtin-worker.js'
import { WORKER_WORKFLOW_GUIDANCE } from '../../src/prompts/workflow-guidance.js'
import { assembleManagerSystemPrompt } from '../../src/manager/prompt.js'
import { workerTaskInstructions, workspaceWorkerTaskInstructions } from '../../src/guidance/worker-bridge.js'

describe('独立角色提示词', () => {
  it('个人版管理留给原主控或获授权的内置执行器，明确指定外部工具时先让人选择', () => {
    const base = { managerKey: 'fixture::management', isSystemThread: false }
    for (const options of [{}, { isGroup: true, requestAuthorization: 'request' }] as const) {
      const prompt = assembleManagerSystemPrompt({ ...base, ...options })
      expect(prompt).toContain('获授权的内置执行器')
      expect(prompt).toContain('说明限制并请人选择')
      expect(prompt).toContain('结果不明不换工具重做')
    }
    for (const prompt of [workerTaskInstructions(false), workerTaskInstructions(true), workspaceWorkerTaskInstructions('/fixture')]) {
      expect(prompt).toContain('管理 Crabot 的操作交回主控')
    }
  })

  it('普通对话和群聊只为具体风险请有权的人决定，沿原授权继续', () => {
    const base = { managerKey: 'fixture::risk', isSystemThread: false }
    for (const context of [{}, { isGroup: true, requestAuthorization: 'shared' }, { isGroup: true, requestAuthorization: 'request' }] as const) {
      const prompt = assembleManagerSystemPrompt({ ...base, ...context })
      expect(prompt.split('谁会受到什么影响')).toHaveLength(2)
      expect(prompt).toContain('不因关键词、看不懂脚本或普通工具警告就打扰人')
      expect(prompt).toContain('有权的人已知情同意')
      expect(prompt).toContain('不重复询问')
      expect(prompt).toContain('不能突破原权限、隔离和资源限制')
    }
    expect(assembleManagerSystemPrompt({ ...base, isSystemThread: true, isBuiltinDailyReflection: true })).not.toContain('谁会受到什么影响')
  })

  it('内置和 CLI 沿任务报告具体风险，安全工作继续，不获得对外发信能力', () => {
    const builtin = assembleBuiltinWorkerPrompt({ workspaceRoot: '/fixture', imageAvailable: true })
    for (const prompt of [builtin, workerTaskInstructions(false), workerTaskInstructions(true), workspaceWorkerTaskInstructions('/fixture')]) {
      expect(prompt.split('最多换一次符合要求的安全做法')).toHaveLength(2)
      expect(prompt).toContain('免密控制桌面')
      expect(prompt).toContain('只暂停这一步')
      expect(prompt).toContain('继续其它工作')
      expect(prompt).toContain('已知情同意就按原授权直接做')
      expect(prompt).toContain('清理本次验证的临时文件和缓存')
      expect(prompt).not.toContain('send_message')
    }
  })

  it('builtin 使用简短助手定位并保留执行闭环，不继承主控人格或模型槽位', () => {
    const options = { workspaceRoot: '/tmp/prompt-review', imageAvailable: false }
    const prompt = assembleBuiltinWorkerPrompt(options)
    expect(assembleBuiltinWorkerPrompt({ ...options, adminPersonality: 'PERSONALITY_SENTINEL' } as typeof options)).toBe(prompt)
    for (const absent of ['PERSONALITY_SENTINEL', '主控', '执行器', 'Manager', 'powerful', 'cost_effective', 'send_message', 'get_subagent_output', 'set_task_goal']) expect(prompt).not.toContain(absent)
    expect(prompt).toContain('worker.project-context')
    expect(prompt).toContain('默认工作目录：/tmp/prompt-review')
    expect(prompt).not.toContain('所有中间产物和最终产出都要落在这个目录')
  })

  it('plan-and-execute 委派约束只注入 builtin worker prompt，不进共享 guidance（CLI worker 无 delegate_task）', () => {
    const prompt = assembleBuiltinWorkerPrompt({ workspaceRoot: '/tmp/prompt-review', imageAvailable: false })
    for (const present of ['code_planner', 'code_writer', 'delegate_task', 'STATUS: DONE / DONE_WITH_CONCERNS / BLOCKED', 'BLOCKER_TYPE']) expect(prompt).toContain(present)
    expect(WORKER_WORKFLOW_GUIDANCE).not.toContain('delegate_task')
    expect(WORKER_WORKFLOW_GUIDANCE).not.toContain('code_planner')
  })

  it('保留原目标并将异步恢复交给系统，不暗示模型调用等待工具', () => {
    const manager = assembleManagerSystemPrompt({ managerKey: 'fixture::synthetic', isSystemThread: false })
    expect(manager).toContain('局部成果不等于整体完成')
    expect(manager).toContain('不等待人类重新提出原要求')
    expect(manager).toContain('同一目标改由新执行器接续时，在委托中传递相关的有效成果、当前状态、已知失败与已验证做法')
    expect(manager).toContain('对外消息用倒金字塔')
    const worker = assembleBuiltinWorkerPrompt({ workspaceRoot: '/fixture', imageAvailable: true })
    expect(worker).toContain('不在条件未变时重复已明确无效的尝试')
    expect(worker).toContain('可以直接结束本轮，不必通过反复调用工具维持回合')
    expect(worker).toContain('系统会在结果到达后自动恢复你的执行')
    const daily = assembleManagerSystemPrompt({ managerKey: 'fixture::synthetic', isSystemThread: true, isBuiltinDailyReflection: true })
    expect(daily).toContain('直接结束本轮，不再调用工具')
    expect(daily).toContain('系统会在结果到达后自动恢复执行')
    expect(daily).not.toContain('同一目标改由新执行器接续时')
    for (const prompt of [manager, worker, daily]) expect(prompt).not.toMatch(/等通知|等待通知|结束本轮等待/)
  })

  it('builtin 动态能力与项目快照完整且不重复装配', () => {
    const prompt = assembleBuiltinWorkerPrompt({
      workspaceRoot: '/tmp/prompt-review', imageAvailable: true,
      skillListing: '<available_skills>SKILL_SENTINEL</available_skills>',
      workspaceInstructions: 'PROJECT_SENTINEL',
    })
    expect(prompt).not.toContain('## 生图能力')
    expect(prompt).toContain('SKILL_SENTINEL')
    expect(prompt).not.toContain('## 可用子 Agent')
    expect(prompt).toContain('<workspace-agents-md>\nPROJECT_SENTINEL\n</workspace-agents-md>')
    expect(prompt).toContain('按人类明确的完成条件做必要验证')
    expect(prompt).toContain('已有产物和直接证据足够时立即收口')
  })

  it('主控保留职责与权限原则，工作流只提供目录', () => {
    const prompt = assembleManagerSystemPrompt({ managerKey: 'admin-web::admin-chat', isSystemThread: false, adminPersonality: 'PERSONALITY_SENTINEL' })
    expect(prompt).toContain('沿用有来源且仍有效的能力事实；缺失或冲突时核对')
    expect(prompt).toContain('主控不是传话筒')
    expect(prompt).toContain('不自行增加前置门槛或更强的验收条件')
    expect(prompt).toContain('能按原要求安全完成就直接做')
    expect(prompt).not.toContain('README')
    expect(prompt).toContain('manager.delegation')
    expect(prompt).not.toContain('处理：')
    expect(prompt).toContain('PERSONALITY_SENTINEL')
  })

  it('语音装配替换原投递和视觉条款，其它角色保持原样', () => {
    const inputs = { managerKey: 'fixture::voice', isSystemThread: false, isGroup: true }
    const voice = assembleManagerSystemPrompt({ ...inputs, voice: true })
    for (const absent of ['用工具投递答复，普通文本不外发', '主控投递链接', '按需用表格、图示或页面帮助人类理解']) expect(voice).not.toContain(absent)
    for (const present of ['<voice_reply>', '自然、简洁的口语', '一次只问一个问题', '不输出图片、表格、代码块', '成员互聊', '向其它渠道投递使用通讯工具']) expect(voice).toContain(present)
    for (const role of [{ isSystemThread: true }, { isSystemThread: true, isBuiltinDailyReflection: true }]) {
      expect(assembleManagerSystemPrompt({ ...inputs, ...role, voice: true })).toBe(assembleManagerSystemPrompt({ ...inputs, ...role }))
    }
    expect(assembleManagerSystemPrompt({ ...inputs, voice: false })).toBe(assembleManagerSystemPrompt(inputs))
  })

  it('提前接单属于主控的新请求，Worker和每日反思不继承，System保留例行静默', () => {
    const worker = assembleBuiltinWorkerPrompt({ workspaceRoot: '/fixture', imageAvailable: false })
    const daily = assembleManagerSystemPrompt({ managerKey: 'fixture::daily', isSystemThread: true, isBuiltinDailyReflection: true })
    for (const prompt of [worker, daily]) expect(prompt).not.toContain('先用一句简短回应说明准备做什么')
    const system = assembleManagerSystemPrompt({ managerKey: 'fixture::system', isSystemThread: true })
    expect(system).toContain('例行成功与进展留在本线程')
    expect(system).toContain('只有需要人类立即注意的失败')
  })

  it('普通主控核心保留答复投递和回合收尾责任', () => {
    const prompt = assembleManagerSystemPrompt({ managerKey: 'fixture::synthetic', isSystemThread: false })
    expect(prompt).toContain('用工具投递答复，普通文本不外发')
    expect(prompt).toContain('能推进就继续，否则结束，不轮询或重复发送')
  })

  it('每日反思独立装配，不继承主控常规派工、项目和人类请求确认', () => {
    const prompt = assembleManagerSystemPrompt({ managerKey: 'admin-web::system-tasks', isSystemThread: true, isBuiltinDailyReflection: true })
    for (const required of ['每日反思', '至少有三条', '指定的摘要渠道', '不编造案例']) expect(prompt).toContain(required)
    for (const absent of ['对话与任务负责人', '项目与上下文', 'inspect_workboard', '项目目录绑定', '以为你失去了响应', 'reach_master', '## 群聊']) expect(prompt).not.toContain(absent)
  })

  it.each([
    ['bot-2::2eais6e9', 'bot-2', '2eais6e9'],
    ['wechat::a::b', 'wechat', 'a::b'],
    ['bot-2::a"b\\c$&', 'bot-2', 'a"b\\c$&'],
  ] as const)('主控会话字段由代码解析并完整注入：%s', (managerKey, channelId, sessionId) => {
    const prompt = assembleManagerSystemPrompt({ managerKey, isSystemThread: false })
    const targetLine = prompt.split('\n').find(line => line.startsWith('当前会话：'))!
    expect(JSON.parse(targetLine.slice('当前会话：'.length))).toEqual({ channel_id: channelId, session_id: sessionId })
  })

  it('普通主控禁止对外和在任务板泄露内部复核、熔断与派工通道术语，暂停时以业务人话说明四要素', () => {
    const manager = assembleManagerSystemPrompt({ managerKey: 'fixture::synthetic', isSystemThread: false })
    for (const phrase of [
      '不对外泄露内部复核',
      '派工/投递通道',
      'gate_closed',
      'target_stalled',
      '不会自动继续',
      '严禁说“通道恢复后继续”',
      '也不写内部复核、熔断或派工通道等机制术语',
    ]) {
      expect(manager).toContain(phrase)
    }
    const worker = assembleBuiltinWorkerPrompt({ workspaceRoot: '/fixture', imageAvailable: false })
    const daily = assembleManagerSystemPrompt({ managerKey: 'fixture::daily', isSystemThread: true, isBuiltinDailyReflection: true })
    for (const prompt of [worker, daily]) {
      expect(prompt).not.toContain('不对外泄露内部复核')
      expect(prompt).not.toContain('也不写内部复核、熔断或派工通道等机制术语')
    }
  })
})
