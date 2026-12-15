import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { NewChannelOnboarding } from './NewChannelOnboarding'
import { channelService } from '../../services/channel'

const toast = vi.hoisted(() => ({ error: vi.fn(), success: vi.fn() }))
vi.mock('../../components/Layout/MainLayout', () => ({ MainLayout: ({ children }: any) => <div>{children}</div> }))
vi.mock('../../contexts/ToastContext', () => ({ useToast: () => toast }))
vi.mock('../../services/channel', () => ({ channelService: {
  getImplementation: vi.fn(),
  onboardBegin: vi.fn(),
  onboardPoll: vi.fn(),
  onboardFinish: vi.fn(),
  onboardCancel: vi.fn(),
  updateMasterDisplayName: vi.fn(),
} }))
beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(channelService.getImplementation).mockResolvedValue({ implementation: {
    id: 'channel-feishu', name: 'Feishu', onboarding_methods: [{ id: 'scan', name: '扫码授权', type: 'device_code' }],
  } } as any)
  vi.mocked(channelService.onboardBegin).mockResolvedValue({ session_id: 'session', ui_mode: 'pending' } as any)
  vi.mocked(channelService.onboardPoll).mockReturnValue({ close: vi.fn() })
  vi.mocked(channelService.onboardFinish).mockResolvedValue({ instance: { id: 'AI客服bot' } } as any)
  vi.mocked(channelService.onboardCancel).mockResolvedValue({} as any)
  vi.mocked(channelService.updateMasterDisplayName).mockResolvedValue({} as any)
})
function view(route = '/channels/new/channel-feishu/scan') {
  render(<MemoryRouter initialEntries={[route]}><Routes>
    <Route path="/channels/new/:implId/:methodId" element={<NewChannelOnboarding />} />
    <Route path="/channels/config" element={<div>协作入口配置</div>} />
  </Routes></MemoryRouter>)
}
describe('扫码实例名称校验', () => {
  it('允许 AI客服bot，授权完成后原样提交名称', async () => {
    view()
    fireEvent.change(await screen.findByRole('textbox'), { target: { value: 'AI客服bot' } })
    fireEvent.click(screen.getByRole('button', { name: '开始 扫码' }))
    await waitFor(() => expect(channelService.onboardPoll).toHaveBeenCalledTimes(1))
    expect(toast.error).not.toHaveBeenCalled()
    expect(channelService.onboardBegin).toHaveBeenCalledWith('channel-feishu', 'scan', {})
    const onEvent = vi.mocked(channelService.onboardPoll).mock.calls[0][3]
    await act(async () => onEvent({ type: 'success' } as any))
    await screen.findByText('协作入口配置')
    expect(channelService.onboardFinish).toHaveBeenCalledWith('channel-feishu', 'scan', 'session', 'AI客服bot')
  })

  it('仍在开始授权前拒绝非法字符', async () => {
    view()
    fireEvent.change(await screen.findByRole('textbox'), { target: { value: 'AI 客服bot' } })
    fireEvent.click(screen.getByRole('button', { name: '开始 扫码' }))
    expect(toast.error).toHaveBeenCalled()
    expect(channelService.onboardBegin).not.toHaveBeenCalled()
  })
})

