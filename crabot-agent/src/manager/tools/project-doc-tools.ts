import { createHash } from 'node:crypto'
import { createReadStream, promises as fs } from 'node:fs'
import path from 'node:path'
import { createInterface } from 'node:readline'

import { checkFileAccess, denied, type ManagedWorkspaceScope } from '../../permissions/tool-authorization.js'
import { defineTool } from '../../engine/index.js'
import type { ToolCallResult, ToolDefinition } from '../../engine/index.js'
import { compressImage, verifyImageDecodable } from '../../engine/image-utils.js'
import { inferMediaType, MAX_IMAGE_SIZE } from '../../agent/media-resolver.js'
import type { ResolvedPermissions } from '../../types.js'
import type { WorkerContext } from '../../workers/harness/context-store.js'
import type { LedgerWorker, ManagerKey } from '../../workers/harness/ledger-types.js'
import type { LedgerStore } from '../../workers/harness/ledger-store.js'
import type { ProjectDocSummary, ProjectDocSummarizer } from '../project-doc-summarizer.js'

const MAX_READ_LINES = 400
const DEFAULT_READ_LINES = 200
const MAX_LIST_PAGE_SIZE = 100
const DEFAULT_LIST_PAGE_SIZE = 50
const MAX_SEARCH_MATCHES = 50
const DEFAULT_SEARCH_MATCHES = 20
const MAX_READ_FILE_BYTES = 1024 * 1024
const SUMMARY_RAW_BELOW_CHARS = 4000
const SUMMARY_MAX_CHARS = 2000
const SUMMARY_MAX_LINES = 80
const SUMMARY_MAX_QUOTES = 8
const SUMMARY_CACHE_CAPACITY = 32
const SUMMARY_TIMEOUT_MS = 60_000
const EXCLUDED_DIRECTORIES = new Set([
  '.git', 'node_modules', '.pnpm-store', 'dist', 'build', 'coverage', '.next',
])
/** read/search 支持的文本文件白名单（Markdown 之外）。 */
const TEXT_EXTENSIONS = new Set(['.txt', '.json', '.yaml', '.yml', '.toml', '.log', '.csv'])
/** read_image 支持的图片格式（与 inferMediaType 对齐）。 */
const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp'])
const LISTED_EXTENSIONS = new Set(['.md', ...TEXT_EXTENSIONS, ...IMAGE_EXTENSIONS])

interface WorkspaceHistoryReadBinding {
  readonly before_root: string
  readonly after_root: string
  readonly verify: () => Promise<void>
  readonly managedScope: ManagedWorkspaceScope
}

export interface ProjectDocToolDeps {
  readonly ledger: Pick<LedgerStore, 'findWorker'> & {
    readonly listWorkers: (key: ManagerKey, filter?: (worker: LedgerWorker) => boolean) => Promise<LedgerWorker[]>
  }
  /** Shared with execution-capabilities; project authorization never reads a Worker principal. */
  readonly readWorkerContext: (workerId: string) => Promise<WorkerContext | undefined>
  /** Host revalidates ledger/context task ownership before each operation. */
  readonly managedWorkspace?: (workerId: string, workspace: string) => ManagedWorkspaceScope
  readonly historyWorkspace?: (workerId: string, incarnationId: string) => Promise<WorkspaceHistoryReadBinding | null>
  readonly hasHistoryWorkspace?: () => Promise<boolean>
  readonly managerKey: ManagerKey
  /** Current Manager authority; ordinary wake sources never supply their own permissions. */
  readonly managerPrincipalPermissions?: ResolvedPermissions
  /** Manager 模型视觉能力；仅显式 true 暴露 read_image（与入站图注入 supportsVision 同口径）。 */
  readonly supportsVision?: () => boolean | undefined
  /** cost_effective 项目文档摘要器；缺省时 summarize 返回原文并说明原因。 */
  readonly summarizer?: ProjectDocSummarizer
}

interface ListedFile {
  readonly path: string
  readonly realPath: string
  readonly kind: 'file' | 'symlink'
  readonly size: number
}

