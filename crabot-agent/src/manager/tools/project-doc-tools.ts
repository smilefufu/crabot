import { createHash } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { StringDecoder } from 'node:string_decoder'

import { checkFileAccess, denied, type ManagedWorkspaceScope } from '../../permissions/tool-authorization.js'
import { defineTool } from '../../engine/index.js'
import { runRipgrep } from '../../engine/tools/ripgrep-helper.js'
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
const SCAN_TIMEOUT_MS = 15_000
const MAX_LIST_CANDIDATES = 5_000
const MAX_SEARCH_STDOUT_BYTES = 64 * 1024 * 1024
const SUMMARY_RAW_BELOW_CHARS = 4000
const SUMMARY_MAX_CHARS = 2000
const SUMMARY_MAX_LINES = 80
const SUMMARY_MAX_QUOTES = 8
const SUMMARY_CACHE_CAPACITY = 32
const SUMMARY_TIMEOUT_MS = 60_000
const LIST_TRUNCATED_HINT = '目录范围较大导致列举结果已截断，请通过更具体的 path 子目录缩小范围后重试。'
const SEARCH_TIMEOUT_HINT = '搜索超时，仅返回已收集的部分结果，请通过更具体的 path 子目录缩小范围后重试。'
const EXCLUDED_DIRECTORIES = new Set([
  '.git', 'node_modules', '.pnpm-store', 'dist', 'build', 'coverage', '.next',
  '.worktree', '.worktrees', '.venv', 'venv', '__pycache__', '.pytest_cache',
  '.ruff_cache', '.mypy_cache', '.cache', 'target',
])
/** read/search 支持的文本文件白名单（Markdown 之外）。 */
const TEXT_EXTENSIONS = new Set(['.txt', '.json', '.yaml', '.yml', '.toml', '.log', '.csv'])
const TEXT_READABLE_EXTENSIONS = new Set(['.md', ...TEXT_EXTENSIONS])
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
  /** 内部/测试注入：覆盖 list/search 扫描超时（默认 15s）。 */
  readonly scanTimeoutMs?: number
  /** 内部/测试注入：覆盖 list 候选上限（默认 5000）。 */
  readonly maxListCandidates?: number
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

function assertNotAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new Error('操作已取消')
}

function createLineDecoder(onLine: (line: string) => boolean | void): {
  push: (chunk: Buffer) => boolean
  flush: () => void
} {
  const decoder = new StringDecoder('utf8')
  let remainder = ''
  let stopped = false

  const emitLine = (raw: string): boolean => {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw
    if (line === '') return false
    if (onLine(line) === true) {
      stopped = true
      return true
    }
    return false
  }

  return {
    push(chunk: Buffer): boolean {
      if (stopped) return true
      const text = remainder + decoder.write(chunk)
      let start = 0
      for (;;) {
        const nl = text.indexOf('\n', start)
        if (nl < 0) break
        const segment = text.slice(start, nl)
        start = nl + 1
        if (emitLine(segment)) {
          remainder = ''
          return true
        }
      }
      remainder = text.slice(start)
      return false
    },
    flush(): void {
      if (stopped) return
      const tail = remainder + decoder.end()
      remainder = ''
      if (tail !== '') emitLine(tail)
    },
  }
}

function normalizeRgRelativePath(raw: string): string | null {
  let normalized = raw.replace(/\\/g, '/')
  while (normalized.startsWith('./')) normalized = normalized.slice(2)
  if (normalized.endsWith('/')) normalized = normalized.slice(0, -1)
  if (!normalized || normalized.includes('\0') || path.posix.isAbsolute(normalized) || path.win32.isAbsolute(normalized)) {
    return null
  }
  const segments = normalized.split('/')
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..' || EXCLUDED_DIRECTORIES.has(segment))) {
    return null
  }
  return normalized
}

