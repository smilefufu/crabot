import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { ExecutionProtectionStatus } from 'crabot-shared'
import { ClientError } from 'crabot-client'
import { beforeEach, expect, it, vi } from 'vitest'
import { ExecutionProtectionCard } from './ExecutionProtectionCard'

const request = vi.hoisted(() => vi.fn())
vi.mock('../../services/api', () => ({ getWebClient: () => ({ request }) }))
vi.mock('../../contexts/ToastContext', () => ({ useToast: () => ({ success: vi.fn(), error: vi.fn() }) }))

const status: ExecutionProtectionStatus = {
  deployment_mode: 'system', state: 'not_ready', reason_codes: ['PRIOR_RUNTIME_UNSETTLED'],
  core_version: '1.0.0', observed_at: '2026-12-03T03:00:00.000Z',
}

beforeEach(() => request.mockReset())

it('explains the current instance problem and refreshes only the fresh observation', async () => {
  request.mockResolvedValueOnce(status).mockResolvedValueOnce({ ...status, state: 'ready', reason_codes: [] })
  render(<ExecutionProtectionCard />)
  expect(await screen.findByText('本实例的上次工作仍待核对')).toBeVisible()
  expect(screen.getByText('当前无法启动需要沙盒的新任务。')).toBeVisible()
  expect(screen.getByText(/请将「诊断详情」复制给系统管理员/)).toBeVisible()
  fireEvent.click(screen.getByText('诊断详情'))
  const details = screen.getByText(/PRIOR_RUNTIME_UNSETTLED/, { selector: 'pre' })
  expect(details).toHaveTextContent(/sudo crabot system status.*本账号.*执行设施待恢复/)
  expect(details).toHaveTextContent(/原任务退出.*user recover.*额度已归还.*user add/)
  expect(details).toHaveTextContent(/执行设施已准备.*原来运行.*重新核验/)
  expect(screen.queryByRole('button', { name: '关闭沙盒' })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: '重新核验' }))
  expect(await screen.findByText('基础执行保护已就绪')).toBeVisible()
  expect(screen.queryByText('当前无法启动需要沙盒的新任务。')).toBeNull()
  expect(request.mock.calls.map(args => args[0])).toEqual(['/execution-protection/status', '/execution-protection/status'])
  expect(request.mock.calls.every(([, , options]) => !options?.method || options.method === 'GET')).toBe(true)
})

it('shows the verified repair order when the shared backend was replaced', async () => {
  request.mockResolvedValueOnce({ ...status, reason_codes: ['BACKEND_UNAVAILABLE'] })
  render(<ExecutionProtectionCard />)
  expect(await screen.findByText('专用沙盒服务暂不可用')).toBeVisible()
  expect(screen.getByText('请系统管理员检查共享沙盒服务。使用同一服务的实例可能受影响。')).toBeVisible()
  fireEvent.click(screen.getByText('诊断详情'))
  expect(screen.getByText(/确认受影响的 Core 均已停止，再重启 crabot-execution\.service/)).toBeVisible()
  expect(screen.getByText(/保留原账本和额度.*再次执行 crabot stop.*确认旧工作域与额度已收口后，只恢复原来运行的实例/)).toBeVisible()
  expect(screen.getByText(/基础执行保护已就绪，再到该实例的「模块」页重启状态为 stopped 的 crabot-agent 或 memory-default/)).toBeVisible()
  expect(screen.getByRole('button', { name: '重新核验' })).toBeVisible()
})

it('keeps the stopped-module repair visible after protection becomes ready without restarting anything', async () => {
  request.mockResolvedValueOnce({ ...status, reason_codes: ['BACKEND_UNAVAILABLE'] })
    .mockResolvedValueOnce({ ...status, state: 'ready', reason_codes: [] })
  render(<ExecutionProtectionCard />)
  expect(await screen.findByText('专用沙盒服务暂不可用')).toBeVisible()
  fireEvent.click(screen.getByRole('button', { name: '重新核验' }))
  expect(await screen.findByText('基础执行保护已就绪')).toBeVisible()
  expect(screen.queryByText(/已执行的任务无需重做/)).toBeNull()
  expect(screen.getByText(/到「模块」页检查 crabot-agent 和 memory-default/)).toBeVisible()
  expect(screen.getByText(/只重启状态为 stopped 的模块.*crabot system status/)).toBeVisible()
  expect(request.mock.calls.map(args => args[0])).toEqual(['/execution-protection/status', '/execution-protection/status'])
})

