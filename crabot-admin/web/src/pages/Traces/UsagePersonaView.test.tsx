import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import i18n from '../../i18n'
import { UsagePersonaView } from './UsagePersonaView'
import { agentObservabilityService, type HarnessUsageSummary } from '../../services/agent-observability'

const SAMPLE_SUMMARY: HarnessUsageSummary = {
  window: {
    period: '30d',
    start_date: '2026-11-26',
    end_date: '2026-12-25',
    timezone: 'Asia/Shanghai',
    generated_at: '2026-12-25T12:00:00.000Z',
  },
  totals: {
    total_tokens: 185400,
    input_tokens: 65000,
    output_tokens: 15400,
    cache_read_tokens: 100000,
    cache_creation_tokens: 5000,
    cache_hit_rate: 0.5882,
    call_count: 18,
    tool_call_count: 24,
    active_days: 6,
    longest_streak_days: 4,
    current_streak_days: 3,
    total_duration_ms: 92000,
    precision: {
      exact_tokens: 165400,
      estimated_tokens: 20000,
      exact_calls: 15,
      estimated_calls: 3,
      exact_token_ratio: 0.8921,
      exact_call_ratio: 0.8333,
      has_estimated: true,
    },
  },
  by_model: [
    {
      model_id: 'gemini-3.8-flash-high',
      provider_id: 'p1',
      provider_name: 'Local Antigravity Gateway',
      format: 'openai',
      total_tokens: 165400,
      input_tokens: 50000,
      output_tokens: 10400,
      cache_read_tokens: 100000,
      cache_creation_tokens: 5000,
      call_count: 15,
      exact_calls: 15,
      estimated_calls: 0,
      tool_call_count: 20,
      share_ratio: 0.8921,
    },
    {
      model_id: 'custom-relay-no-usage',
      provider_id: 'p2',
      provider_name: 'Custom Relay',
      format: 'openai',
      total_tokens: 20000,
      input_tokens: 15000,
      output_tokens: 5000,
      cache_read_tokens: 0,
      cache_creation_tokens: 0,
      call_count: 3,
      exact_calls: 0,
      estimated_calls: 3,
      tool_call_count: 4,
      share_ratio: 0.1079,
    },
  ],
  by_actor: [
    {
      actor_kind: 'builtin_worker',
      total_tokens: 120000,
      input_tokens: 40000,
      output_tokens: 10000,
      cache_read_tokens: 70000,
      cache_creation_tokens: 0,
      call_count: 10,
      tool_call_count: 18,
      share_ratio: 0.6472,
    },
    {
      actor_kind: 'manager',
      total_tokens: 60400,
      input_tokens: 20000,
      output_tokens: 5400,
      cache_read_tokens: 30000,
      cache_creation_tokens: 5000,
      call_count: 6,
      tool_call_count: 6,
      share_ratio: 0.3258,
    },
    {
      actor_kind: 'memory',
      total_tokens: 5000,
      input_tokens: 5000,
      output_tokens: 0,
      cache_read_tokens: 0,
      cache_creation_tokens: 0,
      call_count: 2,
      tool_call_count: 0,
      share_ratio: 0.027,
    },
  ],
  by_channel: [
    { channel_platform: 'admin-web', total_tokens: 185400, call_count: 18, share_ratio: 1 },
  ],
  daily_series: [
    {
      date: '2026-12-24',
      // Peak day with 99% exact + 1% estimated — stacked bar heights must NOT exceed 100%!
      total_tokens: 165400,
      exact_tokens: 164400,
      estimated_tokens: 1000,
      input_tokens: 50000,
      output_tokens: 10400,
      cache_read_tokens: 100000,
      call_count: 15,
      tool_call_count: 20,
    },
    {
      date: '2026-12-25',
      total_tokens: 20000,
      exact_tokens: 0,
      estimated_tokens: 20000,
      input_tokens: 15000,
      output_tokens: 5000,
      cache_read_tokens: 0,
      call_count: 3,
      tool_call_count: 4,
    },
  ],
  hourly_rhythm: Array.from({ length: 24 }, (_, hour) => ({
    hour,
    total_tokens: hour === 23 ? 185400 : 0,
    call_count: hour === 23 ? 18 : 0,
  })),
  persona: {
    archetype: 'commander',
    rhythm_slot: 'late_night',
    peak_hour: 23,
    peak_window: '23:00-01:00',
    delegation_ratio: 0.6472,
    cache_reuse_ratio: 0.5882,
    tool_density: 1.33,
    avg_tokens_per_call: 10300,
    primary_model: 'gemini-3.8-flash-high',
    primary_actor: 'builtin_worker',
    active_model_count: 2,
  },
}

