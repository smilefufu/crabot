/**
 * Builtin Worker Git worktree attribution, dual ownership verification, safe cleanup,
 * and >48h stale dirty-worktree reporting (protocol-agent-v3 §3 / §4.4.4 / §7.2).
 */

import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import * as path from 'node:path'
import { promisify } from 'node:util'
import { AsyncMutex } from '../async-mutex.js'
import { buildChildEnv } from '../../core/runtime-env.js'
import type { LedgerStore } from './ledger-store.js'
import type { LedgerWorker, ManagedWorktreeRecord, ManagerKey } from './ledger-types.js'

const execFileAsync = promisify(execFile)

export const STALE_WORKTREE_IDLE_MS = 48 * 60 * 60 * 1000
const GIT_TIMEOUT_MS = 5_000
const GIT_MAX_BUFFER = 4 * 1024 * 1024
const OWNER_MARKER_FILENAME = 'crabot-owner.json'

interface WorktreeOwnerMarker {
  readonly version: 1
  readonly worker_id: string
  readonly manager_key: ManagerKey
  readonly worktree_path: string
  readonly created_at: string
}

export interface WorktreeCommandSnapshot {
  /** canonical commonDir -> canonical worktree paths already present before the command ran */
  readonly beforeByCommonDir: Map<string, Set<string>>
  readonly mutex: AsyncMutex
}

export interface StaleDirtyWorktreeItem {
  readonly managerKey: ManagerKey
  readonly workerId: string
  readonly workerTitle: string
  readonly record: ManagedWorktreeRecord
  readonly branchLabel: string
  readonly headShort: string
  readonly dirtyFileCount: number
  readonly detachedUnreferenced: boolean
  readonly idleHours: number
  readonly fingerprint: string
}

interface GitResult {
  readonly ok: boolean
  readonly stdout: string
  readonly stderr: string
}

async function runGit(args: ReadonlyArray<string>, cwd?: string): Promise<GitResult> {
  try {
    const { stdout, stderr } = await execFileAsync('git', [...args], {
      ...(cwd ? { cwd } : {}),
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: GIT_MAX_BUFFER,
      encoding: 'utf8',
      windowsHide: true,
      env: buildChildEnv({
        GIT_TERMINAL_PROMPT: '0',
        GIT_OPTIONAL_LOCKS: '0',
        CRABOT_TOKEN: undefined,
        CRABOT_TASK_FRIEND_ID: undefined,
      }),
    })
    return { ok: true, stdout, stderr }
  } catch (error) {
    const err = error as { stdout?: string; stderr?: string }
    return {
      ok: false,
      stdout: typeof err.stdout === 'string' ? err.stdout : '',
      stderr: typeof err.stderr === 'string' ? err.stderr : '',
    }
  }
}

async function realpathOrResolve(target: string): Promise<string> {
  const resolved = path.resolve(target)
  try {
    return await fs.realpath(resolved)
  } catch {
    return resolved
  }
}

/** Fast syntactic prefilter: avoids spawning git for non-worktree commands. */
export function isGitWorktreeAddCommand(command: string): boolean {
  return /\bgit\b[\s\S]*\bworktree\s+add\b/.test(command)
}

function unquoteToken(token: string): string {
  if (token.length >= 2) {
    const first = token[0]
    const last = token[token.length - 1]
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      return token.slice(1, -1)
    }
  }
  return token
}

function extractCandidateRepoDirs(command: string, cwd: string): string[] {
  const dirs = new Set<string>([path.resolve(cwd)])
  const cdRegex = /(?:^|[\s;&|()])cd\s+(?:"([^"]+)"|'([^']+)'|([^\s;|&()]+))/g
  for (const match of command.matchAll(cdRegex)) {
    const raw = match[1] ?? match[2] ?? match[3]
    if (raw) dirs.add(path.resolve(cwd, raw))
  }
  const gitSegmentRegex = /\bgit\b([\s\S]*?)\bworktree\s+add\b/g
  for (const seg of command.matchAll(gitSegmentRegex)) {
    const flags = seg[1] ?? ''
    const cFlagRegex = /(?:^|\s)-C\s*(?:"([^"]+)"|'([^']+)'|([^\s;|&()]+))/g
    for (const flag of flags.matchAll(cFlagRegex)) {
      const raw = flag[1] ?? flag[2] ?? flag[3]
      if (raw) dirs.add(path.resolve(cwd, unquoteToken(raw)))
    }
  }
  return [...dirs]
}

