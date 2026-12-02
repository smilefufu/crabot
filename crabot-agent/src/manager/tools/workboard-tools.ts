import { defineTool } from '../../engine/index.js'
import type { ToolCallResult, ToolDefinition } from '../../engine/index.js'
import { formatWorkboardStaleDuration } from '../idle-review.js'
import type { ManagerKey } from '../types.js'
import {
  ManagerWorkboardStore,
  workboardCounts,
  type ArchivedWorkboardItem,
  type ManagerWorkboard,
  type WorkboardArchiveEntry,
  type WorkboardArchiveOutcome,
  type WorkboardItem,
  type WorkboardItemDraft,
  type WorkboardObjective,
  type WorkboardObjectiveDraft,
} from '../workboard-store.js'

const UUID_PATTERN_TEXT = '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
const UUID_PATTERN = new RegExp(UUID_PATTERN_TEXT)
const MAX_WORK_ITEM_IDS = 20
const WORKBOARD_SIZE_REMINDER_THRESHOLD = 30

const OBJECTIVE_SCHEMA = {
  type: 'object',
  properties: {
    title: { type: 'string', minLength: 1, maxLength: 200, description: '人类希望最终得到的结果' },
    completion_criteria: {
      type: 'array',
      minItems: 1,
      maxItems: 5,
      items: { type: 'string', minLength: 1 },
      description: '用于判断目标是否达成的可观察结果',
    },
  },
  required: ['title', 'completion_criteria'],
  additionalProperties: false,
} as const

const ITEM_SCHEMA = {
  type: 'object',
  properties: {
    title: { type: 'string', minLength: 1, maxLength: 200, description: '简短稳定的事项名，不把实时进度、commit 或结论写进标题' },
    status: { type: 'string', enum: ['ready', 'in_progress', 'blocked'] },
    project_root: { type: 'string', description: '供编排执行器参考的规范化项目根绝对路径；可以省略' },
    current_judgement: { type: 'string', minLength: 1, description: '当前管理结论（替换写最新判断，不追加时间戳流水、执行器 ID、文件路径或逐轮日志）；待开始时可以省略' },
    next_action: { type: 'string', minLength: 1, description: '主控下一步要协调、判断或确认的动作' },
    blocker: { type: 'string', minLength: 1, description: '仅已阻塞时填写一个需要介入的主要阻塞' },
  },
  required: ['title', 'status', 'next_action'],
  additionalProperties: false,
} as const

const OBJECTIVE_ID_SCHEMA = {
  type: 'string',
  pattern: UUID_PATTERN_TEXT,
  description: '来自 inspect_workboard 的目标内部标识，只用于精确定位',
} as const

const WORK_ITEM_ID_SCHEMA = {
  type: 'string',
  pattern: UUID_PATTERN_TEXT,
  description: '来自 inspect_workboard 的事项内部标识，只用于精确定位',
} as const

function output(value: unknown): ToolCallResult {
  return { output: JSON.stringify(value), isError: false }
}

function emptyObjectiveReminder(objective: Pick<WorkboardObjective, 'objective_id' | 'title'> | undefined) {
  return objective ? {
    system_reminder: {
      ...objective,
      message: `该目标已无当前事项。请结合最新的人类要求、已有结果及你最近对人类的答复，核实目标是否达成，并检查是否仍有未落实的后续工作。已达成或明确不再继续的目标，按实际结果归档；阶段目标完成不等于整体要求完成，仍需持续管理的工作保留在当前任务板中。

对你已提出的“下一步”，区分执行承诺与可选建议：已经承诺继续，或属于人类已要求且现有授权覆盖的工作，能够推进时应落实执行安排，不能只描述下一步便结束，也不要默认等待人类再次催促；确实受阻时保留具体阻塞。只是超出当前要求的可选建议，或确需人类作出新决定时，可以等待，但应向人类说清是在提出建议或等待决定，不把沉默当作同意。

需要向人类汇报或讨论的，按需沟通。不要仅因事项清空就认定目标完成，不为填补空目标而创建事项，不重复安排已有执行，也不为本次检查重复发送消息。`,
    },
  } : {}
}

