import React, { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { EvolutionMode } from '../../../../services/memoryV2'

const MODE_VALUES: EvolutionMode[] = ['balanced', 'innovate', 'harden', 'repair-only']

export interface EvolutionModeModalProps {
  open: boolean
  current: EvolutionMode
  onClose: () => void
  onSubmit: (mode: EvolutionMode, reason: string) => Promise<void>
}

export const EvolutionModeModal: React.FC<EvolutionModeModalProps> = ({ open, current, onClose, onSubmit }) => {
  const { t } = useTranslation('memory')
  const [mode, setMode] = useState<EvolutionMode>(current)
  const [reason, setReason] = useState('')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')
  const firstOptionRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (!open) return
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busy) onClose()
    }
    document.addEventListener('keydown', handleKey)
    firstOptionRef.current?.focus()
    return () => document.removeEventListener('keydown', handleKey)
  }, [open, busy, onClose])

  if (!open) return null

  async function save() {
    setBusy(true); setErr('')
    try {
      await onSubmit(mode, reason)
      onClose()
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="mem-modal-backdrop" onMouseDown={e => { if (e.target === e.currentTarget && !busy) onClose() }}>
      <div className="mem-modal" role="dialog" aria-modal="true">
        <h3 className="mem-modal__title">{t('evolution.modalTitle')}</h3>
        <div className="mem-evo-modal__list">
          {MODE_VALUES.map((value, i) => {
            const label = t(`evolution.modes.${value}.label`)
            const tooltip = t(`evolution.modes.${value}.tooltip`)
            return (
              <label key={value} className={`mem-evo-modal__option${mode === value ? ' mem-evo-modal__option--active' : ''}`}>
                <input
                  ref={i === 0 ? firstOptionRef : undefined}
                  type="radio"
                  aria-label={label}
                  checked={mode === value}
                  onChange={() => setMode(value)}
                  className="mem-evo-modal__radio"
                />
                <div className="mem-evo-modal__option-body">
                  <div className="mem-evo-modal__option-label">{label}</div>
                  <div className="mem-evo-modal__option-hint">{tooltip}</div>
                </div>
              </label>
            )
          })}
        </div>
        <label className="mem-modal__field">
          <span className="mem-modal__field-label">{t('evolution.reasonLabel')}</span>
          <input
            aria-label={t('evolution.reasonAria')}
            value={reason}
            onChange={e => setReason(e.target.value)}
            className="mem-modal__input"
            placeholder={t('evolution.reasonPlaceholder')}
          />
        </label>
        {err && <div className="mem-modal__error">{err}</div>}
        <div className="mem-modal__actions">
          <button type="button" className="mem-modal__btn" onClick={onClose} disabled={busy}>{t('common.cancel')}</button>
          <button type="button" className="mem-modal__btn mem-modal__btn--primary" onClick={save} disabled={busy}>
            {busy ? t('common.saving') : t('common.save')}
          </button>
        </div>
      </div>
    </div>
  )
}
