import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { ConnectionStatus } from '../../types/chat'
import './ChatActivity.css'

export interface PendingChatRequest {
  phase: 'sending' | 'waiting' | 'unknown'
  sentAt: number
}

export function ChatActivity({ requests, connectionStatus }: {
  requests: ReadonlyMap<string, PendingChatRequest>
  connectionStatus: ConnectionStatus
}) {
  const { t } = useTranslation('chat')
  const [, tick] = useState(0)
  const pending = [...requests.values()]
  const waiting = pending.filter(request => request.phase !== 'sending')
  const deadline = Math.max(0, ...waiting.filter(request => request.phase === 'waiting').map(request => request.sentAt + 60_000))
  useEffect(() => {
    const remaining = deadline - Date.now()
    if (remaining <= 0) return
    const timer = setTimeout(() => tick(value => value + 1), remaining)
    return () => clearTimeout(timer)
  }, [deadline])

  if (!pending.length) return null
  const connected = connectionStatus === 'connected'
  const thinking = connected && deadline > Date.now()
  const text = !connected ? t('activity.disconnected')
    : thinking ? t('activity.thinking')
    : waiting.some(request => request.phase === 'unknown') ? t('activity.unknown')
    : t('activity.waiting')

  return (
    <div className="chat-activity" role="status" aria-live="polite">
      {pending.some(request => request.phase === 'sending') && <span>{t('activity.sending')}</span>}
      {waiting.length > 0 && (
        <span className="chat-activity-row" data-thinking={thinking}>
          <span className="chat-activity-dots" aria-hidden="true"><i /><i /><i /></span>
          <span>{text}</span>
        </span>
      )}
    </div>
  )
}
