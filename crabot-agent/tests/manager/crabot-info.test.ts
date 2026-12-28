/**
 * crabot-info 只读方法集测试 —— protocol-agent-v3.md §4.3。
 *
 * 覆盖:
 * - 六个方法各自返回结构正确(mock callAdmin)
 * - get_config_summary 对含 api_key/token/secret 的负载完成掩码(含嵌套对象/数组)
 * - 全部工具 isReadOnly === true
 * - 工具名集合恰为六项(防后人误增写操作)
 */
import { describe, it, expect, vi } from 'vitest'
import { buildCrabotInfoTools, type ManagerScheduleToolsContext } from '../../src/manager/tools/crabot-info'
import type { ResolvedPermissions } from '../../src/types'
import { effectiveToolAccess } from 'crabot-shared'

function makeCallAdmin(handlers: Record<string, (params: unknown) => unknown>) {
  const callAdmin = vi.fn(async (method: string, params: unknown) => {
    const handler = handlers[method]
    if (!handler) throw new Error(`unexpected admin RPC call: ${method}`)
    return handler(params)
  })
  Object.assign(callAdmin, {
    runtimeConfigSummary: () => {
      const result = handlers.get_agent_config?.({ instance_id: 'crabot-agent' }) as { config?: unknown } | undefined
      return result?.config
    },
  })
  return callAdmin
}

function runtimeConfigSummary(callAdmin: ReturnType<typeof makeCallAdmin>): unknown {
  return (callAdmin as typeof callAdmin & { runtimeConfigSummary: () => unknown }).runtimeConfigSummary()
}

function schedulePermissions(schedule: 'none' | 'read' | 'write' = 'write', shell = true): ResolvedPermissions {
  return {
    tool_access: {
      memory: true, messaging: true, task: true, mcp_skill: true, file_io: true,
      browser: true, shell, remote_exec: true, desktop: false,
    },
    cli_access: {
      provider: 'none', agent: 'none', mcp: 'none', skill: 'none', schedule,
      channel: 'none', friend: 'none', permission: 'none', config: 'none', undo: 'none',
    },
    storage: null,
    memory_scopes: [],
  }
}

const PRIVATE_TARGET = { channel_id: 'telegram', session_id: 'private-1', type: 'private' as const }
const GROUP_TARGET = { channel_id: 'telegram', session_id: 'group-1', type: 'group' as const }

function scheduleContext(overrides: Partial<ManagerScheduleToolsContext> = {}): ManagerScheduleToolsContext {
  return {
    targetSession: PRIVATE_TARGET,
    creatorFriendId: 'friend-1',
    canCreate: true,
    resolvePermissions: async () => schedulePermissions(),
    ...overrides,
  }
}

