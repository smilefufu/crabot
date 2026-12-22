import React from 'react'
import { useTranslation } from 'react-i18next'
import type {
  DialogObjectFriend,
  DialogObjectGroupEntry,
  DialogObjectPrivatePoolEntry,
} from '../../../types'
import type { DialogDomain } from './DomainNav'

type DialogObjectListItem = DialogObjectFriend | DialogObjectPrivatePoolEntry | DialogObjectGroupEntry

export function dialogObjectSelectionId(item: DialogObjectListItem): string {
  return 'type' in item && item.type === 'group' ? JSON.stringify([item.channel_id, item.id]) : item.id
}

interface ObjectListProps {
  domain: DialogDomain
  items: DialogObjectListItem[]
  selectedId: string | null
  onSelect: (id: string) => void
}

const TITLE_KEY_BY_DOMAIN: Record<DialogDomain, string> = {
  friends: 'domain.friends',
  privatePool: 'domain.privatePool',
  groups: 'domain.groups',
}

export const ObjectList: React.FC<ObjectListProps> = ({ domain, items, selectedId, onSelect }) => {
  const { t } = useTranslation('social')

  const describe = (item: DialogObjectListItem): { title: string; subtitle: string; tag?: string } => {
    if ('display_name' in item) {
      const friend = item as DialogObjectFriend
      return {
        title: friend.display_name,
        subtitle: t('objectList.identityCount', { count: friend.identities.length }),
        tag: friend.permission === 'master' ? 'Master' : undefined,
      }
    }
    return {
      title: 'title' in item ? item.title : '',
      subtitle: 'channel_id' in item ? `${item.channel_id} · ${item.type}` : '',
    }
  }

  return (
    <div className="dlg-list">
      <div className="dlg-list__header">
        <span className="dlg-list__title">{t(TITLE_KEY_BY_DOMAIN[domain])}</span>
        <span className="dlg-list__count">{items.length}</span>
      </div>
      {items.length === 0 ? (
        <div className="dlg-list__empty">{t('objectList.empty')}</div>
      ) : (
        <ul className="dlg-list__items">
          {items.map((item) => {
            const id = dialogObjectSelectionId(item)
            const active = id === selectedId
            const { title, subtitle, tag } = describe(item)
            return (
              <li key={`${domain}:${id}`}>
                <button
                  type="button"
                  aria-label={title}
                  onClick={() => onSelect(id)}
                  className={`dlg-list__item${active ? ' is-active' : ''}`}
                >
                  <span className="dlg-list__item-title">
                    {title}
                    {tag && <span className="dlg-intent-badge dlg-intent-badge--pair">{tag}</span>}
                  </span>
                  <span className="dlg-list__item-subtitle">{subtitle}</span>
                </button>
              </li>
            )
          })}
        </ul>
      )}
    </div>
  )
}