async function listWorktreePaths(commonDir: string): Promise<string[] | undefined> {
  const res = await runGit(['--git-dir=' + commonDir, 'worktree', 'list', '--porcelain', '-z'])
  if (!res.ok) return undefined
  const paths: string[] = []
  for (const token of res.stdout.split('\0')) {
    if (token.startsWith('worktree ')) {
      paths.push(await realpathOrResolve(token.slice('worktree '.length)))
    }
  }
  return paths
}

/**
 * Snapshot existing worktrees for any git repository referenced by a `git ... worktree add`
 * command before execution so concurrent human `worktree add` calls cannot be claimed later.
 */
export async function capturePreCommandWorktrees(
  command: string,
  cwd: string,
): Promise<WorktreeCommandSnapshot | undefined> {
  if (!isGitWorktreeAddCommand(command)) return undefined
  const candidateDirs = extractCandidateRepoDirs(command, cwd)
  const beforeByCommonDir = new Map<string, Set<string>>()

  for (const dir of candidateDirs) {
    const st = await fs.stat(dir).catch(() => undefined)
    if (!st?.isDirectory()) continue
    const commonRes = await runGit(['-C', dir, 'rev-parse', '--path-format=absolute', '--git-common-dir'])
    if (!commonRes.ok) continue
    const rawCommonDir = commonRes.stdout.trim()
    if (!rawCommonDir) continue
    const commonDir = await realpathOrResolve(rawCommonDir)
    if (beforeByCommonDir.has(commonDir)) continue
    const existing = await listWorktreePaths(commonDir)
    if (!existing) continue
    beforeByCommonDir.set(commonDir, new Set(existing))
  }

  if (beforeByCommonDir.size === 0) return undefined
  return { beforeByCommonDir, mutex: new AsyncMutex() }
}

/**
 * Resolve and validate the `.git` gitdir pointer inside a linked worktree.
 * Linked worktrees always have `.git` as a regular file pointing under `<commonDir>/worktrees/<entry>`.
 */
async function resolveLinkedWorktreeAdminDir(wtPath: string, commonDir: string): Promise<string | undefined> {
  const wtStat = await fs.lstat(wtPath).catch(() => undefined)
  if (!wtStat || wtStat.isSymbolicLink() || !wtStat.isDirectory()) return undefined

  const dotGitPath = path.join(wtPath, '.git')
  const dotGitStat = await fs.lstat(dotGitPath).catch(() => undefined)
  if (!dotGitStat || dotGitStat.isSymbolicLink() || !dotGitStat.isFile()) return undefined

  const dotGitContent = await fs.readFile(dotGitPath, 'utf8').catch(() => undefined)
  const match = dotGitContent?.match(/^gitdir:\s*(.+)$/m)
  if (!match?.[1]) return undefined

  const gitDir = await realpathOrResolve(path.resolve(wtPath, match[1].trim()))
  const expectedWorktreesDir = await realpathOrResolve(path.join(commonDir, 'worktrees'))
  if (path.dirname(gitDir) !== expectedWorktreesDir) return undefined

  const gitDirStat = await fs.lstat(gitDir).catch(() => undefined)
  if (!gitDirStat || gitDirStat.isSymbolicLink() || !gitDirStat.isDirectory()) return undefined
  return gitDir
}

async function readOwnerMarker(gitDir: string): Promise<WorktreeOwnerMarker | undefined> {
  const markerPath = path.join(gitDir, OWNER_MARKER_FILENAME)
  const st = await fs.lstat(markerPath).catch(() => undefined)
  if (!st || st.isSymbolicLink() || !st.isFile()) return undefined
  try {
    const parsed = JSON.parse(await fs.readFile(markerPath, 'utf8')) as Partial<WorktreeOwnerMarker>
    if (
      parsed.version !== 1 ||
      typeof parsed.worker_id !== 'string' || !parsed.worker_id ||
      typeof parsed.manager_key !== 'string' || !parsed.manager_key ||
      typeof parsed.worktree_path !== 'string' || !parsed.worktree_path ||
      typeof parsed.created_at !== 'string'
    ) {
      return undefined
    }
    return parsed as WorktreeOwnerMarker
  } catch {
    return undefined
  }
}

