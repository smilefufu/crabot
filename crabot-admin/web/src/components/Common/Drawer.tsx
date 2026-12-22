import React, { useEffect } from 'react'
import { useTranslation } from 'react-i18next'

interface DrawerProps {
  open: boolean
  onClose: () => void
  width?: number
  children: React.ReactNode
}

export const Drawer: React.FC<DrawerProps> = ({ open, onClose, width = 420, children }) => {
  const { t } = useTranslation('common')
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    if (open) {
      document.addEventListener('keydown', handleKeyDown)
    }
    return () => document.removeEventListener('keydown', handleKeyDown)
  }, [open, onClose])

  if (!open) return null

  return (
    <div className="drawer-overlay" onClick={onClose}>
      <div className="drawer-panel" style={{ width }} onClick={(e) => e.stopPropagation()}>
        <button className="drawer-close" onClick={onClose} aria-label={t('actions.close')}>×</button>
        <div className="drawer-content">
          {children}
        </div>
      </div>
    </div>
  )
}
