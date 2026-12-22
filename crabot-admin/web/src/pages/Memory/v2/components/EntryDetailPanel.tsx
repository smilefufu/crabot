import React from 'react'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { Link } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import type { MemoryEntryV2 } from '../../../../services/memoryV2'
import { AuthorBadge } from './AuthorBadge'

export interface EntryDetailPanelProps {
  entry: MemoryEntryV2 | null
  onEdit: (e: MemoryEntryV2) => void
  onDelete: (e: MemoryEntryV2) => void
  onRestore?: (e: MemoryEntryV2) => void
  onPurge?: (e: MemoryEntryV2) => void
  onCompareVersion?: (prevVersionId: string) => void
}

export const EntryDetailPanel: React.FC<EntryDetailPanelProps> = ({
  entry, onEdit, onDelete, onRestore, onPurge, onCompareVersion,
}) => {
  const { t } = useTranslation('memory')

  if (!entry) return <div className="mem-detail__placeholder">{t('detail.placeholder')}</div>

  const fm = entry.frontmatter
  const isTrash = entry.status === 'trash'
  const invalidatedSuffix = t('detail.invalidatedSuffix')

  const actions = isTrash ? (
    <div className="mem-detail__actions">
      <button type="button" className="mem-detail__btn mem-detail__btn--primary" onClick={() => onRestore?.(entry)}>{t('detail.restore')}</button>
      <button type="button" className="mem-detail__btn mem-detail__btn--danger" onClick={() => onPurge?.(entry)}>{t('detail.purge')}</button>
    </div>
  ) : (
    <div className="mem-detail__actions">
      <button type="button" className="mem-detail__btn" onClick={() => onEdit(entry)}>{t('common.edit')}</button>
      <button type="button" className="mem-detail__btn mem-detail__btn--danger" onClick={() => onDelete(entry)}>{t('common.delete')}</button>
    </div>
  )

  return (
    <div className="mem-detail">
      <div className="mem-detail__header">
        <div>
          <h2 className="mem-detail__title">{entry.brief}</h2>
          {fm && (
            <div className="mem-detail__meta">
              <span>{t(`types.${fm.type}`, { defaultValue: fm.type })}</span>
              <span className="mem-detail__meta-sep" aria-hidden="true">·</span>
              <span>{t(`detail.maturities.${fm.maturity}`, { defaultValue: fm.maturity })}</span>
              <span className="mem-detail__meta-sep" aria-hidden="true">·</span>
              <AuthorBadge author={fm.author} />
            </div>
          )}
        </div>
        {actions}
      </div>

      {fm?.invalidated_by && (
        <div className="mem-detail__banner mem-detail__banner--warn">
          {t('detail.invalidatedPrefix')}{' '}
          <Link to={`/memory/long-term?focus=${encodeURIComponent(fm.invalidated_by)}`}>{fm.invalidated_by}</Link>
          {invalidatedSuffix ? ` ${invalidatedSuffix}` : null}
        </div>
      )}

      {isTrash && fm && (
        <div className="mem-detail__banner mem-detail__banner--info">
          {t('detail.trashBanner', { time: fm.ingestion_time })}
        </div>
      )}

      {fm && (
        <>
          <section className="mem-detail__section">
            <h3 className="mem-detail__section-head">{t('detail.sectionIdentity')}</h3>
            <div className="mem-detail__kv">
              <div>{t('detail.idLabel')}<span className="mono">{fm.id}</span></div>
              <div>
                {t('detail.entitiesLabel', {
                  value:
                    fm.entities
                      .map(e => t('detail.entityItem', { name: e.name, type: e.type }))
                      .join(t('common.listSeparator')) || '—',
                })}
              </div>
              <div>{t('detail.tagsLabel', { value: fm.tags.join(' ') || '—' })}</div>
            </div>
          </section>

          <section className="mem-detail__section">
            <h3 className="mem-detail__section-head">{t('detail.sectionSource')}</h3>
            <div className="mem-detail__kv">
              <div>
                {t('detail.sourceTypeLabel', {
                  value: t(`detail.sourceTypes.${fm.source_ref.type}`, { defaultValue: fm.source_ref.type }),
                })}
              </div>
              {fm.source_ref.task_id && <div>{t('detail.taskLabel')}<span className="mono">{fm.source_ref.task_id}</span></div>}
              {fm.source_ref.session_id && <div>{t('detail.sessionLabel')}<span className="mono">{fm.source_ref.session_id}</span></div>}
              {fm.source_ref.channel_id && <div>{t('detail.channelLabel')}<span className="mono">{fm.source_ref.channel_id}</span></div>}
              {fm.source_ref.trace_id && (
                <div>
                  {t('detail.traceLabel')}
                  <Link to={`/traces/${fm.source_ref.trace_id}`} className="mem-detail__trace-link">{fm.source_ref.trace_id}</Link>
                </div>
              )}
            </div>
          </section>

          <section className="mem-detail__section">
            <h3 className="mem-detail__section-head">{t('detail.sectionCredibility')}</h3>
            <div className="mem-detail__kv">
              <div>
                <span>{t('detail.sourceTrustLabel')}<b>{fm.source_trust}</b>/5</span>
                <span style={{ marginLeft: '1.5rem' }}>{t('detail.contentConfidenceLabel')}<b>{fm.content_confidence}</b>/5</span>
              </div>
              <div className="mem-detail__kv-sub">
                {t('detail.importanceFactors', {
                  proximity: fm.importance_factors.proximity.toFixed(1),
                  surprisal: fm.importance_factors.surprisal.toFixed(1),
                  entityPriority: fm.importance_factors.entity_priority.toFixed(1),
                  unambiguity: fm.importance_factors.unambiguity.toFixed(1),
                })}
              </div>
            </div>
          </section>

          <section className="mem-detail__section">
            <h3 className="mem-detail__section-head">{t('detail.sectionTimeline')}</h3>
            <div className="mem-detail__kv">
              <div>{t('detail.eventTimeLabel', { time: fm.event_time })}</div>
              <div>{t('detail.ingestionTimeLabel', { time: fm.ingestion_time })}</div>
              {fm.observation && (
                <div>
                  {t('detail.observationLabel', {
                    status:
                      fm.observation.validation_outcome === 'pass'
                        ? t('detail.observationPass')
                        : fm.observation.validation_outcome === 'fail'
                          ? t('detail.observationFail')
                          : t('detail.observationPending', { days: fm.observation.observation_window_days ?? 7 }),
                  })}
                </div>
              )}
            </div>
          </section>

          <section className="mem-detail__section">
            <h3 className="mem-detail__section-head">{t('detail.sectionVersionHistory')}</h3>
            <div className="mem-detail__kv">
              <div className="mem-detail__version mem-detail__version--current">
                <span aria-hidden="true">●</span>
                <span>{t('detail.currentVersion', { version: fm.version })}</span>
              </div>
              {(fm.prev_version_ids ?? []).map((pid, i) => (
                <div key={pid} className="mem-detail__version">
                  <span aria-hidden="true">○</span>
                  <span>v{fm.version - 1 - i}</span>
                  <button
                    type="button"
                    className="mem-detail__version-compare"
                    onClick={() => onCompareVersion?.(pid)}
                  >
                    {t('detail.compare')}
                  </button>
                </div>
              ))}
            </div>
          </section>
        </>
      )}

      <section className="mem-detail__section">
        <h3 className="mem-detail__section-head">{t('detail.sectionBody')}</h3>
        <div className="mem-detail__body">
          {entry.body
            ? <ReactMarkdown remarkPlugins={[remarkGfm]}>{entry.body}</ReactMarkdown>
            : <div className="mem-detail__body--empty">{t('detail.emptyBody')}</div>}
        </div>
      </section>
    </div>
  )
}
