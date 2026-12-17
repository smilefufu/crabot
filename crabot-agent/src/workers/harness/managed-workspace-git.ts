import { executeManagedGitCheck, type ManagedFileToolAccess } from '../../engine/managed-file-tool.js'
import type { WorkspaceGitCheck, WorkspaceGitObservation } from '../types.js'
import { workspaceGitError } from './workspace-git-inspector.js'

const oid = (s: unknown): s is string => typeof s === 'string' && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(s)
const relative = (s: unknown): s is string => typeof s === 'string' && !s.includes('\0')
  && s.split('/').every(part => part !== '' && part !== '..' && part !== '.')

function validSummary(check: WorkspaceGitCheck, compare: boolean): boolean {
  const { current, commits, comparison, commits_truncated } = check
  if (current.workspace_root !== '/workspace' || check.baseline || !Number.isFinite(Date.parse(current.captured_at))
    || !Array.isArray(commits) || commits.length > 100 || !commits.every(oid) || typeof commits_truncated !== 'boolean'
    || !['unavailable', 'advanced', 'same_head', 'history_changed'].includes(comparison)
    || (!compare && comparison !== 'unavailable') || (comparison !== 'advanced' && commits.length)) return false
  const state = current.state
  if (state.status === 'error') return comparison === 'unavailable'
  return state.status === 'repository' && state.repository_root === '/workspace' && state.scope === 'repository'
    && state.linked_worktree === false && (state.head === null || oid(state.head))
    && Number.isSafeInteger(state.change_count) && state.dirty === (state.change_count > 0)
    && Array.isArray(state.changes) && state.changes.length === Math.min(state.change_count, 100)
    && state.changes.every(item => relative(item.path) && (item.previous_path === undefined || relative(item.previous_path)))
}

export async function inspectManagedWorkspaceGit(root: string, baseline: WorkspaceGitObservation | undefined,
  access: ManagedFileToolAccess, signal?: AbortSignal): Promise<WorkspaceGitCheck> {
  const unavailable = (reason: 'access_denied' | 'inspection_failed'): WorkspaceGitCheck => ({
    current: workspaceGitError(root, reason), comparison: 'unavailable', comparison_reason: reason,
    commits: [], commits_truncated: false,
  })
  try {
    if (signal?.aborted || !await access.authorize()) return unavailable('access_denied')
    const prior = baseline?.state
    const compare = prior?.status === 'repository' && baseline?.workspace_root === root
      && prior.repository_root === root && !prior.linked_worktree && prior.scope === 'repository'
    if (compare && prior.head !== null && !oid(prior.head)) return unavailable('inspection_failed')
    const response = await executeManagedGitCheck(root, compare ? { head: prior.head } : {}, access, signal)
    if ('error' in response) return unavailable('inspection_failed')
    const check = JSON.parse(response.stdout) as WorkspaceGitCheck
    if (!validSummary(check, compare)) return unavailable('inspection_failed')
    const { state } = check.current
    if (state.status === 'repository') state.repository_root = root
    check.current.workspace_root = root
    if (baseline) check.baseline = baseline
    if (baseline && !compare && state.status === 'repository') {
      check.comparison_reason = prior?.status === 'error' ? 'baseline_failed' : 'repository_changed'
    }
    return check
  } catch {
    return unavailable('inspection_failed')
  }
}
