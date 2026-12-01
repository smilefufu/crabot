/**
 * P6-A §10 UI 测试：Manager/Worker 视图的路由编解码、分页、错误态与 cursor 恢复。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act, render, screen, fireEvent, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { ManagersView } from './ManagersView'
import { ManagerDetail } from './ManagerDetail'
import {
  agentObservabilityService,
  type ManagerInboundStatusResult,
} from '../../services/agent-observability'

vi.mock('../../services/agent-observability')
vi.mock('../../components/Layout/MainLayout', () => ({
  MainLayout: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}))

const mocked = agentObservabilityService as unknown as {
  listManagers: ReturnType<typeof vi.fn>
  listManagerEpisodes: ReturnType<typeof vi.fn>
  getManagerInboundStatus: ReturnType<typeof vi.fn>
  listWorkers: ReturnType<typeof vi.fn>
}

const runningWorker = (workerId: string, title: string) => ({
  worker_id: workerId,
  manager_key: 'wechat::sess-1',
  task: { id: `task-${workerId}`, title, status: 'running', created_at: '2026-08-01T10:00:00.000Z' },
  origin: { trigger_type: 'message' },
  report_to: { channel_id: 'wechat', session_id: 'sess-1' },
  incarnations: [],
  updated_at: '2026-08-01T10:00:00.000Z',
})

describe('ManagersView', () => {
  beforeEach(() => { vi.resetAllMocks() })
  afterEach(() => { vi.useRealTimers() })

  it('列表渲染 + 链接按 encodeURIComponent 编码 ManagerKey', async () => {
    mocked.listManagers = vi.fn().mockResolvedValue({
      items: [{
        manager_key: 'wechat::sess-1',
        execution_status: 'running',
        display_name: '微信·棉花糖 · 产品群',
        last_activity_at: '2026-08-01T10:00:00.000Z',
        recent_activity_summary: '你问：部署好了吗',
        active_worker_count: 2,
        running_worker_count: 1,
        queued_worker_count: 0,
        continuation_candidate_count: 1,
        worker_attention_count: 0,
        workboard: { status: 'ready', current_objective_count: 2, current_work_item_count: 3, blocked_work_item_count: 1 },
      }],
      pagination: { page: 1, page_size: 20, total_items: 1, total_pages: 1 },
    })
    render(
      <MemoryRouter>
        <ManagersView />
      </MemoryRouter>,
    )
    await waitFor(() => expect(screen.getByText('微信·棉花糖 · 产品群')).toBeInTheDocument())
    const link = screen.getByText('微信·棉花糖 · 产品群').closest('a')!
    expect(link.getAttribute('href')).toBe(`/traces/managers/${encodeURIComponent('wechat::sess-1')}`)
    expect(screen.getByText('wechat::sess-1')).toBeInTheDocument()
    expect(screen.getByText('执行中')).toBeInTheDocument()
    expect(screen.queryByText('待执行')).toBeNull()
    expect(screen.queryByText('续办')).toBeNull()
    expect(screen.queryByText('待核实')).toBeNull()
    expect(screen.getByText('2 个目标')).toBeInTheDocument()
    expect(screen.getByText('3 项')).toBeInTheDocument()
    expect(screen.getByText('1 项阻塞')).toBeInTheDocument()
    expect(screen.getByText('你问：部署好了吗')).toBeInTheDocument()
    expect(screen.queryByText('Episodes')).toBeNull()
  })

  it('agent 不可达显示暂不可用', async () => {
    mocked.listManagers = vi.fn().mockRejectedValue(new Error('connect ECONNREFUSED'))
    render(
      <MemoryRouter>
        <ManagersView />
      </MemoryRouter>,
    )
    await waitFor(() => expect(screen.getByText(/会话列表暂不可用/)).toBeInTheDocument())
  })

  const summaryPage = (execution_status?: 'running' | 'idle' | 'unknown', page = 1) => ({
    items: [{ manager_key: `wechat::sess-${page}`, display_name: `会话 ${page}`, execution_status,
      running_worker_count: 9, queued_worker_count: 2, continuation_candidate_count: 3, worker_attention_count: 7,
      workboard: { status: 'ready', current_objective_count: 0, current_work_item_count: 0, blocked_work_item_count: 0 } }],
    pagination: { page, page_size: 20, total_pages: 2, total_items: 21 },
  })

  it.each([['idle', '当前无执行'], ['unknown', '暂不可用'], [undefined, '暂不可用']] as const)(
    '只显示服务端会话状态 %s，不回退内部计数', async (status, label) => {
      mocked.listManagers = vi.fn().mockResolvedValue(summaryPage(status))
      render(<MemoryRouter><ManagersView /></MemoryRouter>)
      expect(await screen.findByText(label)).toBeInTheDocument()
      expect(screen.queryByText('执行中')).toBeNull()
      expect(screen.queryByText(/待执行|续办|待核实/)).toBeNull()
    },
  )

  it('串行后台刷新，失败保留会话但使执行状态失效，随后恢复', async () => {
    vi.useFakeTimers()
    let finish!: (value: ReturnType<typeof summaryPage>) => void
    mocked.listManagers = vi.fn()
      .mockResolvedValueOnce(summaryPage('running'))
      .mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValue(summaryPage('idle'))
    render(<MemoryRouter><ManagersView /></MemoryRouter>)
    await act(async () => {})
    expect(screen.getByText('执行中')).toBeInTheDocument()
    await act(() => vi.advanceTimersByTimeAsync(5_000))
    await act(() => vi.advanceTimersByTimeAsync(20_000))
    expect(mocked.listManagers).toHaveBeenCalledTimes(2)
    expect(screen.getByText('会话 1')).toBeInTheDocument()
    expect(screen.getByText('执行中')).toBeInTheDocument()
    await act(async () => { finish(summaryPage('idle')) })
    expect(screen.getByText('当前无执行')).toBeInTheDocument()
    await act(() => vi.advanceTimersByTimeAsync(5_000))
    expect(screen.getByText('会话 1')).toBeInTheDocument()
    expect(screen.getByText('暂不可用')).toBeInTheDocument()
    expect(screen.getByRole('status')).toHaveTextContent('执行状态刷新失败')
    await act(() => vi.advanceTimersByTimeAsync(5_000))
    expect(screen.getByText('当前无执行')).toBeInTheDocument()
    expect(screen.queryByText('执行状态刷新失败')).toBeNull()
  })

  it('隐藏时停止刷新，重新可见时丢弃旧响应并刷新，卸载后不再请求', async () => {
    vi.useFakeTimers()
    let visibility: DocumentVisibilityState = 'visible'
    const visibilitySpy = vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility)
    let finish!: (value: ReturnType<typeof summaryPage>) => void
    mocked.listManagers = vi.fn().mockResolvedValueOnce(summaryPage('idle'))
      .mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
      .mockResolvedValue(summaryPage('idle'))
    const { unmount } = render(<MemoryRouter><ManagersView /></MemoryRouter>)
    try {
      await act(async () => {})
      await act(() => vi.advanceTimersByTimeAsync(5_000))
      act(() => { visibility = 'hidden'; document.dispatchEvent(new Event('visibilitychange')) })
      await act(() => vi.advanceTimersByTimeAsync(20_000))
      expect(mocked.listManagers).toHaveBeenCalledTimes(2)
      act(() => { visibility = 'visible'; document.dispatchEvent(new Event('visibilitychange')) })
      await act(async () => { finish(summaryPage('running')) })
      expect(screen.queryByText('执行中')).toBeNull()
      await act(() => vi.advanceTimersByTimeAsync(0))
      expect(mocked.listManagers).toHaveBeenCalledTimes(3)
      expect(screen.getByText('当前无执行')).toBeInTheDocument()
      unmount()
      await act(() => vi.advanceTimersByTimeAsync(10_000))
      expect(mocked.listManagers).toHaveBeenCalledTimes(3)
    } finally { visibilitySpy.mockRestore() }
  })

  it('翻页后旧后台请求不能覆盖新页', async () => {
    vi.useFakeTimers()
    let finish!: (value: ReturnType<typeof summaryPage>) => void
    mocked.listManagers = vi.fn().mockResolvedValueOnce(summaryPage('idle'))
      .mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
      .mockResolvedValue(summaryPage('running', 2))
    render(<MemoryRouter><ManagersView /></MemoryRouter>)
    await act(async () => {})
    await act(() => vi.advanceTimersByTimeAsync(5_000))
    await act(async () => { fireEvent.click(screen.getByText('下一页')) })
    expect(screen.getByText('会话 2')).toBeInTheDocument()
    await act(async () => { finish(summaryPage('idle')) })
    expect(screen.getByText('会话 2')).toBeInTheDocument()
    expect(screen.queryByText('会话 1')).toBeNull()
    expect(screen.getByText('执行中')).toBeInTheDocument()
  })

  it('翻页触发带页码的重新拉取', async () => {
    mocked.listManagers = vi.fn().mockResolvedValue({
      items: [{ manager_key: 'wechat::sess-1', display_name: '微信 · 会话', active_worker_count: 0, workboard: { status: 'ready', current_objective_count: 0, current_work_item_count: 0, blocked_work_item_count: 0 } }],
      pagination: { page: 1, page_size: 20, total_items: 40, total_pages: 2 },
    })
    render(
      <MemoryRouter>
        <ManagersView />
      </MemoryRouter>,
    )
    await waitFor(() => expect(mocked.listManagers).toHaveBeenCalledWith(1, 20))
    fireEvent.click(await screen.findByText('下一页'))
    await waitFor(() => expect(mocked.listManagers).toHaveBeenCalledWith(2, 20))
  })
})

describe('ManagerDetail', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    mocked.listManagers = vi.fn().mockResolvedValue({
      items: [{ manager_key: 'wechat::sess-1', display_name: '微信 · 测试会话', active_worker_count: 1, workboard: { status: 'ready', current_objective_count: 0, current_work_item_count: 0, blocked_work_item_count: 0 } }],
      pagination: { page: 1, page_size: 100, total_items: 1, total_pages: 1 },
    })
    mocked.listWorkers = vi.fn().mockResolvedValue({
      items: [],
      pagination: { page: 1, page_size: 100, total_items: 0, total_pages: 1 },
    })
    mocked.getManagerInboundStatus = vi.fn().mockResolvedValue({
      manager_key: 'wechat::sess-1',
      snapshot_at: '2026-09-05T06:28:20.000Z',
      items: [],
    })
  })

  it('历史回合将启动原因与本轮回复、操作分开，不把自省当成回复来源', async () => {
    const episode = {
      trace_id: 'ep-idle-review', manager_key: 'wechat::sess-1',
      started_at: '2026-09-13T11:35:04.501Z', status: 'completed',
      trigger: { type: 'system', summary: '任务板空闲自省' }, spans: [], spawned_worker_ids: [],
      reply_excerpt: '收到。现在直接以 Q1 启动为唯一目标。',
      actions: [{ kind: 'send_to_worker', label: '跟进：启动 Q1', worker_id: 'w-q1' }],
    }
    mocked.listManagerEpisodes = vi.fn().mockResolvedValue({
      items: [episode], pagination: { page: 1, page_size: 20, total_items: 1, total_pages: 1 },
    })
    render(<MemoryRouter initialEntries={['/traces/managers/wechat%3A%3Asess-1']}><Routes>
      <Route path="/traces/managers/:managerKey" element={<ManagerDetail />} />
    </Routes></MemoryRouter>)

    await waitFor(() => expect(document.querySelector('.manager-detail__reply')).toHaveTextContent('历史首条回复摘要（投递状态未核实）：收到。现在直接以 Q1 启动为唯一目标。'))
    const headerLabels = Array.from(document.querySelectorAll('.manager-detail__event-labels')).map((el) => el.textContent)
    expect(headerLabels).not.toContain('系统提示')
    expect(screen.getAllByText('启动 Q1')).toHaveLength(1)
    fireEvent.click(screen.getAllByText('查看技术详情')[0])
    expect(screen.getByText(/运行标识：ep-idle-review/)).toBeInTheDocument()
    expect(screen.getByText(/最初触发：任务板空闲自省/)).toBeInTheDocument()
    expect(episode.trigger).toEqual({ type: 'system', summary: '任务板空闲自省' })
  })

  it('排队、正在处理和已处理活动合并为一个最新在上的连续时间流，running episode 不重复', async () => {
    mocked.getManagerInboundStatus = vi.fn().mockResolvedValue({
      manager_key: 'wechat::sess-1',
      snapshot_at: '2026-09-05T06:28:21.000Z',
      items: [
        {
          platform_message_id: 'pm-processing', status: 'processing', preview: '帮我排查消息链路',
          sender_display_name: '你', platform_timestamp: '2026-09-05T06:28:06.000Z', episode_id: 'ep-running',
        },
        {
          platform_message_id: 'pm-queued-1', status: 'queued', preview: '补充看 Manager 上下文',
          sender_display_name: '你', platform_timestamp: '2026-09-05T06:28:15.000Z',
        },
        {
          platform_message_id: 'pm-queued-2', status: 'queued', preview: '把排队时长也显示出来',
          sender_display_name: '你', platform_timestamp: '2026-09-05T06:28:20.000Z',
        },
      ],
    })
    mocked.listManagerEpisodes = vi.fn().mockResolvedValue({
      items: [
        {
          trace_id: 'ep-running', manager_key: 'wechat::sess-1', started_at: '2026-09-05T06:28:06.000Z', status: 'running',
          trigger: { type: 'human_message', summary: '人类消息 x1：帮我排查消息链路' }, spans: [], spawned_worker_ids: [],
        },
        {
          trace_id: 'ep-complete', manager_key: 'wechat::sess-1', started_at: '2026-09-05T06:21:03.000Z', status: 'completed',
          trigger: { type: 'human_message', summary: '人类消息 x1：目前只能看到处理完的消息' }, spans: [], spawned_worker_ids: [],
          reply_excerpt: '我正在核对消息处理链路。',
        },
      ],
      pagination: { page: 1, page_size: 20, total_items: 2, total_pages: 1 },
    })

    render(
      <MemoryRouter initialEntries={[`/traces/managers/${encodeURIComponent('wechat::sess-1')}`]}>
        <Routes><Route path="/traces/managers/:managerKey" element={<ManagerDetail />} /></Routes>
      </MemoryRouter>,
    )

    await waitFor(() => expect(screen.getByText('把排队时长也显示出来')).toBeInTheDocument())
    const rows = Array.from(document.querySelectorAll('article.manager-detail__event'))
    expect(rows).toHaveLength(6)
    expect(rows.map((row) => row.textContent)).toEqual([
      expect.stringContaining('把排队时长也显示出来'),
      expect.stringContaining('补充看 Manager 上下文'),
      expect.stringContaining('回合未结束'),
      expect.stringContaining('帮我排查消息链路'),
      expect.stringContaining('我正在核对消息处理链路。'),
      expect.stringContaining('目前只能看到处理完的消息'),
    ])
    expect(screen.getAllByText('帮我排查消息链路')).toHaveLength(1)
    expect(screen.queryByText('你：「帮我排查消息链路」')).toBeNull()
    expect(Array.from(document.querySelectorAll('.manager-detail__event-status')).map((node) => node.textContent))
      .toEqual(['排队中', '排队中', '回合未结束', '处理中'])
    expect(screen.getByText('已处理')).toBeInTheDocument()
    expect(screen.getByText('会话动态')).toBeInTheDocument()
  })

  it('运行中的消息按真实时间拆分为独立流项，多条插话不重复展示活动', async () => {
    mocked.getManagerInboundStatus = vi.fn().mockResolvedValue({
      manager_key: 'wechat::sess-1',
      snapshot_at: '2026-09-05T06:28:21.000Z',
      items: [
        { platform_message_id: 'pm-1', status: 'processing', preview: '换个执行器继续', platform_timestamp: '2026-09-05T06:26:00.000Z', episode_id: 'ep-running' },
        { platform_message_id: 'pm-2', status: 'processing', preview: '保留测试结果', platform_timestamp: '2026-09-05T06:28:00.000Z', episode_id: 'ep-running' },
      ],
    })
    mocked.listManagerEpisodes = vi.fn().mockResolvedValue({
      items: [{
        trace_id: 'ep-running', manager_key: 'wechat::sess-1', started_at: '2026-09-05T06:26:00.000Z', status: 'running',
        trigger: { type: 'human_message', summary: '人类消息 x1：换个执行器继续' }, spans: [], spawned_worker_ids: ['w-new'],
        reply_excerpt: '已经回复，接着交接测试工作。',
        latest_reply_excerpt: '已经回复，接着交接测试工作。',
        latest_reply_at: '2026-09-05T06:27:00.000Z',
        actions: [{ kind: 'spawn_worker', label: '派活：接手测试', worker_id: 'w-new' }],
      }],
      pagination: { page: 1, page_size: 20, total_items: 1, total_pages: 1 },
    })
    render(<MemoryRouter initialEntries={['/traces/managers/wechat%3A%3Asess-1']}><Routes>
      <Route path="/traces/managers/:managerKey" element={<ManagerDetail />} />
    </Routes></MemoryRouter>)

    await waitFor(() => expect(screen.getByText('本轮已回复，回合未结束')).toBeInTheDocument())
    expect(screen.getAllByText('已经回复，接着交接测试工作。', { exact: false })).toHaveLength(1)
    expect(screen.getAllByText('接手测试')).toHaveLength(1)
    expect(screen.getAllByText('本轮已回复，回合未结束')).toHaveLength(1)
    const rows = Array.from(document.querySelectorAll('article.manager-detail__event'))
    expect(rows).toHaveLength(5)
    expect(rows.map((row) => row.textContent)).toEqual([
      expect.stringContaining('保留测试结果'),
      expect.stringContaining('本轮已回复，回合未结束'),
      expect.stringContaining('已经回复，接着交接测试工作。'),
      expect.stringContaining('接手测试'),
      expect.stringContaining('换个执行器继续'),
    ])
    expect(screen.queryByText('已处理')).toBeNull()
  })

  it('已结束 episode 优先于晚到的 processing 快照', async () => {
    mocked.getManagerInboundStatus = vi.fn().mockResolvedValue({
      manager_key: 'wechat::sess-1',
      snapshot_at: '2026-09-05T06:28:21.000Z',
      items: [{
        platform_message_id: 'pm-stale', status: 'processing', preview: '不应出现的过时快照',
        platform_timestamp: '2026-09-05T06:28:06.000Z', episode_id: 'ep-complete',
      }],
    })
    mocked.listManagerEpisodes = vi.fn().mockResolvedValue({
      items: [{
        trace_id: 'ep-complete', manager_key: 'wechat::sess-1', started_at: '2026-09-05T06:28:06.000Z', status: 'completed',
        trigger: { type: 'human_message', summary: '人类消息 x1：真实已处理消息' }, spans: [], spawned_worker_ids: [],
      }],
      pagination: { page: 1, page_size: 20, total_items: 1, total_pages: 1 },
    })

    render(
      <MemoryRouter initialEntries={[`/traces/managers/${encodeURIComponent('wechat::sess-1')}`]}>
        <Routes><Route path="/traces/managers/:managerKey" element={<ManagerDetail />} /></Routes>
      </MemoryRouter>,
    )

    await waitFor(() => expect(screen.getByText('你：「真实已处理消息」')).toBeInTheDocument())
    expect(screen.queryByText('不应出现的过时快照')).toBeNull()
    expect(document.querySelectorAll('article.manager-detail__event')).toHaveLength(1)
    expect(screen.getByText('回合内消息').parentElement).toHaveTextContent('回合内消息0 条')
  })

  it('在途快照失败时保留历史，并明确显示状态暂不可用', async () => {
    mocked.getManagerInboundStatus = vi.fn().mockRejectedValue(new Error('agent unavailable'))
    mocked.listManagerEpisodes = vi.fn().mockResolvedValue({
      items: [{
        trace_id: 'ep-history', manager_key: 'wechat::sess-1', started_at: '2026-09-05T06:21:03.000Z', status: 'completed',
        trigger: { type: 'human_message', summary: '人类消息 x1：保留这条历史' }, spans: [], spawned_worker_ids: [],
      }],
      pagination: { page: 1, page_size: 20, total_items: 1, total_pages: 1 },
    })

    render(
      <MemoryRouter initialEntries={[`/traces/managers/${encodeURIComponent('wechat::sess-1')}`]}>
        <Routes><Route path="/traces/managers/:managerKey" element={<ManagerDetail />} /></Routes>
      </MemoryRouter>,
    )

    await waitFor(() => expect(screen.getByText('在途状态暂不可用')).toBeInTheDocument())
    expect(screen.getByText('你：「保留这条历史」')).toBeInTheDocument()
  })

  it('每 2 秒刷新在途状态和首页 episode；页面隐藏时暂停，恢复可见后立即刷新', async () => {
    vi.useFakeTimers()
    const originalVisibility = Object.getOwnPropertyDescriptor(document, 'visibilityState')
    const setVisibility = (value: 'visible' | 'hidden') => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, value })
    }
    setVisibility('visible')
    mocked.listManagerEpisodes = vi.fn().mockResolvedValue({
      items: [],
      pagination: { page: 1, page_size: 20, total_items: 0, total_pages: 0 },
    })
    const rendered = render(
      <MemoryRouter initialEntries={[`/traces/managers/${encodeURIComponent('wechat::sess-1')}`]}>
        <Routes><Route path="/traces/managers/:managerKey" element={<ManagerDetail />} /></Routes>
      </MemoryRouter>,
    )

    try {
      await act(async () => { await Promise.resolve(); await Promise.resolve() })
      expect(mocked.getManagerInboundStatus).toHaveBeenCalledTimes(1)
      expect(mocked.listManagerEpisodes).toHaveBeenCalledTimes(1)

      await act(async () => { await vi.advanceTimersByTimeAsync(2_000) })
      expect(mocked.getManagerInboundStatus).toHaveBeenCalledTimes(2)
      expect(mocked.listManagerEpisodes).toHaveBeenCalledTimes(2)

      setVisibility('hidden')
      await act(async () => { await vi.advanceTimersByTimeAsync(4_000) })
      expect(mocked.getManagerInboundStatus).toHaveBeenCalledTimes(2)
      expect(mocked.listManagerEpisodes).toHaveBeenCalledTimes(2)

      setVisibility('visible')
      await act(async () => {
        document.dispatchEvent(new Event('visibilitychange'))
        await Promise.resolve()
      })
      expect(mocked.getManagerInboundStatus).toHaveBeenCalledTimes(3)
      expect(mocked.listManagerEpisodes).toHaveBeenCalledTimes(3)
    } finally {
      rendered.unmount()
      if (originalVisibility) Object.defineProperty(document, 'visibilityState', originalVisibility)
      else delete (document as { visibilityState?: string }).visibilityState
      vi.useRealTimers()
    }
  })

  it('上一轮刷新未结束时不发起重叠请求', async () => {
    vi.useFakeTimers()
    let resolveFirstInbound: ((result: ManagerInboundStatusResult) => void) | undefined
    mocked.getManagerInboundStatus = vi.fn()
      .mockImplementationOnce(() => new Promise<ManagerInboundStatusResult>((resolve) => {
        resolveFirstInbound = resolve
      }))
      .mockResolvedValue({
        manager_key: 'wechat::sess-1',
        snapshot_at: '2026-09-05T06:28:22.000Z',
        items: [],
      })
    mocked.listManagerEpisodes = vi.fn().mockResolvedValue({
      items: [],
      pagination: { page: 1, page_size: 20, total_items: 0, total_pages: 0 },
    })
    const rendered = render(
      <MemoryRouter initialEntries={[`/traces/managers/${encodeURIComponent('wechat::sess-1')}`]}>
        <Routes><Route path="/traces/managers/:managerKey" element={<ManagerDetail />} /></Routes>
      </MemoryRouter>,
    )

    try {
      await act(async () => { await Promise.resolve() })
      expect(mocked.getManagerInboundStatus).toHaveBeenCalledTimes(1)

      await act(async () => { await vi.advanceTimersByTimeAsync(6_000) })
      expect(mocked.getManagerInboundStatus).toHaveBeenCalledTimes(1)
      expect(mocked.listManagerEpisodes).toHaveBeenCalledTimes(1)

      await act(async () => {
        resolveFirstInbound?.({
          manager_key: 'wechat::sess-1',
          snapshot_at: '2026-09-05T06:28:21.000Z',
          items: [],
        })
        await Promise.resolve()
      })
      await act(async () => { await vi.advanceTimersByTimeAsync(2_000) })
      expect(mocked.getManagerInboundStatus).toHaveBeenCalledTimes(2)
      expect(mocked.listManagerEpisodes).toHaveBeenCalledTimes(2)
    } finally {
      rendered.unmount()
      vi.useRealTimers()
    }
  })

  it('翻页后旧轮询响应不覆盖新页数据', async () => {
    vi.useFakeTimers()
    let resolveStaleInbound: ((result: ManagerInboundStatusResult) => void) | undefined
    mocked.getManagerInboundStatus = vi.fn()
      .mockResolvedValueOnce({
        manager_key: 'wechat::sess-1',
        snapshot_at: '2026-09-05T06:28:20.000Z',
        items: [],
      })
      .mockImplementationOnce(() => new Promise<ManagerInboundStatusResult>((resolve) => {
        resolveStaleInbound = resolve
      }))
      .mockResolvedValueOnce({
        manager_key: 'wechat::sess-1',
        snapshot_at: '2026-09-05T06:28:24.000Z',
        items: [{
          platform_message_id: 'pm-current', status: 'queued', preview: '第二页请求拿到的新快照',
          platform_timestamp: '2026-09-05T06:28:23.000Z',
        }],
      })
    mocked.listManagerEpisodes = vi.fn()
      .mockResolvedValueOnce({
        items: [{
          trace_id: 'ep-page-1', manager_key: 'wechat::sess-1', started_at: '2026-09-05T06:20:00.000Z', status: 'completed',
          trigger: { type: 'human_message', summary: '人类消息 x1：第一页初始记录' }, spans: [], spawned_worker_ids: [],
        }],
        pagination: { page: 1, page_size: 20, total_items: 21, total_pages: 2 },
      })
      .mockResolvedValueOnce({
        items: [{
          trace_id: 'ep-stale-poll', manager_key: 'wechat::sess-1', started_at: '2026-09-05T06:22:00.000Z', status: 'completed',
          trigger: { type: 'human_message', summary: '人类消息 x1：不应回写的首页轮询' }, spans: [], spawned_worker_ids: [],
        }],
        pagination: { page: 1, page_size: 20, total_items: 21, total_pages: 2 },
      })
      .mockResolvedValueOnce({
        items: [{
          trace_id: 'ep-page-2', manager_key: 'wechat::sess-1', started_at: '2026-09-05T06:10:00.000Z', status: 'completed',
          trigger: { type: 'human_message', summary: '人类消息 x1：第二页历史记录' }, spans: [], spawned_worker_ids: [],
        }],
        pagination: { page: 2, page_size: 20, total_items: 21, total_pages: 2 },
      })
    const rendered = render(
      <MemoryRouter initialEntries={[`/traces/managers/${encodeURIComponent('wechat::sess-1')}`]}>
        <Routes><Route path="/traces/managers/:managerKey" element={<ManagerDetail />} /></Routes>
      </MemoryRouter>,
    )

    try {
      await act(async () => { await Promise.resolve(); await Promise.resolve() })
      expect(screen.getByText('你：「第一页初始记录」')).toBeInTheDocument()

      await act(async () => { await vi.advanceTimersByTimeAsync(2_000) })
      expect(mocked.getManagerInboundStatus).toHaveBeenCalledTimes(2)
      fireEvent.click(screen.getByRole('button', { name: '下一页' }))
      await act(async () => { await Promise.resolve(); await Promise.resolve() })

      expect(screen.getByText('第二页请求拿到的新快照')).toBeInTheDocument()
      expect(screen.getByText('你：「第二页历史记录」')).toBeInTheDocument()
      expect(mocked.listManagerEpisodes).toHaveBeenLastCalledWith('wechat::sess-1', 2, 20)

      await act(async () => {
        resolveStaleInbound?.({
          manager_key: 'wechat::sess-1',
          snapshot_at: '2026-09-05T06:28:21.000Z',
          items: [{
            platform_message_id: 'pm-stale', status: 'processing', preview: '不应回写的旧快照',
            platform_timestamp: '2026-09-05T06:28:06.000Z', episode_id: 'ep-stale-poll',
          }],
        })
        await Promise.resolve()
      })

      expect(screen.getByText('第二页请求拿到的新快照')).toBeInTheDocument()
      expect(screen.getByText('你：「第二页历史记录」')).toBeInTheDocument()
      expect(screen.queryByText('不应回写的旧快照')).toBeNull()
      expect(screen.queryByText('你：「不应回写的首页轮询」')).toBeNull()
    } finally {
      rendered.unmount()
      vi.useRealTimers()
    }
  })

  it('episode 渲染：trigger/状态/时间/spawned worker 链接', async () => {
    mocked.listManagerEpisodes = vi.fn().mockResolvedValue({
      items: [{
        trace_id: 'ep-12345678-abcd',
        manager_key: 'wechat::sess-1',
        started_at: '2026-08-01T10:00:00.000Z',
        status: 'completed',
        trigger: { type: 'human_message', summary: '人类消息 x1：V6 部署好了吗' },
        reply_excerpt: '还没有，我已经重新派活。',
        actions: [{ kind: 'spawn_worker', label: '派活：部署 V6', worker_id: 'w-abc123456789' }],
        spans: [],
        spawned_worker_ids: ['w-abc123456789'],
        outcome: { summary: 'outcome=completed' },
      }],
      pagination: { page: 1, page_size: 20, total_items: 1, total_pages: 1 },
    })
    render(
      <MemoryRouter initialEntries={[`/traces/managers/${encodeURIComponent('wechat::sess-1')}`]}>
        <Routes>
          <Route path="/traces/managers/:managerKey" element={<ManagerDetail />} />
        </Routes>
      </MemoryRouter>,
    )
    await waitFor(() => expect(screen.getByText('你：「V6 部署好了吗」')).toBeInTheDocument())
    expect(screen.getByRole('heading', { name: '微信 · 测试会话', level: 1 })).toBeInTheDocument()
    expect(screen.getByText(/还没有，我已经重新派活/)).toBeInTheDocument()
    expect(screen.getByText('派给执行器')).toBeInTheDocument()
    const workerLink = screen.getByText('部署 V6').closest('a')!
    expect(workerLink.getAttribute('href')).toBe(`/traces/workers/${encodeURIComponent('w-abc123456789')}`)
    // completed/trace id 默认隐藏，技术详情展开后才出现。
    expect(screen.queryByText('completed')).toBeNull()
    expect(screen.queryByText(/ep-12345678-abcd/)).toBeNull()
    fireEvent.click(screen.getAllByRole('button', { name: '查看技术详情' })[0])
    expect(screen.getByText(/ep-12345678-abcd/)).toBeInTheDocument()
  })

  it('扁平连续时间流：多条已确认 replies[] 与操作按各自时间独立展开，不按 causal_parent 套娃', async () => {
    mocked.listManagerEpisodes = vi.fn().mockResolvedValue({
      items: [
        {
          trace_id: 'ep-worker-follow', manager_key: 'wechat::sess-1', started_at: '2026-08-01T10:05:00.000Z', status: 'completed',
          trigger: { type: 'worker_event', summary: 'worker event', source: 'worker:w-1' }, spans: [], spawned_worker_ids: [],
          worker_ref: { worker_id: 'w-1', title: '部署 V6', state_to: 'completed' },
          replies: [
            { excerpt: '收到执行器结果，正在复核。', sent_at: '2026-08-01T10:05:30.000Z', tool_name: 'send_message' },
            { excerpt: '已全部发布完成。', sent_at: '2026-08-01T10:06:00.000Z', tool_name: 'send_message' },
          ],
          latest_reply_excerpt: '已全部发布完成。',
          latest_reply_at: '2026-08-01T10:06:00.000Z',
          actions: [{ occurred_at: '2026-08-01T10:05:15.000Z', kind: 'send_to_worker', label: '跟进：部署 V6', worker_id: 'w-1' }],
          causal_parent: {
            trace_id: 'ep-only-in-causal', started_at: '2026-07-01T09:00:00.000Z', status: 'completed',
            trigger: { type: 'human_message', summary: '人类消息 x1：不在当前页的旧父回合' },
          },
        },
        {
          trace_id: 'ep-human', manager_key: 'wechat::sess-1', started_at: '2026-08-01T10:00:05.000Z', status: 'completed',
          trigger: { type: 'human_message', summary: '人类消息 x1：开始部署 V6' }, spans: [], spawned_worker_ids: ['w-1'],
          human_inputs: {
            coverage: 'complete',
            items: [{ platform_message_id: 'pm-1', platform_timestamp: '2026-08-01T10:00:00.000Z', preview: '开始部署 V6', sender_display_name: '你', requires_reply: true }],
          },
          replies: [{ excerpt: '已收到，开始安排。', sent_at: '2026-08-01T10:00:20.000Z', tool_name: 'send_message' }],
          latest_reply_excerpt: '已收到，开始安排。',
          latest_reply_at: '2026-08-01T10:00:20.000Z',
          actions: [{ occurred_at: '2026-08-01T10:00:10.000Z', kind: 'spawn_worker', label: '派活：部署 V6', worker_id: 'w-1' }],
        },
      ],
      pagination: { page: 1, page_size: 20, total_items: 2, total_pages: 1 },
    })
    render(
      <MemoryRouter initialEntries={[`/traces/managers/${encodeURIComponent('wechat::sess-1')}`]}>
        <Routes><Route path="/traces/managers/:managerKey" element={<ManagerDetail />} /></Routes>
      </MemoryRouter>,
    )

    await waitFor(() => expect(screen.getByText(/已全部发布完成。/)).toBeInTheDocument())
    expect(screen.queryByText(/不在当前页的旧父回合/)).toBeNull()
    const rows = Array.from(document.querySelectorAll('article.manager-detail__event'))
    expect(rows).toHaveLength(6)
    expect(rows.map((row) => row.textContent)).toEqual([
      expect.stringContaining('已全部发布完成。'),
      expect.stringContaining('收到执行器结果，正在复核。'),
      expect.stringContaining('继续交给执行器'),
      expect.stringContaining('已收到，开始安排。'),
      expect.stringContaining('派给执行器'),
      expect.stringContaining('开始部署 V6'),
    ])
    expect(screen.getAllByText('来自执行器：部署 V6（已完成）')).toHaveLength(2)
  })

  it('非静默 worker_event（失败、运行中或带动作）绝不折叠并保留自身时间线位置', async () => {
    mocked.listManagerEpisodes = vi.fn().mockResolvedValue({
      items: [
        {
          trace_id: 'ep-worker-failed', manager_key: 'wechat::sess-1', started_at: '2026-08-01T10:12:00.000Z',
          ended_at: '2026-08-01T10:12:30.000Z', status: 'failed',
          trigger: { type: 'worker_event', summary: 'worker failed', source: 'worker:w-1' }, spans: [], spawned_worker_ids: ['w-2'],
          worker_ref: { worker_id: 'w-1', title: '任务 A', state_to: 'failed' },
          outcome: { summary: 'failed', error: '执行器崩溃处理失败' },
          actions: [{ occurred_at: '2026-08-01T10:12:10.000Z', kind: 'spawn_worker', label: '派活：备用任务 B', worker_id: 'w-2' }],
        },
        {
          trace_id: 'ep-worker-running', manager_key: 'wechat::sess-1', started_at: '2026-08-01T10:11:00.000Z',
          status: 'running',
          trigger: { type: 'worker_event', summary: 'worker running', source: 'worker:w-3' }, spans: [], spawned_worker_ids: [],
          worker_ref: { worker_id: 'w-3', title: '检查任务 C', state_to: 'running' },
        },
      ],
      pagination: { page: 1, page_size: 20, total_items: 2, total_pages: 1 },
    })
    render(
      <MemoryRouter initialEntries={[`/traces/managers/${encodeURIComponent('wechat::sess-1')}`]}>
        <Routes><Route path="/traces/managers/:managerKey" element={<ManagerDetail />} /></Routes>
      </MemoryRouter>,
    )

    await waitFor(() => expect(screen.getByText(/失败原因：执行器崩溃处理失败/)).toBeInTheDocument())
    expect(screen.queryByText(/静默后台检查/)).toBeNull()
    expect(screen.queryByRole('button', { name: /显示静默后台唤醒/ })).toBeNull()
    expect(screen.getByText('备用任务 B')).toBeInTheDocument()
    expect(screen.getByText('「检查任务 C」进展：执行中')).toBeInTheDocument()
    expect(screen.getByText('回合未结束')).toBeInTheDocument()
  })

  it('精确「未回复」标记：私聊与 @ 必标，旁观、旧群聊与运行中不标，跨回合 replies[] 消解', async () => {
    mocked.listManagerEpisodes = vi.fn().mockResolvedValue({
      items: [
        {
          trace_id: 'ep-running-msg', manager_key: 'wechat::sess-1', started_at: '2026-08-01T10:20:00.000Z', status: 'running',
          trigger: { type: 'human_message', summary: '人类消息 x1：还在处理中' }, spans: [], spawned_worker_ids: [],
          human_inputs: { coverage: 'complete', items: [{ platform_message_id: 'm-run', platform_timestamp: '2026-08-01T10:20:00.000Z', preview: '还在处理中', sender_display_name: 'Alice', requires_reply: true }] },
        },
        {
          trace_id: 'ep-unreplied-new', manager_key: 'wechat::sess-1', started_at: '2026-08-01T10:15:00.000Z', status: 'completed',
          trigger: { type: 'attention_flush', summary: '群聊消息：@crab 检查下线上' }, spans: [], spawned_worker_ids: [],
          human_inputs: { coverage: 'complete', items: [{ platform_message_id: 'm-mention', platform_timestamp: '2026-08-01T10:15:00.000Z', preview: '@crab 检查下线上', sender_display_name: 'Alice', requires_reply: true }] },
        },
        {
          trace_id: 'ep-worker-late-reply', manager_key: 'wechat::sess-1', started_at: '2026-08-01T10:12:00.000Z', status: 'completed',
          trigger: { type: 'worker_event', summary: 'worker', source: 'worker:w-1' }, spans: [], spawned_worker_ids: [],
          replies: [{ excerpt: '跨回合已回复你', sent_at: '2026-08-01T10:12:05.000Z', tool_name: 'send_message' }],
          latest_reply_excerpt: '跨回合已回复你',
          latest_reply_at: '2026-08-01T10:12:05.000Z',
        },
        {
          trace_id: 'ep-resolved-by-worker', manager_key: 'wechat::sess-1', started_at: '2026-08-01T10:10:00.000Z', status: 'completed',
          trigger: { type: 'human_message', summary: '人类消息 x1：帮我跑一下脚本' }, spans: [], spawned_worker_ids: ['w-1'],
          human_inputs: { coverage: 'complete', items: [{ platform_message_id: 'm-resolved', platform_timestamp: '2026-08-01T10:10:00.000Z', preview: '帮我跑一下脚本', sender_display_name: 'Alice', requires_reply: true }] },
          actions: [{ occurred_at: '2026-08-01T10:10:05.000Z', kind: 'spawn_worker', label: '派活：跑脚本', worker_id: 'w-1' }],
        },
        {
          trace_id: 'ep-bystander-and-legacy', manager_key: 'wechat::sess-1', started_at: '2026-08-01T10:05:00.000Z', status: 'completed',
          trigger: { type: 'attention_flush', summary: '群聊闲聊' }, spans: [], spawned_worker_ids: [],
          human_inputs: {
            coverage: 'complete',
            items: [
              { platform_message_id: 'm-bystander', platform_timestamp: '2026-08-01T10:05:00.000Z', preview: '群友旁观闲聊', sender_display_name: 'Bob', requires_reply: false },
              { platform_message_id: 'm-legacy-flush', platform_timestamp: '2026-08-01T10:04:00.000Z', preview: '旧版本无标记群聊消息', sender_display_name: 'Carol' },
            ],
          },
        },
      ],
      pagination: { page: 1, page_size: 20, total_items: 5, total_pages: 1 },
    })
    render(
      <MemoryRouter initialEntries={[`/traces/managers/${encodeURIComponent('wechat::sess-1')}`]}>
        <Routes><Route path="/traces/managers/:managerKey" element={<ManagerDetail />} /></Routes>
      </MemoryRouter>,
    )

    await waitFor(() => expect(screen.getByText('@crab 检查下线上')).toBeInTheDocument())
    expect(screen.getAllByText('未回复')).toHaveLength(1)
    expect(screen.getByText('@crab 检查下线上').closest('article')).toHaveTextContent('未回复')
    expect(screen.getByText('帮我跑一下脚本').closest('article')).not.toHaveTextContent('未回复')
    expect(screen.getByText('还在处理中').closest('article')).not.toHaveTextContent('未回复')
    expect(screen.getByText('群友旁观闲聊').closest('article')).not.toHaveTextContent('未回复')
    expect(screen.getByText('旧版本无标记群聊消息').closest('article')).not.toHaveTextContent('未回复')
  })

  it('第 2 页顶部无更晚需回复边界时保守不误标「未回复」，较早消息有同页边界时正常标记', async () => {
    mocked.listManagerEpisodes = vi.fn()
      .mockResolvedValueOnce({
        items: [{
          trace_id: 'ep-p1', manager_key: 'wechat::sess-1', started_at: '2026-08-01T12:00:00.000Z', status: 'completed',
          trigger: { type: 'human_message', summary: '人类消息 x1：第一页消息' }, spans: [], spawned_worker_ids: [],
        }],
        pagination: { page: 1, page_size: 20, total_items: 3, total_pages: 2 },
      })
      .mockResolvedValueOnce({
        items: [
          {
            trace_id: 'ep-p2-top', manager_key: 'wechat::sess-1', started_at: '2026-08-01T11:00:00.000Z', status: 'completed',
            trigger: { type: 'human_message', summary: '人类消息 x1：第 2 页顶部消息' }, spans: [], spawned_worker_ids: [],
            human_inputs: { coverage: 'complete', items: [{ platform_message_id: 'pm-p2-top', platform_timestamp: '2026-08-01T11:00:00.000Z', preview: '第 2 页顶部可能已在第 1 页回复', sender_display_name: 'Alice', requires_reply: true }] },
          },
          {
            trace_id: 'ep-p2-old', manager_key: 'wechat::sess-1', started_at: '2026-08-01T10:00:00.000Z', status: 'completed',
            trigger: { type: 'human_message', summary: '人类消息 x1：第 2 页较早未回消息' }, spans: [], spawned_worker_ids: [],
            human_inputs: { coverage: 'complete', items: [{ platform_message_id: 'pm-p2-old', platform_timestamp: '2026-08-01T10:00:00.000Z', preview: '第 2 页较早确认未回复', sender_display_name: 'Alice', requires_reply: true }] },
          },
        ],
        pagination: { page: 2, page_size: 20, total_items: 3, total_pages: 2 },
      })
    render(
      <MemoryRouter initialEntries={[`/traces/managers/${encodeURIComponent('wechat::sess-1')}`]}>
        <Routes><Route path="/traces/managers/:managerKey" element={<ManagerDetail />} /></Routes>
      </MemoryRouter>,
    )

    await waitFor(() => expect(screen.getByText('你：「第一页消息」')).toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: '下一页' }))
    await waitFor(() => expect(screen.getByText('第 2 页顶部可能已在第 1 页回复')).toBeInTheDocument())
    expect(screen.getAllByText('未回复')).toHaveLength(1)
    expect(screen.getByText('第 2 页顶部可能已在第 1 页回复').closest('article')).not.toHaveTextContent('未回复')
    expect(screen.getByText('第 2 页较早确认未回复').closest('article')).toHaveTextContent('未回复')
  })

  it('连续静默后台唤醒默认折叠，支持单组展开与全局开关切换', async () => {
    mocked.listManagerEpisodes = vi.fn().mockResolvedValue({
      items: [
        {
          trace_id: 'ep-silent-3', manager_key: 'wechat::sess-1', started_at: '2026-08-01T10:03:00.000Z', status: 'completed',
          trigger: { type: 'worker_event', summary: 'worker exited', source: 'worker:w-s1' }, spans: [], spawned_worker_ids: [],
          worker_ref: { worker_id: 'w-s1', title: '后台编译', state_to: 'completed' },
        },
        {
          trace_id: 'ep-silent-2', manager_key: 'wechat::sess-1', started_at: '2026-08-01T10:02:00.000Z', status: 'completed',
          trigger: { type: 'schedule', summary: '定时任务:每小时巡检' }, spans: [], spawned_worker_ids: [],
        },
        {
          trace_id: 'ep-silent-1', manager_key: 'wechat::sess-1', started_at: '2026-08-01T10:01:00.000Z', status: 'completed',
          trigger: { type: 'system', summary: '任务板空闲自省' }, spans: [], spawned_worker_ids: [],
        },
        {
          trace_id: 'ep-human-anchor', manager_key: 'wechat::sess-1', started_at: '2026-08-01T10:00:00.000Z', status: 'completed',
          trigger: { type: 'human_message', summary: '人类消息 x1：早上好' }, spans: [], spawned_worker_ids: [],
          human_inputs: { coverage: 'complete', items: [{ platform_message_id: 'pm-am', platform_timestamp: '2026-08-01T10:00:00.000Z', preview: '早上好', sender_display_name: 'Alice', requires_reply: true }] },
          replies: [{ excerpt: '早安！', sent_at: '2026-08-01T10:00:10.000Z', tool_name: 'send_message' }],
          latest_reply_excerpt: '早安！',
          latest_reply_at: '2026-08-01T10:00:10.000Z',
        },
      ],
      pagination: { page: 1, page_size: 20, total_items: 4, total_pages: 1 },
    })
    render(
      <MemoryRouter initialEntries={[`/traces/managers/${encodeURIComponent('wechat::sess-1')}`]}>
        <Routes><Route path="/traces/managers/:managerKey" element={<ManagerDetail />} /></Routes>
      </MemoryRouter>,
    )

    await waitFor(() => expect(screen.getByText(/期间 3 次静默后台检查 · 定时任务×1 · 执行器进展×1 · 系统唤醒×1/)).toBeInTheDocument())
    expect(screen.queryByText('定时任务：每小时巡检')).toBeNull()
    expect(screen.queryByText('任务板空闲自省')).toBeNull()
    const globalToggle = screen.getByRole('button', { name: '显示静默后台唤醒（3）' })
    expect(globalToggle).toHaveAttribute('aria-pressed', 'false')

    fireEvent.click(screen.getByRole('button', { name: '展开 3 条明细' }))
    expect(screen.getByText('定时任务：每小时巡检')).toBeInTheDocument()
    expect(screen.getByText('任务板空闲自省')).toBeInTheDocument()
    expect(screen.getByText('来自执行器：后台编译（已完成）')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '收起明细' }))
    expect(screen.queryByText('定时任务：每小时巡检')).toBeNull()

    fireEvent.click(globalToggle)
    expect(globalToggle).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByText('定时任务：每小时巡检')).toBeInTheDocument()
    expect(screen.getByText('任务板空闲自省')).toBeInTheDocument()

    fireEvent.click(globalToggle)
    expect(globalToggle).toHaveAttribute('aria-pressed', 'false')
    expect(screen.getByText(/期间 3 次静默后台检查/)).toBeInTheDocument()
  })

  it('当前执行者来自独立 running 快照，未结束不冒充正在执行', async () => {
    mocked.listManagers = vi.fn().mockResolvedValue({
      items: [{ manager_key: 'wechat::sess-1', display_name: '微信 · 测试会话', active_worker_count: 11, running_worker_count: 1, queued_worker_count: 0, continuation_candidate_count: 3, worker_attention_count: 7, workboard: { status: 'ready', current_objective_count: 0, current_work_item_count: 0, blocked_work_item_count: 0 } }],
      pagination: { page: 1, page_size: 100, total_items: 1, total_pages: 1 },
    })
    mocked.listWorkers = vi.fn().mockResolvedValue({
      items: [runningWorker('w-running', '继续 r36 门禁')],
      pagination: { page: 1, page_size: 100, total_items: 1, total_pages: 1 },
    })
    mocked.listManagerEpisodes = vi.fn().mockResolvedValue({
      items: [{
        trace_id: 'ep-send', manager_key: 'wechat::sess-1', started_at: '2026-08-01T10:00:00.000Z', status: 'completed',
        trigger: { type: 'human_message', summary: '人类消息 x1：继续' }, spans: [], spawned_worker_ids: [],
        actions: [{ kind: 'send_to_worker', label: '跟进：继续 r36 门禁', worker_id: 'w-running' }],
      }],
      pagination: { page: 1, page_size: 20, total_items: 1, total_pages: 1 },
    })
    render(
      <MemoryRouter initialEntries={[`/traces/managers/${encodeURIComponent('wechat::sess-1')}`]}>
        <Routes><Route path="/traces/managers/:managerKey" element={<ManagerDetail />} /></Routes>
      </MemoryRouter>,
    )
    await waitFor(() => expect(screen.getAllByText('继续 r36 门禁')).toHaveLength(2))
    expect(mocked.listWorkers).toHaveBeenCalledWith({ manager_key: 'wechat::sess-1', status: 'running', page: 1, page_size: 100 })
    expect(screen.getByText('执行中', { selector: 'dt' }).parentElement).toHaveTextContent('1 个')
    expect(screen.getByText('续办候选').parentElement).toHaveTextContent('3 个')
    expect(screen.getByText('待核实').parentElement).toHaveTextContent('7 个')
    expect(screen.queryByText('进行中')).toBeNull()
    expect(screen.getByText('正在执行')).toBeInTheDocument()
    expect(screen.getAllByText('继续 r36 门禁')).toHaveLength(2)
    expect(screen.getByText('继续交给执行器')).toBeInTheDocument()
    expect(screen.getAllByText('w-running')).toHaveLength(2)
    expect(screen.getByRole('link', { name: 'w-running' })).toHaveAttribute('href', '/traces/workers/w-running')
    expect(screen.getByText('当前：执行中')).toBeInTheDocument()
  })

  it('当前执行者读取所有分页结果', async () => {
    mocked.listWorkers = vi.fn()
      .mockResolvedValueOnce({
        items: [runningWorker('w-page-1', '第一页执行器')],
        pagination: { page: 1, page_size: 100, total_items: 2, total_pages: 2 },
      })
      .mockResolvedValueOnce({
        items: [runningWorker('w-page-2', '第二页执行器')],
        pagination: { page: 2, page_size: 100, total_items: 2, total_pages: 2 },
      })
    mocked.listManagerEpisodes = vi.fn().mockResolvedValue({
      items: [{
        trace_id: 'ep-paged', manager_key: 'wechat::sess-1', started_at: '2026-08-01T10:00:00.000Z', status: 'completed',
        trigger: { type: 'human_message', summary: '人类消息 x1：查看状态' }, spans: [], spawned_worker_ids: [],
      }],
      pagination: { page: 1, page_size: 20, total_items: 1, total_pages: 1 },
    })
    render(
      <MemoryRouter initialEntries={[`/traces/managers/${encodeURIComponent('wechat::sess-1')}`]}>
        <Routes><Route path="/traces/managers/:managerKey" element={<ManagerDetail />} /></Routes>
      </MemoryRouter>,
    )
    await waitFor(() => expect(screen.getByText('第二页执行器')).toBeInTheDocument())
    expect(mocked.listWorkers).toHaveBeenNthCalledWith(2, { manager_key: 'wechat::sess-1', status: 'running', page: 2, page_size: 100 })
  })

  it('当前执行者完整读取分页，任一页失败则显示 unknown 而不显示部分结果', async () => {
    mocked.listWorkers = vi.fn()
      .mockResolvedValueOnce({
        items: [runningWorker('w-page-1', '第一页执行器')],
        pagination: { page: 1, page_size: 100, total_items: 2, total_pages: 2 },
      })
      .mockRejectedValueOnce(new Error('next page unavailable'))
    mocked.listManagerEpisodes = vi.fn().mockResolvedValue({
      items: [{
        trace_id: 'ep-empty', manager_key: 'wechat::sess-1', started_at: '2026-08-01T10:00:00.000Z', status: 'completed',
        trigger: { type: 'human_message', summary: '人类消息 x1：查看状态' }, spans: [], spawned_worker_ids: [],
      }],
      pagination: { page: 1, page_size: 20, total_items: 1, total_pages: 1 },
    })
    render(
      <MemoryRouter initialEntries={[`/traces/managers/${encodeURIComponent('wechat::sess-1')}`]}>
        <Routes><Route path="/traces/managers/:managerKey" element={<ManagerDetail />} /></Routes>
      </MemoryRouter>,
    )
    await waitFor(() => expect(screen.getByText('暂不可用（unknown）')).toBeInTheDocument())
    expect(mocked.listWorkers).toHaveBeenCalledTimes(2)
    expect(screen.queryByText('第一页执行器')).toBeNull()
  })

  it('在对话与操作和技术事件之间切换，不暴露内部 key 作为标题', async () => {
    mocked.listManagerEpisodes = vi.fn().mockResolvedValue({
      items: [{
        trace_id: 'ep-technical', manager_key: 'wechat::sess-1', started_at: '2026-08-01T10:00:00.000Z', status: 'completed',
        trigger: { type: 'human_message', summary: '人类消息 x1：查看记录' }, spans: [], spawned_worker_ids: [],
      }],
      pagination: { page: 1, page_size: 20, total_items: 1, total_pages: 1 },
    })
    render(
      <MemoryRouter initialEntries={[`/traces/managers/${encodeURIComponent('wechat::sess-1')}`]}>
        <Routes><Route path="/traces/managers/:managerKey" element={<ManagerDetail />} /></Routes>
      </MemoryRouter>,
    )
    await waitFor(() => expect(screen.getByRole('tab', { name: '对话与操作' })).toHaveAttribute('aria-selected', 'true'))
    expect(screen.queryByRole('heading', { name: 'wechat::sess-1' })).toBeNull()
    fireEvent.click(screen.getByRole('tab', { name: '技术事件' }))
    expect(screen.getByRole('tab', { name: '技术事件' })).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByText('第 1 / 1 页')).toBeInTheDocument()
  })
})