function ok(value: unknown): ToolCallResult {
  return { output: JSON.stringify(value), isError: false }
}

function fail(tool: string, error: unknown): ToolCallResult {
  const message = error instanceof Error ? error.message : String(error)
  return { output: `${tool} 失败: ${message}`, isError: true }
}

function hasOnlyKeys(value: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(value).every((key) => allowed.includes(key))
}

function boundedInteger(value: unknown, fallback: number, maximum: number, field: string): number {
  if (value === undefined) return fallback
  if (!Number.isInteger(value) || (value as number) < 1 || (value as number) > maximum) {
    throw new Error(`${field} 必须是 1 至 ${maximum} 的整数`)
  }
  return value as number
}

function sha256(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex')
}

function isInsideOrEqual(parent: string, child: string): boolean {
  const relative = path.relative(parent, child)
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative))
}

function assertInside(root: string, target: string, label: string): void {
  if (!isInsideOrEqual(root, target)) throw new Error(`${label} 解析后越过项目根`)
}

function normalizeAbsoluteDirectoryPath(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.trim() === '') throw new Error(`${label} 必须是非空字符串`)
  if (value.includes('\0') || value !== value.trim() || !path.isAbsolute(value) || path.normalize(value) !== value) {
    throw new Error(`${label} 必须是规范化后的绝对路径`)
  }
  return value
}

function normalizeProjectRoot(value: unknown): string {
  return normalizeAbsoluteDirectoryPath(value, 'project_root')
}

function normalizeRelativePath(value: unknown, field: string, allowEmpty = false): string {
  if (typeof value !== 'string') throw new Error(`${field} 必须是字符串`)
  if (value.includes('\0') || value.includes('\\') || path.isAbsolute(value) || path.win32.isAbsolute(value)) {
    throw new Error(`${field} 必须是项目根内的相对路径`)
  }
  if (value === '' && allowEmpty) return ''
  if (value.trim() === '' || value !== value.trim()) throw new Error(`${field} 不是规范化相对路径`)
  const segments = value.split('/')
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    throw new Error(`${field} 不是规范化相对路径`)
  }
  if (segments.some((segment) => EXCLUDED_DIRECTORIES.has(segment))) {
    throw new Error(`${field} 指向已排除的生成或依赖目录`)
  }
  return segments.join(path.sep)
}

function protocolPath(nativePath: string): string {
  return nativePath.split(path.sep).join('/')
}

function fileExtension(relativePath: string): string {
  return path.extname(relativePath).toLowerCase()
}

function assertReadableTextPath(relativePath: string, field = 'path'): void {
  const ext = fileExtension(relativePath)
  if (ext !== '.md' && !TEXT_EXTENSIONS.has(ext)) {
    throw new Error(`${field} 必须指向 Markdown 或白名单文本文件（${[...TEXT_EXTENSIONS].sort().join(' ')}）`)
  }
}

function assertImagePath(relativePath: string, field = 'path'): void {
  if (!IMAGE_EXTENSIONS.has(fileExtension(relativePath))) {
    throw new Error(`${field} 必须指向图片文件（${[...IMAGE_EXTENSIONS].sort().join(' ')}）`)
  }
}

async function realDirectory(value: string, label: string): Promise<string> {
  let resolved: string
  try {
    resolved = await fs.realpath(value)
  } catch (error) {
    throw new Error(`${label} 无法解析: ${(error as Error).message}`)
  }
  const stat = await fs.stat(resolved)
  if (!stat.isDirectory()) throw new Error(`${label} 不是目录`)
  return resolved
}

