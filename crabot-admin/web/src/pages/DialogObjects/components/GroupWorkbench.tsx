import React, { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Button } from '../../../components/Common/Button'
import { Card } from '../../../components/Common/Card'
import { useToast } from '../../../contexts/ToastContext'
import { dialogObjectsService } from '../../../services/dialog-objects'
import { buildMemoryEntriesHref } from '../../Memory/memoryContextQuery'
import type { DialogObjectGroupEntry } from '../../../types'

const workbenchLinkStyle: React.CSSProperties = {
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  padding: '0.625rem 0.875rem',
  borderRadius: '10px',
  border: '1px solid var(--border)',
  background: 'var(--bg-secondary)',
  color: 'var(--text-primary)',
  textDecoration: 'none',
  fontSize: '0.875rem',
  fontWeight: 500,
}

const buildSceneProfileHref = (sceneKey: string): string => `/memory/scenes/${encodeURIComponent(sceneKey)}`

interface GroupWorkbenchProps {
  group: DialogObjectGroupEntry | null
  onEditPermission: () => void
}

const BACKFILL_DEFAULT_MAX = 500
const BACKFILL_HARD_CAP = 500

export const GroupWorkbench: React.FC<GroupWorkbenchProps> = ({
  group,
  onEditPermission,
}) => {
  const { t } = useTranslation('social')
  const toast = useToast()
  const [backfilling, setBackfilling] = useState(false)
  const [backfillMax, setBackfillMax] = useState<string>(String(BACKFILL_DEFAULT_MAX))

  if (!group) {
    return (
      <Card title={t('group.cardTitle')}>
        <div style={{ color: 'var(--text-secondary)' }}>{t('group.selectPrompt')}</div>
      </Card>
    )
  }

  const groupSceneHref = buildSceneProfileHref(`group:${group.channel_id}:${group.id}`)
  const groupMemoryHref = buildMemoryEntriesHref({
    accessibleScopes: [group.id],
    contextLabel: group.title,
  })

  const handleBackfillHistory = async () => {
    if (backfilling) return
    const parsed = Number.parseInt(backfillMax, 10)
    if (!Number.isFinite(parsed) || parsed < 1) {
      toast.error(t('group.backfillInvalidCount'))
      return
    }
    const maxCount = Math.min(parsed, BACKFILL_HARD_CAP)
    setBackfilling(true)
    try {
      const result = await dialogObjectsService.backfillGroupHistory(group.id, {
        channel_id: group.channel_id,
        max_count: maxCount,
      })
      const parts = [t('group.backfillCountPart', { count: result.backfilled_count })]
      if (result.skipped_count > 0) parts.push(t('group.backfillSkippedPart', { count: result.skipped_count }))
      if (result.backfilled_count === 0) {
        if (result.skipped_count === 0) {
          toast.info(t('group.backfillNoneReturned'))
        } else {
          toast.info(t('group.backfillUpToDate', { summary: parts.join(t('group.partSeparator')) }))
        }
      } else {
        parts.push(t('group.backfillContinueHint'))
        toast.success(parts.join(t('group.partSeparator')))
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      toast.error(t('group.backfillFailed', { message }))
    } finally {
      setBackfilling(false)
    }
  }

  return (
    <Card title={t('group.cardTitle')}>
      <div style={{ display: 'grid', gap: '0.75rem' }}>
        <div><strong>{group.title}</strong></div>
        <div>{t('group.sourceChannel', { channelId: group.channel_id })}</div>
        <div>{t('group.memberCount', { count: group.participant_count })}</div>
        <p>{t('group.permissionHint')}</p>
        <div>{t('group.masterInGroup', { value: group.master_in_group ? t('group.yes') : t('group.no') })}</div>
        <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
          <Button variant="secondary" onClick={onEditPermission}>
            {t('group.editPermission')}
          </Button>
          {group.supports_backfill ? (
            <div style={{ display: 'flex', gap: '0.4rem', alignItems: 'center' }}>
              <Button variant="secondary" onClick={handleBackfillHistory} disabled={backfilling}>
                {backfilling ? t('group.backfilling') : t('group.backfillHistory')}
              </Button>
              <label style={{ color: 'var(--text-secondary)', fontSize: '0.875rem' }}>
                {t('group.backfillMaxPrefix')}
                <input
                  type="number"
                  min={1}
                  max={BACKFILL_HARD_CAP}
                  value={backfillMax}
                  onChange={(e) => setBackfillMax(e.target.value)}
                  disabled={backfilling}
                  style={{
                    width: '5.5rem',
                    margin: '0 0.4rem',
                    padding: '0.25rem 0.4rem',
                    border: '1px solid var(--border)',
                    borderRadius: '6px',
                    background: 'var(--bg-secondary)',
                    color: 'var(--text-primary)',
                  }}
                />
                {t('group.backfillMaxSuffix', { cap: BACKFILL_HARD_CAP })}
              </label>
            </div>
          ) : null}
        </div>
        <div style={{ display: 'grid', gap: '0.75rem' }}>
          <strong>{t('group.sceneMemoryTitle')}</strong>
          <div style={{ display: 'flex', gap: '0.75rem', flexWrap: 'wrap' }}>
            <a
              href={groupSceneHref}
              aria-label={t('group.openSceneProfile')}
              style={workbenchLinkStyle}
            >
              {t('group.openSceneProfile')}
            </a>
            <a
              href={groupMemoryHref}
              aria-label={t('group.viewMemory')}
              style={workbenchLinkStyle}
            >
              {t('group.viewMemory')}
            </a>
          </div>
          <div style={{ color: 'var(--text-secondary)', fontSize: '0.875rem' }}>
            {t('group.memoryHint')}
          </div>
        </div>
        <div style={{ color: 'var(--text-secondary)' }}>
          {t('group.listSyncHint')}
        </div>
      </div>
    </Card>
  )
}