it('gives system administrators a per-instance check without claiming an unknown cause', async () => {
  request.mockResolvedValueOnce({ ...status, state: 'unknown', reason_codes: [] })
    .mockResolvedValueOnce({ ...status, state: 'ready', reason_codes: [] })
  render(<ExecutionProtectionCard />)
  expect(await screen.findByText('当前执行保护状态暂无法核验')).toBeVisible()
  expect(screen.getByText(/未能确定原因.*复制脱敏诊断.*系统管理员/)).toBeVisible()
  fireEvent.click(screen.getByText('诊断详情'))
  expect(screen.getByText(/sudo crabot system status.*仅本实例.*CPU、内存和进程数.*多个实例/)).toBeVisible()
  expect(screen.queryByText(/BACKEND_UNAVAILABLE|RESOURCE_UNVERIFIED|PRIOR_RUNTIME_UNSETTLED/)).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: '重新核验' }))
  expect(await screen.findByText('基础执行保护已就绪')).toBeVisible()
  expect(screen.queryByText(/仅本实例/)).toBeNull()
  expect(request.mock.calls.map(args => args[0])).toEqual(['/execution-protection/status', '/execution-protection/status'])
})

it('reports an unknown observation after a failed check and hides the system card for unverified modes', async () => {
  request.mockRejectedValueOnce(new Error('/private/raw-socket'))
    .mockResolvedValueOnce({ ...status, deployment_mode: 'unverified', state: 'unknown', reason_codes: [], core_version: null })
  render(<ExecutionProtectionCard />)
  expect(await screen.findByText('当前执行保护状态暂无法核验')).toBeVisible()
  expect(screen.queryByText('/private/raw-socket')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: '重新核验' }))
  await waitFor(() => expect(screen.queryByRole('button', { name: '重新核验' })).toBeNull())
})

it('copies the bounded diagnostics from the current result', async () => {
  request.mockResolvedValueOnce(status)
  const clipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
  const writeText = vi.fn().mockResolvedValue(undefined)
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
  try {
    render(<ExecutionProtectionCard />)
    fireEvent.click(await screen.findByText('诊断详情'))
    fireEvent.click(screen.getByRole('button', { name: '复制脱敏诊断' }))
    await waitFor(() => expect(writeText).toHaveBeenCalledOnce())
    expect(writeText.mock.calls[0][0]).toContain('PRIOR_RUNTIME_UNSETTLED')
    expect(writeText.mock.calls[0][0]).toContain(status.observed_at)
    expect(writeText.mock.calls[0][0]).toContain('crabot system status')
  } finally {
    if (clipboard) Object.defineProperty(navigator, 'clipboard', clipboard)
    else Reflect.deleteProperty(navigator, 'clipboard')
  }
})

it('shows the saved user mode choice alongside the sandbox policy that is actually running', async () => {
  request.mockResolvedValue({
    ...status, deployment_mode: 'user', reason_codes: [],
    user_sandbox: {
      platform: 'darwin', desired_policy: 'enabled', running_policy: 'disabled', settings_revision: 7, owner_verification: 'available',
    },
  })
  render(<ExecutionProtectionCard />)
  expect(await screen.findByText('沙盒已关闭')).toBeVisible()
  expect(screen.getByRole('alert')).toHaveTextContent('可以访问该账号可用的文件和凭据')
  expect(screen.getByText('已保存开启沙盒，重启 Crabot 后生效。')).toBeVisible()
  expect(screen.getByText(/「退出 CRABOT」.*「停止服务并退出」/)).toBeVisible()
  expect(screen.getByText('crabot restart')).toBeVisible()
  expect(request.mock.calls.every(([, , options]) => !options?.method || options.method === 'GET')).toBe(true)
  expect(screen.queryByText('当前无法启动需要沙盒的新任务。')).toBeNull()
  expect(screen.queryByText(/到「模块」页检查 crabot-agent 和 memory-default/)).toBeNull()
})

it('explains Linux personal setup when the local sandbox profile cannot be verified', async () => {
  request.mockResolvedValue({ ...status, state: 'not_ready', deployment_mode: 'user', reason_codes: ['PROFILE_UNQUALIFIED'],
    user_sandbox: { platform: 'linux', desired_policy: 'enabled', running_policy: 'enabled', settings_revision: 0, owner_verification: 'unavailable' },
  })
  render(<ExecutionProtectionCard />)
  const hint = await screen.findByText(/系统管理员.*个人沙盒/, { selector: 'p' })
  expect(hint).toHaveTextContent(/处理器架构.*完整安装包.*本人账号.*重新启动/)
  expect(screen.getByText(/PROFILE_UNQUALIFIED/, { selector: 'pre' })).toHaveTextContent(hint.textContent!)
  expect(screen.queryByRole('button', { name: /关闭沙盒/ })).toBeNull()
})

