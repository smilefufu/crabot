/**
 * Master Chat 无占位气泡的追加流 + 「已接收」标记（protocol-admin §3.20.2）。
 *
 * 占位退役后：发送只本地追加用户消息；回复（chat_push / chat_reply 历史兼容）一律作为
 * 独立消息追加；chat_error 走 toast 提示；chat_message_acked 在用户消息上渲染 ✓ 标记。
 */
import React from 'react'
import { MemoryRouter } from 'react-router-dom'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { Chat, chatConnectionLabel } from './index'
import type { ChatMessage, ChatServerMessage, ConnectionStatus } from '../../types/chat'
import { ClientError } from 'crabot-client'
import { setServerScope } from '../../services/server-state'

const loadHistory = vi.fn()
const sendMessage = vi.fn()
const readIntake = vi.fn()
const changeIntake = vi.fn()
const sendMessageWithAttachments = vi.fn()
const clearMessages = vi.fn()
const getTaskSnapshot = vi.fn()
const toastMocks = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), info: vi.fn() }))
let messageHandler: ((m: ChatServerMessage) => void) | null = null
let statusHandler: ((s: ConnectionStatus) => void) | null = null
let persistedMessages: ChatMessage[] = []
let nextRequestId = 'keyboard-request'
vi.mock('crabot-client', async () => ({
  ...await vi.importActual<typeof import('crabot-client')>('crabot-client'),
  createRequestId: () => nextRequestId,
}))

vi.mock('../../components/Layout/MainLayout', () => ({
  MainLayout: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}))

vi.mock('../../contexts/ToastContext', () => ({
  useToast: () => toastMocks,
}))

vi.mock('../../services/chat', () => ({
  chatService: {
    get status() { return 'connected' },
    connect: vi.fn(),
    onStatusChange: (handler: (s: ConnectionStatus) => void) => {
      statusHandler = handler
      return () => { statusHandler = null }
    },
    onMessage: (handler: (m: ChatServerMessage) => void) => {
      messageHandler = handler
      return () => { messageHandler = null }
    },
    loadHistory: (...args: unknown[]) => loadHistory(...args),
    sendMessage: (...args: unknown[]) => sendMessage(...args),
    sendMessageWithAttachments: (...args: unknown[]) => sendMessageWithAttachments(...args),
    getTaskSnapshot: (...args: unknown[]) => getTaskSnapshot(...args),
    readIntake: (...args: unknown[]) => readIntake(...args),
    changeIntake: (...args: unknown[]) => changeIntake(...args),
    deleteMessage: vi.fn(),
    clearMessages: (...args: unknown[]) => clearMessages(...args),
    mediaSrc: (u: string) => u,
  },
}))

beforeAll(() => {
  // jsdom 缺这两个：组件的顶部哨兵 observer 与自动滚底都会用到
  ;(globalThis as unknown as { IntersectionObserver: unknown }).IntersectionObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  Element.prototype.scrollIntoView = vi.fn()
  URL.createObjectURL = vi.fn(() => 'blob:test')
  URL.revokeObjectURL = vi.fn()
})

/** 渲染并发送一条消息，返回它的 request_id */
async function renderAndSend(requestId: string): Promise<void> {
  nextRequestId = requestId
  sendMessage.mockImplementation(async (text: string, id: string) => {
    const message: ChatMessage = { message_id: `srv-user-${id}`, role: 'user', content: { type: 'text', text }, request_id: id, timestamp: new Date().toISOString() }
    persistedMessages.push(message)
    return { request_id: id, message }
  })
  render(
    <MemoryRouter>
      <Chat />
    </MemoryRouter>
  )
  await waitFor(() => expect(loadHistory).toHaveBeenCalled())

  const textarea = screen.getByPlaceholderText('输入消息，可粘贴或拖拽附件...')
  fireEvent.change(textarea, { target: { value: '帮我看下这个' } })
  await act(async () => {
    fireEvent.click(screen.getByText('发送'))
  })
}