async function writeOwnerMarkerAtomic(gitDir: string, marker: WorktreeOwnerMarker): Promise<boolean> {
  const existing = await readOwnerMarker(gitDir)
  if (existing) {
    return existing.worker_id === marker.worker_id
  }
  const markerPath = path.join(gitDir, OWNER_MARKER_FILENAME)
  const tmpPath = path.join(gitDir, `.${OWNER_MARKER_FILENAME}.${randomUUID()}.tmp`)
  try {
    await fs.writeFile(tmpPath, JSON.stringify(marker, null, 2), { encoding: 'utf8', mode: 0o600 })
    await fs.rename(tmpPath, markerPath)
    return true
  } finally {
    await fs.unlink(tmpPath).catch(() => {})
  }
}

/**
 * Attribute newly created linked worktrees from a single Bash command to `owner`,
 * dual-writing `commonDir/worktrees/<entry>/crabot-owner.json` and `LedgerWorker.managed_worktrees`.
 */
export async function reconcilePostCommandWorktrees(
  snapshot: WorktreeCommandSnapshot,
  owner: { readonly workerId: string; readonly managerKey: ManagerKey },
  ledger: LedgerStore,
  nowIso = new Date().toISOString(),
): Promise<ManagedWorktreeRecord[]> {
  return snapshot.mutex.run(async () => {
    const addedRecords: ManagedWorktreeRecord[] = []

    for (const [commonDir, beforePaths] of snapshot.beforeByCommonDir.entries()) {
      const currentPaths = await listWorktreePaths(commonDir)
      if (!currentPaths) continue

      for (const wtPath of currentPaths) {
        if (beforePaths.has(wtPath)) continue
        const gitDir = await resolveLinkedWorktreeAdminDir(wtPath, commonDir)
        if (!gitDir) continue

        const wrote = await writeOwnerMarkerAtomic(gitDir, {
          version: 1,
          worker_id: owner.workerId,
          manager_key: owner.managerKey,
          worktree_path: wtPath,
          created_at: nowIso,
        })
        if (!wrote) continue

        beforePaths.add(wtPath)
        addedRecords.push({
          path: wtPath,
          common_dir: commonDir,
          created_at: nowIso,
        })
      }
    }

    if (addedRecords.length > 0) {
      await ledger.upsertWorker(owner.managerKey, owner.workerId, (previous) => {
        if (!previous) return previous
        const existing = [...(previous.managed_worktrees ?? [])]
        for (const rec of addedRecords) {
          const idx = existing.findIndex((item) => item.path === rec.path)
          if (idx >= 0) {
            if (existing[idx]!.cleaned_at) {
              existing[idx] = rec
            }
          } else {
            existing.push(rec)
          }
        }
        return {
          ...previous,
          managed_worktrees: existing,
        }
      })
    }

    return addedRecords
  })
}

function isPathAtOrInside(candidatePath: string, parentPath: string): boolean {
  const rel = path.relative(parentPath, candidatePath)
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

function workerIdleAnchorMs(worker: LedgerWorker): number {
  const iso = worker.task.status === 'closed'
    ? (worker.task.closed?.at ?? worker.task.halt?.halted_at ?? worker.updated_at)
    : (worker.task.halt?.halted_at ?? worker.updated_at)
  return Date.parse(iso)
}

async function collectProtectedPaths(
  allWorkers: ReadonlyArray<{ managerKey: ManagerKey; worker: LedgerWorker }>,
  excludedWorkerIds: ReadonlySet<string>,
  nowMs: number,
): Promise<string[]> {
  const protectedRaw: string[] = []
  for (const { worker } of allWorkers) {
    if (excludedWorkerIds.has(worker.worker_id)) continue
    if (worker.task.status === 'closed') continue
    if (worker.task.status === 'halted') {
      const anchorMs = workerIdleAnchorMs(worker)
      if (!Number.isFinite(anchorMs) || nowMs - anchorMs >= STALE_WORKTREE_IDLE_MS) {
        continue
      }
    }
    for (const inc of worker.incarnations) {
      if (inc.workspace) protectedRaw.push(inc.workspace)
    }
    for (const wt of worker.managed_worktrees ?? []) {
      if (!wt.cleaned_at) protectedRaw.push(wt.path)
    }
  }
  return Promise.all(protectedRaw.map((p) => realpathOrResolve(p)))
}

function isProtectedByActiveWorker(wtRealPath: string, protectedPaths: ReadonlyArray<string>): boolean {
  return protectedPaths.some((p) => isPathAtOrInside(p, wtRealPath))
}

async function verifyOwnedWorktree(
  workerId: string,
  record: ManagedWorktreeRecord,
): Promise<
  | { readonly state: 'missing' }
  | { readonly state: 'unowned' }
  | { readonly state: 'owned'; readonly wtPath: string; readonly commonDir: string; readonly gitDir: string }
> {
  const st = await fs.lstat(record.path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return 'missing' as const
    return undefined
  })
  if (st === 'missing') return { state: 'missing' }
  if (!st || st.isSymbolicLink() || !st.isDirectory()) return { state: 'unowned' }

  const wtPath = await realpathOrResolve(record.path)
  const commonDir = await realpathOrResolve(record.common_dir)
  const gitDir = await resolveLinkedWorktreeAdminDir(wtPath, commonDir)
  if (!gitDir) return { state: 'unowned' }

  const marker = await readOwnerMarker(gitDir)
  if (!marker || marker.worker_id !== workerId) return { state: 'unowned' }

  return { state: 'owned', wtPath, commonDir, gitDir }
}