/** Temporary read coordinates only; neither the original principal nor persisted permissions are changed. */
async function checkHistoryRead(permissions: ResolvedPermissions | undefined, file: string, history: WorkspaceHistoryReadBinding) {
  if (!permissions?.tool_access.file_io) return denied('PERMISSION_DENIED', '未授权内置文件入口')
  await history.verify()
  const target = await fs.realpath(file), root = await fs.realpath(history.after_root)
  if (root !== history.after_root || !isInsideOrEqual(root, target)) return denied('PERMISSION_DENIED', '历史文件越过原工作区范围')
  let view = permissions
  if (permissions.storage && 'workspace_path' in permissions.storage) {
    const authorized = normalizeAbsoluteDirectoryPath(permissions.storage.workspace_path, 'storage.workspace_path')
    let mapped: string | undefined
    if (isInsideOrEqual(authorized, history.before_root)) mapped = root
    else if (isInsideOrEqual(history.before_root, authorized)) mapped = path.join(root, path.relative(history.before_root, authorized))
    if (mapped) view = { ...permissions, storage: { ...permissions.storage, workspace_path: mapped } }
  }
  const explicit = await checkFileAccess(view, target, '/', false)
  const access = explicit.allowed ? explicit : await checkFileAccess(view, target, '/', false, history.managedScope)
  await history.verify()
  return access
}

/** Extra storage is explicit; automatic task files require the existing visible/controllable ledger. */
export async function checkProjectFileAccess(deps: ProjectDocToolDeps, file: string, write = false) {
  const permissions = deps.managerPrincipalPermissions
  let explicit
  try {
    if (permissions?.storage && 'workspace_path' in permissions.storage) normalizeAbsoluteDirectoryPath(permissions.storage.workspace_path, 'storage.workspace_path')
    explicit = await checkFileAccess(permissions, file, process.cwd(), write)
  } catch { explicit = denied('PERMISSION_DENIED', '额外文件范围不是规范化绝对目录') }
  if (explicit.allowed || !permissions?.tool_access.file_io || write) return explicit
  const historyWorkspace = deps.historyWorkspace
  const checkHistory = Boolean(historyWorkspace) && (await deps.hasHistoryWorkspace?.() ?? true)
  if (!deps.managedWorkspace && !checkHistory) return explicit
  for (const worker of await deps.ledger.listWorkers(deps.managerKey)) {
    if (worker.manager_key !== deps.managerKey) continue
    for (const incarnation of worker.incarnations) {
      if (!incarnation.workspace) continue
      if (deps.managedWorkspace) {
        const access = await checkFileAccess(permissions, file, process.cwd(), false, deps.managedWorkspace(worker.worker_id, incarnation.workspace))
        if (access.allowed) return access
      }
      if (checkHistory && historyWorkspace && worker.task.status === 'closed' && incarnation.incarnation_id) {
        try {
          const history = await historyWorkspace(worker.worker_id, incarnation.incarnation_id)
          if (history && history.before_root === incarnation.workspace) {
            const access = await checkHistoryRead(permissions, file, history)
            if (access.allowed) return access
          }
        } catch { /* An unavailable history binding grants no file scope. */ }
      }
    }
  }
  return denied('PERMISSION_DENIED', '文件不在额外范围或有权观察的任务默认目录内')
}

export async function authorizeProjectRoot(
  deps: ProjectDocToolDeps,
  rawProjectRoot: unknown,
  write: boolean,
): Promise<string> {
  const permissions = deps.managerPrincipalPermissions
  if (!permissions) throw new Error('当前处理回合没有可用的主体权限快照')
  if (!permissions.tool_access.file_io) throw new Error('当前处理回合主体没有 file_io 权限')
  const logical = normalizeProjectRoot(rawProjectRoot)
  const historyWorkspace = !write ? deps.historyWorkspace : undefined
  if (historyWorkspace && (await deps.hasHistoryWorkspace?.() ?? true)) {
    const matchesHistoryCandidate = (worker: LedgerWorker) =>
      worker.manager_key === deps.managerKey
      && worker.task.status === 'closed'
      && worker.incarnations.some(incarnation =>
        Boolean(incarnation.incarnation_id)
        && path.isAbsolute(incarnation.workspace)
        && isInsideOrEqual(incarnation.workspace, logical),
      )
    for (const worker of await deps.ledger.listWorkers(deps.managerKey, matchesHistoryCandidate)) {
      if (worker.manager_key !== deps.managerKey || worker.task.status !== 'closed') continue
      for (const incarnation of worker.incarnations) {
        if (!incarnation.incarnation_id || !path.isAbsolute(incarnation.workspace) || !isInsideOrEqual(incarnation.workspace, logical)) continue
        const history = await historyWorkspace(worker.worker_id, incarnation.incarnation_id)
        if (!history) continue
        if (history.before_root !== incarnation.workspace) throw new Error('历史工作区归属无法核实')
        const requested = await realDirectory(path.join(history.after_root, path.relative(history.before_root, logical)), '历史project_root')
        const access = await checkHistoryRead(permissions, requested, history)
        if (!access.allowed) throw new Error(access.reason)
        return requested
      }
    }
  }
  const requested = await realDirectory(logical, 'project_root')
  const access = await checkProjectFileAccess(deps, requested, write)
  if (!access.allowed) throw new Error(access.reason)
  return requested
}