it('explains manual module recovery when Linux personal sandbox protection becomes ready', async () => {
  const personal = { ...status, deployment_mode: 'user', reason_codes: ['BACKEND_UNAVAILABLE'],
    user_sandbox: { platform: 'linux', desired_policy: 'enabled', running_policy: 'enabled', settings_revision: 0, owner_verification: 'unavailable' },
  }
  request.mockResolvedValueOnce(personal).mockResolvedValueOnce({ ...personal, state: 'ready', reason_codes: [] })
  render(<ExecutionProtectionCard />)
  expect(await screen.findByText('本机沙盒暂不可用')).toBeVisible()
  expect(screen.queryByText(/已执行的任务无需重做/)).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: '重新核验' }))
  expect(await screen.findByText('基础执行保护已就绪')).toBeVisible()
  const hint = screen.getByText(/已执行的任务无需重做/)
  expect(hint).toBeVisible()
  expect(hint).toHaveTextContent(/如果任务仍不能运行.*「模块」.*memory-default.*crabot-agent.*stopped.*「重启」/)
  expect(hint).toHaveTextContent(/「重新核验」只检查保护状态/)
  expect(request.mock.calls.map(([route, , options]) => [route, options.method ?? 'GET'])).toEqual([
    ['/execution-protection/status', 'GET'], ['/execution-protection/status', 'GET'],
  ])
})

it.each([
  ['darwin', 'enabled', 'ready'],
  ['win32', 'enabled', 'ready'],
  ['linux', 'disabled', 'not_ready'],
] as const)('omits the Linux recovery hint for %s with sandbox %s', async (platform, policy, state) => {
  request.mockResolvedValue({ ...status, deployment_mode: 'user', state, reason_codes: [],
    user_sandbox: { platform, desired_policy: policy, running_policy: policy, settings_revision: 1, owner_verification: 'unavailable' },
  })
  render(<ExecutionProtectionCard />)
  const expected = policy === 'disabled' ? '沙盒已关闭' : '基础执行保护已就绪'
  expect(await screen.findByText(expected)).toBeVisible()
  expect(screen.queryByText(/已执行的任务无需重做/)).toBeNull()
})

it('guides a Linux owner through an unsettled previous run and only reads status on retry', async () => {
  const personal: ExecutionProtectionStatus = {
    ...status, deployment_mode: 'user',
    user_sandbox: { platform: 'linux', desired_policy: 'enabled', running_policy: 'enabled', settings_revision: 0, owner_verification: 'unavailable' },
  }
  request.mockResolvedValueOnce(personal).mockResolvedValueOnce(personal)
    .mockResolvedValueOnce({ ...personal, state: 'ready', reason_codes: [] })
  render(<ExecutionProtectionCard />)
  const hint = await screen.findByText(/crabot stop/, { selector: 'li p' })
  expect(hint).toHaveTextContent(/复制脱敏诊断.*下次启动策略.*安装 Crabot 的账号.*关闭本实例和管理后台/)
  expect(hint).toHaveTextContent(/停止成功后.*crabot start -d.*重新核验/)
  expect(hint).toHaveTextContent(/停止失败.*保留原任务文件.*系统管理员/)
  fireEvent.click(screen.getByText('诊断详情'))
  expect(screen.getByText(/PRIOR_RUNTIME_UNSETTLED/, { selector: 'pre' })).toHaveTextContent(/下次启动策略\s+要求沙盒/)
  const retry = screen.getByRole('button', { name: '重新核验' })
  fireEvent.click(retry)
  await waitFor(() => expect(retry).toBeEnabled())
  expect(screen.getByText(/crabot stop/, { selector: 'li p' })).toBeVisible()
  fireEvent.click(retry)
  expect(await screen.findByText('基础执行保护已就绪')).toBeVisible()
  expect(screen.queryByText(/crabot stop/, { selector: 'li p' })).toBeNull()
  expect(request.mock.calls.map(([route, , options]) => [route, options.method ?? 'GET'])).toEqual(
    Array(3).fill(['/execution-protection/status', 'GET']),
  )
})

it('gives the installation owner a platform-specific repair while the default protection is unavailable', async () => {
  request.mockResolvedValue({
    ...status, deployment_mode: 'user', reason_codes: ['BACKEND_UNAVAILABLE'],
    user_sandbox: {
      platform: 'win32', desired_policy: 'enabled', running_policy: 'enabled', settings_revision: 0, owner_verification: 'unavailable',
    },
  })
  render(<ExecutionProtectionCard />)
  expect(await screen.findByText('检查当前 Windows 版本与安装包是否支持所需的沙盒。')).toBeVisible()
  expect(screen.getByText('当前无法启动需要沙盒的新任务。')).toBeVisible()
  expect(screen.queryByText(/请系统管理员检查共享沙盒服务/)).toBeNull()
  fireEvent.click(screen.getByText('诊断详情'))
  expect(screen.getByText(/事件查看器 → Windows 日志 → 应用程序/)).toHaveTextContent(/故障模块名.*异常代码/)
  expect(screen.queryByText(/0xC0000142/i)).toBeNull()
})