function failure(prefix: string, error: unknown): ToolCallResult {
  const message = error instanceof Error ? error.message : String(error)
  return { output: `${prefix} 失败: ${message}`, isError: true }
}

function positiveInteger(value: unknown, fallback: number, maximum: number, field: string): number {
  if (value === undefined) return fallback
  if (!Number.isInteger(value) || (value as number) < 1 || (value as number) > maximum) {
    throw new Error(`${field} 必须是 1 至 ${maximum} 的整数`)
  }
  return value as number
}

function hasOnlyKeys(input: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(input).every((key) => allowed.includes(key))
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}

function compareUpdatedAt(left: string, right: string): number {
  const diff = Date.parse(left) - Date.parse(right)
  return Number.isFinite(diff) && diff !== 0 ? diff : compareText(left, right)
}

function sortItems(items: ReadonlyArray<WorkboardItem>): WorkboardItem[] {
  const statusOrder = { ready: 0, in_progress: 1, blocked: 2 } as const
  return [...items].sort((left, right) => (
    statusOrder[left.status] - statusOrder[right.status] || compareText(left.title, right.title)
  ))
}

function sortItemsByOldest(items: ReadonlyArray<WorkboardItem>): WorkboardItem[] {
  return [...items].sort((left, right) => (
    compareUpdatedAt(left.updated_at, right.updated_at) || compareText(left.work_item_id, right.work_item_id)
  ))
}

function sortObjectives(objectives: ReadonlyArray<WorkboardObjective>): WorkboardObjective[] {
  return [...objectives]
    .sort((left, right) => compareText(left.title, right.title))
    .map((objective) => ({ ...objective, work_items: sortItems(objective.work_items) }))
}

function sortObjectivesByOldest(objectives: ReadonlyArray<WorkboardObjective>): WorkboardObjective[] {
  return objectives
    .map((objective) => {
      const workItems = sortItemsByOldest(objective.work_items)
      const earliest = workItems[0]?.updated_at ?? objective.updated_at
      return { objective: { ...objective, work_items: workItems }, earliest }
    })
    .sort((left, right) => (
      compareUpdatedAt(left.earliest, right.earliest) || compareText(left.objective.title, right.objective.title)
    ))
    .map(({ objective }) => objective)
}

function projectSummaryObjective(objective: WorkboardObjective) {
  return {
    objective_id: objective.objective_id,
    title: objective.title,
    completion_criteria: objective.completion_criteria,
    updated_at: objective.updated_at,
    total_work_items: objective.work_items.length,
    work_items: objective.work_items.map((item) => ({
      work_item_id: item.work_item_id,
      title: item.title,
      status: item.status,
      updated_at: item.updated_at,
      ...(item.project_root ? { project_root: item.project_root } : {}),
    })),
  }
}

function parseWorkItemIds(value: unknown): string[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > MAX_WORK_ITEM_IDS) {
    throw new Error(`work_item_ids 必须是包含 1 至 ${MAX_WORK_ITEM_IDS} 个事项 ID 的数组`)
  }
  const unique: string[] = []
  const seen = new Set<string>()
  for (const entry of value) {
    if (typeof entry !== 'string' || !UUID_PATTERN.test(entry)) {
      throw new Error('work_item_ids 的每项必须是合法 UUID')
    }
    if (!seen.has(entry)) {
      seen.add(entry)
      unique.push(entry)
    }
  }
  return unique
}