describe('协议通用 params_schema 参数表单与通用引导', () => {
  it('Matrix params_schema：预填 default，可选空白字符串省略 key；填写后原样提交', async () => {
    vi.mocked(channelService.getImplementation).mockResolvedValue({
      implementation: {
        id: 'channel-matrix',
        name: 'Matrix',
        platform: 'matrix',
        onboarding_methods: [{
          id: 'sso_oauth',
          name: '一键企业登录授权',
          type: 'redirect',
          handler: 'dist/onboard.js',
          params_schema: {
            type: 'object',
            properties: {
              homeserver_url: { type: 'string', title: '企业 Matrix 地址' },
              display_name: { type: 'string', title: 'Bot 显示昵称', default: 'Crabot' },
            },
          },
        }],
      },
    } as any)

    view('/channels/new/channel-matrix/sso_oauth')
    const instanceInput = await screen.findByLabelText('实例名称')
    const urlInput = screen.getByLabelText('企业 Matrix 地址') as HTMLInputElement
    const nickInput = screen.getByLabelText('Bot 显示昵称') as HTMLInputElement
    expect(nickInput.value).toBe('Crabot')
    expect(urlInput.value).toBe('')

    fireEvent.change(instanceInput, { target: { value: 'matrix-bot-1' } })
    fireEvent.click(screen.getByRole('button', { name: '开始 授权' }))
    await waitFor(() => expect(channelService.onboardBegin).toHaveBeenCalledWith(
      'channel-matrix',
      'sso_oauth',
      { display_name: 'Crabot' },
    ))

    // 重置回表单并填写可选 URL 与自定义昵称
    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    fireEvent.change(screen.getByLabelText('企业 Matrix 地址'), { target: { value: 'https://im.vongcloud.com' } })
    fireEvent.change(screen.getByLabelText('Bot 显示昵称'), { target: { value: '企业助手' } })
    fireEvent.click(screen.getByRole('button', { name: '开始 授权' }))
    await waitFor(() => expect(channelService.onboardBegin).toHaveBeenLastCalledWith(
      'channel-matrix',
      'sso_oauth',
      { homeserver_url: 'https://im.vongcloud.com', display_name: '企业助手' },
    ))
  })

  it('Feishu enum + enum_titles + default：默认选中 feishu，切换后提交 lark', async () => {
    vi.mocked(channelService.getImplementation).mockResolvedValue({
      implementation: {
        id: 'channel-feishu',
        name: 'Feishu (飞书 / Lark)',
        platform: 'feishu',
        onboarding_methods: [{
          id: 'device_code_oauth',
          name: '扫码授权',
          type: 'device_code',
          handler: 'dist/onboard.js',
          params_schema: {
            type: 'object',
            properties: {
              domain: {
                type: 'string',
                title: '接入域',
                enum: ['feishu', 'lark'],
                enum_titles: ['国内（飞书 open.feishu.cn）', '国际版（Lark open.larksuite.com）'],
                default: 'feishu',
              },
            },
          },
        }],
      },
    } as any)

    view('/channels/new/channel-feishu/device_code_oauth')
    fireEvent.change(await screen.findByLabelText('实例名称'), { target: { value: 'feishu-bot-1' } })
    const select = screen.getByLabelText('接入域') as HTMLSelectElement
    expect(select.value).toBe('feishu')
    fireEvent.change(select, { target: { value: 'lark' } })
    fireEvent.click(screen.getByRole('button', { name: '开始 扫码' }))
    await waitFor(() => expect(channelService.onboardBegin).toHaveBeenCalledWith(
      'channel-feishu',
      'device_code_oauth',
      { domain: 'lark' },
    ))
  })

  it('校验 required 与 integer 合法性并按类型（boolean/number/integer + x-ui-hidden 默认值）提交', async () => {
    vi.mocked(channelService.getImplementation).mockResolvedValue({
      implementation: {
        id: 'channel-custom',
        name: 'Custom IM',
        platform: 'custom',
        onboarding_methods: [{
          id: 'custom_auth',
          name: '向导接入',
          type: 'redirect',
          handler: 'dist/onboard.js',
          params_schema: {
            type: 'object',
            required: ['endpoint'],
            properties: {
              endpoint: { type: 'string', title: '服务端点', format: 'uri' },
              auto_join: { type: 'boolean', title: '自动进群' },
              port: { type: 'integer', title: '端口' },
              ratio: { type: 'number', title: '采样率', default: 0.5 },
              hidden_mode: { type: 'string', default: 'v2', 'x-ui-hidden': true },
            },
          },
        }],
      },
    } as any)

    view('/channels/new/channel-custom/custom_auth')
    fireEvent.change(await screen.findByLabelText('实例名称'), { target: { value: 'custom-1' } })
    expect(screen.queryByText('hidden_mode')).not.toBeInTheDocument()

    // 缺少 required 字段被前端拦截
    fireEvent.click(screen.getByRole('button', { name: '开始 授权' }))
    expect(toast.error).toHaveBeenCalledWith(expect.stringContaining('服务端点'))
    expect(channelService.onboardBegin).not.toHaveBeenCalled()

    // 非整数 port 被拦截
    fireEvent.change(screen.getByLabelText(/^服务端点/), { target: { value: 'https://im.example.com' } })
    fireEvent.change(screen.getByLabelText('端口'), { target: { value: '12.5' } })
    fireEvent.click(screen.getByRole('button', { name: '开始 授权' }))
    expect(toast.error).toHaveBeenLastCalledWith(expect.stringContaining('整数'))
    expect(channelService.onboardBegin).not.toHaveBeenCalled()

    // 合法输入按 JS 原生类型提交并保留 x-ui-hidden 默认值
    fireEvent.click(screen.getByLabelText('自动进群'))
    fireEvent.change(screen.getByLabelText('端口'), { target: { value: '8443' } })
    fireEvent.click(screen.getByRole('button', { name: '开始 授权' }))
    await waitFor(() => expect(channelService.onboardBegin).toHaveBeenCalledWith(
      'channel-custom',
      'custom_auth',
      {
        endpoint: 'https://im.example.com',
        auto_join: true,
        port: 8443,
        ratio: 0.5,
        hidden_mode: 'v2',
      },
    ))
  })

  it('ClaimMasterNameCard 使用平台通用引导文案并预填 master_display_name', async () => {
    vi.mocked(channelService.getImplementation).mockResolvedValue({
      implementation: {
        id: 'channel-matrix',
        name: 'Matrix',
        platform: 'matrix',
        onboarding_methods: [{ id: 'sso_oauth', name: '一键企业登录授权', type: 'redirect' }],
      },
    } as any)
    vi.mocked(channelService.onboardFinish).mockResolvedValue({
      instance: { id: 'matrix-alice' },
      master_friend_id: 'friend-master-1',
      master_display_name: 'Alice',
      push_sent: false,
      scope_grant_url: 'https://im.vongcloud.com/app/auth',
      event_subscription: {
        url: 'https://im.vongcloud.com/app/events',
        events: [{ name: '接收消息', identifier: 'm.room.message' }],
      },
    } as any)

    view('/channels/new/channel-matrix/sso_oauth')
    fireEvent.change(await screen.findByLabelText('实例名称'), { target: { value: 'matrix-alice' } })
    fireEvent.click(screen.getByRole('button', { name: '开始 授权' }))
    await waitFor(() => expect(channelService.onboardPoll).toHaveBeenCalledTimes(1))
    const onEvent = vi.mocked(channelService.onboardPoll).mock.calls[0][3]
    await act(async () => onEvent({ type: 'success' } as any))

    await screen.findByText(/确认主人昵称/)
    expect(screen.getByDisplayValue('Alice')).toBeInTheDocument()
    expect(screen.getByText('还差一步：去 Matrix 开发者后台批准权限')).toBeInTheDocument()
    expect(screen.getByText('还差一步：去 Matrix 开发者后台订阅事件')).toBeInTheDocument()
    expect(document.body.textContent).not.toContain('飞书')
  })
})
