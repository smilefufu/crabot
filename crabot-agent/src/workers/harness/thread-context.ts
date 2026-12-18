import { createHash, randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import { dirname, join } from 'node:path'
import { AsyncMutex } from '../async-mutex.js'
import type { WorkerImplId } from '../types.js'
import type { ExecutableIncarnation, LedgerWorker } from './ledger-types.js'

export const MAIN_THREAD_KEY = '0'
export const INLINE_THREAD_MAX_CHARS = 12_000
export const FILE_PREVIEW_MESSAGES = 6
export const FILE_PREVIEW_MAX_CHARS = 4_000
export const INCREMENTAL_REWIND_MS = 2_000
export const MAX_BOUNDARY_IDS = 200

const THREAD_CURSOR_FILE = 'thread-cursor.json'
const OPENING_SLICE_MAX_CHARS = 3_000

export class WorkerThreadMismatchError extends Error {
  readonly code = 'WORKER_THREAD_MISMATCH'

  constructor(
    readonly worker_id: string,
    readonly worker_thread_id: string,
    readonly requested_thread_id: string,
  ) {
    super(
      `worker ${worker_id} 绑定于话题 thread_id=${worker_thread_id}，` +
        `与本次请求的 thread_id=${requested_thread_id} 不一致；禁止跨话题复用执行器，请新建执行器。`,
    )
    this.name = 'WorkerThreadMismatchError'
  }
}

export function parseOptionalThreadId(raw: unknown, fieldName = 'thread_id'): string | undefined {
  if (raw === undefined) return undefined
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    throw new Error(`${fieldName} 必须为非空字符串`)
  }
  return raw.trim()
}

export function normalizeWorkerThreadId(threadId: string | undefined): string {
  const trimmed = threadId?.trim()
  return trimmed && trimmed.length > 0 ? trimmed : MAIN_THREAD_KEY
}

export function resolveEffectiveThreadId(paramThreadId: unknown, reportToThreadId: unknown): string | undefined {
  const parsedParam = parseOptionalThreadId(paramThreadId, 'thread_id')
  const parsedReport = parseOptionalThreadId(reportToThreadId, 'report_to.thread_id')
  if (
    parsedParam !== undefined &&
    parsedReport !== undefined &&
    normalizeWorkerThreadId(parsedParam) !== normalizeWorkerThreadId(parsedReport)
  ) {
    throw new Error(`thread_id (${parsedParam}) 与 report_to.thread_id (${parsedReport}) 不一致`)
  }
  const normalized = normalizeWorkerThreadId(parsedParam ?? parsedReport)
  return normalized === MAIN_THREAD_KEY ? undefined : normalized
}

export interface ThreadHistoryMessage {
  readonly platform_message_id: string
  readonly sender: {
    readonly platform_user_id?: string
    readonly platform_display_name?: string
  }
  readonly content: {
    readonly type: string
    readonly text?: string
    readonly filename?: string
  }
  readonly features?: {
    readonly quote_message_id?: string
    readonly reply_to_message_id?: string
    readonly thread_id?: string
  }
  readonly platform_timestamp: string
}

export interface FetchThreadHistoryParams {
  readonly channel_id: string
  readonly session_id: string
  readonly thread_id: string
  readonly after?: string
  readonly limit?: number
}

export type FetchThreadHistoryFn = (params: FetchThreadHistoryParams) => Promise<ReadonlyArray<ThreadHistoryMessage>>

export interface WorkerThreadCursor {
  readonly thread_id: string
  readonly incarnation_id: string
  readonly impl: WorkerImplId
  readonly session_ref?: string
  readonly last_message_id?: string
  readonly last_timestamp?: string
  readonly boundary_message_ids: ReadonlyArray<string>
  readonly context_file_path?: string
  readonly updated_at: string
}

export interface PreparedSpawnThreadContext {
  readonly assembledPrompt: string
  readonly cursor: WorkerThreadCursor
  readonly writeContextFile?: () => Promise<void>
  readonly contextFileSha256?: () => string
}

export interface PreparedContinuationThreadContext {
  readonly effectiveText: string
  readonly nextCursor: WorkerThreadCursor
  readonly writeContextFile?: () => Promise<void>
}

