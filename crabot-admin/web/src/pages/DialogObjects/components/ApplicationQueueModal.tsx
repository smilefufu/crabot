import React, { useEffect, useMemo } from 'react'
import { createPortal } from 'react-dom'
import { useTranslation } from 'react-i18next'
import { Button } from '../../../components/Common/Button'
import type { DialogObjectApplication } from '../../../types'

interface ApplicationQueueModalProps {
  open: boolean
  onClose: () => void
  applications: DialogObjectApplication[]
  selectedApplicationId: string | null
  masterFriendCount: number
  actionLoading: boolean
  onSelectApplication: (id: string) => void
  onAssignExistingFriend: (application: DialogObjectApplication) => void
  onCreateFriend: (application: DialogObjectApplication) => void
  onLinkMaster: (application: DialogObjectApplication) => void
  onReject: (application: DialogObjectApplication) => void
}

type Intent = DialogObjectApplication['intent']

const INTENT_LABEL_KEYS: Record<Intent, string> = {
  pair: 'applicationQueue.pairTitle',
  apply: 'applicationQueue.applyTitle',
}
const CLAIM_COMMAND = '/认主' // i18n-ignore protocol slash command

export const ApplicationQueueModal: React.FC<ApplicationQueueModalProps> = ({
  open,
  onClose,
  applications,
  selectedApplicationId,
  masterFriendCount,
  actionLoading,
  onSelectApplication,
  onAssignExistingFriend,
  onCreateFriend,
  onLinkMaster,
  onReject,
}) => {
  const { t } = useTranslation('social')

  useEffect(() => {
    if (!open) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose()
    }
    document.addEventListener('keydown', onKeyDown)
    const previousOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => {
      document.removeEventListener('keydown', onKeyDown)
      document.body.style.overflow = previousOverflow
    }
  }, [open, onClose])

  const groupedApplications = useMemo(() => ({
    pair: applications.filter((item) => item.intent === 'pair'),
    apply: applications.filter((item) => item.intent === 'apply'),
  }), [applications])

  const selectedApplication =
    applications.find((item) => item.id === selectedApplicationId) ?? applications[0] ?? null

  if (!open) return null

  const renderListColumn = () => (
    <aside className="dlg-queue-list">
      {([
        [t('applicationQueue.pairTitle'), 'pair', groupedApplications.pair],
        [t('applicationQueue.applyTitle'), 'apply', groupedApplications.apply],
      ] as const).map(([title, variant, items]) => (
        <section key={variant} className="dlg-queue-list__group">
          <header className="dlg-queue-list__group-header">
            <h3>{title}</h3>
            <span className="dlg-queue-list__count">{items.length}</span>
          </header>
          {items.length === 0 ? (
            <div className="dlg-queue-list__empty">{t('applicationQueue.groupEmpty')}</div>
          ) : (
            <ul className="dlg-queue-list__items">
              {items.map((item) => {
                const active = item.id === selectedApplication?.id
                return (
                  <li key={item.id}>
                    <button
                      type="button"
                      onClick={() => onSelectApplication(item.id)}
                      className={`dlg-queue-list__item${active ? ' is-active' : ''}`}
                    >
                      <span className={`dlg-intent-badge dlg-intent-badge--${variant}`}>
                        {variant === 'pair' ? t('applicationQueue.pairBadge') : t('applicationQueue.applyBadge')}
                      </span>
                      <span className="dlg-queue-list__item-name">
                        {item.platform_display_name}
                      </span>
                      <span className="dlg-queue-list__item-channel">{item.channel_id}</span>
                    </button>
                  </li>
                )
              })}
            </ul>
          )}
        </section>
      ))}
    </aside>
  )

  const renderDetailColumn = () => {
    if (!selectedApplication) {
      return (
        <div className="dlg-queue-detail dlg-queue-detail--empty">
          <div className="dlg-queue-detail__empty-icon">∅</div>
          <p>{t('applicationQueue.empty')}</p>
        </div>
      )
    }

    const isPair = selectedApplication.intent === 'pair'
    const hint = isPair
      ? (masterFriendCount > 0
          ? t('applicationQueue.hintPairHasMaster', { count: masterFriendCount })
          : t('applicationQueue.hintPairNoMaster'))
      : t('applicationQueue.hintApply')

    return (
      <div className="dlg-queue-detail">
        <header className="dlg-queue-detail__header">
          <span className={`dlg-intent-badge dlg-intent-badge--${selectedApplication.intent}`}>
            {t(INTENT_LABEL_KEYS[selectedApplication.intent])}
          </span>
          <h3>{selectedApplication.platform_display_name}</h3>
        </header>

        <dl className="dlg-queue-detail__meta">
          <div>
            <dt>{t('applicationQueue.sourceChannel')}</dt>
            <dd className="mono">{selectedApplication.channel_id}</dd>
          </div>
          <div>
            <dt>{t('applicationQueue.sourceSession')}</dt>
            <dd className="mono">{selectedApplication.source_session_id}</dd>
          </div>
          <div>
            <dt>{t('applicationQueue.contentPreview')}</dt>
            <dd>{selectedApplication.content_preview || t('applicationQueue.noContent')}</dd>
          </div>
        </dl>

        <p className="dlg-queue-detail__hint">{hint}</p>

        <div className="dlg-queue-detail__actions">
          {isPair ? (
            <>
              <Button
                variant="primary"
                onClick={() => onLinkMaster(selectedApplication)}
                disabled={actionLoading}
              >
                {masterFriendCount > 0 ? t('applicationQueue.linkExistingMaster') : t('applicationQueue.createMaster')}
              </Button>
              <Button
                variant="secondary"
                onClick={() => onReject(selectedApplication)}
                disabled={actionLoading}
              >
                {t('applicationQueue.reject')}
              </Button>
            </>
          ) : (
            <>
              <Button
                variant="primary"
                onClick={() => onCreateFriend(selectedApplication)}
                disabled={actionLoading}
              >
                {t('applicationQueue.createFriend')}
              </Button>
              <Button
                variant="secondary"
                onClick={() => onAssignExistingFriend(selectedApplication)}
                disabled={actionLoading}
              >
                {t('applicationQueue.assignExistingFriend')}
              </Button>
              <Button
                variant="secondary"
                onClick={() => onReject(selectedApplication)}
                disabled={actionLoading}
              >
                {t('applicationQueue.reject')}
              </Button>
            </>
          )}
        </div>
      </div>
    )
  }

  return createPortal(
    <div className="dlg-modal-overlay" onClick={onClose}>
      <div
        className="dlg-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="dlg-queue-title"
        onClick={(event) => event.stopPropagation()}
      >
        <header className="dlg-modal__header">
          <div>
            <span className="dlg-modal__eyebrow">{t('applicationQueue.eyebrow')}</span>
            <h2 id="dlg-queue-title">{t('applicationQueue.title')}</h2>
            <p>
              {t('applicationQueue.subtitlePrefix')}<code>{CLAIM_COMMAND}</code>{t('applicationQueue.subtitleMiddle')}<code>/apply</code>{t('applicationQueue.subtitleSuffix')}
            </p>
          </div>
          <button type="button" className="dlg-modal__close" onClick={onClose} aria-label={t('applicationQueue.closeAria')}>
            ×
          </button>
        </header>
        <div className="dlg-modal__body">
          {renderListColumn()}
          {renderDetailColumn()}
        </div>
      </div>
    </div>,
    document.body,
  )
}
