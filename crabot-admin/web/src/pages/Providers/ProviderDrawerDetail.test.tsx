import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import type { ModelProvider } from '../../types'
import { ProviderDrawerDetail } from './ProviderDrawerDetail'
import { providerService } from '../../services/provider'

vi.mock('../../contexts/ToastContext', () => ({
  useToast: () => ({ success: vi.fn(), error: vi.fn() }),
}))

vi.mock('../../services/provider', () => ({
  providerService: {
    updateProvider: vi.fn().mockResolvedValue({}),
  },
}))

const updateProvider = providerService.updateProvider as ReturnType<typeof vi.fn>

const provider: ModelProvider = {
  id: 'provider-1',
  name: 'OpenAI compatible',
  type: 'manual',
  format: 'openai',
  endpoint: 'https://example.com/v1',
  api_key: 'test-api-key',
  models: [
    { model_id: 'gpt-4o', display_name: 'GPT-4o', type: 'llm' },
    { model_id: 'gpt-image-1', display_name: 'GPT Image 1', type: 'image' },
  ],
  status: 'active',
  created_at: '2026-07-14T00:00:00.000Z',
  updated_at: '2026-07-14T00:00:00.000Z',
}

describe('ProviderDrawerDetail', () => {
  it('only renders the first-token speed test for chat models', () => {
    render(
      <ProviderDrawerDetail
        provider={provider}
        onEdit={vi.fn()}
        onDelete={vi.fn()}
        onRefresh={vi.fn()}
      />,
    )

    const llmRow = screen.getByText('gpt-4o').closest<HTMLElement>('.model-table-row')
    const imageRow = screen.getByText('gpt-image-1').closest<HTMLElement>('.model-table-row')

    expect(llmRow).not.toBeNull()
    expect(imageRow).not.toBeNull()
    expect(within(llmRow!).getByRole('button', { name: '测速' })).toBeInTheDocument()
    expect(within(imageRow!).queryByRole('button', { name: '测速' })).toBeNull()
  })

  it('displays default concurrency and supports editing presets and clearing to null', async () => {
    updateProvider.mockClear()
    const onRefresh = vi.fn()
    const { rerender } = render(
      <ProviderDrawerDetail
        provider={provider}
        onEdit={vi.fn()}
        onDelete={vi.fn()}
        onRefresh={onRefresh}
      />,
    )

    const trigger = screen.getByRole('button', { name: '默认 3' })
    fireEvent.click(trigger)
    fireEvent.click(screen.getByRole('button', { name: '5' }))

    await waitFor(() => {
      expect(updateProvider).toHaveBeenCalledWith('provider-1', { max_concurrency: 5 })
    })
    expect(onRefresh).toHaveBeenCalled()

    rerender(
      <ProviderDrawerDetail
        provider={{ ...provider, max_concurrency: 5 }}
        onEdit={vi.fn()}
        onDelete={vi.fn()}
        onRefresh={onRefresh}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: '5' }))
    fireEvent.click(screen.getByRole('button', { name: '清除' }))

    await waitFor(() => {
      expect(updateProvider).toHaveBeenCalledWith('provider-1', { max_concurrency: null })
    })
  })
})