interface GitSafetyInspection {
  readonly cleanAndReachable: boolean
  readonly branchLabel: string
  readonly headShort: string
  readonly dirtyFileCount: number
  readonly detachedUnreferenced: boolean
  readonly fingerprint: string
}

function countPorcelainV2ZEntries(stdout: string): number {
  const tokens = stdout.split('\0')
  let count = 0
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]
    if (!token) continue
    if (token.startsWith('2 ')) {
      count += 1
      i += 1 // type '2' rename/copy emits an extra NUL-terminated origPath token
    } else if (/^[1u?] /.test(token)) {
      count += 1
    }
  }
  return count
}

async function inspectWorktreeSafety(wtPath: string, commonDir: string): Promise<GitSafetyInspection> {
  const statusRes = await runGit(['-C', wtPath, 'status', '--porcelain=v2', '-z', '--untracked-files=all'])
  const dirtyFileCount = statusRes.ok ? countPorcelainV2ZEntries(statusRes.stdout) : -1
  const statusClean = statusRes.ok && statusRes.stdout.length === 0 && dirtyFileCount === 0

  const headRes = await runGit(['-C', wtPath, 'rev-parse', '--verify', 'HEAD'])
  const headSha = headRes.ok ? headRes.stdout.trim() : ''
  const headShort = headSha ? headSha.slice(0, 8) : 'unknown'

  const symRes = await runGit(['-C', wtPath, 'symbolic-ref', '--quiet', '--short', 'HEAD'])
  const onBranch = symRes.ok && symRes.stdout.trim().length > 0
  const branchLabel = onBranch ? symRes.stdout.trim() : `detached@${headShort}`

  let reachable = onBranch && headSha.length > 0
  if (!reachable && headSha.length > 0) {
    const containsRes = await runGit([
      '--git-dir=' + commonDir,
      'for-each-ref',
      '--contains=' + headSha,
      '--count=1',
      '--format=%(refname)',
      'refs/heads',
      'refs/remotes',
    ])
    reachable = containsRes.ok && containsRes.stdout.trim().length > 0
  }

  const detachedUnreferenced = !onBranch && !reachable
  const fingerprint = createHash('sha256')
    .update(headSha)
    .update('\0')
    .update(branchLabel)
    .update('\0')
    .update(statusRes.ok ? statusRes.stdout : statusRes.stderr)
    .update('\0')
    .update(reachable ? 'reachable' : 'detached_unreferenced')
    .digest('hex')

  return {
    cleanAndReachable: statusClean && reachable,
    branchLabel,
    headShort,
    dirtyFileCount: Math.max(dirtyFileCount, 0),
    detachedUnreferenced,
    fingerprint,
  }
}