it.each([
  { state: 'not_ready', reasons: ['OWNER_UNVERIFIED'], expected: '请用安装 Crabot 的账号登录 Windows。桌面版请完整退出 Crabot，再从「开始」菜单以普通权限打开。命令行版请在普通终端执行 crabot stop，停止成功后执行 crabot start。回到管理后台点「重新核验」。若仍看到这条提示，请在「诊断详情」中点「复制脱敏诊断」，让管理员核对安装账号能否以标准用户身份运行 Crabot。' },
  { state: 'not_ready', reasons: ['RESOURCE_UNVERIFIED'], expected: '请完整退出并重新启动 Crabot，再点「重新核验」。如果仍无法核验资源限额，请复制诊断详情，将 Windows 版本和处理器架构一起提供给管理员。' },
  { state: 'not_ready', reasons: ['PROFILE_UNQUALIFIED'], expected: '本次核验未能确认这台 Windows 电脑具备所需的沙盒能力。请记下 Windows 版本和处理器架构，连同诊断详情交给管理员核对安装包是否支持。' },
  { state: 'not_ready', reasons: ['CAPACITY_EXHAUSTED'], expected: '等待正在使用沙盒的任务结束，再核验可用额度。' },
  { state: 'not_ready', reasons: ['PRIOR_RUNTIME_UNSETTLED'], expected: 'Crabot 还无法确认上次工作是否已退出，会保留它占用的额度。请保留原任务，避免重复执行。稍后重新打开 Crabot，它会自动核对原工作。再点「重新核验」查看结果。刷新页面只能查看状态。' },
  { state: 'unknown', reasons: [], expected: '本次核验没有取得具体原因。请重新核验，若仍无法确定，可复制诊断详情给管理员。' },
])('only shows the relevant next step for a personal installation with $state and $reasons', async ({ state, reasons, expected }) => {
  request.mockResolvedValue({ ...status, deployment_mode: 'user', state, reason_codes: reasons,
    user_sandbox: { platform: 'win32', desired_policy: 'enabled', running_policy: 'enabled', settings_revision: 0, owner_verification: 'unavailable' },
  })
  render(<ExecutionProtectionCard />)
  expect(await screen.findByText(expected)).toBeVisible()
  expect(screen.queryByText(/检查当前 Windows 版本/)).toBeNull()
  expect(screen.queryByText(/事件查看器/)).toBeNull()
  expect(request).toHaveBeenCalledOnce()
})

it.each([
  ['win32', ['PROFILE_UNQUALIFIED']],
  ['win32', ['PROFILE_UNQUALIFIED', 'RESOURCE_UNVERIFIED']],
  ['darwin', ['PROFILE_UNQUALIFIED']],
] as const)('explains what a startup profile recheck can verify on %s with %j', async (platform, reason_codes) => {
  request.mockResolvedValue({ ...status, deployment_mode: 'user', reason_codes,
    user_sandbox: { platform, desired_policy: 'enabled', running_policy: 'enabled', settings_revision: 0, owner_verification: 'unavailable' },
  })
  render(<ExecutionProtectionCard />)
  await screen.findByText('当前无法启动需要沙盒的新任务。')
  const hint = screen.getByText(/「重新核验」只读取本次启动时的检查结果/)
  expect(hint).toHaveTextContent(/管理员确认.*已通过沙盒验证的 Crabot 版本.*安装.*重新启动 Crabot/)
  if (platform === 'darwin') {
    const repair = screen.getByText(/关于本机/, { selector: 'p' })
    expect(repair).toHaveTextContent(/macOS 版本.*芯片或处理器.*macOS 15.*脱敏诊断/)
    expect(screen.getByText(/PROFILE_UNQUALIFIED/, { selector: 'pre' })).toHaveTextContent(repair.textContent!)
  }
  expect(screen.queryByText(/确认显示「基础执行保护已就绪」/)).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: '重新核验' }))
  await waitFor(() => expect(request).toHaveBeenCalledTimes(2))
  expect(await screen.findByText('当前无法启动需要沙盒的新任务。')).toBeVisible()
  expect(screen.getByText(/核验时间/, { selector: 'pre' })).toHaveTextContent(status.observed_at)
  expect(request.mock.calls.map(([route, , options]) => [route, options.method ?? 'GET'])).toEqual(
    Array(2).fill(['/execution-protection/status', 'GET']),
  )
})