function workboardSizeReminder(board: ManagerWorkboard, nowMs: number) {
  const items = board.objectives.flatMap((objective) => objective.work_items)
  if (items.length < WORKBOARD_SIZE_REMINDER_THRESHOLD) return {}
  let oldest = items[0]!
  for (const candidate of items.slice(1)) {
    if (compareUpdatedAt(candidate.updated_at, oldest.updated_at) < 0) oldest = candidate
  }
  const ageText = formatWorkboardStaleDuration(Math.max(0, nowMs - Date.parse(oldest.updated_at)))
  return {
    system_reminder: {
      current_work_items: items.length,
      oldest_updated_at: oldest.updated_at,
      message: `当前任务板已有 ${items.length} 条活跃事项（最早未更新于 ${ageText} 前）。任务板是轻量管理摘要，请及时用 inspect_workboard(detail="summary", sort="oldest_updated") 核查，优先归档已完成、交付转外部等待复验、已并入其它项或不再需要主控跟进的事项；本提醒不阻断当前保存。`,
    },
  }
}

function sortArchive(entries: ReadonlyArray<WorkboardArchiveEntry>): WorkboardArchiveEntry[] {
  return [...entries].sort((left, right) => (
    compareText(right.archived_at, left.archived_at) || compareText(left.title, right.title)
  ))
}

function itemText(item: WorkboardItem): string[] {
  return [
    item.title,
    ...(item.project_root ? [item.project_root] : []),
    ...(item.current_judgement ? [item.current_judgement] : []),
    item.next_action,
    ...(item.blocker ? [item.blocker] : []),
  ]
}

function matchesObjective(objective: WorkboardObjective, needle: string): boolean {
  return [objective.title, ...objective.completion_criteria, ...objective.work_items.flatMap(itemText)]
    .some((value) => value.toLowerCase().includes(needle))
}

function matchesArchive(entry: WorkboardArchiveEntry, needle: string): boolean {
  const values = 'objective' in entry
    ? [...itemText(entry), entry.objective.title, ...entry.objective.completion_criteria]
    : [entry.title, ...entry.completion_criteria]
  return values.some((value) => value.toLowerCase().includes(needle))
}

function objectiveHeader(objective: WorkboardObjective): Omit<WorkboardObjective, 'work_items'> {
  const { work_items: _items, ...header } = objective
  return header
}

function objectiveForItem(
  objectives: ReadonlyArray<WorkboardObjective>,
  workItemId: string,
): Pick<WorkboardObjective, 'objective_id' | 'title'> {
  const objective = objectives.find((entry) => entry.work_items.some((item) => item.work_item_id === workItemId))
  if (!objective) throw new Error(`修改后的事项不在当前目标中: ${workItemId}`)
  return { objective_id: objective.objective_id, title: objective.title }
}

function pagination(page: number, pageSize: number, totalItems: number) {
  return {
    page,
    page_size: pageSize,
    total_items: totalItems,
    total_pages: Math.ceil(totalItems / pageSize),
  }
}