/** 把一条服务端推送喂给组件已注册的 handler */
async function push(message: ChatServerMessage): Promise<void> {
  if (message.type === 'chat_push') persistedMessages.push(message.message)
  if (message.type === 'chat_message_acked') persistedMessages = persistedMessages.map(item => message.request_ids.includes(item.request_id ?? '') ? { ...item, acknowledged_at: new Date().toISOString() } : item)
  await act(async () => {
    await messageHandler!(message)
  })
}

function intakeMessage(id: string, state: import('crabot-client').ChatIntakeState): ChatMessage {
  return { message_id: 'srv-' + id, role: 'user', content: { type: 'text', text: id }, request_id: id,
    intake: { request_id: id, state }, timestamp: '2026-12-16T00:00:00.000Z' }
}

function assistantPush(text: string, requestId?: string): ChatServerMessage {
  const message: ChatMessage = {
    message_id: `srv_${text}`,
    role: 'assistant',
    content: { type: 'text', text },
    ...(requestId !== undefined ? { request_id: requestId } : {}),
    timestamp: new Date().toISOString(),
  }
  return { type: 'chat_push', message }
}

describe('Master Chat 无占位追加流与已接收标记', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    messageHandler = null
    statusHandler = null
    persistedMessages = []
    loadHistory.mockImplementation(async (limit = 30, before?: string) => [...persistedMessages].filter(message => !before || message.timestamp < before).sort((a, b) => b.timestamp.localeCompare(a.timestamp)).slice(0, limit))
    getTaskSnapshot.mockResolvedValue(null)
    clearMessages.mockResolvedValue(undefined)
  })

  it('发送后显示临时思考提示，不添加 assistant 占位消息', async () => {
    await renderAndSend('req-1')

    expect(screen.getByText('帮我看下这个')).toBeInTheDocument()
    expect(screen.getByRole('status')).toHaveTextContent('Crabot 思考中…')
    expect(document.querySelector('[data-msg-role="assistant"]')).toBeNull()
  })

  it('HTTP 发送结果未知时保留草稿，原样重试复用 request_id 且只显示一个服务端 UUID', async () => {
    sendMessage.mockRejectedValueOnce(new ClientError('unreachable', 'response lost'))
    await renderAndSend('req-retry')
    expect(screen.getByRole('textbox')).toHaveValue('帮我看下这个')
    expect(toastMocks.error).toHaveBeenCalledWith(expect.stringContaining('发送结果尚未确认'))
    await act(async () => { fireEvent.click(screen.getByText('发送')) })
    expect(sendMessage.mock.calls.map(call => call[1])).toEqual(['req-retry', 'req-retry'])
    expect(persistedMessages).toHaveLength(1)
    expect(screen.getAllByText('帮我看下这个')).toHaveLength(1)
  })

  it('提交期间继续编辑的新草稿不会被较早的 HTTP 成功响应清空', async () => {
    let resolve!: (value: unknown) => void
    sendMessage.mockImplementation(() => new Promise(done => { resolve = done }))
    render(<MemoryRouter><Chat /></MemoryRouter>)
    await waitFor(() => expect(loadHistory).toHaveBeenCalled())
    const input = screen.getByRole('textbox')
    fireEvent.change(input, { target: { value: 'first' } })
    fireEvent.click(screen.getByText('发送'))
    fireEvent.change(input, { target: { value: 'new draft' } })
    const message: ChatMessage = { message_id: 'first-http', role: 'user', content: { type: 'text', text: 'first' }, timestamp: new Date().toISOString() }
    persistedMessages.push(message)
    await act(async () => { resolve({ message, request_id: 'first' }) })
    expect(input).toHaveValue('new draft')
    expect(screen.getByText('first')).toBeInTheDocument()
  })

  it('实例切换后忽略旧实例的迟到发送结果并保留草稿', async () => {
    let resolve!: (value: unknown) => void
    sendMessage.mockImplementation(() => new Promise(done => { resolve = done }))
    render(<MemoryRouter><Chat /></MemoryRouter>)
    await waitFor(() => expect(loadHistory).toHaveBeenCalled())
    const input = screen.getByRole('textbox')
    fireEvent.change(input, { target: { value: 'old instance draft' } })
    fireEvent.click(screen.getByText('发送'))
    await act(async () => { setServerScope('replacement-instance') })
    await act(async () => { resolve({ message: {
      message_id: 'late-old-instance', role: 'user', content: { type: 'text', text: 'old instance result' }, timestamp: new Date().toISOString(),
    } }) })
    expect(input).toHaveValue('old instance draft')
    expect(screen.queryByText('old instance result')).not.toBeInTheDocument()
    await act(async () => { setServerScope('browser') })
  })

  it('chat_push 回复直接追加为独立消息', async () => {
    await renderAndSend('req-2')
    await push(assistantPush('看完了，结论是这样', 'req-2'))

    expect(screen.getByText('帮我看下这个')).toBeInTheDocument()
    expect(screen.getByText('看完了，结论是这样')).toBeInTheDocument()
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
  })

  it('一轮多条回复：全部追加，互不覆盖', async () => {
    await renderAndSend('req-3')
    await push(assistantPush('收到，我去办', 'req-3'))
    await push(assistantPush('办好了，结果如下'))

    expect(screen.getByText('收到，我去办')).toBeInTheDocument()
    expect(screen.getByText('办好了，结果如下')).toBeInTheDocument()
  })

  it('chat_reply（历史兼容路径）同样追加为独立消息', async () => {
    await renderAndSend('req-4')
    await push({
      type: 'chat_reply',
      request_id: 'req-4',
      content: '我这条消息没处理完，暂时回不了你。',
      reply_type: 'direct_reply',
      status: 'completed',
    })

    expect(screen.getByText('我这条消息没处理完，暂时回不了你。')).toBeInTheDocument()
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
  })

  it('chat_error 以 toast 提示，不改写消息流', async () => {
    await renderAndSend('req-5')
    await push({ type: 'chat_error', request_id: 'req-5', error: '系统暂时不可用，请稍后重试' })

    expect(toastMocks.error).toHaveBeenCalledWith('系统暂时不可用，请稍后重试')
    expect(screen.getByText('帮我看下这个')).toBeInTheDocument()
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
  })

  it('chat_message_acked 后用户消息出现已接收标记；发送后先无标记', async () => {
    await renderAndSend('req-6')

    // 未打标：无 ✓ 标记
    expect(screen.queryByTitle(/已接收/)).not.toBeInTheDocument()

    await push({ type: 'chat_message_acked', request_ids: ['req-6'] })

    expect(screen.getByTitle(/已接收/)).toBeInTheDocument()
    expect(screen.getByRole('status')).toHaveTextContent('Crabot 思考中…')
  })

  it('chat_message_acked 对不上的 request_id：不误标别人的消息', async () => {
    await renderAndSend('req-7')
    await push({ type: 'chat_message_acked', request_ids: ['req-other'] })

    expect(screen.queryByTitle(/已接收/)).not.toBeInTheDocument()
  })

  it('重连后补齐断连期间的服务端消息：回复追加、✓ 标记经 acknowledged_at 恢复', async () => {
    await renderAndSend('req-8')
    // 断连期间服务端落库（loadHistory 倒序：最新在前）
    loadHistory.mockResolvedValue([
      { message_id: 'srv_reply', role: 'assistant', content: { type: 'text', text: '断连前的回复' }, request_id: 'req-8', timestamp: new Date().toISOString() },
      { ...persistedMessages.find(message => message.request_id === 'req-8')!, acknowledged_at: new Date().toISOString() },
    ])
    await act(async () => { statusHandler!('connected') })

    expect(screen.getByText('断连前的回复')).toBeInTheDocument()
    expect(screen.getByTitle(/已接收/)).toBeInTheDocument()
    // 已知 UUID 被快照更新标记，不重复显示。
    expect(screen.getAllByText('帮我看下这个')).toHaveLength(1)
  })

  it('重连补齐幂等：重复合并已知的消息不重复追加', async () => {
    await renderAndSend('req-9')
    loadHistory.mockResolvedValue([
      { message_id: 'srv_reply9', role: 'assistant', content: { type: 'text', text: '只此一条' }, request_id: 'req-9', timestamp: new Date().toISOString() },
    ])
    await act(async () => { statusHandler!('connected') })
    await act(async () => { statusHandler!('connected') })

    expect(screen.getAllByText('只此一条')).toHaveLength(1)
  })

  it('回复先到、重连补 user 消息：按时间戳归位，提问不沉到回复后面', async () => {
    await renderAndSend('req-10')
    // 回复经 chat_push 先到（服务端 UUID 进入已知集合）
    await push(assistantPush('回复先到了', 'req-10'))
    // 重连拉历史：回复已 known 被去重跳过，只剩 user 消息进 fresh——
    // 若 concat 队尾，提问会渲染到回复后面（review 指出的必现顺序错乱）
    loadHistory.mockResolvedValue([
      { message_id: 'srv_回复先到了', role: 'assistant', content: { type: 'text', text: '回复先到了' }, request_id: 'req-10', timestamp: new Date().toISOString() },
      { ...persistedMessages.find(message => message.request_id === 'req-10')!, acknowledged_at: new Date().toISOString() },
    ])
    await act(async () => { statusHandler!('connected') })

    expect(screen.getAllByText('帮我看下这个')).toHaveLength(1)
    expect(screen.getAllByText('回复先到了')).toHaveLength(1)
    // user 消息必须出现在回复之前（DOM 顺序）
    const user = screen.getByText('帮我看下这个')
    const reply = screen.getByText('回复先到了')
    expect(user.compareDocumentPosition(reply) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('主动推送不收起等待，多请求乱序回复只收起显式关联的请求', async () => {
    await renderAndSend('req-first')
    nextRequestId = 'req-second'
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '还有另一件事' } })
    await act(async () => { fireEvent.click(screen.getByText('发送')) })
    await push(assistantPush('主动提醒'))
    await push(assistantPush('第二件事办好了', 'req-second'))
    expect(screen.getByRole('status')).toHaveTextContent('Crabot 思考中…')
    await push(assistantPush('第一件事办好了', 'req-first'))
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
  })

  it('一次回复关联多个 request_ids 时全部收起，数组优先于历史单 ID', async () => {
    await renderAndSend('req-batch-1')
    nextRequestId = 'req-batch-2'
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '第二条' } })
    await act(async () => { fireEvent.click(screen.getByText('发送')) })
    const reply = assistantPush('统一答复', 'req-unrelated')
    if (reply.type !== 'chat_push') throw new Error('Expected chat_push')
    reply.message.request_ids = ['req-batch-1', 'req-batch-2']
    await push(reply)
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
  })

  it('断连切换为静态提示，重连通过历史显式关联收起等待', async () => {
    await renderAndSend('req-disconnect')
    await act(async () => { statusHandler!('disconnected') })
    expect(screen.getByRole('status')).toHaveTextContent('连接中断，回复状态暂无法确认')
    expect(document.querySelector('[data-thinking="true"]')).toBeNull()
    const reply = assistantPush('断连期间的答复', 'req-disconnect')
    if (reply.type !== 'chat_push') throw new Error('Expected chat_push')
    persistedMessages.push(reply.message)
    await act(async () => { statusHandler!('connected') })
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
  })

  it('无归属错误改为静态未知状态，不猜测结算；对应回复仍可收起', async () => {
    await renderAndSend('req-unknown')
    await push({ type: 'chat_error', error: '连接异常' })
    expect(screen.getByRole('status')).toHaveTextContent('回复状态暂无法确认')
    expect(document.querySelector('[data-thinking="true"]')).toBeNull()
    await push(assistantPush('迟到答复', 'req-unknown'))
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
  })

  it('附件上传期间立即反馈，回复先于 HTTP 返回时不重新显示思考提示', async () => {
    let resolve!: (value: unknown) => void
    sendMessageWithAttachments.mockImplementation(() => new Promise(done => { resolve = done }))
    nextRequestId = 'req-upload'
    render(<MemoryRouter><Chat /></MemoryRouter>)
    await waitFor(() => expect(loadHistory).toHaveBeenCalled())
    fireEvent.change(document.querySelector('input[type="file"]')!, {
      target: { files: [new File(['hello'], 'test.txt', { type: 'text/plain' })] },
    })
    fireEvent.click(screen.getByText('发送'))
    expect(screen.getByRole('status')).toHaveTextContent('正在发送…')
    expect(screen.queryByText('Crabot 思考中…')).not.toBeInTheDocument()
    await push(assistantPush('文件收到了', 'req-upload'))
    await act(async () => { resolve({ message: {
      message_id: 'upload-user', role: 'user', content: { type: 'file', text: '' }, request_id: 'req-upload', timestamp: new Date().toISOString(),
    } }) })
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
  })

  it('发送失败不留下动态提示并保留草稿', async () => {
    sendMessage.mockRejectedValueOnce(new Error('rejected'))
    await renderAndSend('req-rejected')
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
    expect(screen.getByRole('textbox')).toHaveValue('帮我看下这个')
    expect(toastMocks.error).toHaveBeenCalledWith(expect.stringContaining('发送失败'))
  })

  it('首次加载历史中的未回复消息不恢复思考提示', async () => {
    persistedMessages.push({ message_id: 'old-user', role: 'user', content: { type: 'text', text: '旧消息' }, request_id: 'old-request', timestamp: new Date().toISOString() })
    render(<MemoryRouter><Chat /></MemoryRouter>)
    await screen.findByText('旧消息')
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
  })

  it('其他请求的错误不误收起等待，删除当前用户消息后收起', async () => {
    await renderAndSend('req-delete')
    await push({ type: 'chat_error', request_id: 'req-other', error: '别的请求失败' })
    expect(screen.getByRole('status')).toHaveTextContent('Crabot 思考中…')
    persistedMessages = []
    await push({ type: 'chat_message_deleted', message_id: 'srv-user-req-delete' })
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
  })

  it('在原文字旁显示已核实的等待，刷新仅恢复该条状态', async () => {
    const id = 'req-intake', message = intakeMessage(id, 'waiting')
    sendMessage.mockImplementationOnce(async () => { persistedMessages.push(message); return { request_id: id, message } })
    await renderAndSend(id)
    expect(await screen.findByText(/已排队，等待执行名额/)).toBeVisible()
    expect(screen.queryByText('Crabot 思考中…')).toBeNull()
    expect(screen.queryByTitle(/^已接收 /)).toBeNull()
    expect(screen.getByRole('button', { name: '取消等待' })).toBeEnabled()
    expect(readIntake).not.toHaveBeenCalled()
    expect(changeIntake).not.toHaveBeenCalled()
  })

  it.each(['cancelled', 'received', 'needs_review'] as const)('取消在交接期间发生时只显示已核实的 %s', async state => {
    const original = intakeMessage('req-cancel', 'waiting')
    persistedMessages.push(original)
    const { unmount } = render(<MemoryRouter><Chat /></MemoryRouter>)
    const cancel = await screen.findByRole('button', { name: '取消等待' })
    let resolve!: () => void
    changeIntake.mockImplementationOnce(() => new Promise(done => { resolve = () => {
      const current = intakeMessage('req-cancel', state)
      persistedMessages = [current]; done(current.intake)
    } }))
    fireEvent.click(cancel); fireEvent.click(cancel)
    expect(changeIntake).toHaveBeenCalledTimes(1)
    expect(changeIntake.mock.calls[0].slice(0, 2)).toEqual(['req-cancel', 'cancel_wait'])
    await act(async () => resolve())
    const expected = { cancelled: '已取消等待', received: 'Agent 已收到这条消息', needs_review: '发送结果待核实' }[state]
    expect(await screen.findByText(expected, { exact: false })).toBeVisible()
    expect(screen.queryByRole('button', { name: '取消等待' })).toBeNull()
    unmount()
    render(<MemoryRouter><Chat /></MemoryRouter>)
    expect(await screen.findByText(expected, { exact: false })).toBeVisible()
    expect(sendMessage).not.toHaveBeenCalled()
    expect(changeIntake).toHaveBeenCalledTimes(1)
  })

  it('重开待确认的文字时保留原授权边界，本人可明确确认继续等待', async () => {
    const id = 'req-confirm', original = intakeMessage(id, 'authorization_required')
    persistedMessages.push(original)
    render(<MemoryRouter><Chat /></MemoryRouter>)
    const confirm = await screen.findByRole('button', { name: '重新确认发送' })
    expect(screen.getByRole('button', { name: '取消等待' })).toBeVisible()
    expect(changeIntake).not.toHaveBeenCalled()
    const waiting = intakeMessage(id, 'waiting')
    changeIntake.mockImplementationOnce(async () => { persistedMessages = [waiting]; return waiting.intake })
    fireEvent.click(confirm)
    expect(await screen.findByText(/已排队，等待执行名额/)).toBeVisible()
    expect(changeIntake.mock.calls[0].slice(0, 2)).toEqual([id, 'reauthorize'])
    expect(sendMessage).not.toHaveBeenCalled()
  })

  it('无正文失效通知仅读取可见本人原文字，已删、普通和附件都不查询', async () => {
    const id = 'req-visible'
    persistedMessages = [intakeMessage(id, 'waiting'),
      { ...intakeMessage('req-old', 'waiting'), intake: undefined },
      { ...intakeMessage('req-file', 'waiting'), content: { type: 'file' }, intake: undefined }]
    render(<MemoryRouter><Chat /></MemoryRouter>)
    await screen.findByText(/已排队，等待执行名额/)
    const historyReads = loadHistory.mock.calls.length
    for (const request_id of ['req-invisible', 'req-old', 'req-file']) {
      await push({ type: 'chat_intake_changed', request_id })
    }
    expect(readIntake).not.toHaveBeenCalled()
    readIntake.mockResolvedValueOnce({ request_id: id, state: 'execution_protection_blocked' })
    await push({ type: 'chat_intake_changed', request_id: id })
    expect(await screen.findByText(/执行保护阻止了这条请求/)).toBeVisible()
    expect(readIntake).toHaveBeenCalledTimes(1)
    expect(loadHistory).toHaveBeenCalledTimes(historyReads)
    persistedMessages = []
    await push({ type: 'chat_message_deleted', message_id: 'srv-' + id })
    await push({ type: 'chat_intake_changed', request_id: id })
    expect(readIntake).toHaveBeenCalledTimes(1)
    expect(changeIntake).not.toHaveBeenCalled()
  })

  it('操作结果未知后只读核原件，并显示已核实的过期状态', async () => {
    const id = 'req-lost'
    persistedMessages.push(intakeMessage(id, 'waiting'))
    changeIntake.mockRejectedValueOnce(new ClientError('timeout', 'private response'))
    render(<MemoryRouter><Chat /></MemoryRouter>)
    fireEvent.click(await screen.findByRole('button', { name: '取消等待' }))
    expect(await screen.findByText(/未能核实这条消息的最新状态/)).toBeVisible()
    expect(screen.queryByRole('button', { name: '取消等待' })).toBeNull()
    readIntake.mockResolvedValueOnce({ request_id: id, state: 'expired' })
    fireEvent.click(screen.getByRole('button', { name: '查看最新状态' }))
    expect(await screen.findByText('等待已过期', { exact: false })).toBeVisible()
    expect(screen.queryByText(/private response/)).toBeNull()
    expect(changeIntake).toHaveBeenCalledTimes(1)
    expect(sendMessage).not.toHaveBeenCalled()
  })

  it.each([
    [413, 'ADMIN_CHAT_INTAKE_TOO_LARGE', '这条文字过长'],
    [429, 'ADMIN_CHAT_INTAKE_FULL', '本人的等待队列已满'],
    [503, 'EXECUTION_PROTECTION_UNAVAILABLE', '到「设置 → 执行保护」查看原因，修复后再发送'],
    [503, 'ADMIN_CHAT_INTAKE_UNAVAILABLE', '后台暂时无法核实这条消息是否已保存。请保持本页打开，稍后原样点「发送」，系统会核对同一条消息。'],
  ] as const)('遇到 %i 保留草稿并说明这一次没有排队回执', async (status, code, hint) => {
    sendMessage.mockRejectedValueOnce(new ClientError('http', 'private error', status, { code, error: 'private backend' }))
    await renderAndSend('req-at-limit')
    expect(toastMocks.error).toHaveBeenCalledWith(expect.stringContaining(hint))
    expect(screen.getByRole('textbox')).toHaveValue('帮我看下这个')
    expect(screen.queryByText(/已排队/)).toBeNull()
    expect(changeIntake).not.toHaveBeenCalled()
  })

  it('浏览器从历史缓存返回时仅读取本人的投影，核实前隐藏旧的操作', async () => {
    const id = 'cached', original = intakeMessage(id, 'waiting')
    persistedMessages = [original]
    render(<MemoryRouter><Chat /></MemoryRouter>)
    await screen.findByRole('button', { name: '取消等待' })
    const previousReads = loadHistory.mock.calls.length
    await act(async () => { window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true })) })
    expect(screen.queryByRole('button', { name: '取消等待' })).toBeNull()
    let finish!: (rows: ChatMessage[]) => void
    loadHistory.mockImplementationOnce(() => new Promise(done => { finish = done }))
    await act(async () => { window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })) })
    expect(loadHistory).toHaveBeenCalledTimes(previousReads + 1)
    expect(screen.queryByRole('button', { name: '取消等待' })).toBeNull()
    const delivered = intakeMessage(id, 'delivered')
    await act(async () => finish([delivered]))
    expect(await screen.findByText('回复已送达。')).toBeVisible()
    expect(readIntake).not.toHaveBeenCalled()
    expect(changeIntake).not.toHaveBeenCalled()
    expect(sendMessage).not.toHaveBeenCalled()
  })

  it('旧页面尚在等待的发送回执不能在缓存恢复后改写草稿或重建已清队列', async () => {
    const id = 'old-page-send'
    nextRequestId = id
    let finish!: (value: unknown) => void
    sendMessage.mockImplementationOnce(() => new Promise(done => { finish = done }))
    render(<MemoryRouter><Chat /></MemoryRouter>)
    await waitFor(() => expect(loadHistory).toHaveBeenCalled())
    const input = screen.getByRole('textbox')
    fireEvent.change(input, { target: { value: '保留这份草稿' } })
    fireEvent.click(screen.getByText('发送'))
    await act(async () => { window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true })) })
    await act(async () => { window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })) })
    await act(async () => finish({ message: intakeMessage(id, 'waiting'), request_id: id }))
    expect(input).toHaveValue('保留这份草稿')
    expect(screen.queryByRole('button', { name: '取消等待' })).toBeNull()
    expect(sendMessage).toHaveBeenCalledTimes(1)
  })

  it('换实例后，已在途的原取消回执不能改写同编号的新消息', async () => {
    const id = 'two-owners'
    persistedMessages = [intakeMessage(id, 'waiting')]
    let finish!: (value: unknown) => void
    changeIntake.mockImplementationOnce(() => new Promise(done => { finish = done }))
    render(<MemoryRouter><Chat /></MemoryRouter>)
    fireEvent.click(await screen.findByRole('button', { name: '取消等待' }))
    const signal = changeIntake.mock.calls[0][2] as AbortSignal
    try {
      persistedMessages = [intakeMessage(id, 'authorization_required')]
      await act(async () => { setServerScope('another-intake-owner') })
      expect(signal.aborted).toBe(true)
      expect(await screen.findByRole('button', { name: '重新确认发送' })).toBeVisible()
      await act(async () => finish({ request_id: id, state: 'cancelled' }))
      expect(screen.getByRole('button', { name: '重新确认发送' })).toBeEnabled()
      expect(screen.queryByText('已取消等待。')).toBeNull()
      expect(changeIntake).toHaveBeenCalledTimes(1)
    } finally { await act(async () => { setServerScope('browser') }) }
  })

  it('清空历史明确说明如何另行取消，清空后只按现存历史展示', async () => {
    const id = 'clear-queued'
    persistedMessages = [intakeMessage(id, 'waiting')]
    clearMessages.mockImplementationOnce(async () => { persistedMessages = [] })
    render(<MemoryRouter><Chat /></MemoryRouter>)
    await screen.findByRole('button', { name: '取消等待' })
    fireEvent.click(screen.getByTitle('清空聊天记录'))
    expect(within(screen.getByRole('dialog')).getByText(/如需撤回.*取消等待/)).toBeVisible()
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '清空' }))
    await waitFor(() => expect(screen.queryByRole('button', { name: '取消等待' })).toBeNull())
    await push({ type: 'chat_intake_changed', request_id: id })
    expect(readIntake).not.toHaveBeenCalled()
    expect(changeIntake).not.toHaveBeenCalled()
  })

  it('清空失败保留等待提示，清空成功才收起', async () => {
    await renderAndSend('req-clear')
    clearMessages.mockRejectedValueOnce(new Error('clear failed'))
    fireEvent.click(screen.getByTitle('清空聊天记录'))
    await act(async () => { fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '清空' })) })
    expect(screen.getByRole('status')).toHaveTextContent('Crabot 思考中…')
    await act(async () => { fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '清空' })) })
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
  })
})

