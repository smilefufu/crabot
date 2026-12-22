import type { ExecutionObservation } from 'crabot-shared/dist/execution-observation.js'
import { useTranslation } from 'react-i18next'

export function ExecutionFacts({ observation }: { observation?: ExecutionObservation }) {
  const { t } = useTranslation('tasks')
  const sep = t('common.listSeparator')
  const none = t('common.none')
  return <section aria-label={t('executionFacts.ariaLabel')} style={{ margin: '24px 0' }}>
    <h2 style={{ fontSize: 16 }}>{t('executionFacts.title')}</h2>
    {!observation || observation.state === 'legacy_unknown'
      ? <p>{t('executionFacts.legacyUnknown')}</p>
      : <div>
        <p>{t('executionFacts.recordedLine', { source: observation.source, observedAt: observation.observed_at, policyVersion: observation.policy_version })}</p>
        <p>{t('executionFacts.tools', { tools: observation.tools?.join(sep) || (observation.tools === null ? t('executionFacts.nativeToolsUnknown') : none) })}</p>
        <p>{t('executionFacts.childAndMcp', { children: observation.child_profiles.join(sep) || none, mcp: observation.mcp_servers.join(sep) || none })}</p>
        <p>{t('executionFacts.skills', { skills: observation.skills.join(sep) || none })}</p>
        <p>{observation.constraints.join(' ')}</p>
        <small>{t('executionFacts.revision', { revision: observation.revision })}</small>
      </div>}
    <p style={{ fontSize: 12, color: 'var(--text-muted)' }}>{t('executionFacts.footnote')}</p>
  </section>
}