async function markWorktreeCleaned(
  ledger: LedgerStore,
  managerKey: ManagerKey,
  workerId: string,
  wtPath: string,
  cleanedAtIso: string,
): Promise<void> {
  await ledger.upsertWorker(managerKey, workerId, (previous) => {
    if (!previous?.managed_worktrees) return previous
    let changed = false
    const updated = previous.managed_worktrees.map((item) => {
      if (item.path !== wtPath || item.cleaned_at) return item
      changed = true
      return { ...item, cleaned_at: cleanedAtIso }
    })
    return changed ? { ...previous, managed_worktrees: updated } : previous
  })
}

async function removeAndPruneWorktree(wtPath: string, commonDir: string): Promise<void> {
  await fs.rm(wtPath, { recursive: true, force: true })
  await runGit(['--git-dir=' + commonDir, 'worktree', 'prune'])
}

async function tryCleanManagedWorktree(
  ledger: LedgerStore,
  worker: LedgerWorker,
  record: ManagedWorktreeRecord,
  protectedPaths: ReadonlyArray<string>,
  nowIso: string,
): Promise<{ readonly cleaned: boolean; readonly inspection?: GitSafetyInspection }> {
  const wtCanonical = await realpathOrResolve(record.path)
  if (isProtectedByActiveWorker(wtCanonical, protectedPaths)) {
    return { cleaned: false }
  }

  const ownership = await verifyOwnedWorktree(worker.worker_id, record)
  if (ownership.state === 'missing') {
    await runGit(['--git-dir=' + record.common_dir, 'worktree', 'prune'])
    await markWorktreeCleaned(ledger, worker.manager_key, worker.worker_id, record.path, nowIso)
    return { cleaned: true }
  }
  if (ownership.state === 'unowned') {
    return { cleaned: false }
  }

  const inspection = await inspectWorktreeSafety(ownership.wtPath, ownership.commonDir)
  if (!inspection.cleanAndReachable) {
    return { cleaned: false, inspection }
  }

  // Final re-check immediately before destructive removal to close concurrent edits.
  const recheckOwner = await verifyOwnedWorktree(worker.worker_id, record)
  if (recheckOwner.state !== 'owned') return { cleaned: false }
  const recheckStatus = await runGit(['-C', recheckOwner.wtPath, 'status', '--porcelain=v2', '-z', '--untracked-files=all'])
  if (!recheckStatus.ok || recheckStatus.stdout.length > 0) {
    const updatedInspection = await inspectWorktreeSafety(recheckOwner.wtPath, recheckOwner.commonDir)
    return { cleaned: false, inspection: updatedInspection }
  }

  await removeAndPruneWorktree(recheckOwner.wtPath, recheckOwner.commonDir)
  await markWorktreeCleaned(ledger, worker.manager_key, worker.worker_id, record.path, nowIso)
  return { cleaned: true }
}

/**
 * Reclaim clean, unreferenced-free managed worktrees for a stopped (`closed`) worker.
 * Dirty or human-owned worktrees are left untouched.
 */
export async function reclaimWorkerManagedWorktreesOnStop(
  ledger: LedgerStore,
  workerId: string,
  now = new Date(),
): Promise<string[]> {
  const found = await ledger.findWorker(workerId)
  if (!found || found.worker.task.status !== 'closed') return []
  const uncleaned = (found.worker.managed_worktrees ?? []).filter((item) => !item.cleaned_at)
  if (uncleaned.length === 0) return []

  const allWorkers = await ledger.listAllWorkers()
  const protectedPaths = await collectProtectedPaths(allWorkers, new Set([workerId]), now.getTime())
  const nowIso = now.toISOString()
  const cleanedPaths: string[] = []

  for (const record of uncleaned) {
    const res = await tryCleanManagedWorktree(ledger, found.worker, record, protectedPaths, nowIso)
    if (res.cleaned) cleanedPaths.push(record.path)
  }
  return cleanedPaths
}

/**
 * Sweep workers closed or halted for at least 48h: silently remove clean managed worktrees,
 * and report stale dirty/unreferenced worktrees whose fingerprint has not yet been notified.
 */