async function resolveExisting(root: string, relativePath: string): Promise<{
  readonly logicalPath: string
  readonly realPath: string
  readonly kind: 'file' | 'symlink'
  readonly stat: { isFile(): boolean; isDirectory(): boolean; size: number }
}> {
  let current = root
  for (const segment of relativePath.split(path.sep).slice(0, -1)) {
    current = path.join(current, segment)
    let stat: Awaited<ReturnType<typeof fs.lstat>>
    try {
      stat = await fs.lstat(current)
    } catch (error) {
      throw new Error(`path 中间目录不存在或不可读: ${(error as Error).message}`)
    }
    if (stat.isSymbolicLink()) throw new Error('path 不能经过目录软链接')
    if (!stat.isDirectory()) throw new Error('path 的中间层不是目录')
  }

  const logicalPath = path.join(root, relativePath)
  let linkStat: Awaited<ReturnType<typeof fs.lstat>>
  try {
    linkStat = await fs.lstat(logicalPath)
  } catch (error) {
    throw new Error(`path 不存在或不可读: ${(error as Error).message}`)
  }
  let realPath: string
  try {
    realPath = await fs.realpath(logicalPath)
  } catch (error) {
    throw new Error(`path 是悬空或循环软链接: ${(error as Error).message}`)
  }
  assertInside(root, realPath, 'path')
  const stat = await fs.stat(realPath)
  return { logicalPath, realPath, kind: linkStat.isSymbolicLink() ? 'symlink' : 'file', stat }
}

async function readableTextFile(root: string, relativePath: string): Promise<ListedFile> {
  assertReadableTextPath(relativePath)
  const resolved = await resolveExisting(root, relativePath)
  if (!resolved.stat.isFile()) throw new Error('path 目标不是普通文件')
  return {
    path: protocolPath(relativePath),
    realPath: resolved.realPath,
    kind: resolved.kind,
    size: resolved.stat.size,
  }
}

/** list 用：扩展名由 LISTED_EXTENSIONS 过滤，这里不再按文本白名单校验（图片软链接也要能列出）。 */
async function listedFile(root: string, relativePath: string): Promise<ListedFile> {
  const resolved = await resolveExisting(root, relativePath)
  if (!resolved.stat.isFile()) throw new Error('path 目标不是普通文件')
  return {
    path: protocolPath(relativePath),
    realPath: resolved.realPath,
    kind: resolved.kind,
    size: resolved.stat.size,
  }
}

