import { useTranslation } from 'react-i18next'
import type { LedgerWorker, WorkerRequestAuthorityView } from '../../services/agent-observability'
import { TOOL_CATEGORY_LABELS, CLI_DOMAIN_LABELS, VISIBLE_TOOL_CATEGORIES } from '../../types'

export function RequestAuthority({ authority, binding }: { authority?: WorkerRequestAuthorityView; binding?: LedgerWorker['origin']['request'] }) {
  const { t } = useTranslation('tasks')
  const sep = t('common.listSeparator')
  const none = t('common.none')
  if (!binding) return <section aria-label={t('requestAuthority.ariaLabel')}><h2 style={{ fontSize: 16 }}>{t('requestAuthority.title')}</h2><p>{t('requestAuthority.legacyBinding')}</p></section>
  if (!authority || authority.status !== 'verified') return <section aria-label={t('requestAuthority.ariaLabel')}><h2 style={{ fontSize: 16 }}>{t('requestAuthority.title')}</h2><p>{t('requestAuthority.unverified')}</p><small>{binding.request_id}</small></section>
  const person = authority.initiator
  const sources = authority.permission_sources
  return <section aria-label={t('requestAuthority.ariaLabel')} style={{ margin: '24px 0' }}>
    <h2 style={{ fontSize: 16 }}>{t('requestAuthority.title')}</h2>
    <p>{t('requestAuthority.initiator', {
      name: person?.display_name || person?.platform_user_id,
      relation: person?.friend_id ? t('requestAuthority.friend', { friendId: person.friend_id }) : t('requestAuthority.stranger'),
      channelId: person?.channel_id,
      platformUserId: person?.platform_user_id,
    })}</p>
    <p>{t('requestAuthority.scopeAndDelivery', {
      scope: authority.execution_scope === 'group' ? t('requestAuthority.scopeGroup') : t('requestAuthority.scopeRequest'),
      delivery: authority.delivery === 'requester_private' ? t('requestAuthority.deliveryPrivate') : t('requestAuthority.deliveryOriginal'),
    })}</p>
    <details><summary>{t('requestAuthority.ceilingSummary')}</summary>
      {[sources?.group, ...(authority.execution_scope === 'request' ? [sources?.friend] : [])].map(source => source && <div key={source.kind}>
        <strong>{source.kind === 'group' ? t('requestAuthority.sourceGroup') : t('requestAuthority.sourceFriend')} · {source.subject_id}{source.is_master ? ' · Master' : ''}</strong>
        <p>{t('requestAuthority.toolAccess', { tools: Object.entries(source.resolved.tool_access).filter(([key, allowed]) => allowed && (VISIBLE_TOOL_CATEGORIES as readonly string[]).includes(key)).map(([key]) => TOOL_CATEGORY_LABELS[key as keyof typeof TOOL_CATEGORY_LABELS] ?? key).join(sep) || none })}</p>
        <p>{t('requestAuthority.cliAccess', { clis: Object.entries(source.resolved.cli_access).filter(([, access]) => access !== 'none').map(([key, access]) => `${CLI_DOMAIN_LABELS[key as keyof typeof CLI_DOMAIN_LABELS] ?? key} ${access}`).join(sep) || none })}</p>
        <p>{t('requestAuthority.extraStorage', { storage: source.resolved.storage ? `${'scope' in source.resolved.storage ? t('requestAuthority.storageAll') : source.resolved.storage.workspace_path} · ${source.resolved.storage.access}` : t('requestAuthority.storageNone') })}</p>
        <p>{t('requestAuthority.memoryScopes', { scopes: source.resolved.memory_scopes.join(sep) || (source.kind === 'group' ? t('requestAuthority.memoryGroupDefault') : t('requestAuthority.memoryNoExtraFilter')) })}</p>
      </div>)}
    </details>
    <p>{t('requestAuthority.footnote')}</p>
    <small>{t('requestAuthority.requestId', { requestId: authority.request_id })}</small>
  </section>
}