it.each([
  ['STORAGE_UNAVAILABLE', /保留原安装目录.*额度记录.*读写权限.*磁盘空间.*占用.*不要新建或覆盖.*管理员.*重新打开 Crabot.*重新核验/],
  ['PRIOR_RUNTIME_UNSETTLED', /上次工作.*退出.*保留.*额度.*避免重复执行.*重新打开 Crabot.*自动核对.*重新核验.*刷新页面只能查看状态/],
] as const)('shows Windows work recovery for %s alongside the actual startup profile', async (code, advice) => {
  const unqualified: ExecutionProtectionStatus = { ...status, deployment_mode: 'user', reason_codes: ['PROFILE_UNQUALIFIED'],
    user_sandbox: { platform: 'win32', desired_policy: 'enabled', running_policy: 'enabled', settings_revision: 0, owner_verification: 'unavailable' } }
  request.mockResolvedValueOnce({ ...unqualified, reason_codes: [code, 'PROFILE_UNQUALIFIED'] }).mockResolvedValueOnce(unqualified)
  render(<ExecutionProtectionCard />)
  const repair = await screen.findByText(advice, { selector: 'li p' })
  expect(repair).toBeVisible()
  expect(screen.getByText(/本次核验未能确认这台 Windows 电脑/, { selector: 'li p' })).toBeVisible()
  fireEvent.click(screen.getByText('诊断详情'))
  const details = screen.getByText(/PROFILE_UNQUALIFIED/, { selector: 'pre' })
  expect(details).toHaveTextContent(code)
  expect(details).toHaveTextContent(repair.textContent!)
  fireEvent.click(screen.getByRole('button', { name: '重新核验' }))
  await waitFor(() => expect(screen.queryByText(advice, { selector: 'li p' })).toBeNull())
  expect(await screen.findByText(/本次核验未能确认这台 Windows 电脑/, { selector: 'li p' })).toBeVisible()
  expect(screen.getByText('当前无法启动需要沙盒的新任务。')).toBeVisible()
  expect(screen.getByText(/PROFILE_UNQUALIFIED/, { selector: 'pre' })).not.toHaveTextContent(code)
  expect(request.mock.calls.map(([route, , options]) => [route, options.method ?? 'GET'])).toEqual(
    Array(2).fill(['/execution-protection/status', 'GET']),
  )
})

it('explains how to restore Windows 11 owner verification without submitting a setting on retry', async () => {
  const policy = { platform: 'win32', desired_policy: 'enabled', running_policy: 'enabled', settings_revision: 2 } as const
  const unavailable: ExecutionProtectionStatus = {
    ...status, deployment_mode: 'user', state: 'ready', reason_codes: [],
    user_sandbox: { ...policy, owner_verification: 'unavailable' },
  }
  request.mockResolvedValueOnce(unavailable).mockResolvedValueOnce(unavailable).mockResolvedValueOnce({
    ...unavailable, user_sandbox: { ...policy, owner_verification: 'available' },
  })
  render(<ExecutionProtectionCard />)
  const hint = await screen.findByText(/本人验证暂不可用/)
  expect(hint).toHaveTextContent(/Windows 11 桌面版.*安装 Crabot 的账号.*登录选项.*Windows Hello/)
  expect(hint).toHaveTextContent(/保存.*重新启动 Crabot.*「重新核验」/)
  expect(screen.queryByRole('button', { name: /关闭沙盒/ })).toBeNull()

  fireEvent.click(screen.getByRole('button', { name: '重新核验' }))
  expect(await screen.findByText(/本人验证暂不可用/)).toBeVisible()
  expect(screen.queryByRole('button', { name: /关闭沙盒/ })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: '重新核验' }))
  expect(await screen.findByRole('button', { name: '关闭沙盒…' })).toBeVisible()
  expect(screen.queryByText(/Windows Hello/)).toBeNull()
  expect(request.mock.calls.map(([path, , options]) => [path, options.method ?? 'GET'])).toEqual(
    Array(3).fill(['/execution-protection/status', 'GET']))
})