function gitignoreLineToRule(rawLine: string): { negated: boolean; dirOnly: boolean; anchored: boolean; regex: RegExp } | null {
  const trimmed = rawLine.replace(/\r$/, '')
  if (!trimmed || trimmed.startsWith('#')) return null
  let pattern = trimmed
  const negated = pattern.startsWith('!')
  if (negated) pattern = pattern.slice(1)
  if (pattern.startsWith('\\#') || pattern.startsWith('\\!')) pattern = pattern.slice(1)
  if (!pattern) return null
  const dirOnly = pattern.endsWith('/')
  if (dirOnly) pattern = pattern.slice(0, -1)
  if (!pattern) return null
  const anchored = pattern.startsWith('/')
  if (anchored) pattern = pattern.slice(1)
  const hasSlash = pattern.includes('/')
  let regexBody = ''
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i]
    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        if (pattern[i + 2] === '/') {
          regexBody += '(?:.*/)?'
          i += 2
        } else {
          regexBody += '.*'
          i += 1
        }
      } else {
        regexBody += '[^/]*'
      }
    } else if (ch === '?') {
      regexBody += '[^/]'
    } else {
      regexBody += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&')
    }
  }
  const full = anchored || hasSlash
    ? `^${regexBody}(?:/.*)?$`
    : `(?:^|/)${regexBody}(?:/.*)?$`
  return { negated, dirOnly, anchored, regex: new RegExp(full) }
}

/**
 * 判断祖先目录的 .gitignore 是否直接忽略了显式传入的 scope 目录本身（含 dir/、dir/*、dir/**）。
 * 用途：调用方显式指定 path="build_tmp/xxx" 时允许穿透进入，而不被祖先规则整目录屏蔽。
 */
function isScopeIgnoredByGitignore(content: string, scopeParts: ReadonlyArray<string>): boolean {
  const rules = content.split('\n').map(gitignoreLineToRule).filter((rule): rule is NonNullable<typeof rule> => rule !== null)
  if (rules.length === 0 || scopeParts.length === 0) return false
  for (let depth = 1; depth <= scopeParts.length; depth += 1) {
    const dirRel = scopeParts.slice(0, depth).join('/')
    const childProbe = `${dirRel}/__crabot_probe__`
    let dirIgnored = false
    let childIgnored = false
    for (const rule of rules) {
      if (rule.regex.test(dirRel)) dirIgnored = !rule.negated
      if (!rule.dirOnly && rule.regex.test(childProbe)) childIgnored = !rule.negated
    }
    if (dirIgnored || childIgnored) return true
  }
  return false
}

/** 仅收集 root 到 scope 上级之间的普通 .gitignore 文件，彻底隔离项目根之上的父目录规则。 */
async function collectAncestorGitignoreFiles(root: string, scope: string): Promise<string[]> {
  const scopeParts = scope === '' ? [] : scope.split(path.sep)
  const files: string[] = []
  let current = root
  // depth 遍历到 scope 的父目录（scope === '' 时不需额外传，rg 自行读 root/.gitignore）
  for (let i = 0; i < scopeParts.length; i += 1) {
    const candidate = path.join(current, '.gitignore')
    try {
      const stat = await fs.lstat(candidate)
      if (!stat.isSymbolicLink() && stat.isFile()) {
        const content = await fs.readFile(candidate, 'utf-8')
        const remainingParts = scopeParts.slice(i)
        if (!isScopeIgnoredByGitignore(content, remainingParts)) {
          files.push(candidate)
        }
      }
    } catch {
      // 缺失或不可读 .gitignore 静默跳过
    }
    current = path.join(current, scopeParts[i])
  }
  return files
}

function caseInsensitiveExtensionTypeSpec(extensions: ReadonlySet<string>): string {
  const parts = Array.from(extensions).map((ext) => {
    const bare = ext.startsWith('.') ? ext.slice(1) : ext
    return Array.from(bare)
      .map((ch) => (/[a-z]/i.test(ch) ? `[${ch.toLowerCase()}${ch.toUpperCase()}]` : ch))
      .join('')
  })
  return `crabot:*.{${parts.join(',')}}`
}

function buildRgScanArgs(
  ignoreFiles: ReadonlyArray<string>,
  extensions: ReadonlySet<string>,
  extraArgs: ReadonlyArray<string>,
): string[] {
  const args = [
    '--no-config',
    '--hidden',
    '--no-require-git',
    '--no-ignore-parent',
    '--no-ignore-global',
  ]
  for (const ignoreFile of ignoreFiles) args.push('--ignore-file', ignoreFile)
  args.push(...extraArgs)
  // 使用 --type-add/--type 过滤扩展名而非 --iglob，避免正向 --iglob 覆盖 .gitignore 文件排除规则。
  args.push('--type-add', caseInsensitiveExtensionTypeSpec(extensions), '--type', 'crabot')
  for (const excluded of EXCLUDED_DIRECTORIES) {
    args.push('--glob', `!${excluded}`, '--glob', `!${excluded}/**`)
  }
  return args
}

