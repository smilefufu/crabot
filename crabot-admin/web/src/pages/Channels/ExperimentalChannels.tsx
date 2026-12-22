import { useId, useState, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { Button } from '../../components/Common/Button'

export function ExperimentalChannels({ count, initiallyOpen = false, children }: { count: number; initiallyOpen?: boolean; children: ReactNode }) {
  const { t } = useTranslation('channels')
  const [open, setOpen] = useState(initiallyOpen)
  const id = useId()
  if (!count) return null
  return <div className="collaboration-experimental">
    <Button type="button" variant="secondary" aria-expanded={open} aria-controls={id} onClick={() => setOpen(!open)}>
      <span aria-hidden="true">{open ? '⌄' : '›'}</span> {t('experimental.toggle', { count })}<span className="collaboration-muted">{t('experimental.badge')}</span>
    </Button>
    {open && <div id={id}>
      <p className="collaboration-muted">{t('experimental.description')}</p>
      {children}
    </div>}
  </div>
}
