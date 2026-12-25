import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, expect, it, vi } from 'vitest'
import { ProviderDrawerCreate } from './ProviderDrawerCreate'

const mocks = vi.hoisted(() => ({
  list: vi.fn(),
  importVendor: vi.fn(),
  validateDraft: vi.fn(),
  createProvider: vi.fn(),
  error: vi.fn(),
  success: vi.fn(),
}))
vi.mock('../../contexts/ToastContext', () => ({ useToast: () => ({ error: mocks.error, success: mocks.success }) }))
vi.mock('../../services/provider', () => ({
  providerService: {
    listPresetVendors: mocks.list,
    importFromVendor: mocks.importVendor,
    validateDraftProvider: mocks.validateDraft,
    createProvider: mocks.createProvider,
  },
}))
const vendors = [
  { id: 'openai', name: 'OpenAI', endpoint: 'https://api.openai.com/v1' },
  { id: 'dashscope', name: '阿里云百炼', endpoint: 'https://dashscope.aliyuncs.com' },
  { id: 'dashscope-coding', name: '百炼 Coding Plan', endpoint: 'https://coding.example' },
  { id: 'wowpy', name: '小栖科技', endpoint: 'https://token.wowpy.cn/v1', api_key_help_url: 'https://token.wowpy.cn/' },
  { id: 'ollama', name: 'Ollama', endpoint: 'http://localhost:11434/v1' },
]
beforeEach(() => { vi.clearAllMocks(); mocks.list.mockResolvedValue({ items: vendors }); mocks.importVendor.mockResolvedValue({ provider: { id: 'created' } }) })

it('shows local provider logos and omits only the retired new-provider choice', async () => {
  render(<ProviderDrawerCreate onCreated={vi.fn()} onCancel={vi.fn()} />)
  expect(await screen.findByRole('button', { name: /阿里云百炼/ })).toBeInTheDocument()
  expect(screen.queryByText('百炼 Coding Plan')).toBeNull()
  expect(screen.getByAltText('OpenAI Logo')).toHaveAttribute('src', '/assets/vendors/openai.svg')
  expect(screen.queryByLabelText('API Key')).toBeNull()
  expect(mocks.importVendor).not.toHaveBeenCalled()
})

it('requires explicit credentials and clears them when selecting a different provider', async () => {
  render(<ProviderDrawerCreate onCreated={vi.fn()} onCancel={vi.fn()} />)
  fireEvent.click(await screen.findByRole('button', { name: /OpenAI/ }))
  fireEvent.change(screen.getByLabelText('API Key'), { target: { value: 'fixture-key' } })
  fireEvent.click(screen.getByRole('button', { name: '重新选择供应商' }))
  fireEvent.click(screen.getByRole('button', { name: /阿里云百炼/ }))
  expect(screen.getByLabelText('API Key')).toHaveValue('')
  expect(mocks.importVendor).not.toHaveBeenCalled()
})

it('connects a local Ollama service without requiring a real credential', async () => {
  const created = vi.fn()
  render(<ProviderDrawerCreate onCreated={created} onCancel={vi.fn()} />)
  fireEvent.click((await screen.findByAltText('Ollama Logo')).closest('button')!)
  fireEvent.click(screen.getByRole('button', { name: '导入' }))
  await waitFor(() => expect(created).toHaveBeenCalledWith('created'))
  expect(mocks.importVendor).toHaveBeenCalledWith('ollama', 'ollama', undefined)
})

it('renders wowpy png logo and api key help link', async () => {
  render(<ProviderDrawerCreate onCreated={vi.fn()} onCancel={vi.fn()} />)
  const logo = await screen.findByAltText('小栖科技 Logo')
  expect(logo).toHaveAttribute('src', '/assets/vendors/wowpy.png')
  fireEvent.click(logo.closest('button')!)
  const helpLink = screen.getByRole('link', { name: 'https://token.wowpy.cn/' })
  expect(helpLink).toHaveAttribute('href', 'https://token.wowpy.cn/')
  expect(screen.getByLabelText('API Key')).toBeInTheDocument()
})

it('validates and submits optional max_concurrency on preset and manual forms', async () => {
  const created = vi.fn()
  mocks.validateDraft.mockResolvedValueOnce({ success: true, latency_ms: 12 })
  mocks.createProvider.mockResolvedValueOnce({ id: 'manual-created' })
  render(<ProviderDrawerCreate onCreated={created} onCancel={vi.fn()} />)

  fireEvent.click(await screen.findByRole('button', { name: /OpenAI/ }))
  fireEvent.change(screen.getByLabelText('API Key'), { target: { value: 'sk-1' } })
  fireEvent.change(screen.getByLabelText('最大并发请求数（可选）'), { target: { value: '0' } })
  expect(screen.getByText('请输入 1 到 64 之间的整数')).toBeInTheDocument()
  expect(screen.getByRole('button', { name: '导入' })).toBeDisabled()

  fireEvent.change(screen.getByLabelText('最大并发请求数（可选）'), { target: { value: '6' } })
  fireEvent.click(screen.getByRole('button', { name: '导入' }))
  await waitFor(() => expect(mocks.importVendor).toHaveBeenCalledWith('openai', 'sk-1', undefined, 6))

  fireEvent.click(screen.getByRole('button', { name: /手动配置/ }))
  fireEvent.change(screen.getByPlaceholderText('例如: My OpenAI'), { target: { value: 'Relay' } })
  fireEvent.change(screen.getByPlaceholderText('例如: https://api.openai.com/v1'), { target: { value: 'https://relay.example/v1' } })
  fireEvent.change(screen.getByLabelText(/API Key/), { target: { value: 'sk-manual' } })
  fireEvent.change(screen.getByLabelText('最大并发请求数（可选）'), { target: { value: '8' } })
  fireEvent.change(screen.getByPlaceholderText(/gpt-4o/), { target: { value: 'gpt-4o' } })
  fireEvent.click(screen.getByRole('button', { name: '验证并创建' }))

  await waitFor(() => expect(created).toHaveBeenCalledWith('manual-created'))
  expect(mocks.validateDraft).toHaveBeenCalledWith(expect.objectContaining({ max_concurrency: 8 }))
  expect(mocks.createProvider).toHaveBeenCalledWith(expect.objectContaining({ max_concurrency: 8 }))
})