function isCursorRecord(raw: unknown): raw is WorkerThreadCursor {
  if (!raw || typeof raw !== 'object') return false
  const record = raw as Record<string, unknown>
  return (
    typeof record.thread_id === 'string' &&
    typeof record.incarnation_id === 'string' &&
    typeof record.impl === 'string' &&
    Array.isArray(record.boundary_message_ids) &&
    typeof record.updated_at === 'string'
  )
}

async function writeAtomicText(filePath: string, content: string): Promise<void> {
  const dir = dirname(filePath)
  const tmp = join(dir, `.${randomUUID()}.tmp`)
  await fs.mkdir(dir, { recursive: true })
  try {
    await fs.writeFile(tmp, content, { encoding: 'utf8', mode: 0o600 })
    await fs.rename(tmp, filePath)
  } catch (error) {
    await fs.rm(tmp, { force: true }).catch(() => undefined)
    throw error
  }
}

async function pathExists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath)
    return true
  } catch {
    return false
  }
}

export class WorkerThreadCursorStore {
  private readonly locks = new Map<string, AsyncMutex>()

  constructor(private readonly workersDir: string) {}

  pathFor(workerId: string): string {
    return join(this.workersDir, workerId, THREAD_CURSOR_FILE)
  }

  private lockFor(workerId: string): AsyncMutex {
    let lock = this.locks.get(workerId)
    if (!lock) {
      lock = new AsyncMutex()
      this.locks.set(workerId, lock)
    }
    return lock
  }

  async read(workerId: string): Promise<WorkerThreadCursor | undefined> {
    return this.lockFor(workerId).run(async () => {
      try {
        const raw = await fs.readFile(this.pathFor(workerId), 'utf8')
        const parsed = JSON.parse(raw) as unknown
        return isCursorRecord(parsed) ? parsed : undefined
      } catch (error) {
        if ((error as { code?: string })?.code === 'ENOENT') return undefined
        throw error
      }
    })
  }

  async write(workerId: string, cursor: WorkerThreadCursor): Promise<void> {
    return this.lockFor(workerId).run(async () => {
      await writeAtomicText(this.pathFor(workerId), JSON.stringify(cursor, null, 2) + '\n')
    })
  }
}

function normalizeAndSortMessages(messages: ReadonlyArray<ThreadHistoryMessage>): ThreadHistoryMessage[] {
  const seenIds = new Set<string>()
  const unique: Array<{ readonly msg: ThreadHistoryMessage; readonly order: number; readonly ts: number }> = []
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i]
    if (!msg.platform_message_id || seenIds.has(msg.platform_message_id)) continue
    seenIds.add(msg.platform_message_id)
    unique.push({ msg, order: i, ts: Date.parse(msg.platform_timestamp) })
  }
  unique.sort((a, b) => {
    if (Number.isFinite(a.ts) && Number.isFinite(b.ts) && a.ts !== b.ts) {
      return a.ts - b.ts
    }
    return a.order - b.order
  })
  return unique.map(item => item.msg)
}

function formatMessageLine(msg: ThreadHistoryMessage): string {
  const sender =
    msg.sender.platform_display_name?.trim() ||
    msg.sender.platform_user_id?.trim() ||
    'unknown'
  const text = msg.content.text?.trim()
  const body =
    text && text.length > 0
      ? msg.content.text!
      : msg.content.filename
        ? `[${msg.content.type}: ${msg.content.filename}]`
        : `[${msg.content.type}]`
  const replyId = msg.features?.reply_to_message_id ?? msg.features?.quote_message_id
  const replyNote = replyId ? ` (reply_to=${replyId})` : ''
  return `[${msg.platform_timestamp}] ${sender} (${msg.platform_message_id})${replyNote}: ${body}`
}

export function formatThreadMessages(messages: ReadonlyArray<ThreadHistoryMessage>): string {
  return messages.map(formatMessageLine).join('\n')
}