describe('UsagePersonaView', () => {
  let previousLanguage: string

  beforeEach(() => {
    previousLanguage = i18n.language
    vi.restoreAllMocks()
  })

  afterEach(async () => {
    if (i18n.language !== previousLanguage) {
      await i18n.changeLanguage(previousLanguage)
    }
  })

  it('renders dual-track metrics, clamps stacked daily bar heights to <= 100%, supports manual recalculate and custom date ranges', async () => {
    const getSpy = vi
      .spyOn(agentObservabilityService, 'getHarnessUsage')
      .mockResolvedValue(SAMPLE_SUMMARY)
    const recalcSpy = vi
      .spyOn(agentObservabilityService, 'recalculateHarnessUsage')
      .mockResolvedValue({
        added_from_traces: 3,
        added_from_external_workers: 1,
        memory_records_loaded: 2,
        total_records: 24,
        duration_ms: 42,
      })

    const { container } = render(<UsagePersonaView />)

    await waitFor(() => {
      expect(screen.getAllByText('gemini-3.8-flash-high').length).toBeGreaterThan(0)
    })

    expect(getSpy).toHaveBeenCalledWith({ period: '30d' })
    expect(screen.getByText('185.4K')).toBeTruthy()
    expect(screen.getByText('58.8%')).toBeTruthy()
    expect(screen.getByText('Local Antigravity Gateway')).toBeTruthy()
    expect(screen.getByText('custom-relay-no-usage')).toBeTruthy()
    expect(screen.getByText('23:00-01:00')).toBeTruthy()

    // Peak day stacked bar invariant: exact + estimated height <= 100%
    const firstDailyTrack = container.querySelectorAll('.usage-bars__track')[0]
    const segments = Array.from(firstDailyTrack.querySelectorAll<HTMLElement>('[style*="height"]'))
    expect(segments).toHaveLength(2)
    const totalPct = segments.reduce((sum, el) => sum + Number.parseFloat(el.style.height), 0)
    expect(totalPct).toBeLessThanOrEqual(100)

    // Trigger manual historical recalculation
    const recalcBtn = screen.getByRole('button', { name: /从历史数据重算|Recalculate from history/i })
    fireEvent.click(recalcBtn)
    await waitFor(() => {
      expect(recalcSpy).toHaveBeenCalledTimes(1)
      expect(getSpy).toHaveBeenCalledTimes(2)
    })

    // Switch to custom start/end date range
    const startInput = screen.getByLabelText(/起始日期|Custom start date/i)
    const endInput = screen.getByLabelText(/结束日期|Custom end date/i)
    fireEvent.change(startInput, { target: { value: '2026-12-01' } })
    fireEvent.change(endInput, { target: { value: '2026-12-25' } })

    await waitFor(() => {
      expect(getSpy).toHaveBeenLastCalledWith({
        period: 'custom',
        start: '2026-12-01',
        end: '2026-12-25',
      })
    })
  })

  it('renders cleanly in English locale with memory actor and zero stray CJK characters', async () => {
    await i18n.changeLanguage('en')
    vi.spyOn(agentObservabilityService, 'getHarnessUsage').mockResolvedValue(SAMPLE_SUMMARY)

    const { container } = render(<UsagePersonaView />)
    await waitFor(() => {
      expect(screen.getByText('Total Harness Tokens')).toBeTruthy()
    })
    expect(screen.getByText('Orchestrator Commander')).toBeTruthy()
    expect(screen.getByText('Memory Module')).toBeTruthy()
    expect(/[\u4e00-\u9fff]/.test(container.textContent ?? '')).toBe(false)
  })
})