export function buildWorkboardTools(deps: {
  readonly store: ManagerWorkboardStore
  readonly managerKey: ManagerKey
  readonly now?: () => number
}): ToolDefinition[] {
  const inspect = defineTool({
    name: 'inspect_workboard',
    description: '按需查看本会话的当前目标及其事项，或查看归档快照。事项较多时优先用 detail="summary"（可配 sort="oldest_updated"）先看全貌，再用 work_item_ids 精准读取所需正文。字面过滤只缩小候选，不判断语义归属。',
    inputSchema: {
      type: 'object',
      properties: {
        view: { type: 'string', enum: ['active', 'archive'], description: '默认 active；归档必须显式选择 archive' },
        query: { type: 'string', description: '在目标、完成条件和事项管理摘要中做不区分大小写的字面过滤' },
        detail: { type: 'string', enum: ['full', 'summary'], description: '仅 active 有效，默认 full；summary 仅返回 ID/标题/状态/更新时间/project_root，省上下文但不解除管理员未读限制' },
        sort: { type: 'string', enum: ['default', 'oldest_updated'], description: '仅 active 有效，默认 default；oldest_updated 按事项 updated_at 从早到晚排序' },
        work_item_ids: {
          type: 'array',
          minItems: 1,
          maxItems: MAX_WORK_ITEM_IDS,
          items: WORK_ITEM_ID_SCHEMA,
          description: '仅 active 有效；按 ID 精准读取指定事项完整正文（最多 20 条），不展开同目标下其它事项；与 query、page、page_size、detail="summary" 互斥',
        },
        page: { type: 'integer', minimum: 1, description: '默认 1（按目标分页）' },
        page_size: { type: 'integer', minimum: 1, maximum: 100, description: '默认 20，最大 100（按目标分页）' },
      },
      additionalProperties: false,
    },
    isReadOnly: true,
    call: async (input): Promise<ToolCallResult> => {
      try {
        if (!hasOnlyKeys(input, ['view', 'query', 'detail', 'sort', 'work_item_ids', 'page', 'page_size'])) {
          throw new Error('包含未定义字段')
        }
        const view = input.view ?? 'active'
        if (view !== 'active' && view !== 'archive') throw new Error('view 必须是 active 或 archive')
        if (input.query !== undefined && typeof input.query !== 'string') throw new Error('query 必须是字符串')
        if (view === 'archive' && (input.detail !== undefined || input.sort !== undefined || input.work_item_ids !== undefined)) {
          throw new Error('detail、sort、work_item_ids 仅适用于 active 视图')
        }
        const detail = input.detail ?? 'full'
        if (detail !== 'full' && detail !== 'summary') throw new Error('detail 必须是 full 或 summary')
        const sort = input.sort ?? 'default'
        if (sort !== 'default' && sort !== 'oldest_updated') throw new Error('sort 必须是 default 或 oldest_updated')
        const requestedIds = input.work_item_ids === undefined ? undefined : parseWorkItemIds(input.work_item_ids)
        if (requestedIds !== undefined && (input.query !== undefined || input.page !== undefined
          || input.page_size !== undefined || detail === 'summary')) {
          throw new Error('work_item_ids 不能与 query、page、page_size 或 detail="summary" 同时使用')
        }
        const page = positiveInteger(input.page, 1, Number.MAX_SAFE_INTEGER, 'page')
        const pageSize = positiveInteger(input.page_size, 20, 100, 'page_size')
        const board = await deps.store.loadAdmin(deps.managerKey)
        const needle = typeof input.query === 'string' ? input.query.toLowerCase() : undefined
        const counts = workboardCounts(board)
        const offset = (page - 1) * pageSize

        if (view === 'active') {
          if (requestedIds !== undefined) {
            const requestedSet = new Set(requestedIds)
            const matchedIds: string[] = []
            const matchedObjectives: WorkboardObjective[] = []
            for (const objective of board.objectives) {
              const items = objective.work_items.filter((item) => requestedSet.has(item.work_item_id))
              if (items.length === 0) continue
              for (const item of items) matchedIds.push(item.work_item_id)
              matchedObjectives.push({ ...objective, work_items: items })
            }
            const sortedMatched = sort === 'oldest_updated'
              ? sortObjectivesByOldest(matchedObjectives)
              : sortObjectives(matchedObjectives)
            const matchedSet = new Set(matchedIds)
            const missing = requestedIds.filter((id) => !matchedSet.has(id))
            if (matchedIds.length > 0) {
              await deps.store.acknowledgeWorkItemReads(deps.managerKey, matchedIds, board.revision)
            }
            return output({
              view,
              objectives: sortedMatched,
              counts,
              ...(missing.length > 0 ? { missing_work_item_ids: missing } : {}),
            })
          }

          const filtered = needle === undefined
            ? board.objectives
            : board.objectives.filter((objective) => matchesObjective(objective, needle))
          const sorted = sort === 'oldest_updated' ? sortObjectivesByOldest(filtered) : sortObjectives(filtered)
          const objectives = sorted.slice(offset, offset + pageSize)
          if (detail === 'summary') {
            return output({
              view,
              detail: 'summary',
              objectives: objectives.map(projectSummaryObjective),
              counts,
              pagination: pagination(page, pageSize, sorted.length),
            })
          }
          await deps.store.acknowledgeManagerRead(deps.managerKey, view, objectives, board.revision)
          return output({ view, objectives, counts, pagination: pagination(page, pageSize, sorted.length) })
        }

        const filtered = needle === undefined
          ? board.archive
          : board.archive.filter((entry) => matchesArchive(entry, needle))
        const sorted = sortArchive(filtered)
        const entries = sorted.slice(offset, offset + pageSize)
        await deps.store.acknowledgeManagerRead(deps.managerKey, view, entries, board.revision)
        return output({ view, entries, counts, pagination: pagination(page, pageSize, sorted.length) })
      } catch (error) {
        return failure('inspect_workboard', error)
      }
    },
  })

  const change = defineTool({
    name: 'change_workboard',
    description: '维护本会话需要持续共管的目标和事项。目标记录结果与完成条件，事项记录当前推进状态；一次性查证完成不建项，已交付转外部等待复验、已并入其它项或交他人接手时优先 archive_work_item 归档，不要用 revise_work_item 长期保留；修改不会自动操作执行器，派发执行器不要求建项。',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: [
            'create_objective', 'revise_objective', 'archive_objective',
            'create_work_item', 'revise_work_item', 'archive_work_item',
          ],
        },
        objective_id: OBJECTIVE_ID_SCHEMA,
        work_item_id: WORK_ITEM_ID_SCHEMA,
        target_objective_id: { ...OBJECTIVE_ID_SCHEMA, description: '事项要移动到的目标内部标识；不移动时省略' },
        objective: OBJECTIVE_SCHEMA,
        work_item: ITEM_SCHEMA,
        archived_as: { type: 'string', enum: ['completed', 'abandoned'] },
      },
      required: ['action'],
      additionalProperties: false,
      oneOf: [
        {
          type: 'object',
          properties: { action: { const: 'create_objective' }, objective: OBJECTIVE_SCHEMA },
          required: ['action', 'objective'],
          additionalProperties: false,
        },
        {
          type: 'object',
          properties: {
            action: { const: 'revise_objective' },
            objective_id: OBJECTIVE_ID_SCHEMA,
            objective: OBJECTIVE_SCHEMA,
          },
          required: ['action', 'objective_id', 'objective'],
          additionalProperties: false,
        },
        {
          type: 'object',
          properties: {
            action: { const: 'archive_objective' },
            objective_id: OBJECTIVE_ID_SCHEMA,
            archived_as: { type: 'string', enum: ['completed', 'abandoned'] },
          },
          required: ['action', 'objective_id', 'archived_as'],
          additionalProperties: false,
        },
        {
          type: 'object',
          properties: {
            action: { const: 'create_work_item' },
            objective_id: OBJECTIVE_ID_SCHEMA,
            work_item: ITEM_SCHEMA,
          },
          required: ['action', 'objective_id', 'work_item'],
          additionalProperties: false,
        },
        {
          type: 'object',
          properties: {
            action: { const: 'revise_work_item' },
            work_item_id: WORK_ITEM_ID_SCHEMA,
            target_objective_id: OBJECTIVE_ID_SCHEMA,
            work_item: ITEM_SCHEMA,
          },
          required: ['action', 'work_item_id', 'work_item'],
          additionalProperties: false,
        },
        {
          type: 'object',
          properties: {
            action: { const: 'archive_work_item' },
            work_item_id: WORK_ITEM_ID_SCHEMA,
            archived_as: { type: 'string', enum: ['completed', 'abandoned'] },
          },
          required: ['action', 'work_item_id', 'archived_as'],
          additionalProperties: false,
        },
      ],
    },
    isReadOnly: false,
    call: async (input): Promise<ToolCallResult> => {
      try {
        if (input.action === 'create_objective') {
          if (!hasOnlyKeys(input, ['action', 'objective']) || input.objective === undefined) {
            throw new Error('create_objective 参数不完整或含未定义字段')
          }
          const result = await deps.store.createObjective(deps.managerKey, input.objective as WorkboardObjectiveDraft)
          return output({ action: 'objective_created', objective: objectiveHeader(result.value), counts: workboardCounts(result.board) })
        }
        if (input.action === 'revise_objective') {
          if (!hasOnlyKeys(input, ['action', 'objective_id', 'objective'])
            || typeof input.objective_id !== 'string' || input.objective === undefined) {
            throw new Error('revise_objective 参数不完整或含未定义字段')
          }
          const result = await deps.store.reviseObjective(
            deps.managerKey,
            input.objective_id,
            input.objective as WorkboardObjectiveDraft,
          )
          return output({ action: 'objective_revised', objective: objectiveHeader(result.value), counts: workboardCounts(result.board) })
        }
        if (input.action === 'archive_objective') {
          if (!hasOnlyKeys(input, ['action', 'objective_id', 'archived_as'])
            || typeof input.objective_id !== 'string') {
            throw new Error('archive_objective 参数不完整或含未定义字段')
          }
          const result = await deps.store.archiveObjective(
            deps.managerKey,
            input.objective_id,
            input.archived_as as WorkboardArchiveOutcome,
          )
          return output({ action: 'objective_archived', objective: result.value, counts: workboardCounts(result.board) })
        }
        if (input.action === 'create_work_item') {
          if (!hasOnlyKeys(input, ['action', 'objective_id', 'work_item'])
            || typeof input.objective_id !== 'string' || input.work_item === undefined) {
            throw new Error('create_work_item 参数不完整或含未定义字段')
          }
          const result = await deps.store.createWorkItem(
            deps.managerKey,
            input.objective_id,
            input.work_item as WorkboardItemDraft,
          )
          return output({
            action: 'work_item_created',
            objective: objectiveForItem(result.board.objectives, result.value.work_item_id),
            work_item: result.value,
            counts: workboardCounts(result.board),
            ...workboardSizeReminder(result.board, (deps.now ?? Date.now)()),
          })
        }
        if (input.action === 'revise_work_item') {
          if (!hasOnlyKeys(input, ['action', 'work_item_id', 'target_objective_id', 'work_item'])
            || typeof input.work_item_id !== 'string'
            || (input.target_objective_id !== undefined && typeof input.target_objective_id !== 'string')
            || input.work_item === undefined) {
            throw new Error('revise_work_item 参数不完整或含未定义字段')
          }
          const result = await deps.store.reviseWorkItem(
            deps.managerKey,
            input.work_item_id,
            input.target_objective_id,
            input.work_item as WorkboardItemDraft,
          )
          return output({
            action: 'work_item_revised',
            ...emptyObjectiveReminder(result.emptied_objective),
            objective: objectiveForItem(result.board.objectives, result.value.work_item_id),
            work_item: result.value,
            counts: workboardCounts(result.board),
          })
        }
        if (input.action === 'archive_work_item') {
          if (!hasOnlyKeys(input, ['action', 'work_item_id', 'archived_as'])
            || typeof input.work_item_id !== 'string') {
            throw new Error('archive_work_item 参数不完整或含未定义字段')
          }
          const result = await deps.store.archiveWorkItem(
            deps.managerKey,
            input.work_item_id,
            input.archived_as as WorkboardArchiveOutcome,
          )
          return output({
            action: 'work_item_archived',
            work_item: result.value,
            counts: workboardCounts(result.board),
            ...emptyObjectiveReminder(result.emptied_objective),
          })
        }
        throw new Error('action 必须是六种目标或事项操作之一')
      } catch (error) {
        return failure('change_workboard', error)
      }
    },
  })

  return [inspect, change]
}
