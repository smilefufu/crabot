import React from 'react'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter, useLocation } from 'react-router-dom'
import { ModuleList } from './ModuleList'
import { legacyArchiveService } from '../../services/legacy-archive'
import { channelService } from '../../services/channel'

import { api } from '../../services/api'

vi.mock('../../services/legacy-archive')
vi.mock('../../services/channel')
vi.mock('../../services/api', () => ({
  api: {
    get: vi.fn().mockResolvedValue({ modules: [] }),
    listModules: vi.fn().mockResolvedValue({ modules: [] }),
  },
}))
vi.mock('../../components/Layout/MainLayout', () => ({
  MainLayout: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}))

function LocationProbe() { const location = useLocation(); return <p data-testid="location">{location.pathname + location.search}</p> }

describe('ModuleList (P6-D)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(legacyArchiveService.list).mockResolvedValue([
      {
        archive_id: 'agent_config:front-agent',
        source_kind: 'agent_config',
        archived_at: '2026-08-14T00:00:00.000Z',
        support_status: 'unsupported_legacy',
        uninstallable: true,
        display_name: 'front-agent',
      },
    ])
    vi.mocked(channelService.listPlugins).mockResolvedValue({ items: [] })
    vi.mocked(channelService.listImplementations).mockResolvedValue({ items: [] } as never)
    vi.mocked(channelService.checkPluginUpdates).mockResolvedValue({ items: [] })
  })

  it('唯一 live agent 是静态 core；legacy 以 unsupported 摘要呈现且不含 raw', async () => {
    render(<MemoryRouter><ModuleList /></MemoryRouter>)
    await waitFor(() => expect(screen.getByText('CRABOT Core Agent')).toBeTruthy())
    expect(screen.getByText(/不受支持的 legacy.*front-agent/)).toBeTruthy()
    // 列表页不出现动态 create/install 控件
    expect(screen.queryByText(/安装 Agent/i)).toBeNull()
    expect(screen.queryByText(/创建实例/i)).toBeNull()
  })
  it('安装成功后才进入已安装分类，安装不会创建实例', async () => {
    let installed = false
    const plugin = { implementation_id: 'channel-feishu', name: '飞书', platform: 'feishu', package_name: 'crabot-channel-feishu', version: '0.1.1' }
    vi.mocked(channelService.listPlugins).mockImplementation(async () => ({ items: [{ ...plugin, installed }] }))
    vi.mocked(channelService.listImplementations).mockImplementation(async () => ({ items: installed ? [{ id: 'channel-feishu', name: '飞书', platform: 'feishu', version: '0.1.1', type: 'installed' }] : [] }) as any)
    vi.mocked(channelService.installPlugin).mockImplementation(async () => { installed = true; return {} as any })
    render(<MemoryRouter><ModuleList /></MemoryRouter>)
    const region = await screen.findByRole('region', { name: '可安装的协作插件' })
    expect(screen.getByRole('button', { name: '协作插件 (0)' })).toBeTruthy()
    fireEvent.click(within(region).getByRole('button', { name: '安装插件' }))
    await screen.findByRole('button', { name: '协作插件 (1)' })
    expect(within(screen.getByRole('region', { name: '可安装的协作插件' })).getByRole('button', { name: '已安装' })).toBeDisabled()
    expect(channelService.installPlugin).toHaveBeenCalledWith('channel-feishu')
    expect(channelService.createInstance).not.toHaveBeenCalled()
  })
  it('安装失败保留未安装状态并允许重试', async () => {
    vi.mocked(channelService.listPlugins).mockResolvedValue({ items: [{ implementation_id: 'channel-feishu', name: '飞书', platform: 'feishu', package_name: 'crabot-channel-feishu', version: '0.1.1', installed: false }] })
    vi.mocked(channelService.installPlugin).mockRejectedValue(new Error('国内源暂不可用，请重试'))
    render(<MemoryRouter><ModuleList /></MemoryRouter>)
    const region = await screen.findByRole('region', { name: '可安装的协作插件' })
    fireEvent.click(within(region).getByRole('button', { name: '安装插件' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('国内源暂不可用')
    expect(screen.getByRole('button', { name: '协作插件 (0)' })).toBeTruthy()
    expect(within(region).getByRole('button', { name: '安装插件' })).not.toBeDisabled()
  })

  it('实验性插件目录默认折叠，但已有安装记录仍正常可见', async () => {
    const experimental = ['wechat', 'voice'].map((platform, index) => ({ implementation_id: `channel-${platform}`, name: index ? '语音' : '微信', platform, package_name: `crabot-channel-${platform}`, version: '0.1.3', installed: true }))
    vi.mocked(channelService.listPlugins).mockResolvedValue({ items: experimental })
    vi.mocked(channelService.listImplementations).mockResolvedValue({ items: experimental.map(plugin => ({ id: plugin.implementation_id, name: plugin.name, platform: plugin.platform, version: plugin.version, type: 'installed' })) } as any)
    render(<MemoryRouter><ModuleList /></MemoryRouter>)
    const catalog = await screen.findByRole('region', { name: '可安装的协作插件' })
    expect(within(catalog).queryByText('微信')).toBeNull()
    expect(within(catalog).queryByText('语音')).toBeNull()
    expect(screen.getByRole('button', { name: '协作插件 (2)' })).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: '微信' })).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: '语音' })).toBeInTheDocument()
    fireEvent.click(within(catalog).getByRole('button', { name: /更多协作方式（2）/ }))
    expect(within(catalog).getByRole('button', { name: '添加语音协作入口' })).toBeInTheDocument()
  })
  it('模块页安装后提供定位到该平台的添加出口', async () => {
    const plugin = { implementation_id: 'channel-feishu', name: '飞书', platform: 'feishu', package_name: 'crabot-channel-feishu', version: '0.1.1', installed: true }
    vi.mocked(channelService.listPlugins).mockResolvedValue({ items: [plugin] })
    render(<MemoryRouter><ModuleList /><LocationProbe /></MemoryRouter>)
    fireEvent.click(await screen.findByRole('button', { name: '添加飞书协作入口' }))
    expect(screen.getByTestId('location')).toHaveTextContent('/channels/new?implementation_id=channel-feishu')
    expect(channelService.installPlugin).not.toHaveBeenCalled()
    expect(channelService.createInstance).not.toHaveBeenCalled()
  })

  it('打开模块页非阻塞自动检查更新（force: false）并展示升级提示；显式点击检查更新强制重查（force: true）与升级完成后刷新状态', async () => {
    let version = '0.1.1'
    let rollbackAvailable = false
    let previousVersion: string | undefined
    vi.mocked(channelService.listPlugins).mockImplementation(async () => ({
      items: [{
        implementation_id: 'channel-feishu',
        name: '飞书',
        platform: 'feishu',
        package_name: 'crabot-channel-feishu',
        version,
        installed: true,
        installed_version: version,
        rollback_available: rollbackAvailable,
        ...(previousVersion ? { previous_version: previousVersion } : {}),
      }],
    }))
    vi.mocked(channelService.checkPluginUpdates).mockResolvedValue({
      items: [{
        implementation_id: 'channel-feishu',
        package_name: 'crabot-channel-feishu',
        installed_version: '0.1.1',
        latest_compatible_version: '0.1.4',
        update_available: true,
      }],
    })
    vi.mocked(channelService.upgradePlugin).mockImplementation(async () => {
      version = '0.1.4'
      rollbackAvailable = true
      previousVersion = '0.1.1'
      return {
        implementation: { id: 'channel-feishu', name: '飞书', platform: 'feishu', version: '0.1.4', type: 'installed' } as any,
        previous_version: '0.1.1',
        restarted_instances: ['feishu-main'],
      }
    })

    render(<MemoryRouter><ModuleList /></MemoryRouter>)
    const region = await screen.findByRole('region', { name: '可安装的协作插件' })
    await within(region).findByText('可升级至 v0.1.4')
    expect(within(region).getByText('发现 1 个插件可升级')).toBeInTheDocument()
    expect(channelService.checkPluginUpdates).toHaveBeenCalledWith(undefined, { force: false })

    fireEvent.click(within(region).getByRole('button', { name: '检查更新' }))
    await waitFor(() => expect(channelService.checkPluginUpdates).toHaveBeenCalledWith(undefined, { force: true }))

    fireEvent.click(within(region).getByRole('button', { name: '升级到 v0.1.4' }))
    await within(region).findByText('v0.1.4')
    expect(within(region).queryByText('可升级至 v0.1.4')).toBeNull()
    expect(within(region).getByText(/已升级至 v0\.1\.4.*feishu-main/)).toBeInTheDocument()
    expect(within(region).getByRole('button', { name: '回滚到 v0.1.1' })).toBeInTheDocument()
  })

  it('升级失败自动回滚后展示错误提示，并支持人工点击回滚到上一版本', async () => {
    let version = '0.1.4'
    let rollbackAvailable = true
    let previousVersion: string | undefined = '0.1.1'
    vi.mocked(channelService.listPlugins).mockImplementation(async () => ({
      items: [{
        implementation_id: 'channel-feishu',
        name: '飞书',
        platform: 'feishu',
        package_name: 'crabot-channel-feishu',
        version,
        installed: true,
        installed_version: version,
        rollback_available: rollbackAvailable,
        ...(previousVersion ? { previous_version: previousVersion } : {}),
      }],
    }))
    vi.mocked(channelService.checkPluginUpdates).mockResolvedValue({
      items: [{
        implementation_id: 'channel-feishu',
        package_name: 'crabot-channel-feishu',
        installed_version: '0.1.4',
        latest_compatible_version: '0.1.5',
        update_available: true,
      }],
    })
    vi.mocked(channelService.upgradePlugin).mockRejectedValueOnce(new Error('新版本插件启动失败，已自动回滚至上一版本'))
    vi.mocked(channelService.rollbackPlugin).mockImplementation(async () => {
      version = '0.1.1'
      rollbackAvailable = true
      previousVersion = '0.1.4'
      return {
        implementation: { id: 'channel-feishu', name: '飞书', platform: 'feishu', version: '0.1.1', type: 'installed' } as any,
        previous_version: '0.1.4',
        restarted_instances: [],
      }
    })

    render(<MemoryRouter><ModuleList /></MemoryRouter>)
    const region = await screen.findByRole('region', { name: '可安装的协作插件' })

    fireEvent.click(within(region).getByRole('button', { name: '检查更新' }))
    fireEvent.click(await within(region).findByRole('button', { name: '升级到 v0.1.5' }))
    expect(await within(region).findByRole('alert')).toHaveTextContent('已自动回滚至上一版本')

    fireEvent.click(within(region).getByRole('button', { name: '回滚到 v0.1.1' }))
    await within(region).findByText('v0.1.1')
    expect(channelService.rollbackPlugin).toHaveBeenCalledWith('channel-feishu')
    expect(within(region).getByText('已回滚至 v0.1.1')).toBeInTheDocument()
  })

  it('打开模块页不自动刷新目录；显式刷新目录与检查更新可发现新官方渠道并优雅展示刷新告警', async () => {
    const initialPlugins = [{
      implementation_id: 'channel-feishu',
      name: '飞书',
      platform: 'feishu',
      package_name: 'crabot-channel-feishu',
      version: '0.1.1',
      installed: true,
      installed_version: '0.1.1',
    }]
    const matrixPlugin = {
      implementation_id: 'channel-matrix',
      name: 'Matrix',
      platform: 'matrix',
      package_name: 'crabot-channel-matrix',
      version: '0.1.0',
      installed: false,
      description: '在企业私有化 Matrix 房间中协作',
      experimental: false,
    }
    let currentPlugins: any[] = initialPlugins
    vi.mocked(channelService.listPlugins).mockImplementation(async () => ({ items: currentPlugins }))
    vi.mocked(channelService.refreshPluginCatalog).mockImplementation(async () => {
      currentPlugins = [...initialPlugins, matrixPlugin]
      return {
        items: currentPlugins,
        registry_serial: 2,
        refreshed_at: '2026-12-13T06:00:00.000Z',
      }
    })
    vi.mocked(channelService.checkPluginUpdates).mockResolvedValue({
      items: [{
        implementation_id: 'channel-feishu',
        package_name: 'crabot-channel-feishu',
        installed_version: '0.1.1',
        latest_compatible_version: '0.1.1',
        update_available: false,
      }],
      registry_refresh_error: '刷新官方渠道目录失败，已继续使用本地目录检查更新。',
    })

    render(<MemoryRouter><ModuleList /></MemoryRouter>)
    const region = await screen.findByRole('region', { name: '可安装的协作插件' })
    await waitFor(() => expect(channelService.checkPluginUpdates).toHaveBeenCalledWith(undefined, { force: false }))
    expect(channelService.refreshPluginCatalog).not.toHaveBeenCalled()
    expect(within(region).queryByRole('alert')).toBeNull()

    fireEvent.click(within(region).getByRole('button', { name: '刷新目录' }))
    await within(region).findByText('Matrix')
    expect(within(region).getByText('在企业私有化 Matrix 房间中协作')).toBeInTheDocument()
    expect(channelService.refreshPluginCatalog).toHaveBeenCalledWith({ force: true })

    fireEvent.click(within(region).getByRole('button', { name: '检查更新' }))
    expect(await within(region).findByRole('alert')).toHaveTextContent('刷新官方渠道目录失败')
    expect(within(region).getByText('已安装插件均为最新兼容版本')).toBeInTheDocument()
    expect(channelService.checkPluginUpdates).toHaveBeenCalledWith(undefined, { force: true })
  })

  it('当 /api/modules 返回 storage_warnings 时渲染异常断电存储告警横幅；无告警时不渲染', async () => {
    vi.mocked(api.listModules).mockResolvedValueOnce({ modules: [] })
    const { unmount } = render(<MemoryRouter><ModuleList /></MemoryRouter>)
    await waitFor(() => expect(api.listModules).toHaveBeenCalledTimes(1))
    expect(screen.queryByText(/检测到存储文件损坏/)).toBeNull()
    unmount()

    vi.mocked(api.listModules).mockResolvedValueOnce({
      modules: [
        { module_id: 'crabot-agent', module_type: 'agent', status: 'running', pid: 4321, port: 19002 },
      ],
      storage_warnings: [
        {
          module_id: 'crabot-agent',
          path: 'agent/bg-entities/registry.json',
          kind: 'corrupt_zero_filled',
          action: 'quarantined',
          quarantine_path: 'agent/bg-entities/registry.json.corrupt.20270101T000000Z',
          recorded_at: '2027-01-01T00:00:00.000Z',
        },
        {
          module_id: 'crabot-admin',
          path: 'admin/friends.json',
          kind: 'corrupt_json',
          action: 'failed_closed',
          recorded_at: '2027-01-01T00:01:00.000Z',
        },
      ],
    })

    render(<MemoryRouter><ModuleList /></MemoryRouter>)
    const banner = await screen.findByRole('alert')
    expect(banner).toHaveTextContent('检测到存储文件损坏')
    expect(banner).toHaveTextContent('agent/bg-entities/registry.json')
    expect(banner).toHaveTextContent('agent/bg-entities/registry.json.corrupt.20270101T000000Z')
    expect(banner).toHaveTextContent('admin/friends.json')
  })

})