function clipText(text: string, maxChars: number, keep: 'head' | 'tail'): string {
  if (text.length <= maxChars) return text
  const marker = '…[truncated]'
  if (maxChars <= marker.length) return text.slice(0, maxChars)
  const budget = maxChars - marker.length
  return keep === 'head'
    ? `${text.slice(0, budget)}${marker}`
    : `${marker}${text.slice(text.length - budget)}`
}

function buildTailPreview(lines: ReadonlyArray<string>): string {
  const tail = lines.slice(-FILE_PREVIEW_MESSAGES)
  if (tail.length === 0) return ''
  const selected: string[] = []
  let used = 0
  for (let i = tail.length - 1; i >= 0; i--) {
    const line = tail[i]
    const extra = selected.length > 0 ? 1 : 0
    if (used + extra + line.length <= FILE_PREVIEW_MAX_CHARS) {
      selected.unshift(line)
      used += extra + line.length
    } else {
      if (selected.length === 0) {
        selected.unshift(clipText(line, FILE_PREVIEW_MAX_CHARS, 'tail'))
      }
      break
    }
  }
  return selected.join('\n')
}

function buildBoundedInlineText(lines: ReadonlyArray<string>): string {
  if (lines.length === 0) return ''
  if (lines.length === 1) return clipText(lines[0], INLINE_THREAD_MAX_CHARS, 'tail')

  const headBudget = Math.min(OPENING_SLICE_MAX_CHARS, Math.floor(INLINE_THREAD_MAX_CHARS * 0.3))
  const opening = clipText(lines[0], headBudget, 'head')
  const tailLines: string[] = []
  let tailUsed = 0

  for (let i = lines.length - 1; i >= 1; i--) {
    const omittedCount = i - 1
    const marker = `\n... [已截断 ${omittedCount} 条中间消息，仅保留开头与最近消息以适配上下文预算] ...\n`
    const extra = tailLines.length > 0 ? 1 : 0
    const nextUsed = tailUsed + extra + lines[i].length
    if (opening.length + marker.length + nextUsed <= INLINE_THREAD_MAX_CHARS) {
      tailLines.unshift(lines[i])
      tailUsed = nextUsed
    } else {
      if (tailLines.length === 0) {
        const remainingBudget = Math.max(200, INLINE_THREAD_MAX_CHARS - opening.length - marker.length)
        tailLines.unshift(clipText(lines[i], remainingBudget, 'tail'))
      }
      break
    }
  }

  const keptCount = 1 + tailLines.length
  const omittedCount = Math.max(0, lines.length - keptCount)
  if (omittedCount === 0) {
    return [opening, ...tailLines].join('\n')
  }
  const marker = `\n... [已截断 ${omittedCount} 条中间消息，仅保留开头与最近消息以适配上下文预算] ...\n`
  return `${opening}${marker}${tailLines.join('\n')}`
}

function computeBoundaryFromSorted(
  sorted: ReadonlyArray<ThreadHistoryMessage>,
  previous?: WorkerThreadCursor,
): {
  readonly last_message_id?: string
  readonly last_timestamp?: string
  readonly boundary_message_ids: ReadonlyArray<string>
} {
  if (sorted.length === 0) {
    return {
      last_message_id: previous?.last_message_id,
      last_timestamp: previous?.last_timestamp,
      boundary_message_ids: previous?.boundary_message_ids ?? [],
    }
  }
  const last = sorted[sorted.length - 1]
  const lastTsMs = Date.parse(last.platform_timestamp)
  const prevTsMs = previous?.last_timestamp ? Date.parse(previous.last_timestamp) : Number.NaN

  const boundaryIds: string[] = []
  const seen = new Set<string>()
  const pushId = (id: string) => {
    if (!seen.has(id)) {
      seen.add(id)
      boundaryIds.push(id)
    }
  }

  if (
    previous &&
    Number.isFinite(lastTsMs) &&
    Number.isFinite(prevTsMs) &&
    lastTsMs === prevTsMs
  ) {
    for (const id of previous.boundary_message_ids) pushId(id)
  }

  for (const msg of sorted) {
    const msgTsMs = Date.parse(msg.platform_timestamp)
    if (
      msg.platform_timestamp === last.platform_timestamp ||
      (Number.isFinite(lastTsMs) && Number.isFinite(msgTsMs) && msgTsMs === lastTsMs)
    ) {
      pushId(msg.platform_message_id)
    }
  }

  return {
    last_message_id: last.platform_message_id,
    last_timestamp: last.platform_timestamp,
    boundary_message_ids: boundaryIds.slice(-MAX_BOUNDARY_IDS),
  }
}