async function listReadableFiles(root: string, scope: string): Promise<ListedFile[]> {
  if (scope !== '') {
    const resolved = await resolveExisting(root, scope)
    if (resolved.stat.isFile()) return [await listedFile(root, scope)]
    if (!resolved.stat.isDirectory()) throw new Error('path 目标既不是可读文件也不是目录')
    if (resolved.kind === 'symlink') throw new Error('list/search 范围不能是目录软链接')
  }

  const found: ListedFile[] = []
  const walk = async (relativeDirectory: string): Promise<void> => {
    const absoluteDirectory = path.join(root, relativeDirectory)
    const entries = await fs.readdir(absoluteDirectory, { withFileTypes: true })
    for (const entry of entries) {
      if (EXCLUDED_DIRECTORIES.has(entry.name)) continue
      const relative = relativeDirectory === '' ? entry.name : path.join(relativeDirectory, entry.name)
      if (entry.isDirectory()) {
        await walk(relative)
      } else if (entry.isFile() && LISTED_EXTENSIONS.has(fileExtension(entry.name))) {
        const stat = await fs.stat(path.join(root, relative))
        found.push({ path: protocolPath(relative), realPath: path.join(root, relative), kind: 'file', size: stat.size })
      } else if (entry.isSymbolicLink() && LISTED_EXTENSIONS.has(fileExtension(entry.name))) {
        found.push(await listedFile(root, relative))
      }
    }
  }

  await walk(scope)
  return found.sort((left, right) => left.path < right.path ? -1 : left.path > right.path ? 1 : 0)
}

function textLines(text: string): string[] {
  if (text === '') return []
  const lines = text.split(/\r?\n/)
  if (lines.at(-1) === '') lines.pop()
  return lines
}

async function readTextFile(root: string, relativePath: string, startLine: number, maxLines: number) {
  const file = await readableTextFile(root, relativePath)
  if (file.size > MAX_READ_FILE_BYTES) throw new Error('文件超过 1 MiB，拒绝读取')
  const body = await fs.readFile(file.realPath, 'utf-8')
  const lines = textLines(body)
  const content = lines.slice(startLine - 1, startLine - 1 + maxLines)
  return {
    operation: 'read' as const,
    path: file.path,
    start_line: startLine,
    end_line: content.length === 0 ? Math.min(startLine - 1, lines.length) : startLine + content.length - 1,
    total_lines: lines.length,
    digest: sha256(body),
    content: content.join('\n'),
  }
}

/** 读取授权项目根内的产物图片：完整解码校验 → 压缩，坏图/超限拒绝（spec: 2026-11-17-manager-inspect-image-read）。 */
async function readProjectImage(root: string, relativePath: string): Promise<{
  path: string
  sizeBytes: number
  image: { media_type: string; data: string }
  digest: string
}> {
  assertImagePath(relativePath)
  const resolved = await resolveExisting(root, relativePath)
  if (!resolved.stat.isFile()) throw new Error('path 目标不是普通文件')
  if (resolved.stat.size > MAX_IMAGE_SIZE) throw new Error(`图片超过 ${MAX_IMAGE_SIZE} 字节上限，拒绝读取`)
  const raw = await fs.readFile(resolved.realPath)
  if (!await verifyImageDecodable(raw)) {
    throw new Error('图片解码失败：文件不完整或已损坏，可能仍在被写入中；等写入它的命令结束再读')
  }
  const compressed = await compressImage({ media_type: inferMediaType(undefined, resolved.realPath), data: raw.toString('base64') })
  return {
    path: protocolPath(relativePath),
    sizeBytes: resolved.stat.size,
    image: compressed,
    digest: sha256(raw),
  }
}

async function searchTextFiles(root: string, scope: string, query: string, limit: number) {
  const files = (await listReadableFiles(root, scope)).filter((file) => {
    const ext = fileExtension(file.path)
    return ext === '.md' || TEXT_EXTENSIONS.has(ext)
  })
  const matches: Array<{ path: string; line: number; text: string }> = []
  const needle = query.toLowerCase()
  let truncated = false

  outer: for (const file of files) {
    const reader = createInterface({ input: createReadStream(file.realPath, { encoding: 'utf-8' }), crlfDelay: Infinity })
    let line = 0
    try {
      for await (const text of reader) {
        line += 1
        if (!text.toLowerCase().includes(needle)) continue
        if (matches.length === limit) {
          truncated = true
          break outer
        }
        matches.push({ path: file.path, line, text: Array.from(text).slice(0, 500).join('') })
      }
    } finally {
      reader.close()
    }
  }
  return { operation: 'search' as const, matches, truncated }
}

