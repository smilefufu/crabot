import { describe, expect, it, vi } from 'vitest'
import type { ReactNode } from 'react'
import { render, screen } from '@testing-library/react'
import { ToastProvider } from '../../contexts/ToastContext'
import { api } from '../../services/api'
import { scheduleService } from '../../services/schedule'
import type { Schedule } from '../../types'
import {
  buildScheduleTargetSession,
  buildScheduleUpdateData,
  formatScriptDeliveryLabel,
  ScheduleList,
  formToPayload,
  scheduleToForm,
} from './ScheduleList'

vi.mock('../../services/api', () => ({ api: { get: vi.fn() } }))

vi.mock('../../components/Layout/MainLayout', () => ({ MainLayout: ({ children }: { children: ReactNode }) => children }))

const SCRIPT_SCHEDULE: Schedule = {
  id: 'schedule-1',
  name: '检查状态',
  enabled: true,
  trigger: { type: 'interval', seconds: 300 },
  script: {
    source: 'echo ok',
    source_sha256: 'abc123',
    timeout_seconds: 45,
    deliver_result: true,
  },
  target_session: { channel_id: 'feishu-1', session_id: 'session-1', type: 'private' },
  execution_count: 0,
  created_at: '2026-09-01T00:00:00.000Z',
  updated_at: '2026-09-01T00:00:00.000Z',
}

it('labels a due instruction as accepted while its execution is still unconfirmed', async () => {
  const occurrence: Schedule = {
    ...SCRIPT_SCHEDULE, script: undefined, task_template: { title: '检查状态', description: '', priority: 'normal', tags: [] },
    enabled: false, trigger: { type: 'once', execute_at: '2026-09-01T02:00:00.000Z' }, execution_count: 1,
    last_triggered_at: '2026-09-01T02:00:00.000Z',
  }
  vi.mocked(api.get).mockImplementation(async url => ({ items: url.startsWith('/schedules') ? [occurrence] : [] }))
  try {
    render(<ToastProvider><ScheduleList /></ToastProvider>)
    const label = await screen.findByText('已受理次数')
    expect(label.parentElement).toHaveTextContent('已受理次数1')
    expect(screen.queryByText('执行次数')).toBeNull()
  } finally {
    vi.mocked(api.get).mockReset()
  }
})

describe('buildScheduleTargetSession', () => {
  it('preserves existing platform_session_id when sessions are not loaded during edit', () => {
    expect(buildScheduleTargetSession(
      { targetChannelId: 'wechat-1', targetSessionId: 'stable-1', targetSessionType: 'group' },
      [],
      { channel_id: 'wechat-1', session_id: 'stable-1', platform_session_id: '12345@chatroom', type: 'group' },
    )).toEqual({
      channel_id: 'wechat-1',
      session_id: 'stable-1',
      platform_session_id: '12345@chatroom',
      type: 'group',
    })
  })

  it('does not carry platform_session_id when user changes target session', () => {
    expect(buildScheduleTargetSession(
      { targetChannelId: 'wechat-1', targetSessionId: 'stable-2', targetSessionType: 'group' },
      [],
      { channel_id: 'wechat-1', session_id: 'stable-1', platform_session_id: '12345@chatroom', type: 'group' },
    )).toEqual({
      channel_id: 'wechat-1',
      session_id: 'stable-2',
      type: 'group',
    })
  })
})

describe('script Schedule form', () => {
  it('loads source only through the explicit get query', async () => {
    vi.mocked(api.get).mockResolvedValueOnce({ schedule: SCRIPT_SCHEDULE })

    await scheduleService.get('schedule-1', true)

    expect(api.get).toHaveBeenCalledWith('/schedules/schedule-1?include_script_source=true')
  })

  it('maps script fields and never includes target in an edit payload', () => {
    const form = scheduleToForm(SCRIPT_SCHEDULE)
    const update = buildScheduleUpdateData({ ...form, scriptSource: 'echo changed' }, SCRIPT_SCHEDULE)

    expect(update).toMatchObject({
      script: { source: 'echo changed', timeout_seconds: 45, deliver_result: true },
    })
    expect(update).not.toHaveProperty('target_session')
    expect(JSON.stringify(update)).not.toContain('abc123')
  })

  it('atomically replaces script with instruction content', () => {
    const form = scheduleToForm(SCRIPT_SCHEDULE)
    const update = buildScheduleUpdateData({
      ...form,
      contentType: 'instruction',
      taskTitle: '查看 Worker 状态',
    }, SCRIPT_SCHEDULE)

    expect(update).toMatchObject({
      task_template: { title: '查看 Worker 状态' },
      script: null,
    })
  })

  it('round-trips scriptDeliveryMode across none, always, non_empty, on_error, and legacy schedules', () => {
    const legacyAlways = scheduleToForm(SCRIPT_SCHEDULE)
    expect(legacyAlways.scriptDeliveryMode).toBe('always')
    expect(formToPayload(legacyAlways, []).script).toEqual({
      source: 'echo ok',
      timeout_seconds: 45,
      deliver_result: true,
      deliver_condition: 'always',
    })

    const nonEmptyForm = scheduleToForm({
      ...SCRIPT_SCHEDULE,
      script: { ...SCRIPT_SCHEDULE.script!, deliver_result: true, deliver_condition: 'non_empty' },
    })
    expect(nonEmptyForm.scriptDeliveryMode).toBe('non_empty')
    expect(buildScheduleUpdateData(nonEmptyForm, SCRIPT_SCHEDULE).script).toEqual({
      source: 'echo ok',
      timeout_seconds: 45,
      deliver_result: true,
      deliver_condition: 'non_empty',
    })

    const onErrorForm = scheduleToForm({
      ...SCRIPT_SCHEDULE,
      script: { ...SCRIPT_SCHEDULE.script!, deliver_result: true, deliver_condition: 'on_error' },
    })
    expect(onErrorForm.scriptDeliveryMode).toBe('on_error')
    expect(formToPayload(onErrorForm, []).script).toEqual({
      source: 'echo ok',
      timeout_seconds: 45,
      deliver_result: true,
      deliver_condition: 'on_error',
    })

    const noneForm = scheduleToForm({
      ...SCRIPT_SCHEDULE,
      script: { ...SCRIPT_SCHEDULE.script!, deliver_result: false },
    })
    expect(noneForm.scriptDeliveryMode).toBe('none')
    expect(formToPayload(noneForm, []).script).toEqual({
      source: 'echo ok',
      timeout_seconds: 45,
      deliver_result: false,
    })
  })

  it('formats script delivery summary labels including legacy fallback', () => {
    expect(formatScriptDeliveryLabel({ deliver_result: false })).toBe('不投递')
    expect(formatScriptDeliveryLabel({ deliver_result: true })).toBe('投递(始终)')
    expect(formatScriptDeliveryLabel({ deliver_result: true, deliver_condition: 'always' })).toBe('投递(始终)')
    expect(formatScriptDeliveryLabel({ deliver_result: true, deliver_condition: 'non_empty' })).toBe('投递(非空/异常)')
    expect(formatScriptDeliveryLabel({ deliver_result: true, deliver_condition: 'on_error' })).toBe('投递(仅异常)')
  })
})