describe('buildCrabotInfoTools', () => {
  it('无 Schedule 管理上下文时恰为三项，三个自省入口合并为 inspect_crabot', () => {
    const tools = buildCrabotInfoTools({ callAdmin: makeCallAdmin({}) })
    const names = tools.map((t) => t.name).sort()
    expect(names).toEqual(
      [
        'get_friend_permissions',
        'inspect_crabot',
        'list_schedules',
      ].sort(),
    )
  })

  it('全部工具 isReadOnly === true', () => {
    const tools = buildCrabotInfoTools({ callAdmin: makeCallAdmin({}) })
    for (const t of tools) {
      expect(t.isReadOnly).toBe(true)
    }
  })

  describe('inspect_crabot deployment', () => {
    it('查询部署拓扑且不调用已退役的系统状态 RPC', async () => {
      const callAdmin = makeCallAdmin({
        list_channel_instances: () => ({
          items: [{ id: 'wechat-1' }, { id: 'web-1' }],
          pagination: { page: 1, page_size: 100, total_items: 2, total_pages: 1 },
        }),
      })
      const tools = buildCrabotInfoTools({ callAdmin, getRuntimeConfigSummary: () => runtimeConfigSummary(callAdmin) })
      const tool = tools.find((t) => t.name === 'inspect_crabot')!
      const result = await tool.call({ view: 'deployment' }, {})
      expect(result.isError).toBe(false)
      const parsed = JSON.parse(result.output)
      expect(parsed.channel_instances).toHaveLength(2)
      expect(callAdmin).not.toHaveBeenCalledWith('get_task_stats', {})
    })

    it('admin RPC 失败时返回 isError', async () => {
      const callAdmin = vi.fn(async () => {
        throw new Error('admin unreachable')
      })
      const tools = buildCrabotInfoTools({ callAdmin, getRuntimeConfigSummary: () => runtimeConfigSummary(callAdmin) })
      const tool = tools.find((t) => t.name === 'inspect_crabot')!
      const result = await tool.call({ view: 'deployment' }, {})
      expect(result.isError).toBe(true)
      expect(result.output).toContain('admin unreachable')
    })
  })

  describe('inspect_crabot deployment', () => {
    it('P6-D：agent 实例为静态 core 身份，不再调 list_agent_instances；channel 仍走 admin', async () => {
      const called: string[] = []
      const callAdmin = makeCallAdmin({
        list_agent_instances: () => { called.push('list_agent_instances'); return { items: [], pagination: { page: 1, page_size: 100, total_items: 0, total_pages: 0 } } },
        list_channel_instances: () => ({
          items: [
            { id: 'wechat-1', name: 'WeChat', platform: 'wechat', module_registered: true },
          ],
          pagination: { page: 1, page_size: 100, total_items: 1, total_pages: 1 },
        }),
      })
      const tools = buildCrabotInfoTools({ callAdmin, getRuntimeConfigSummary: () => runtimeConfigSummary(callAdmin) })
      const tool = tools.find((t) => t.name === 'inspect_crabot')!
      const result = await tool.call({ view: 'deployment' }, {})
      expect(result.isError).toBe(false)
      const parsed = JSON.parse(result.output)
      expect(parsed.agent_instances).toEqual([
        { id: 'crabot-agent', name: 'Crabot Agent', implementation_id: 'crabot-agent', module_registered: true },
      ])
      expect(parsed.channel_instances).toEqual([
        { id: 'wechat-1', name: 'WeChat', platform: 'wechat', module_registered: true },
      ])
      expect(called).not.toContain('list_agent_instances')
    })
  })

  describe('list_schedules', () => {
    it('透传参数与结果', async () => {
      const callAdmin = makeCallAdmin({
        list_schedules: (params) => {
          expect(params).toEqual({ filter: { enabled: true }, page: 1, page_size: 20 })
          return {
            items: [{ id: 'sched-1', name: 'daily', enabled: true }],
            pagination: { page: 1, page_size: 20, total_items: 1, total_pages: 1 },
          }
        },
      })
      const tools = buildCrabotInfoTools({ callAdmin, getRuntimeConfigSummary: () => runtimeConfigSummary(callAdmin) })
      const tool = tools.find((t) => t.name === 'list_schedules')!
      const result = await tool.call({ enabled: true }, {})
      expect(result.isError).toBe(false)
      const parsed = JSON.parse(result.output)
      expect(parsed.items).toEqual([{ id: 'sched-1', name: 'daily', enabled: true }])
    })

    it('无参数时用默认分页', async () => {
      const callAdmin = makeCallAdmin({
        list_schedules: (params) => {
          expect(params).toEqual({ page: 1, page_size: 20 })
          return { items: [], pagination: { page: 1, page_size: 20, total_items: 0, total_pages: 0 } }
        },
      })
      const tools = buildCrabotInfoTools({ callAdmin, getRuntimeConfigSummary: () => runtimeConfigSummary(callAdmin) })
      const tool = tools.find((t) => t.name === 'list_schedules')!
      const result = await tool.call({}, {})
      expect(result.isError).toBe(false)
    })
  })

  describe('Schedule 管理工具', () => {
    it('有可信上下文时暴露六个通用 Schedule 工具', () => {
      const tools = buildCrabotInfoTools({ callAdmin: makeCallAdmin({}), schedule: scheduleContext() })
      expect(tools.map((tool) => tool.name).filter((name) => name.includes('schedule')).sort()).toEqual([
        'create_schedule', 'delete_schedule', 'get_schedule', 'list_schedules', 'trigger_schedule', 'update_schedule',
      ])
    })

    it('先跨 Admin 页按 private target/creator 过滤，再按请求分页', async () => {
      const visible = (id: string) => ({ id, target_session: PRIVATE_TARGET, creator_friend_id: 'friend-1' })
      const callAdmin = makeCallAdmin({
        list_schedules: (raw) => {
          const params = raw as { page: number; page_size: number }
          expect(params.page_size).toBe(100)
          return params.page === 1
            ? {
                items: [visible('visible-1'), { ...visible('other-friend'), creator_friend_id: 'friend-2' }],
                pagination: { page: 1, page_size: 100, total_items: 4, total_pages: 2 },
              }
            : {
                items: [visible('visible-2'), { ...visible('other-target'), target_session: GROUP_TARGET }],
                pagination: { page: 2, page_size: 100, total_items: 4, total_pages: 2 },
              }
        },
      })
      const tool = buildCrabotInfoTools({ callAdmin, schedule: scheduleContext() })
        .find((item) => item.name === 'list_schedules')!
      const result = await tool.call({ page: 2, page_size: 1 }, {})

      expect(JSON.parse(result.output)).toEqual({
        items: [visible('visible-2')],
        pagination: { page: 2, page_size: 1, total_items: 2, total_pages: 2 },
      })
      expect(callAdmin).toHaveBeenCalledTimes(2)
    })

    it('group 只按 target；只有当前人类 Master 私聊可跨 target', async () => {
      const foreign = { id: 'foreign', target_session: PRIVATE_TARGET, creator_friend_id: 'someone-else' }
      const group = { id: 'group', target_session: GROUP_TARGET, creator_friend_id: 'deleted-friend' }
      const handlers = {
        list_schedules: () => ({
          items: [foreign, group],
          pagination: { page: 1, page_size: 100, total_items: 2, total_pages: 1 },
        }),
      }
      const groupResult = await buildCrabotInfoTools({
        callAdmin: makeCallAdmin(handlers),
        schedule: scheduleContext({ targetSession: GROUP_TARGET }),
      }).find((item) => item.name === 'list_schedules')!.call({}, {})
      expect(JSON.parse(groupResult.output).items).toEqual([group])

      const auth = { kind: 'friend_master', manager_key: 'telegram::private-1', friend_id: 'friend-1', generation: 1 } as const
      const masterResult = await buildCrabotInfoTools({
        callAdmin: makeCallAdmin(handlers),
        schedule: scheduleContext({ masterAuthorization: auth, validateMasterAuthorization: async () => true }),
      }).find((item) => item.name === 'list_schedules')!.call({}, {})
      expect(JSON.parse(masterResult.output).items).toEqual([foreign, group])

      const scheduledResult = await buildCrabotInfoTools({
        callAdmin: makeCallAdmin(handlers), schedule: scheduleContext(),
      }).find((item) => item.name === 'list_schedules')!.call({}, {})
      expect(JSON.parse(scheduledResult.output).items).toEqual([])
    })

    it('create 注入 target/creator/default，拒绝模型伪造受管字段', async () => {
      const callAdmin = makeCallAdmin({ create_schedule: (params) => ({ schedule: params }) })
      const tool = buildCrabotInfoTools({ callAdmin, schedule: scheduleContext() })
        .find((item) => item.name === 'create_schedule')!
      const result = await tool.call({
        name: '巡检提醒', trigger: { type: 'interval', seconds: 600 }, instruction: { title: '看一下进度' },
      }, {})
      expect(JSON.parse(result.output).schedule).toMatchObject({
        target_session: PRIVATE_TARGET,
        creator_friend_id: 'friend-1',
        task_template: { title: '看一下进度', priority: 'normal', tags: [] },
      })

      const forged = await tool.call({
        name: 'forged', trigger: { type: 'interval', seconds: 60 }, instruction: { title: 'x' },
        creator_friend_id: 'master',
      }, {})
      expect(forged.isError).toBe(true)
      expect(callAdmin).toHaveBeenCalledTimes(1)
    })

    it('脚本 source/create/enable/trigger 要求 shell，disable/delete 不要求', async () => {
      const script = { id: 'script-1', target_session: PRIVATE_TARGET, creator_friend_id: 'friend-1', script: {
        source_sha256: 'hash', timeout_seconds: 120, deliver_result: false,
      } }
      const callAdmin = makeCallAdmin({
        get_schedule: () => ({ schedule: script }),
        update_schedule: (params) => ({ schedule: params }),
        delete_schedule: () => ({ deleted: true }),
      })
      const tools = buildCrabotInfoTools({
        callAdmin,
        schedule: scheduleContext({ resolvePermissions: async () => schedulePermissions('write', false) }),
      })
      const call = (name: string, input: Record<string, unknown>) => tools.find((item) => item.name === name)!.call(input, {})

      expect((await call('create_schedule', {
        name: 'script', trigger: { type: 'interval', seconds: 60 }, script: { source: 'echo ok' },
      })).isError).toBe(true)
      expect((await call('get_schedule', { schedule_id: 'script-1', include_script_source: true })).isError).toBe(true)
      expect((await call('update_schedule', { schedule_id: 'script-1', enabled: true })).isError).toBe(true)
      expect((await call('trigger_schedule', { schedule_id: 'script-1' })).isError).toBe(true)
      expect((await call('update_schedule', { schedule_id: 'script-1', enabled: false })).isError).toBe(false)
      expect((await call('delete_schedule', { schedule_id: 'script-1' })).isError).toBe(false)
    })

    it('update/trigger 带内容种类 CAS，builtin 只读，且每次调用重新解析权限', async () => {
      let resolveCount = 0
      const instruction = { id: 'instruction-1', target_session: PRIVATE_TARGET, creator_friend_id: 'friend-1' }
      const builtin = { ...instruction, id: 'builtin-1', is_builtin: true }
      const callAdmin = makeCallAdmin({
        get_schedule: (raw) => ({ schedule: (raw as { schedule_id: string }).schedule_id === 'builtin-1' ? builtin : instruction }),
        update_schedule: (params) => ({ schedule: params }),
        trigger_now: (params) => ({ accepted: true, params }),
      })
      const tools = buildCrabotInfoTools({
        callAdmin,
        schedule: scheduleContext({ resolvePermissions: async () => { resolveCount += 1; return schedulePermissions() } }),
      })
      const update = tools.find((item) => item.name === 'update_schedule')!
      const trigger = tools.find((item) => item.name === 'trigger_schedule')!
      expect((await update.call({ schedule_id: 'instruction-1', enabled: false }, {})).isError).toBe(false)
      expect(callAdmin).toHaveBeenCalledWith('update_schedule', expect.objectContaining({ expected_content_kind: 'instruction' }))
      expect((await trigger.call({ schedule_id: 'instruction-1' }, {})).isError).toBe(false)
      expect(callAdmin).toHaveBeenCalledWith('trigger_now', {
        schedule_id: 'instruction-1', expected_content_kind: 'instruction',
      })
      expect((await update.call({ schedule_id: 'builtin-1', enabled: false }, {})).isError).toBe(true)
      expect((await trigger.call({ schedule_id: 'builtin-1' }, {})).isError).toBe(true)
      expect(resolveCount).toBe(4)
    })

    it('脚本 deliver_condition 透传并校验与 deliver_result 的组合', async () => {
      const existing = {
        id: 'script-cond-1', target_session: PRIVATE_TARGET, creator_friend_id: 'friend-1',
        script: { source_sha256: 'hash', timeout_seconds: 120, deliver_result: true, deliver_condition: 'always' as const },
      }
      const callAdmin = makeCallAdmin({
        create_schedule: (params) => ({ schedule: params }),
        get_schedule: () => ({ schedule: existing }),
        update_schedule: (params) => ({ schedule: params }),
      })
      const tools = buildCrabotInfoTools({ callAdmin, schedule: scheduleContext() })
      const create = tools.find((item) => item.name === 'create_schedule')!
      const update = tools.find((item) => item.name === 'update_schedule')!

      const created = await create.call({
        name: 'poll', trigger: { type: 'interval', seconds: 30 },
        script: { source: 'echo hi', deliver_result: true, deliver_condition: 'non_empty' },
      }, {})
      expect(created.isError).toBe(false)
      expect(JSON.parse(created.output).schedule.script).toMatchObject({
        deliver_result: true, deliver_condition: 'non_empty',
      })

      const updated = await update.call({
        schedule_id: 'script-cond-1',
        script: { source: 'echo hi', deliver_result: true, deliver_condition: 'on_error' },
      }, {})
      expect(updated.isError).toBe(false)
      expect(JSON.parse(updated.output).schedule.script).toMatchObject({
        deliver_result: true, deliver_condition: 'on_error',
      })

      expect((await create.call({
        name: 'bad1', trigger: { type: 'interval', seconds: 30 },
        script: { source: 'echo hi', deliver_condition: 'non_empty' },
      }, {})).isError).toBe(true)
      expect((await create.call({
        name: 'bad2', trigger: { type: 'interval', seconds: 30 },
        script: { source: 'echo hi', deliver_result: false, deliver_condition: 'on_error' },
      }, {})).isError).toBe(true)
      expect((await create.call({
        name: 'bad3', trigger: { type: 'interval', seconds: 30 },
        script: { source: 'echo hi', deliver_result: true, deliver_condition: 'bogus' },
      }, {})).isError).toBe(true)
    })
  })

  describe('get_config_summary', () => {
    it('对 api_key/token/secret/password/credential 字段(含嵌套对象与数组)完成掩码', async () => {
      const callAdmin = makeCallAdmin({
        get_agent_config: (params) => {
          expect(params).toEqual({ instance_id: 'crabot-agent' })
          return {
            config: {
              instance_id: 'crabot-agent',
              model_config: {
                default: {
                  endpoint: 'https://api.example.com',
                  apikey: 'sk-real-secret-value',
                  model_id: 'gpt-4o',
                  format: 'openai',
                },
                smart: {
                  endpoint: 'https://api.anthropic.com',
                  apikey: 'sk-another-secret',
                  model_id: 'claude-x',
                  format: 'anthropic',
                },
              },
              subagents: [
                {
                  id: 'sub-1',
                  model: { endpoint: 'https://x', apikey: 'nested-secret', model_id: 'm' },
                },
              ],
              nested: {
                auth: { password: 'p4ss', token: 't0k', secret_key: 'sek' },
              },
              non_sensitive_field: 'keep-me',
            },
          }
        },
      })
      const tools = buildCrabotInfoTools({ callAdmin, getRuntimeConfigSummary: () => runtimeConfigSummary(callAdmin) })
      const tool = tools.find((t) => t.name === 'inspect_crabot')!
      const result = await tool.call({ view: 'config' }, {})
      expect(result.isError).toBe(false)
      const parsed = JSON.parse(result.output)

      expect(parsed.config.model_config.default.apikey).toBe('***')
      expect(parsed.config.model_config.smart.apikey).toBe('***')
      expect(parsed.config.model_config.default.endpoint).toBe('https://api.example.com')
      expect(parsed.config.subagents[0].model.apikey).toBe('***')
      expect(parsed.config.nested.auth.password).toBe('***')
      expect(parsed.config.nested.auth.token).toBe('***')
      expect(parsed.config.nested.auth.secret_key).toBe('***')
      expect(parsed.config.non_sensitive_field).toBe('keep-me')
    })

    it('mcp_servers 走白名单投影：headers.Authorization 等凭证键(PoC 场景)整个字段消失而非掩码', async () => {
      const callAdmin = makeCallAdmin({
        get_agent_config: () => ({
          config: {
            mcp_servers: [
              {
                id: 'mcp-notion',
                name: 'notion',
                transport: 'streamable-http',
                description: 'Notion MCP server',
                headers: {
                  Authorization: 'Bearer ntn_secret_abc123_real',
                  'X-Custom': 'plain-value',
                },
              },
            ],
          },
        }),
      })
      const tools = buildCrabotInfoTools({ callAdmin, getRuntimeConfigSummary: () => runtimeConfigSummary(callAdmin) })
      const tool = tools.find((t) => t.name === 'inspect_crabot')!
      const result = await tool.call({ view: 'config' }, {})
      expect(result.isError).toBe(false)
      const parsed = JSON.parse(result.output)
      const output_str = JSON.stringify(parsed)

      // Authorization 原文不能出现
      expect(output_str).not.toContain('ntn_secret_abc123_real')
      expect(output_str).not.toContain('Bearer ntn_secret_abc123_real')
      // 白名单投影：headers 字段整个消失，不是被掩码成 '***'
      expect(parsed.config.mcp_servers[0].headers).toBeUndefined()
      // 保留字段原样透出
      expect(parsed.config.mcp_servers[0]).toEqual({
        id: 'mcp-notion',
        name: 'notion',
        transport: 'streamable-http',
        description: 'Notion MCP server',
      })
    })

    it('mcp_servers 白名单投影：丢弃 command/args/env/url/headers，只留 id/name/transport/description', async () => {
      const callAdmin = makeCallAdmin({
        get_agent_config: () => ({
          config: {
            mcp_servers: [
              {
                id: 'mcp-stdio',
                name: 'some-stdio-server',
                transport: 'stdio',
                description: 'stdio MCP server',
                command: '/usr/bin/some-mcp',
                args: ['--api-key', 'sk-real-secret'],
                env: { TOKEN: 'env-secret' },
              },
              {
                id: 'mcp-http',
                name: 'some-http-server',
                transport: 'streamable-http',
                url: 'https://u:p@h/x?api_key=secret',
              },
            ],
          },
        }),
      })
      const tools = buildCrabotInfoTools({ callAdmin, getRuntimeConfigSummary: () => runtimeConfigSummary(callAdmin) })
      const tool = tools.find((t) => t.name === 'inspect_crabot')!
      const result = await tool.call({ view: 'config' }, {})
      expect(result.isError).toBe(false)
      const parsed = JSON.parse(result.output)
      const output_str = JSON.stringify(parsed)

      // 凭证原文不能出现在返回的任何位置
      expect(output_str).not.toContain('sk-real-secret')
      expect(output_str).not.toContain('env-secret')
      expect(output_str).not.toContain('secret')
      expect(output_str).not.toContain('u:p@')

      // 保留字段
      expect(parsed.config.mcp_servers[0]).toEqual({
        id: 'mcp-stdio',
        name: 'some-stdio-server',
        transport: 'stdio',
        description: 'stdio MCP server',
      })
      expect(parsed.config.mcp_servers[1]).toEqual({
        id: 'mcp-http',
        name: 'some-http-server',
        transport: 'streamable-http',
      })
      // command/args/env/url/headers 全部丢弃，不只是掩码
      expect('command' in parsed.config.mcp_servers[0]).toBe(false)
      expect('args' in parsed.config.mcp_servers[0]).toBe(false)
      expect('env' in parsed.config.mcp_servers[0]).toBe(false)
      expect('url' in parsed.config.mcp_servers[1]).toBe(false)
      expect('headers' in parsed.config.mcp_servers[1]).toBe(false)
    })

    it('兜底加固：非 mcp_servers 场景下,url 类字段剥掉 query string 与 userinfo,保留 host/path', async () => {
      const callAdmin = makeCallAdmin({
        get_agent_config: () => ({
          config: {
            some_upstream: {
              url: 'https://u:p@h/x?api_key=secret',
            },
          },
        }),
      })
      const tools = buildCrabotInfoTools({ callAdmin, getRuntimeConfigSummary: () => runtimeConfigSummary(callAdmin) })
      const tool = tools.find((t) => t.name === 'inspect_crabot')!
      const result = await tool.call({ view: 'config' }, {})
      expect(result.isError).toBe(false)
      const parsed = JSON.parse(result.output)
      const output_str = JSON.stringify(parsed)

      // 凭证原文不能出现
      expect(output_str).not.toContain('secret')
      expect(output_str).not.toContain('u:p@')
      // host/path 仍在，便于诊断
      expect(parsed.config.some_upstream.url).toContain('h')
      expect(parsed.config.some_upstream.url).toContain('/x')
    })

    it('兜底加固：外层键敏感、内层键中性(如 auth: { value: "Bearer ..." })不再从内层缝隙漏出', async () => {
      const callAdmin = makeCallAdmin({
        get_agent_config: () => ({
          config: {
            auth: { value: 'Bearer real-secret-token' },
          },
        }),
      })
      const tools = buildCrabotInfoTools({ callAdmin, getRuntimeConfigSummary: () => runtimeConfigSummary(callAdmin) })
      const tool = tools.find((t) => t.name === 'inspect_crabot')!
      const result = await tool.call({ view: 'config' }, {})
      expect(result.isError).toBe(false)
      const parsed = JSON.parse(result.output)
      const output_str = JSON.stringify(parsed)

      expect(output_str).not.toContain('Bearer real-secret-token')
      expect(parsed.config.auth.value).toBe('***')
    })

    it('对 env/environment 容器内所有字符串值掩码(不论键名)', async () => {
      const callAdmin = makeCallAdmin({
        get_agent_config: () => ({
          config: {
            env: {
              OPENAI_API_KEY: 'sk-real-openai-key-abc',
              PATH: '/usr/bin:/usr/local/bin',
              DEBUG: 'false',
            },
            environment: {
              AWS_SECRET_ACCESS_KEY: 'aws-secret-xyz',
              HOME: '/home/user',
            },
          },
        }),
      })
      const tools = buildCrabotInfoTools({ callAdmin, getRuntimeConfigSummary: () => runtimeConfigSummary(callAdmin) })
      const tool = tools.find((t) => t.name === 'inspect_crabot')!
      const result = await tool.call({ view: 'config' }, {})
      expect(result.isError).toBe(false)
      const parsed = JSON.parse(result.output)
      const output_str = JSON.stringify(parsed)

      // 原文不能出现
      expect(output_str).not.toContain('sk-real-openai-key-abc')
      expect(output_str).not.toContain('aws-secret-xyz')
      expect(output_str).not.toContain('/usr/bin:/usr/local/bin')
      expect(output_str).not.toContain('/home/user')

      // 所有值都应该被掩
      expect(parsed.config.env.OPENAI_API_KEY).toBe('***')
      expect(parsed.config.env.PATH).toBe('***')
      expect(parsed.config.env.DEBUG).toBe('***')
      expect(parsed.config.environment.AWS_SECRET_ACCESS_KEY).toBe('***')
      expect(parsed.config.environment.HOME).toBe('***')
    })

    it('对常见凭证键名掩码(authorization/auth/bearer/cookie 等)', async () => {
      const callAdmin = makeCallAdmin({
        get_agent_config: () => ({
          config: {
            auth_config: {
              authorization: 'Bearer token123',
              auth: 'basic-cred',
              bearer: 'jwt-token-xyz',
              cookie: 'session=abc123',
              api_key: 'key-secret',
              access_token: 'access-xyz',
              refresh_token: 'refresh-abc',
              private_key: '-----BEGIN PRIVATE KEY-----',
              passwd: 'p@ssw0rd',
              // 非敏感的对比
              endpoint: 'https://example.com',
              timeout: 30000,
            },
          },
        }),
      })
      const tools = buildCrabotInfoTools({ callAdmin, getRuntimeConfigSummary: () => runtimeConfigSummary(callAdmin) })
      const tool = tools.find((t) => t.name === 'inspect_crabot')!
      const result = await tool.call({ view: 'config' }, {})
      expect(result.isError).toBe(false)
      const parsed = JSON.parse(result.output)

      // 所有凭证键都应该掩码
      expect(parsed.config.auth_config.authorization).toBe('***')
      expect(parsed.config.auth_config.auth).toBe('***')
      expect(parsed.config.auth_config.bearer).toBe('***')
      expect(parsed.config.auth_config.cookie).toBe('***')
      expect(parsed.config.auth_config.api_key).toBe('***')
      expect(parsed.config.auth_config.access_token).toBe('***')
      expect(parsed.config.auth_config.refresh_token).toBe('***')
      expect(parsed.config.auth_config.private_key).toBe('***')
      expect(parsed.config.auth_config.passwd).toBe('***')

      // 非敏感的保持原值
      expect(parsed.config.auth_config.endpoint).toBe('https://example.com')
      expect(parsed.config.auth_config.timeout).toBe(30000)
    })

    it('ignores legacy instance_id input and never calls the secret-bearing Admin RPC', async () => {
      const callAdmin = makeCallAdmin({
        get_agent_config: () => ({ config: { instance_id: 'crabot-agent', model_config: {} } }),
      })
      const tools = buildCrabotInfoTools({ callAdmin, getRuntimeConfigSummary: () => runtimeConfigSummary(callAdmin) })
      const tool = tools.find((t) => t.name === 'inspect_crabot')!
      const result = await tool.call({ view: 'config', instance_id: 'other-instance' }, {})
      expect(result.isError).toBe(false)
      expect(callAdmin).not.toHaveBeenCalled()
    })
  })

  describe('list_capabilities', () => {
    it('P6-D：core 静态能力 + worker registry + channel；不调 list_agent_implementations', async () => {
      const called: string[] = []
      const callAdmin = makeCallAdmin({
        list_agent_implementations: () => { called.push('list_agent_implementations'); return { items: [], pagination: { page: 1, page_size: 100, total_items: 0, total_pages: 0 } } },
        list_channel_implementations: () => ({
          items: [{ id: 'telegram', name: 'Telegram', type: 'builtin', platform: 'telegram', version: '1.0.0' }],
          pagination: { page: 1, page_size: 100, total_items: 1, total_pages: 1 },
        }),
      })
      const workerImplSnapshot = () => ({
        default_impl: 'builtin',
        statuses: [{ impl: 'claude-code', ready: true, enabled: true, capabilities: { fork: true } }],
      })
      const tools = buildCrabotInfoTools({ callAdmin, workerImplSnapshot, getRuntimeConfigSummary: () => runtimeConfigSummary(callAdmin) })
      const tool = tools.find((t) => t.name === 'inspect_crabot')!
      const result = await tool.call({ view: 'capabilities' }, {})
      expect(result.isError).toBe(false)
      const parsed = JSON.parse(result.output)
      expect(parsed.agent_implementations).toEqual([
        { id: 'crabot-agent', name: 'Crabot Core Agent', type: 'builtin', implementation_type: 'config_only', engine: 'claude-agent-sdk', supported_roles: ['front', 'worker'] },
      ])
      expect(parsed.worker_implementations).toEqual([
        { impl: 'claude-code', ready: true, enabled: true, capabilities: { fork: true } },
      ])
      expect(parsed.channel_implementations).toEqual([
        { id: 'telegram', name: 'Telegram', type: 'builtin', platform: 'telegram', version: '1.0.0' },
      ])
      expect(called).not.toContain('list_agent_implementations')
    })
  })

  describe('get_friend_permissions', () => {
    it.each([true, false])('omits retired permissions from awareness without modifying Admin results (remote_exec=%s)', async (remoteExec) => {
      const resolved = schedulePermissions('read', false)
      resolved.tool_access.remote_exec = remoteExec
      const response = {
        config: { ...resolved, updated_at: '2026-10-08' },
        resolved,
      }
      const before = structuredClone(response)
      const callAdmin = makeCallAdmin({ get_friend_permissions: () => response })
      const tool = buildCrabotInfoTools({ callAdmin }).find((item) => item.name === 'get_friend_permissions')!
      const result = await tool.call({ friend_id: 'friend-123' }, {})

      expect(result.isError).toBe(false)
      const expected = JSON.parse(JSON.stringify(before))
      expected.config.tool_access = effectiveToolAccess(expected.config.tool_access)
      expected.resolved.tool_access = effectiveToolAccess(expected.resolved.tool_access)
      expect(JSON.parse(result.output)).toEqual(expected)
      expect(response).toEqual(before)
    })

    it('preserves absent friend permission config and resolution', async () => {
      const callAdmin = makeCallAdmin({ get_friend_permissions: () => ({ config: null, resolved: null }) })
      const tool = buildCrabotInfoTools({ callAdmin }).find((item) => item.name === 'get_friend_permissions')!
      const result = await tool.call({ friend_id: 'friend-123' }, {})

      expect(result.isError).toBe(false)
      expect(JSON.parse(result.output)).toEqual({ config: null, resolved: null })
    })

    it('透传 friend_id 并返回 config/resolved', async () => {
      const callAdmin = makeCallAdmin({
        get_friend_permissions: (params) => {
          expect(params).toEqual({ friend_id: 'friend-123' })
          return {
            config: { tool_access: {}, cli_access: {}, storage: null, memory_scopes: [], updated_at: '2026-01-01' },
            resolved: { tool_access: {}, cli_access: {}, storage: null, memory_scopes: [] },
          }
        },
      })
      const tools = buildCrabotInfoTools({ callAdmin, getRuntimeConfigSummary: () => runtimeConfigSummary(callAdmin) })
      const tool = tools.find((t) => t.name === 'get_friend_permissions')!
      const result = await tool.call({ friend_id: 'friend-123' }, {})
      expect(result.isError).toBe(false)
      const parsed = JSON.parse(result.output)
      expect(parsed.resolved).toEqual({ tool_access: effectiveToolAccess({}), cli_access: {}, storage: null, memory_scopes: [] })
    })

    it('缺少 friend_id 时报错且不调用 admin', async () => {
      const callAdmin = makeCallAdmin({})
      const tools = buildCrabotInfoTools({ callAdmin, getRuntimeConfigSummary: () => runtimeConfigSummary(callAdmin) })
      const tool = tools.find((t) => t.name === 'get_friend_permissions')!
      const result = await tool.call({}, {})
      expect(result.isError).toBe(true)
      expect(callAdmin).not.toHaveBeenCalled()
    })
  })

  describe('inspect_crabot usage (self-cognition)', () => {
    it('具备 cli_access.agent 读权限时透传 period / start / end 并返回 Harness 双轨用量与画像', async () => {
      const getUsageSummary = vi.fn(async (params: unknown) => ({
        window: { period: 'custom', start_date: '2026-12-01', end_date: '2026-12-25', timezone: 'Asia/Shanghai' },
        received: params,
        totals: {
          total_tokens: 128000,
          precision: { exact_tokens: 100000, estimated_tokens: 28000, has_estimated: true },
        },
        persona: { archetype: 'commander', delegation_ratio: 0.65 },
      }))
      const perms = schedulePermissions()
      perms.cli_access.agent = 'read'
      const tools = buildCrabotInfoTools({
        callAdmin: makeCallAdmin({}),
        getUsageSummary,
        selfManagement: { resolvePermissions: async () => perms },
      })
      const tool = tools.find((t) => t.name === 'inspect_crabot')!
      const res = await tool.call({ view: 'usage', period: 'custom', start: '2026-12-01', end: '2026-12-25' }, {})
      expect(res.isError).toBe(false)
      expect(getUsageSummary).toHaveBeenCalledWith({
        period: 'custom',
        start: '2026-12-01',
        end: '2026-12-25',
      })
      const parsed = JSON.parse(res.output)
      expect(parsed.totals.total_tokens).toBe(128000)
      expect(parsed.persona.archetype).toBe('commander')
    })

    it('无 cli_access.agent 权限或缺少权限上下文时拒绝返回全局用量画像', async () => {
      const getUsageSummary = vi.fn(async () => ({ totals: { total_tokens: 999 } }))
      const deniedTools = buildCrabotInfoTools({
        callAdmin: makeCallAdmin({}),
        getUsageSummary,
        selfManagement: { resolvePermissions: async () => schedulePermissions() },
      })
      const deniedTool = deniedTools.find((t) => t.name === 'inspect_crabot')!
      const deniedRes = await deniedTool.call({ view: 'usage', period: '7d' }, {})
      expect(deniedRes.isError).toBe(true)
      expect(deniedRes.output).toContain('PERMISSION_DENIED')
      expect(getUsageSummary).not.toHaveBeenCalled()

      const noCtxTools = buildCrabotInfoTools({ callAdmin: makeCallAdmin({}), getUsageSummary })
      const noCtxTool = noCtxTools.find((t) => t.name === 'inspect_crabot')!
      const noCtxRes = await noCtxTool.call({ view: 'usage', period: '7d' }, {})
      expect(noCtxRes.isError).toBe(true)
      expect(noCtxRes.output).toContain('PERMISSION_DENIED')
      expect(getUsageSummary).not.toHaveBeenCalled()
    })

    it('有权限但未注入 getUsageSummary 时返回清晰错误', async () => {
      const perms = schedulePermissions()
      perms.cli_access.agent = 'read'
      const tools = buildCrabotInfoTools({
        callAdmin: makeCallAdmin({}),
        selfManagement: { resolvePermissions: async () => perms },
      })
      const tool = tools.find((t) => t.name === 'inspect_crabot')!
      const res = await tool.call({ view: 'usage', period: '7d' }, {})
      expect(res.isError).toBe(true)
      expect(res.output).toContain('Harness usage summary is unavailable')
    })
  })
})
