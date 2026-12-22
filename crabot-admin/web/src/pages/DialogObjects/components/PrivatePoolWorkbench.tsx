import React from 'react'
import { useTranslation } from 'react-i18next'
import { Button } from '../../../components/Common/Button'
import { Card } from '../../../components/Common/Card'
import type { DialogObjectPrivatePoolEntry } from '../../../types'

interface PrivatePoolWorkbenchProps {
  entry: DialogObjectPrivatePoolEntry | null
  onAssignToFriend: () => void
  onCreateFriend: () => void
}

export const PrivatePoolWorkbench: React.FC<PrivatePoolWorkbenchProps> = ({
  entry,
  onAssignToFriend,
  onCreateFriend,
}) => {
  const { t } = useTranslation('social')

  if (!entry) {
    return (
      <Card title={t('privatePool.cardTitle')}>
        <div style={{ color: 'var(--text-secondary)' }}>{t('privatePool.selectPrompt')}</div>
      </Card>
    )
  }

  return (
    <Card title={t('privatePool.cardTitle')}>
      <div style={{ display: 'grid', gap: '0.75rem' }}>
        <div><strong>{entry.title}</strong></div>
        <div>{t('privatePool.sourceChannel', { channelId: entry.channel_id })}</div>
        <div>{t('privatePool.sessionId', { sessionId: entry.id })}</div>
        <div>{t('privatePool.participants', { participants: entry.participants.map((participant) => participant.platform_user_id).join(', ') })}</div>
        <div>{t('privatePool.pendingApplications', { count: entry.matching_pending_application_ids.length })}</div>
        <div style={{ display: 'flex', gap: '0.75rem', flexWrap: 'wrap' }}>
          <Button variant="secondary" onClick={onAssignToFriend}>
            {t('privatePool.assignExisting')}
          </Button>
          <Button variant="primary" onClick={onCreateFriend}>
            {t('privatePool.createFriend')}
          </Button>
        </div>
      </div>
    </Card>
  )
}