function isIgnorableRgStderr(stderr: string): boolean {
  const lines = stderr.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
  if (lines.length === 0) return true
  return lines.every((line) => /(?:os error [23]\b|no such file or directory|cannot find the (?:file|path))/i.test(line))
}

function isEnoentError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  if (code === 'ENOENT' || code === 'ENOTDIR') return true
  const msg = error instanceof Error ? error.message : String(error)
  return msg.includes('ENOENT') || msg.includes('不存在或不可读')
}

/** 仅检查 scope 当前层的合法项目内文件软链（例如 AGENTS.md -> CLAUDE.md），不跟随目录软链。 */
async function collectDirectScopeSymlinks(
  root: string,
  scope: string,
  extensions: ReadonlySet<string>,
): Promise<ListedFile[]> {
  const scopeDir = scope === '' ? root : path.join(root, scope)
  let entries: Array<import('node:fs').Dirent>
  try {
    entries = await fs.readdir(scopeDir, { withFileTypes: true })
  } catch (error) {
    if (isEnoentError(error)) return []
    throw error
  }
  const found: ListedFile[] = []
  for (const entry of entries) {
    if (!entry.isSymbolicLink() || EXCLUDED_DIRECTORIES.has(entry.name)) continue
    if (!extensions.has(fileExtension(entry.name))) continue
    const rel = scope === '' ? entry.name : path.join(scope, entry.name)
    try {
      const resolved = await resolveExisting(root, rel)
      if (!resolved.stat.isFile()) continue
      found.push({
        path: protocolPath(rel),
        realPath: resolved.realPath,
        kind: resolved.kind,
        size: resolved.stat.size,
      })
    } catch {
      // 悬空、越界或指向目录的软链接在遍历中忽略，防止污染或中断合法扫描
    }
  }
  return found
}

async function listReadableFilesBounded(
  root: string,
  scope: string,
  page: number,
  pageSize: number,
  callerSignal: AbortSignal | undefined,
  scanTimeoutMs: number,
  maxCandidates: number,
) {
  assertNotAborted(callerSignal)
  if (scope !== '') {
    const resolved = await resolveExisting(root, scope)
    if (resolved.stat.isFile()) {
      const item = await listedFile(root, scope)
      const offset = (page - 1) * pageSize
      return {
        operation: 'list' as const,
        items: offset === 0 ? [{ path: item.path, kind: item.kind, size: item.size }] : [],
        pagination: { page, page_size: pageSize, total_items: 1, total_pages: 1 },
        truncated: false,
      }
    }
    if (!resolved.stat.isDirectory()) throw new Error('path 目标既不是可读文件也不是目录')
    if (resolved.kind === 'symlink') throw new Error('list/search 范围不能是目录软链接')
  }

  const ignoreFiles = await collectAncestorGitignoreFiles(root, scope)
  const target = scope === '' ? '.' : protocolPath(scope)
  const args = buildRgScanArgs(ignoreFiles, LISTED_EXTENSIONS, ['--files'])
  args.push('--', target)

  const candidates = new Set<string>()
  let hitScanLimit = false
  const decoder = createLineDecoder((line) => {
    const rel = normalizeRgRelativePath(line)
    if (!rel || !LISTED_EXTENSIONS.has(fileExtension(rel))) return
    candidates.add(rel)
    if (candidates.size > maxCandidates) {
      hitScanLimit = true
      return true
    }
  })

  const result = await runRipgrep(args, {
    cwd: root,
    timeoutMs: scanTimeoutMs,
    signal: callerSignal,
    detached: false,
    collectStdout: false,
    onStdoutChunk: (chunk) => decoder.push(chunk),
  })
  decoder.flush()
  assertNotAborted(callerSignal)

  if (!hitScanLimit && candidates.size <= maxCandidates) {
    for (const symlink of await collectDirectScopeSymlinks(root, scope, LISTED_EXTENSIONS)) {
      candidates.add(symlink.path)
      if (candidates.size > maxCandidates) {
        hitScanLimit = true
        break
      }
    }
  }

  if (result.exitCode === 2 && candidates.size === 0 && !result.timedOut && !hitScanLimit && !isIgnorableRgStderr(result.stderr)) {
    throw new Error(result.stderr.trim() || '目录列举失败')
  }

  const timedOut = result.timedOut && !hitScanLimit
  const truncated = hitScanLimit || timedOut || (result.truncated && !hitScanLimit)
  const truncatedReason = hitScanLimit ? 'scan_limit' as const : timedOut ? 'timeout' as const : truncated ? 'scan_limit' as const : undefined

  const sorted = Array.from(candidates)
    .slice(0, maxCandidates)
    .sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))
  const offset = (page - 1) * pageSize
  const pageSlice = sorted.slice(offset, offset + pageSize)
  const items: Array<{ path: string; kind: 'file' | 'symlink'; size: number }> = []
  for (const rel of pageSlice) {
    try {
      const file = await listedFile(root, rel.split('/').join(path.sep))
      items.push({ path: file.path, kind: file.kind, size: file.size })
    } catch {
      // 并发删除或中途变为不合法软链接的文件跳过，不炸整次 list
    }
  }

  return {
    operation: 'list' as const,
    items,
    pagination: {
      page,
      page_size: pageSize,
      total_items: sorted.length,
      total_pages: Math.ceil(sorted.length / pageSize),
    },
    truncated,
    ...(truncatedReason ? { truncated_reason: truncatedReason, hint: LIST_TRUNCATED_HINT } : {}),
  }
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