export async function sweepStaleManagedWorktrees(
  ledger: LedgerStore,
  now = new Date(),
): Promise<{ readonly cleanedPaths: string[]; readonly dirtyToNotify: StaleDirtyWorktreeItem[] }> {
  const allWorkers = await ledger.listAllWorkers()
  const nowMs = now.getTime()
  const nowIso = now.toISOString()

  const staleWorkers = allWorkers.filter(({ worker }) => {
    const hasUncleaned = worker.managed_worktrees?.some((item) => !item.cleaned_at) ?? false
    if (!hasUncleaned) return false
    if (worker.task.status !== 'closed' && worker.task.status !== 'halted') return false
    const anchorMs = workerIdleAnchorMs(worker)
    return Number.isFinite(anchorMs) && nowMs - anchorMs >= STALE_WORKTREE_IDLE_MS
  })
  if (staleWorkers.length === 0) return { cleanedPaths: [], dirtyToNotify: [] }

  const excludedIds = new Set(staleWorkers.map(({ worker }) => worker.worker_id))
  const protectedPaths = await collectProtectedPaths(allWorkers, excludedIds, nowMs)

  const cleanedPaths: string[] = []
  const dirtyToNotify: StaleDirtyWorktreeItem[] = []

  for (const { managerKey, worker } of staleWorkers) {
    const anchorMs = workerIdleAnchorMs(worker)
    const idleHours = Math.max(48, Math.floor((nowMs - anchorMs) / (60 * 60 * 1000)))

    for (const record of worker.managed_worktrees ?? []) {
      if (record.cleaned_at) continue
      const res = await tryCleanManagedWorktree(ledger, worker, record, protectedPaths, nowIso)
      if (res.cleaned) {
        cleanedPaths.push(record.path)
        continue
      }
      if (!res.inspection) continue
      if (record.last_notified_fingerprint === res.inspection.fingerprint) continue

      dirtyToNotify.push({
        managerKey,
        workerId: worker.worker_id,
        workerTitle: worker.task.title,
        record,
        branchLabel: res.inspection.branchLabel,
        headShort: res.inspection.headShort,
        dirtyFileCount: res.inspection.dirtyFileCount,
        detachedUnreferenced: res.inspection.detachedUnreferenced,
        idleHours,
        fingerprint: res.inspection.fingerprint,
      })
    }
  }

  return { cleanedPaths, dirtyToNotify }
}

export async function markDirtyWorktreesNotified(
  ledger: LedgerStore,
  items: ReadonlyArray<StaleDirtyWorktreeItem>,
  notifiedAtIso = new Date().toISOString(),
): Promise<void> {
  const byWorker = new Map<string, { managerKey: ManagerKey; fingerprints: Map<string, string> }>()
  for (const item of items) {
    let entry = byWorker.get(item.workerId)
    if (!entry) {
      entry = { managerKey: item.managerKey, fingerprints: new Map() }
      byWorker.set(item.workerId, entry)
    }
    entry.fingerprints.set(item.record.path, item.fingerprint)
  }

  for (const [workerId, { managerKey, fingerprints }] of byWorker.entries()) {
    await ledger.upsertWorker(managerKey, workerId, (previous) => {
      if (!previous?.managed_worktrees) return previous
      let changed = false
      const updated = previous.managed_worktrees.map((record) => {
        const fingerprint = fingerprints.get(record.path)
        if (!fingerprint) return record
        changed = true
        return {
          ...record,
          last_notified_fingerprint: fingerprint,
          last_notified_at: notifiedAtIso,
        }
      })
      return changed ? { ...previous, managed_worktrees: updated } : previous
    })
  }
}

export function formatStaleDirtyWorktreesInquiry(items: ReadonlyArray<StaleDirtyWorktreeItem>): string {
  const lines = items.map((item, index) => {
    const reasons: string[] = []
    if (item.dirtyFileCount > 0) reasons.push(`未提交/未跟踪文件 ${item.dirtyFileCount} 个`)
    if (item.detachedUnreferenced) reasons.push('存在未被分支引用的游离 HEAD 提交')
    if (reasons.length === 0) reasons.push('工作区状态需要确认')
    return `${index + 1}. \`${item.record.path}\`\n   - 分支/HEAD：\`${item.branchLabel}\`（\`${item.headShort}\`）｜状态：${reasons.join('，')}｜已闲置约 ${item.idleHours} 小时`
  })
  return [
    `[Worktree 巡检] 发现 ${items.length} 个 Crabot 创建并闲置超过 48 小时的 Git worktree 尚有未提交或未入分支内容，未自动清理：`,
    ...lines,
    '如不再需要，请直接回复我确认清理哪几项（或“全部删掉”），我会为你安全移除。',
  ].join('\n')
}