it('keeps work blocked and gives a next step when the Windows launch identity still cannot be verified', async () => {
  request.mockResolvedValue({ ...status, deployment_mode: 'user', reason_codes: ['PROFILE_UNQUALIFIED', 'OWNER_UNVERIFIED'],
    user_sandbox: { platform: 'win32', desired_policy: 'enabled', running_policy: 'enabled', settings_revision: 0, owner_verification: 'unavailable' },
  })
  render(<ExecutionProtectionCard />)
  const repair = await screen.findByText(/安装账号能否以标准用户身份运行 Crabot/, { selector: 'p' })
  expect(repair).toHaveTextContent(/桌面版.*开始.*普通权限.*命令行版.*普通终端.*crabot stop.*停止成功后.*crabot start/)
  expect(screen.queryByRole('button', { name: /关闭沙盒/ })).toBeNull()
  expect(screen.getByText(/本次核验未能确认这台 Windows 电脑具备所需的沙盒能力/, { selector: 'p' })).toBeVisible()
  expect(screen.getByText('当前无法启动需要沙盒的新任务。')).toBeVisible()
  expect(request.mock.calls.map(([route, , options]) => [route, options.method ?? 'GET'])).toEqual([['/execution-protection/status', 'GET']])
})

it.each([
  ['CONTROL_UNVERIFIED', '这次启动的执行保护待核验', /原安装账号和数据目录.*保存.*退出.*从原安装重新启动 Crabot.*重新核验.*复制脱敏诊断.*管理员/],
  ['STORAGE_UNAVAILABLE', '任务文件或原运行记录暂时无法核实', /保留原.*数据目录.*磁盘空间.*首次.*重启无法补建.*复制脱敏诊断.*管理员.*恢复原件.*重新启动 Crabot/],
  ['BACKEND_UNAVAILABLE', '本机沙盒暂不可用', /macOS 15.*完整安装包.*重新启动 Crabot/],
  ['RESOURCE_UNVERIFIED', '这台 Mac 的任务资源保护待核验', /重新核验.*脱敏诊断.*macOS 版本.*芯片.*已验证/],
  ['PRIOR_RUNTIME_UNSETTLED', '本实例的上次工作仍待核对', /自动核对.*已退出.*额度.*保留原任务文件.*重新核验/],
] as const)('guides Mac recovery for %s without starting recovery from a status read', async (code, title, hint) => {
  request.mockResolvedValue({ ...status, deployment_mode: 'user', reason_codes: [code],
    user_sandbox: { platform: 'darwin', desired_policy: 'enabled', running_policy: 'enabled', settings_revision: 1, owner_verification: 'available' },
  })
  render(<ExecutionProtectionCard />)
  expect(await screen.findByText(title)).toBeVisible()
  expect(screen.getByText(hint, { selector: 'p' })).toBeVisible()
  if (code === 'PRIOR_RUNTIME_UNSETTLED') {
    expect(screen.getByText(hint, { selector: 'p' })).not.toHaveTextContent(/重启|重新启动/)
  }
  expect(screen.queryByText('执行账本暂不可用')).toBeNull()
  expect(screen.queryByText(/虚拟机|虚拟化|原沙盒磁盘/)).toBeNull()
  fireEvent.click(screen.getByText('诊断详情'))
  expect(screen.getByText(hint, { selector: 'pre' })).toHaveTextContent(code)
  fireEvent.click(screen.getByRole('button', { name: '重新核验' }))
  await waitFor(() => expect(request).toHaveBeenCalledTimes(2))
  expect(request.mock.calls.map(([route, , options]) => [route, options.method ?? 'GET'])).toEqual([
    ['/execution-protection/status', 'GET'], ['/execution-protection/status', 'GET'],
  ])
})

it('explains resource sampling only for a running protected Mac session', async () => {
  const user = { platform: 'darwin', desired_policy: 'enabled', running_policy: 'enabled', settings_revision: 0, owner_verification: 'unavailable' }
  request.mockResolvedValueOnce({ ...status, deployment_mode: 'user', state: 'not_ready', reason_codes: ['RESOURCE_UNVERIFIED'], user_sandbox: user })
    .mockResolvedValueOnce({ ...status, deployment_mode: 'user', state: 'ready', reason_codes: [], user_sandbox: user })
  render(<ExecutionProtectionCard />)
  await screen.findByText('当前无法启动需要沙盒的新任务。')
  expect(screen.queryByText(/两次检查之间/)).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: '重新核验' }))
  const explanation = await screen.findByText(/两次检查之间/)
  expect(explanation).toHaveTextContent(/Crabot 启动的任务.*内存紧张.*暂停启动新任务.*短时.*资源/)
})

it('refuses a mixed system and user preference report', async () => {
  request.mockResolvedValue({ ...status, user_sandbox: {
    platform: 'linux', desired_policy: 'disabled', running_policy: 'disabled', settings_revision: 9, owner_verification: 'available',
  } })
  render(<ExecutionProtectionCard />)
  expect(await screen.findByText('当前执行保护状态暂无法核验')).toBeVisible()
  expect(screen.queryByRole('alert')).toBeNull()
})