function decodeRgTextField(field: { text?: string; bytes?: string } | undefined): string {
  if (!field) return ''
  if (typeof field.text === 'string') return field.text
  if (typeof field.bytes === 'string') return Buffer.from(field.bytes, 'base64').toString('utf8')
  return ''
}

function searchLinesInBody(
  filePath: string,
  body: string,
  needle: string,
  limit: number,
  out: Array<{ path: string; line: number; text: string }>,
): boolean {
  const lines = textLines(body)
  for (let i = 0; i < lines.length; i += 1) {
    const text = lines[i]
    if (!text.toLowerCase().includes(needle)) continue
    if (out.length >= limit) return true
    out.push({ path: filePath, line: i + 1, text: Array.from(text).slice(0, 500).join('') })
  }
  return false
}

async function searchTextFiles(
  root: string,
  scope: string,
  query: string,
  limit: number,
  callerSignal: AbortSignal | undefined,
  scanTimeoutMs: number,
) {
  assertNotAborted(callerSignal)
  if (scope !== '') {
    const resolved = await resolveExisting(root, scope)
    if (resolved.stat.isFile()) {
      assertReadableTextPath(scope)
      if (resolved.stat.size > MAX_READ_FILE_BYTES) throw new Error('文件超过 1 MiB，拒绝搜索')
      const body = await fs.readFile(resolved.realPath, 'utf-8')
      const matches: Array<{ path: string; line: number; text: string }> = []
      const truncated = searchLinesInBody(protocolPath(scope), body, query.toLowerCase(), limit, matches)
      return { operation: 'search' as const, matches, truncated }
    }
    if (!resolved.stat.isDirectory()) throw new Error('path 目标既不是可读文件也不是目录')
    if (resolved.kind === 'symlink') throw new Error('list/search 范围不能是目录软链接')
  }

  const ignoreFiles = await collectAncestorGitignoreFiles(root, scope)
  const target = scope === '' ? '.' : protocolPath(scope)
  const args = buildRgScanArgs(ignoreFiles, TEXT_READABLE_EXTENSIONS, [
    '--fixed-strings',
    '--ignore-case',
    '--max-filesize',
    String(MAX_READ_FILE_BYTES),
    '--threads',
    '1',
    '--json',
  ])
  args.push('-e', query, '--', target)

  const rawMatches: Array<{ path: string; line: number; text: string }> = []
  const collectCap = limit + 8
  let hitMatchLimit = false
  const decoder = createLineDecoder((line) => {
    let parsed: {
      type?: string
      data?: {
        path?: { text?: string; bytes?: string }
        line_number?: number
        lines?: { text?: string; bytes?: string }
      }
    }
    try {
      parsed = JSON.parse(line)
    } catch {
      return
    }
    if (parsed.type !== 'match' || !parsed.data) return
    const rel = normalizeRgRelativePath(decodeRgTextField(parsed.data.path))
    if (!rel) return
    const ext = fileExtension(rel)
    if (!TEXT_READABLE_EXTENSIONS.has(ext)) return
    const lineNum = parsed.data.line_number
    if (typeof lineNum !== 'number' || !Number.isInteger(lineNum) || lineNum < 1) return
    const rawLine = decodeRgTextField(parsed.data.lines).replace(/\r?\n$/, '')
    rawMatches.push({
      path: rel,
      line: lineNum,
      text: Array.from(rawLine).slice(0, 500).join(''),
    })
    if (rawMatches.length >= collectCap) {
      hitMatchLimit = true
      return true
    }
  })

  const result = await runRipgrep(args, {
    cwd: root,
    maxBytes: MAX_SEARCH_STDOUT_BYTES,
    timeoutMs: scanTimeoutMs,
    signal: callerSignal,
    detached: false,
    collectStdout: false,
    onStdoutChunk: (chunk) => decoder.push(chunk),
  })
  decoder.flush()
  assertNotAborted(callerSignal)

  if (result.exitCode === 2 && rawMatches.length === 0 && !result.timedOut && !hitMatchLimit && !isIgnorableRgStderr(result.stderr)) {
    throw new Error(result.stderr.trim() || '文档搜索失败')
  }

  const verifiedCache = new Map<string, boolean>()
  const verified: Array<{ path: string; line: number; text: string }> = []
  for (const match of rawMatches) {
    let allowed = verifiedCache.get(match.path)
    if (allowed === undefined) {
      try {
        const resolved = await resolveExisting(root, match.path.split('/').join(path.sep))
        allowed = resolved.stat.isFile()
      } catch {
        allowed = false
      }
      verifiedCache.set(match.path, allowed)
    }
    if (!allowed) continue
    verified.push(match)
    if (verified.length > limit) break
  }

  if (verified.length <= limit && !result.timedOut && !hitMatchLimit) {
    const symlinks = await collectDirectScopeSymlinks(root, scope, TEXT_READABLE_EXTENSIONS)
    const needle = query.toLowerCase()
    for (const symlink of symlinks) {
      if (symlink.size > MAX_READ_FILE_BYTES) continue
      if (verifiedCache.has(symlink.path)) continue
      try {
        const body = await fs.readFile(symlink.realPath, 'utf-8')
        if (searchLinesInBody(symlink.path, body, needle, limit + 1, verified)) break
      } catch {
        // 并发消失时跳过
      }
      if (verified.length > limit) break
    }
  }

  const reachedLimit = verified.length > limit
  const matches = verified.slice(0, limit)
  const timedOut = result.timedOut && !reachedLimit
  const truncated = reachedLimit || timedOut || (result.truncated && !hitMatchLimit)
  return {
    operation: 'search' as const,
    matches,
    truncated,
    ...(timedOut ? { truncated_reason: 'timeout' as const, hint: SEARCH_TIMEOUT_HINT } : {}),
  }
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
  const scanTimeoutMs = deps.scanTimeoutMs ?? SCAN_TIMEOUT_MS
  const maxListCandidates = deps.maxListCandidates ?? MAX_LIST_CANDIDATES
  const inspect = defineTool({
    name: 'inspect_project_docs',
    description: visionAvailable
      ? '在本处理回合有权访问的项目根内，按需列举、分段读取或字面搜索文档（Markdown 与白名单文本），长文档可先 summarize 得到带原文行号的结构化摘要；也可读取产物图片（read_image，返回图像供视觉分析）。list/search 默认遵循项目内 .gitignore（显式指定 path 可进入被忽略子目录）、跳过 >1 MiB 文本并受 15s 超时与扫描上限保护。摘要只作导航，不可逆动作前仍应回读原文。'
      : '在本处理回合有权访问的项目根内，按需列举、分段读取或字面搜索文档（Markdown 与白名单文本），长文档可先 summarize 得到带原文行号的结构化摘要。list/search 默认遵循项目内 .gitignore（显式指定 path 可进入被忽略子目录）、跳过 >1 MiB 文本并受 15s 超时与扫描上限保护。摘要只作导航，不可逆动作前仍应回读原文。',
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
          return ok(await listReadableFilesBounded(root, scope, page, pageSize, context?.abortSignal, scanTimeoutMs, maxListCandidates))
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
          return ok(await searchTextFiles(root, scope, input.query, limit, context?.abortSignal, scanTimeoutMs))
        }
        throw new Error('operation 必须是 list、read、search、summarize' + (visionAvailable ? ' 或 read_image' : ''))
      } catch (error) {
        return fail('inspect_project_docs', error)
      }
    },
  })

  return [inspect]
}