function filterNewMessages(
  sorted: ReadonlyArray<ThreadHistoryMessage>,
  cursor: WorkerThreadCursor,
): ThreadHistoryMessage[] {
  const boundarySet = new Set(cursor.boundary_message_ids)
  const lastTsMs = cursor.last_timestamp ? Date.parse(cursor.last_timestamp) : Number.NaN

  return sorted.filter(msg => {
    if (boundarySet.has(msg.platform_message_id)) return false
    if (!Number.isFinite(lastTsMs)) return true
    const msgTsMs = Date.parse(msg.platform_timestamp)
    if (Number.isFinite(msgTsMs) && msgTsMs < lastTsMs) return false
    return true
  })
}

function defaultContextFilePath(params: {
  readonly workerId: string
  readonly workersDir: string
  readonly workspaceRoot: string
  readonly isDefaultTaskWorkspace: boolean
}): string {
  return params.isDefaultTaskWorkspace
    ? join(params.workspaceRoot, '.crabot-thread-context.md')
    : join(params.workersDir, params.workerId, 'thread-context.md')
}

async function assembleMessageBlock(params: {
  readonly tag: 'thread_context' | 'thread_updates'
  readonly threadId: string
  readonly messages: ReadonlyArray<ThreadHistoryMessage>
  readonly candidateFilePath: string
  readonly canReadFile: (filePath: string) => Promise<boolean>
  readonly writeMode: 'overwrite' | 'append_if_exists'
}): Promise<{
  readonly block: string
  readonly contextFilePath?: string
  readonly writeContextFile?: () => Promise<void>
  readonly contextFileSha256?: () => string
}> {
  const lines = params.messages.map(formatMessageLine)
  const formatted = lines.join('\n')

  if (formatted.length <= INLINE_THREAD_MAX_CHARS) {
    const countAttr = params.tag === 'thread_updates' ? ` count="${params.messages.length}"` : ''
    const block = `<${params.tag} thread_id="${params.threadId}"${countAttr}>\n${formatted}\n</${params.tag}>`
    if (params.writeMode === 'append_if_exists') {
      const canRead = await params.canReadFile(params.candidateFilePath)
      if (canRead && await pathExists(params.candidateFilePath)) {
        return {
          block,
          contextFilePath: params.candidateFilePath,
          writeContextFile: async () => {
            await fs.appendFile(params.candidateFilePath, `\n${formatted}\n`, 'utf8')
          },
        }
      }
    }
    return { block }
  }

  const readable = await params.canReadFile(params.candidateFilePath)
  if (readable) {
    const preview = buildTailPreview(lines)
    const block = [
      `<${params.tag} thread_id="${params.threadId}" file="${params.candidateFilePath}" total_messages="${params.messages.length}">`,
      `完整 Thread 内容已写入文件（共 ${params.messages.length} 条，因超出内联阈值未全量展开）：${params.candidateFilePath}`,
      '如需查阅早期或完整上下文请读取该文件；以下为最近消息预览：',
      preview,
      `</${params.tag}>`,
    ].join('\n')

    const fullContents = () => `# Thread Context (${params.threadId})\n\n${formatted}\n`
    return {
      block,
      contextFilePath: params.candidateFilePath,
      ...(params.writeMode === 'overwrite' ? { contextFileSha256: () => createHash('sha256').update(fullContents()).digest('hex') } : {}),
      writeContextFile: async () => {
        if (params.writeMode === 'append_if_exists' && await pathExists(params.candidateFilePath)) {
          await fs.appendFile(params.candidateFilePath, `\n${formatted}\n`, 'utf8')
        } else {
          await writeAtomicText(params.candidateFilePath, fullContents())
        }
      },
    }
  }

  const bounded = buildBoundedInlineText(lines)
  const block = `<${params.tag} thread_id="${params.threadId}" truncated="true" total_messages="${params.messages.length}">\n${bounded}\n</${params.tag}>`
  return { block }
}