const summaryCache = new Map<string, ProjectDocSummary>()

function cachedSummary(key: string): ProjectDocSummary | undefined {
  const value = summaryCache.get(key)
  if (!value) return undefined
  summaryCache.delete(key)
  summaryCache.set(key, value)
  return value
}

function cacheSummary(key: string, value: ProjectDocSummary): void {
  summaryCache.delete(key)
  summaryCache.set(key, value)
  while (summaryCache.size > SUMMARY_CACHE_CAPACITY) {
    const oldest = summaryCache.keys().next().value
    if (oldest === undefined) break
    summaryCache.delete(oldest)
  }
}

function characterCount(value: string): number {
  return Array.from(value).length
}

async function readWholeTextFile(root: string, relativePath: string) {
  const file = await readableTextFile(root, relativePath)
  if (file.size > MAX_READ_FILE_BYTES) throw new Error('文件超过 1 MiB，拒绝读取')
  const body = await fs.readFile(file.realPath, 'utf-8')
  const lines = textLines(body)
  return { file, body, digest: sha256(body), lines, chars: characterCount(body) }
}

function rawSummary(
  file: { path: string },
  body: string,
  digest: string,
  totalLines: number,
  chars: number,
  fallbackReason?: string,
) {
  return {
    operation: 'summarize' as const,
    mode: 'raw' as const,
    path: file.path,
    digest,
    total_lines: totalLines,
    chars,
    content: body,
    ...(fallbackReason ? { fallback_reason: fallbackReason } : {}),
  }
}

/** 工具侧校验行号与原文，并对摘要/引用数量做硬上限；不信任模型输出的长度。 */
function materializeSummary(raw: ProjectDocSummary, lines: ReadonlyArray<string>) {
  let truncated = false
  let uncertain = raw.uncertain === true
  const quotes: Array<{ start_line: number; end_line: number; text: string }> = []
  for (const quote of raw.quotes) {
    if (quotes.length >= SUMMARY_MAX_QUOTES) { truncated = true; break }
    if (!Number.isInteger(quote.start_line) || !Number.isInteger(quote.end_line)
      || quote.start_line < 1 || quote.end_line > lines.length || quote.start_line > quote.end_line
      || typeof quote.text !== 'string' || quote.text.trim() === '') {
      uncertain = true
      continue
    }
    const text = lines.slice(quote.start_line - 1, quote.end_line).join('\n')
    if (text.trim() !== quote.text.trim()) { uncertain = true; continue }
    quotes.push({ start_line: quote.start_line, end_line: quote.end_line, text })
  }
  let summary = raw.summary
  const summaryLines = summary.split(/\r?\n/)
  if (summaryLines.length > SUMMARY_MAX_LINES) {
    summary = summaryLines.slice(0, SUMMARY_MAX_LINES).join('\n')
    truncated = true
  }
  if (characterCount(summary) > SUMMARY_MAX_CHARS) {
    summary = Array.from(summary).slice(0, SUMMARY_MAX_CHARS).join('')
    truncated = true
  }
  if (summary.trim() === '') throw new Error('摘要为空')
  return { summary, quotes, truncated, ...(uncertain ? { uncertain: true } : {}) }
}

