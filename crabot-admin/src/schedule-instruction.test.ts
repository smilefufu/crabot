import { describe, expect, it } from 'vitest'
import type { Schedule } from './types.js'
import { renderScheduleInstruction } from './schedule-instruction.js'

const now = new Date('2026-07-10T23:04:05.678Z')
const schedule: Schedule = {
  id: 'schedule-qa', name: 'Weekly report', enabled: true, execution_count: 0,
  trigger: { type: 'interval', seconds: 60 },
  created_at: '2026-01-12T10:00:00.000Z', updated_at: '2026-01-12T10:00:00.000Z',
}

describe('renderScheduleInstruction', () => {
  it('renders the original title, description and nested input using one supplied instant', () => {
    const template = {
      type: 'memory_maintenance',
      title: '{{schedule_name}} {{date}} {{date}}',
      description: '{{time}} | {{datetime}} | {{watermark}}',
      priority: 'high' as const,
      input: { '{{date}}': ['{{schedule_name}}', { value: '{{datetime}}', extra: [null, false, 0] }] },
      tags: ['{{date}}'],
    }
    const watermark = '2026-02-10T12:00:00.000Z'
    const result = renderScheduleInstruction({ ...schedule, watermark, task_template: template }, now)
    expect(result).toStrictEqual({
      title: 'Weekly report 2026-07-10 2026-07-10',
      description: `${now.toTimeString().slice(0, 8)} | 2026-07-10T23:04:05.678Z | ${watermark}`,
      priority: 'high',
      input: { '{{date}}': ['Weekly report', { value: '2026-07-10T23:04:05.678Z', extra: [null, false, 0] }] },
      tags: ['{{date}}'],
    })
    expect(template.input['{{date}}'][0]).toBe('{{schedule_name}}')
  })

  it('uses the original creation time for a missing watermark and an empty description by default', () => {
    const template = { title: '{{watermark}} {{other}}', priority: 'normal' as const, tags: [] }
    const result = renderScheduleInstruction({ ...schedule, task_template: template }, now)
    expect(result).toStrictEqual({
      title: schedule.created_at + ' {{other}}', description: '', priority: 'normal', input: undefined, tags: [],
    })
    expect(JSON.parse(JSON.stringify(result))).not.toHaveProperty('input')
  })

  it('provides no instruction fields for the script branch', () => {
    const script = { source: 'echo {{date}}', source_sha256: '0'.repeat(64), timeout_seconds: 10, deliver_result: false }
    expect(renderScheduleInstruction({ ...schedule, script }, now)).toBeUndefined()
    expect(script.source).toBe('echo {{date}}')
  })
})