it('shows the risks before submitting a user sandbox opt-out, then refreshes the saved policy', async () => {
  const user: ExecutionProtectionStatus = {
    ...status, deployment_mode: 'user', state: 'ready', reason_codes: [],
    user_sandbox: {
      platform: 'darwin', desired_policy: 'enabled', running_policy: 'enabled', settings_revision: 3, owner_verification: 'available',
    },
  }
  request.mockResolvedValueOnce(user)
    .mockResolvedValueOnce({ desired_policy: 'disabled', settings_revision: 4, restart_required: true })
    .mockResolvedValueOnce({ ...user, user_sandbox: { ...user.user_sandbox, desired_policy: 'disabled', settings_revision: 4 } })
  const { container } = render(<ExecutionProtectionCard />)
  // Click as soon as the status first enables the button, before any deferred cleanup.
  const observer = new MutationObserver(() => {
    const button = screen.queryByRole('button', { name: '关闭沙盒…' })
    if (!button) return
    observer.disconnect()
    fireEvent.click(button)
  })
  observer.observe(container, { childList: true, subtree: true })
  try {
    expect(await screen.findByText(/任务可能读取该账号可访问的文件、登录状态和凭据/)).toBeVisible()
  } finally { observer.disconnect() }
  expect(request).toHaveBeenCalledTimes(1)
  fireEvent.click(screen.getByRole('button', { name: '保持开启（推荐）' }))
  expect(request).toHaveBeenCalledTimes(1)
  fireEvent.click(screen.getByRole('button', { name: '关闭沙盒…' }))
  fireEvent.click(screen.getByRole('button', { name: '了解风险，关闭沙盒' }))
  expect(await screen.findByText('已保存关闭沙盒，重启 Crabot 后生效。')).toBeVisible()
  expect(request.mock.calls[1][0]).toBe('/execution-protection/user/setting')
  expect(JSON.parse(request.mock.calls[1][2].body)).toEqual({ desired_policy: 'disabled', expected_revision: 3 })
  expect(screen.queryByRole('alert')).toBeNull()
})

it.each([false, true])('revokes the request on pagehide and reads the actual revision on cache restore (committed=%s)', async committed => {
  const policy = { platform: 'darwin', desired_policy: 'enabled', running_policy: 'enabled', settings_revision: 3, owner_verification: 'available' } as const
  const personal = { ...status, deployment_mode: 'user', state: 'ready', reason_codes: [], user_sandbox: policy }
  let reply!: (value: unknown) => void
  request.mockResolvedValueOnce(personal)
    .mockReturnValueOnce(new Promise(resolve => { reply = resolve }))
    .mockResolvedValueOnce(committed
      ? { ...personal, user_sandbox: { ...policy, desired_policy: 'disabled', settings_revision: 4 } }
      : personal)
  render(<ExecutionProtectionCard />)
  fireEvent.click(await screen.findByRole('button', { name: '关闭沙盒…' }))
  fireEvent.click(screen.getByRole('button', { name: '了解风险，关闭沙盒' }))
  const signal = request.mock.calls[1][2].signal as AbortSignal
  fireEvent(window, new Event('pagehide'))
  expect(signal.aborted).toBe(true)
  fireEvent(window, Object.assign(new Event('pageshow'), { persisted: true }))
  const next = await screen.findByRole('button', { name: committed ? '重新开启沙盒' : '关闭沙盒…' })
  await waitFor(() => expect(next).toBeEnabled())
  expect(screen.queryByRole('dialog')).toBeNull()
  reply({ desired_policy: 'disabled', settings_revision: 4, restart_required: true })
  await Promise.resolve()
  expect(screen.queryByText('已保存关闭沙盒，重启 Crabot 后生效。') !== null).toBe(committed)
  expect(request.mock.calls.map(([route]) => route)).toEqual([
    '/execution-protection/status', '/execution-protection/user/setting', '/execution-protection/status',
  ])
})

