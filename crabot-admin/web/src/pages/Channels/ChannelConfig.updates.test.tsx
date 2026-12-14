import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MemoryRouter } from 'react-router-dom'
import { ChannelConfig } from './ChannelConfig'
import { channelService } from '../../services/channel'

const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), info: vi.fn() }))
vi.mock('../../components/Layout/MainLayout', () => ({ MainLayout: ({ children }: any) => <div>{children}</div> }))
vi.mock('../../contexts/ToastContext', () => ({ useToast: () => toast }))
vi.mock('./VoiceConfigCard', () => ({ VoiceConfigCard: () => null }))
vi.mock('../../services/channel', () => ({
  channelService: {
    listInstances: vi.fn(),
    listImplementations: vi.fn(),
    getHealth: vi.fn(),
    checkPluginUpdates: vi.fn(),
    upgradePlugin: vi.fn(),
  },
}))

describe('ChannelConfig 插件更新提示与一键升级', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(channelService.listInstances).mockResolvedValue({
      items: [{
        id: 'feishu-main',
        name: '飞书工作群',
        platform: 'feishu',
        implementation_id: 'channel-feishu',
        auto_start: true,
        runtime_status: 'running',
      }],
      pagination: {},
    } as any)
    vi.mocked(channelService.listImplementations).mockResolvedValue({
      items: [{
        id: 'channel-feishu',
        name: '飞书',
        platform: 'feishu',
        type: 'installed',
        version: '0.1.2',
      }],
      pagination: {},
    } as any)
    vi.mocked(channelService.getHealth).mockResolvedValue({ status: 'ok', details: { platform_connected: true } } as any)
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('进入协作入口页自动检查更新，展示飞书 v0.1.3 升级横幅并支持一键升级', async () => {
    vi.mocked(channelService.checkPluginUpdates).mockResolvedValue({
      items: [{
        implementation_id: 'channel-feishu',
        package_name: 'crabot-channel-feishu',
        installed_version: '0.1.2',
        latest_compatible_version: '0.1.3',
        update_available: true,
      }],
    })
    vi.mocked(channelService.upgradePlugin).mockResolvedValue({
      implementation: { id: 'channel-feishu', name: '飞书', platform: 'feishu', version: '0.1.3', type: 'installed' } as any,
      previous_version: '0.1.2',
      restarted_instances: ['feishu-main'],
    })

    render(<MemoryRouter><ChannelConfig /></MemoryRouter>)

    const banner = await screen.findByRole('region', { name: '协作插件可升级提示' })
    expect(channelService.checkPluginUpdates).toHaveBeenCalledWith(undefined, { force: false })
    expect(banner).toHaveTextContent('飞书')
    expect(banner).toHaveTextContent('v0.1.3')
    expect(banner).toHaveTextContent('v0.1.2')

    const upgradeBtn = screen.getByRole('button', { name: '升级到 v0.1.3' })
    await act(async () => {
      fireEvent.click(upgradeBtn)
    })

    expect(channelService.upgradePlugin).toHaveBeenCalledWith('channel-feishu')
    expect(toast.success).toHaveBeenCalledWith(expect.stringContaining('已升级至 v0.1.3'))
    await waitFor(() => expect(screen.queryByRole('region', { name: '协作插件可升级提示' })).toBeNull())
    expect(channelService.listImplementations).toHaveBeenCalledTimes(2)
    expect(channelService.listInstances).toHaveBeenCalledTimes(2)
  })

  it('自动检查更新失败时静默降级，不打断页面渲染', async () => {
    vi.mocked(channelService.checkPluginUpdates).mockRejectedValueOnce(new Error('network error'))

    render(<MemoryRouter><ChannelConfig /></MemoryRouter>)

    expect(await screen.findByText('飞书工作群')).toBeInTheDocument()
    await waitFor(() => expect(channelService.checkPluginUpdates).toHaveBeenCalledWith(undefined, { force: false }))
    expect(screen.queryByRole('region', { name: '协作插件可升级提示' })).toBeNull()
    expect(screen.queryByRole('alert')).toBeNull()
  })
})
