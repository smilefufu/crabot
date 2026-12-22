import i18n from '../../i18n'
import type { CliAccessConfig, StoragePermission, ToolAccessConfig } from '../../types'
import type { FriendPermissionConfig } from '../../services/friend'

function cloneStorage(storage: StoragePermission | null): StoragePermission | null {
  return storage ? { ...storage } : null
}

function cloneToolAccess(toolAccess: ToolAccessConfig): ToolAccessConfig {
  return { ...toolAccess }
}

function cloneCliAccess(cliAccess: CliAccessConfig): CliAccessConfig {
  return { ...cliAccess }
}

export function summarizeFriendStorage(storage: StoragePermission | null): string {
  if (!storage) return i18n.t('social:utils.storageNone')
  return `${'scope' in storage ? i18n.t('social:utils.storageAllDirs') : storage.workspace_path} · ${storage.access === 'read' ? i18n.t('social:utils.accessRead') : i18n.t('social:utils.accessReadWrite')}`
}

export function summarizeFriendMemoryScopes(sessionId: string, scopes: string[]): string {
  if (scopes.length === 0) return i18n.t('social:utils.scopesEmpty')
  if (scopes.length === 1 && scopes[0] === sessionId) return i18n.t('social:utils.scopesCurrentSession')
  return scopes.join(', ')
}

export function parseMemoryScopes(value: string): string[] {
  return value
    .split(/[\n,]/)
    .map((scope) => scope.trim())
    .filter(Boolean)
}

export type FriendPermissionEffectiveConfig = Pick<
  FriendPermissionConfig,
  'tool_access' | 'cli_access' | 'storage' | 'memory_scopes'
>

export function buildExplicitFriendPermissionConfig(
  config: FriendPermissionEffectiveConfig
): FriendPermissionEffectiveConfig {
  return {
    tool_access: cloneToolAccess(config.tool_access),
    cli_access: cloneCliAccess(config.cli_access),
    storage: cloneStorage(config.storage),
    memory_scopes: [...config.memory_scopes],
  }
}
