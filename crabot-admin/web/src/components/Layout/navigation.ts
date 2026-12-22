import i18n from '../../i18n'

export interface NavigationItem { to: string; label: string; match?: string }
export interface NavigationGroup {
  id: string
  label: string
  hint: string
  items: NavigationItem[]
  advanced?: NavigationItem[]
}

export function getNavigationGroups(): NavigationGroup[] {
  const t = (key: string) => i18n.t(`nav:${key}`)
  return [
    { id: 'chat', label: t('groups.chat.label'), hint: t('groups.chat.hint'), items: [{ to: '/chat', label: t('groups.chat.items.chat') }] },
    { id: 'tasks', label: t('groups.tasks.label'), hint: t('groups.tasks.hint'), items: [
      { to: '/traces', label: t('groups.tasks.items.traces') }, { to: '/schedules', label: t('groups.tasks.items.schedules') },
    ] },
    { id: 'workspace', label: t('groups.workspace.label'), hint: t('groups.workspace.hint'), items: [{ to: '/workspaces', label: t('groups.workspace.items.workspaces') }] },
    { id: 'memory', label: t('groups.memory.label'), hint: t('groups.memory.hint'), items: [
      { to: '/memory/long-term', label: t('groups.memory.items.longTerm') }, { to: '/memory/short-term', label: t('groups.memory.items.shortTerm') }, { to: '/memory/scenes', label: t('groups.memory.items.scenes') },
    ] },
    { id: 'abilities', label: t('groups.abilities.label'), hint: t('groups.abilities.hint'), items: [
      { to: '/providers', label: t('groups.abilities.items.providers') }, { to: '/skills', label: t('groups.abilities.items.skills') },
      { to: '/mcp-servers', label: t('groups.abilities.items.mcpServers') }, { to: '/subagents', label: t('groups.abilities.items.subagents') },
    ], advanced: [{ to: '/agents/config', label: t('groups.abilities.advanced.agentConfig') }, { to: '/agents/workers', label: t('groups.abilities.advanced.workers') }] },
    { id: 'social', label: t('groups.social.label'), hint: t('groups.social.hint'), items: [
      { to: '/dialog-objects', label: t('groups.social.items.dialogObjects') }, { to: '/channels/config', match: '/channels', label: t('groups.social.items.channels') },
      { to: '/permission-templates', label: t('groups.social.items.permissions') },
    ] },
    { id: 'settings', label: t('groups.settings.label'), hint: t('groups.settings.hint'), items: [
      { to: '/settings', label: t('groups.settings.items.general') }, { to: '/desktop/permissions', label: t('groups.settings.items.desktopPermissions') },
      { to: '/backup', label: t('groups.settings.items.backup') }, { to: '/modules', label: t('groups.settings.items.modules') },
    ], advanced: [{ to: '/migrate/openclaw', label: t('groups.settings.advanced.import') }, { to: '/desktop/diagnostics', label: t('groups.settings.advanced.diagnostics') }] },
  ]
}

export function matchesNavigation(path: string, item: NavigationItem): boolean {
  const prefix = item.match ?? item.to
  return path === prefix || path.startsWith(prefix + '/')
}

export function navigationForPath(path: string): NavigationGroup | undefined {
  return getNavigationGroups().find(group => [...group.items, ...(group.advanced ?? [])].some(item => matchesNavigation(path, item)))
}