async function summarizeTextFile(
  root: string,
  relativePath: string,
  focus: string | undefined,
  mode: 'auto' | 'raw' | 'summary',
  summarizer: ProjectDocSummarizer | undefined,
  callerSignal: AbortSignal | undefined,
) {
  const { file, body, digest, lines, chars } = await readWholeTextFile(root, relativePath)
  const raw = (reason?: string) => rawSummary(file, body, digest, lines.length, chars, reason)
  const summaryResult = (materialized: ReturnType<typeof materializeSummary>) => ({
    operation: 'summarize' as const,
    mode: 'summary' as const,
    path: file.path,
    digest,
    total_lines: lines.length,
    chars,
    ...materialized,
  })
  if (mode === 'raw' || chars < SUMMARY_RAW_BELOW_CHARS) return raw()
  if (!summarizer) return raw('summarizer_unavailable')
  const cacheKey = [root, file.path, digest, sha256(focus ?? ''), summarizer.cacheKey].join('\0')
  const cached = cachedSummary(cacheKey)
  if (cached) return summaryResult(materializeSummary(cached, lines))
  const timeout = AbortSignal.timeout(SUMMARY_TIMEOUT_MS)
  const signal = callerSignal ? AbortSignal.any([callerSignal, timeout]) : timeout
  try {
    const summary = await summarizer.summarize({ path: file.path, digest, text: body, focus, signal })
    const materialized = materializeSummary(summary, lines)
    cacheSummary(cacheKey, summary)
    return summaryResult(materialized)
  } catch (error) {
    return raw(`summary_failed: ${error instanceof Error ? error.message : String(error)}`)
  }
}