describe('聊天发送快捷键', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    localStorage.clear()
    loadHistory.mockResolvedValue([])
    getTaskSnapshot.mockResolvedValue(null)
    sendMessage.mockImplementation(async (text: string) => ({ request_id: 'keyboard-request', message: {
      message_id: 'keyboard-message', role: 'user', content: { type: 'text', text }, request_id: 'keyboard-request', timestamp: new Date().toISOString(),
    } }))
  })

  async function composer(platform = 'Win32', modified = false) {
    vi.spyOn(window.navigator, 'platform', 'get').mockReturnValue(platform)
    render(<MemoryRouter><Chat /></MemoryRouter>)
    await waitFor(() => expect(loadHistory).toHaveBeenCalled())
    if (modified) fireEvent.click(screen.getByText('Enter 发送 ⇄'))
    const input = screen.getByRole('textbox')
    fireEvent.change(input, { target: { value: 'hello' } })
    return input
  }

  it.each([
    ['Win32', { altKey: true }, 'Alt'],
    ['MacIntel', { metaKey: true }, 'Cmd'],
  ])('%s 的组合发送键与提示一致', async (platform, modifiers, label) => {
    const input = await composer(platform, true)
    expect(screen.getByText(`${label}+Enter 发送 ⇄`)).toBeInTheDocument()
    fireEvent.keyDown(input, { key: 'Enter' })
    fireEvent.keyDown(input, { key: 'Enter', ctrlKey: true })
    expect(sendMessage).not.toHaveBeenCalled()
    fireEvent.keyDown(input, { key: 'Enter', ...modifiers })
    expect(sendMessage).toHaveBeenCalledOnce()
    expect(localStorage.getItem('chat_send_mode')).toBe('mod-enter')
  })

  it('Enter 模式允许 Shift+Enter 换行，普通 Enter 发送', async () => {
    const input = await composer()
    expect(fireEvent.keyDown(input, { key: 'Enter', shiftKey: true })).toBe(true)
    expect(sendMessage).not.toHaveBeenCalled()
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(sendMessage).toHaveBeenCalledOnce()
  })

  it.each([false, true])('组合输入中不能发送（组合发送模式=%s）', async (modified) => {
    const input = await composer('MacIntel', modified)
    fireEvent.compositionStart(input)
    fireEvent.keyDown(input, { key: 'Enter', metaKey: modified })
    expect(sendMessage).not.toHaveBeenCalled()
    fireEvent.compositionEnd(input)
    // Safari 上屏 Enter 可能已结束 composition，但仍带 keyCode 229。
    fireEvent.keyDown(input, { key: 'Enter', keyCode: 229, metaKey: modified })
    expect(sendMessage).not.toHaveBeenCalled()
    fireEvent.keyDown(input, { key: 'Enter', isComposing: true, metaKey: modified })
    expect(sendMessage).not.toHaveBeenCalled()
    fireEvent.keyDown(input, { key: 'Enter', metaKey: modified })
    expect(sendMessage).toHaveBeenCalledOnce()
  })
})

describe('桌面启动连接提示', () => {
  it('首次连接失败且在宽限期内显示服务启动中，不显示红色错误', () => {
    expect(chatConnectionLabel('error', 'syncing', true, false, false)).toEqual({ color: '#f59e0b', text: '服务启动中…' })
  })

  it('宽限期结束、已连接过或非桌面模式恢复真实错误', () => {
    expect(chatConnectionLabel('error', 'syncing', true, false, true).text).toBe('连接错误')
    expect(chatConnectionLabel('error', 'syncing', true, true, false).text).toBe('连接错误')
    expect(chatConnectionLabel('error', 'syncing', false, false, false).text).toBe('连接错误')
  })
})