it.each([
  [new ClientError('forbidden', 'private response', 403, { code: 'FORBIDDEN', message: 'private response' }), '本次设置未获得授权'],
  [new ClientError('conflict', 'private response', 409, { code: 'NOT_READY' }), '当前无法提交设置'],
  [new ClientError('http', 'private response', 503, { code: 'SERVICE_UNAVAILABLE' }), '本机沙盒设置服务暂不可用'],
  [new ClientError('http', 'private response', 503, { code: 'UNEXPECTED' }), '本次请求没有返回可核实的保存结果'],
  [new ClientError('conflict', 'private response', 409, { code: 'OUTCOME_UNKNOWN' }), '本次请求没有返回可核实的保存结果'],
  [new ClientError('timeout', 'private response'), '本次请求没有返回可核实的保存结果'],
  [new ClientError('conflict', 'private response', 409, { code: 'FORBIDDEN' }), '本次请求没有返回可核实的保存结果'],
] as const)('keeps a specific safe recovery step after an unsuccessful setting change (%s)', async (failure, expected) => {
  const active: ExecutionProtectionStatus = {
    ...status, deployment_mode: 'user', state: 'ready', reason_codes: [],
    user_sandbox: { platform: 'linux', desired_policy: 'enabled', running_policy: 'enabled', settings_revision: 3, owner_verification: 'available' },
  }
  request.mockResolvedValueOnce(active).mockRejectedValueOnce(failure).mockResolvedValueOnce(active)
  render(<ExecutionProtectionCard />)
  fireEvent.click(await screen.findByRole('button', { name: '关闭沙盒…' }))
  fireEvent.click(screen.getByRole('button', { name: '了解风险，关闭沙盒' }))
  const error = await screen.findByRole('alert')
  expect(error).toHaveTextContent(expected)
  expect(error).toHaveTextContent('核对')
  expect(screen.queryByText(/private response/)).toBeNull()
  expect(await screen.findByText('基础执行保护已就绪')).toBeVisible()
  expect(request.mock.calls.map(([path]) => path)).toEqual([
    '/execution-protection/status', '/execution-protection/user/setting', '/execution-protection/status',
  ])
})

it('discards the last personal setting during a fresh read, explains a status service failure, and recovers by GET alone', async () => {
  const personal: ExecutionProtectionStatus = {
    ...status, deployment_mode: 'user', reason_codes: ['BACKEND_UNAVAILABLE'],
    user_sandbox: { platform: 'linux', running_policy: 'enabled', desired_policy: 'disabled', settings_revision: 3, owner_verification: 'unavailable' },
  }
  let failRead!: (error: Error) => void
  request.mockResolvedValueOnce(personal)
    .mockImplementationOnce(() => new Promise((_resolve, reject) => { failRead = reject }))
    .mockResolvedValueOnce({ ...personal, reason_codes: ['PROFILE_UNQUALIFIED'],
      user_sandbox: { ...personal.user_sandbox, desired_policy: 'enabled', settings_revision: 4 } })

  render(<ExecutionProtectionCard />)
  const saved = '已保存关闭沙盒，重启 Crabot 后生效。'
  expect(await screen.findByText(saved)).toBeVisible()
  fireEvent.click(screen.getByRole('button', { name: '重新核验' }))
  expect(screen.getByRole('status')).toHaveTextContent('正在核验执行保护')
  expect(screen.queryByText(saved)).toBeNull()
  expect(screen.queryByRole('button', { name: '重新开启沙盒' })).toBeNull()
  expect(screen.queryByText('诊断详情')).toBeNull()

  failRead(new ClientError('http', 'private internal error', 503, { code: 'SERVICE_UNAVAILABLE' }))
  expect(await screen.findByText('当前执行保护状态暂无法核验')).toBeVisible()
  expect(screen.getByText(/管理后台已连接.*无法读取本实例的执行保护状态/))
    .toHaveTextContent(/重新核验.*复制脱敏诊断.*失败时间.*管理员/)
  expect(screen.queryByText(/请重新连接管理后台/)).toBeNull()
  fireEvent.click(screen.getByText('诊断详情'))
  const details = screen.getByText(/HTTP 503.*SERVICE_UNAVAILABLE/)
  expect(details).toBeVisible()
  expect(details).toHaveTextContent(/安装和启动服务.*Linux.*CPU、内存和进程数上限.*重新核验/)
  expect(details).not.toHaveTextContent(/已超限|RESOURCE_UNVERIFIED|BACKEND_UNAVAILABLE/)
  expect(screen.queryByText(/设置修订/)).toBeNull()
  expect(screen.queryByText(/private internal error|已保存关闭沙盒|基础执行保护已就绪/)).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: '重新核验' }))
  expect(await screen.findByText('当前发行或宿主的保护配置待核验')).toBeVisible()
  expect(screen.queryByText(saved)).toBeNull()
  expect(screen.getByText(/本人验证暂不可用/)).toBeVisible()
  expect(request.mock.calls.map(([path, , options]) => [path, options.method ?? 'GET'])).toEqual(
    Array.from({ length: 3 }, () => ['/execution-protection/status', 'GET']))
})

it('gives a mode-neutral next step when the current installation cannot be read', async () => {
  request.mockRejectedValueOnce(new Error('private socket'))
  render(<ExecutionProtectionCard />)
  expect(await screen.findByText('当前执行保护状态暂无法核验')).toBeVisible()
  expect(screen.getByText(/重新连接管理后台/)).toBeVisible()
  expect(screen.queryByText(/未能确定原因.*复制脱敏诊断.*系统管理员/)).toBeNull()
})