async function fetchAndAssembleFullBlock(params: {
  readonly channelId: string
  readonly sessionId: string
  readonly threadId: string
  readonly candidateFilePath: string
  readonly incarnationId: string
  readonly impl: WorkerImplId
  readonly sessionRef?: string
  readonly now: string
  readonly fetchThreadHistory: FetchThreadHistoryFn
  readonly canReadFile: (filePath: string) => Promise<boolean>
}): Promise<{
  readonly block: string
  readonly cursor: WorkerThreadCursor
  readonly writeContextFile?: () => Promise<void>
  readonly contextFileSha256?: () => string
}> {
  const raw = await params.fetchThreadHistory({
    channel_id: params.channelId,
    session_id: params.sessionId,
    thread_id: params.threadId,
    limit: 200,
  })
  const sorted = normalizeAndSortMessages(raw)
  const boundary = computeBoundaryFromSorted(sorted)

  if (sorted.length === 0) {
    return {
      block: `<thread_context thread_id="${params.threadId}">\n（该 Thread 暂无历史消息）\n</thread_context>`,
      cursor: {
        thread_id: params.threadId,
        incarnation_id: params.incarnationId,
        impl: params.impl,
        ...(params.sessionRef ? { session_ref: params.sessionRef } : {}),
        ...boundary,
        updated_at: params.now,
      },
    }
  }

  const assembled = await assembleMessageBlock({
    tag: 'thread_context',
    threadId: params.threadId,
    messages: sorted,
    candidateFilePath: params.candidateFilePath,
    canReadFile: params.canReadFile,
    writeMode: 'overwrite',
  })

  return {
    block: assembled.block,
    cursor: {
      thread_id: params.threadId,
      incarnation_id: params.incarnationId,
      impl: params.impl,
      ...(params.sessionRef ? { session_ref: params.sessionRef } : {}),
      ...boundary,
      ...(assembled.contextFilePath ? { context_file_path: assembled.contextFilePath } : {}),
      updated_at: params.now,
    },
    writeContextFile: assembled.writeContextFile,
    contextFileSha256: assembled.contextFileSha256,
  }
}

export async function prepareSpawnThreadContext(params: {
  readonly workerId: string
  readonly workersDir: string
  readonly workspaceRoot: string
  readonly isDefaultTaskWorkspace: boolean
  readonly channelId: string
  readonly sessionId: string
  readonly threadId: string
  readonly prompt: string
  readonly incarnationId: string
  readonly impl: WorkerImplId
  readonly now: string
  readonly fetchThreadHistory: FetchThreadHistoryFn
  readonly canReadFile: (filePath: string) => Promise<boolean>
}): Promise<PreparedSpawnThreadContext> {
  const candidateFilePath = defaultContextFilePath({
    workerId: params.workerId,
    workersDir: params.workersDir,
    workspaceRoot: params.workspaceRoot,
    isDefaultTaskWorkspace: params.isDefaultTaskWorkspace,
  })
  const result = await fetchAndAssembleFullBlock({
    channelId: params.channelId,
    sessionId: params.sessionId,
    threadId: params.threadId,
    candidateFilePath,
    incarnationId: params.incarnationId,
    impl: params.impl,
    now: params.now,
    fetchThreadHistory: params.fetchThreadHistory,
    canReadFile: params.canReadFile,
  })
  return {
    assembledPrompt: `${params.prompt}\n\n${result.block}`,
    cursor: result.cursor,
    writeContextFile: result.writeContextFile,
    contextFileSha256: result.contextFileSha256,
  }
}

