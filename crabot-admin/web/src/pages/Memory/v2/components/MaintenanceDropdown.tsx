import React, { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

export type MaintenanceScope = 'observation_check' | 'stale_aging' | 'trash_cleanup' | 'all'

export interface MaintenanceDropdownProps {
  onRun: (scope: MaintenanceScope) => Promise<void>
}

const SCOPES: MaintenanceScope[] = ['observation_check', 'stale_aging', 'trash_cleanup', 'all']

export const MaintenanceDropdown: React.FC<MaintenanceDropdownProps> = ({ onRun }) => {
  const { t } = useTranslation('memory')
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const rootRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) return
    function onOutside(e: MouseEvent) {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false)
    }
    document.addEventListener('mousedown', onOutside)
    return () => document.removeEventListener('mousedown', onOutside)
  }, [open])

  async function handle(scope: MaintenanceScope) {
    setBusy(true)
    setOpen(false)
    try { await onRun(scope) }
    finally { setBusy(false) }
  }

  return (
    <div className="mem-maint" ref={rootRef}>
      <button
        type="button"
        className="mem-maint__trigger"
        onClick={() => setOpen(o => !o)}
        disabled={busy}
      >
        {t('maintenance.trigger')}
      </button>
      {open && (
        <div role="menu" className="mem-maint__menu">
          {SCOPES.map(scope => (
            <button
              key={scope}
              role="menuitem"
              type="button"
              className="mem-maint__item"
              disabled={busy}
              onClick={() => handle(scope)}
            >
              {t(`maintenance.options.${scope}`)}
            </button>
          ))}
        </div>
      )}
    </div>
  )
}
