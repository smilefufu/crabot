import type { Schedule } from './types.js'

export function renderScheduleInstruction(schedule: Schedule, now: Date) {
  const template = schedule.task_template
  if (!template) return undefined

  const replaceVars = (text: string): string =>
    text
      .replace(/\{\{date\}\}/g, now.toISOString().slice(0, 10))
      .replace(/\{\{time\}\}/g, now.toTimeString().slice(0, 8))
      .replace(/\{\{datetime\}\}/g, now.toISOString())
      .replace(/\{\{schedule_name\}\}/g, schedule.name)
      .replace(/\{\{watermark\}\}/g, schedule.watermark ?? schedule.created_at)

  const renderTemplateValue = (value: unknown): unknown => {
    if (typeof value === 'string') return replaceVars(value)
    if (Array.isArray(value)) return value.map(renderTemplateValue)
    if (value && typeof value === 'object') {
      return Object.fromEntries(
        Object.entries(value as Record<string, unknown>).map(([key, nestedValue]) => [
          key,
          renderTemplateValue(nestedValue),
        ]),
      )
    }
    return value
  }

  return {
    title: replaceVars(template.title),
    description: replaceVars(template.description ?? ''),
    priority: template.priority,
    input: renderTemplateValue(template.input) as typeof template.input,
    tags: template.tags,
  }
}