export async function prepareContinuationThreadContext(params: {
  readonly worker: LedgerWorker
  readonly mainline: ExecutableIncarnation
  readonly threadId: string
  readonly workersDir: string
  readonly userText: string
  readonly now: string
  readonly cursorStore: WorkerThreadCursorStore
  readonly fetchThreadHistory: FetchThreadHistoryFn
  readonly canReadFile: (filePath: string) => Promise<boolean>
  readonly forceFullReload?: boolean
}): Promise<PreparedContinuationThreadContext> {
  const cursor = await params.cursorStore.read(params.worker.worker_id)
  const isDefaultTaskWorkspace = params.worker.workspace_id === 'default'
  const candidateFilePath =
    cursor?.context_file_path ??
    defaultContextFilePath({
      workerId: params.worker.worker_id,
      workersDir: params.workersDir,
      workspaceRoot: params.mainline.workspace,
      isDefaultTaskWorkspace,
    })

  const sameSessionBase = Boolean(
    cursor &&
    cursor.thread_id === params.threadId &&
    (
      (params.mainline.incarnation_id !== undefined && cursor.incarnation_id === params.mainline.incarnation_id) ||
      (cursor.impl === params.mainline.impl &&
        Boolean(params.mainline.session_ref) &&
        cursor.session_ref === params.mainline.session_ref)
    ),
  )

  const contextFileMissing = Boolean(
    sameSessionBase &&
    cursor?.context_file_path &&
    !(await pathExists(cursor.context_file_path)),
  )

  if (params.forceFullReload || !sameSessionBase || contextFileMissing) {
    const result = await fetchAndAssembleFullBlock({
      channelId: params.worker.report_to.channel_id,
      sessionId: params.worker.report_to.session_id,
      threadId: params.threadId,
      candidateFilePath,
      incarnationId: params.mainline.incarnation_id ?? cursor?.incarnation_id ?? '',
      impl: params.mainline.impl,
      sessionRef: params.mainline.session_ref,
      now: params.now,
      fetchThreadHistory: params.fetchThreadHistory,
      canReadFile: params.canReadFile,
    })
    return {
      effectiveText: `${params.userText}\n\n${result.block}`,
      nextCursor: result.cursor,
      writeContextFile: result.writeContextFile,
    }
  }

  const parsedLastTs = cursor!.last_timestamp ? Date.parse(cursor!.last_timestamp) : Number.NaN
  const after = Number.isFinite(parsedLastTs)
    ? new Date(Math.max(0, parsedLastTs - INCREMENTAL_REWIND_MS)).toISOString()
    : undefined

  const raw = await params.fetchThreadHistory({
    channel_id: params.worker.report_to.channel_id,
    session_id: params.worker.report_to.session_id,
    thread_id: params.threadId,
    ...(after ? { after } : {}),
    limit: 200,
  })
  const sorted = normalizeAndSortMessages(raw)
  const newMessages = filterNewMessages(sorted, cursor!)

  if (newMessages.length === 0) {
    return {
      effectiveText: `${params.userText}\n\n[thread_id=${params.threadId} 自上次同步后无新增消息]`,
      nextCursor: {
        ...cursor!,
        incarnation_id: params.mainline.incarnation_id ?? cursor!.incarnation_id,
        impl: params.mainline.impl,
        ...(params.mainline.session_ref ? { session_ref: params.mainline.session_ref } : {}),
        updated_at: params.now,
      },
    }
  }

  const boundary = computeBoundaryFromSorted(newMessages, cursor!)
  const assembled = await assembleMessageBlock({
    tag: 'thread_updates',
    threadId: params.threadId,
    messages: newMessages,
    candidateFilePath,
    canReadFile: params.canReadFile,
    writeMode: 'append_if_exists',
  })

  const preservedContextFilePath =
    assembled.contextFilePath ??
    (cursor!.context_file_path && await pathExists(cursor!.context_file_path)
      ? cursor!.context_file_path
      : undefined)

  return {
    effectiveText: `${params.userText}\n\n${assembled.block}`,
    nextCursor: {
      thread_id: params.threadId,
      incarnation_id: params.mainline.incarnation_id ?? cursor!.incarnation_id,
      impl: params.mainline.impl,
      ...(params.mainline.session_ref ? { session_ref: params.mainline.session_ref } : {}),
      ...boundary,
      ...(preservedContextFilePath ? { context_file_path: preservedContextFilePath } : {}),
      updated_at: params.now,
    },
    writeContextFile: assembled.writeContextFile,
  }
}