export function buildProjectDocTools(deps: ProjectDocToolDeps): ToolDefinition[] {
  // 与入站图注入同口径：仅显式 true 视为具备视觉能力（undefined/false 都不暴露 read_image）。
  const visionAvailable = deps.supportsVision?.() === true
  const inspect = defineTool({
    name: 'inspect_project_docs',
    description: visionAvailable
      ? '在本处理回合有权访问的项目根内，按需列举、分段读取或字面搜索文档（Markdown 与白名单文本），长文档可先 summarize 得到带原文行号的结构化摘要；也可读取产物图片（read_image，返回图像供视觉分析）。摘要只作导航，不可逆动作前仍应回读原文。'
      : '在本处理回合有权访问的项目根内，按需列举、分段读取或字面搜索文档（Markdown 与白名单文本），长文档可先 summarize 得到带原文行号的结构化摘要。摘要只作导航，不可逆动作前仍应回读原文。',
    inputSchema: {
      type: 'object',
      properties: {
        project_root: { type: 'string', description: '项目 workspace root 的规范化绝对路径' },
        operation: {
          type: 'string',
          enum: visionAvailable ? ['list', 'read', 'search', 'summarize', 'read_image'] : ['list', 'read', 'search', 'summarize'],
        },
        path: {
          type: 'string',
          description: visionAvailable
            ? '项目根下的相对路径；list/search 可用目录范围；read/summarize 支持 Markdown 与白名单文本（txt/json/yaml/yml/toml/log/csv），summarize 只接受单个文件；read_image 支持图片（png/jpg/jpeg/webp）'
            : '项目根下的相对路径；list/search 可用目录范围；read/summarize 支持 Markdown 与白名单文本（txt/json/yaml/yml/toml/log/csv），summarize 只接受单个文件',
        },
        query: { type: 'string', description: 'search 必填的不区分大小写字面查询' },
        start_line: { type: 'integer', minimum: 1, description: 'read 默认 1' },
        max_lines: { type: 'integer', minimum: 1, maximum: MAX_READ_LINES, description: 'read 默认 200，最大 400' },
        page: { type: 'integer', minimum: 1, description: 'list 默认 1' },
        page_size: { type: 'integer', minimum: 1, maximum: MAX_LIST_PAGE_SIZE, description: 'list 默认 50，最大 100' },
        limit: { type: 'integer', minimum: 1, maximum: MAX_SEARCH_MATCHES, description: 'search 默认 20，最大 50' },
        focus: { type: 'string', description: 'summarize 的提取重点；为空时提取通用强制流程、审批、验证、禁止事项和例外' },
        mode: { type: 'string', enum: ['auto', 'raw', 'summary'], description: 'summarize 默认 auto；raw 强制原文；summary 在 4000 字符以下仍返回原文' },
      },
      required: ['project_root', 'operation'],
      additionalProperties: false,
    },
    isReadOnly: true,
    call: async (input, context): Promise<ToolCallResult> => {
      try {
        if (!hasOnlyKeys(input, ['project_root', 'operation', 'path', 'query', 'start_line', 'max_lines', 'page', 'page_size', 'limit', 'focus', 'mode'])) {
          throw new Error('包含未定义字段')
        }
        const root = await authorizeProjectRoot(deps, input.project_root, false)
        if (input.operation === 'read_image') {
          if (!hasOnlyKeys(input, ['project_root', 'operation', 'path'])) throw new Error('read_image 包含无关参数')
          if (!visionAvailable) throw new Error('read_image 仅在 Manager 模型支持视觉时可用')
          const relative = normalizeRelativePath(input.path, 'path')
          const { path, sizeBytes, image, digest } = await readProjectImage(root, relative)
          return {
            output: JSON.stringify({ operation: 'read_image', path, size_bytes: sizeBytes, digest }),
            images: [image],
            isError: false,
          }
        }
        if (input.operation === 'summarize') {
          if (!hasOnlyKeys(input, ['project_root', 'operation', 'path', 'focus', 'mode'])) throw new Error('summarize 包含无关参数')
          const relative = normalizeRelativePath(input.path, 'path')
          if (input.focus !== undefined && typeof input.focus !== 'string') throw new Error('summarize.focus 必须是字符串')
          const mode = input.mode ?? 'auto'
          if (mode !== 'auto' && mode !== 'raw' && mode !== 'summary') throw new Error('summarize.mode 必须是 auto、raw 或 summary')
          return ok(await summarizeTextFile(root, relative, input.focus as string | undefined, mode, deps.summarizer, context?.abortSignal))
        }
        if (input.operation === 'list') {
          if (!hasOnlyKeys(input, ['project_root', 'operation', 'path', 'page', 'page_size'])) throw new Error('list 包含无关参数')
          const scope = input.path === undefined ? '' : normalizeRelativePath(input.path, 'path', true)
          const page = boundedInteger(input.page, 1, Number.MAX_SAFE_INTEGER, 'page')
          const pageSize = boundedInteger(input.page_size, DEFAULT_LIST_PAGE_SIZE, MAX_LIST_PAGE_SIZE, 'page_size')
          const files = await listReadableFiles(root, scope)
          const offset = (page - 1) * pageSize
          return ok({
            operation: 'list',
            items: files.slice(offset, offset + pageSize).map(({ path: filePath, kind, size }) => ({ path: filePath, kind, size })),
            pagination: {
              page,
              page_size: pageSize,
              total_items: files.length,
              total_pages: Math.ceil(files.length / pageSize),
            },
          })
        }
        if (input.operation === 'read') {
          if (!hasOnlyKeys(input, ['project_root', 'operation', 'path', 'start_line', 'max_lines'])) throw new Error('read 包含无关参数')
          const relative = normalizeRelativePath(input.path, 'path')
          const startLine = boundedInteger(input.start_line, 1, Number.MAX_SAFE_INTEGER, 'start_line')
          const maxLines = boundedInteger(input.max_lines, DEFAULT_READ_LINES, MAX_READ_LINES, 'max_lines')
          return ok(await readTextFile(root, relative, startLine, maxLines))
        }
        if (input.operation === 'search') {
          if (!hasOnlyKeys(input, ['project_root', 'operation', 'path', 'query', 'limit'])) throw new Error('search 包含无关参数')
          const scope = input.path === undefined ? '' : normalizeRelativePath(input.path, 'path', true)
          if (typeof input.query !== 'string' || input.query.trim() === '') throw new Error('search.query 必须是非空字符串')
          const limit = boundedInteger(input.limit, DEFAULT_SEARCH_MATCHES, MAX_SEARCH_MATCHES, 'limit')
          return ok(await searchTextFiles(root, scope, input.query, limit))
        }
        throw new Error('operation 必须是 list、read、search、summarize' + (visionAvailable ? ' 或 read_image' : ''))
      } catch (error) {
        return fail('inspect_project_docs', error)
      }
    },
  })

  return [inspect]
}
