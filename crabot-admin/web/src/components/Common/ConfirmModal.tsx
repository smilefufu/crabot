import React from 'react'
import { useTranslation } from 'react-i18next'
import { Button } from './Button'
import { Modal } from './Modal'

interface ConfirmModalWarning {
  title: string
  items: string[]
  note: string
}

interface ConfirmModalProps {
  open: boolean
  onConfirm: () => void
  onCancel: () => void
  title: string
  message: string
  warning?: ConfirmModalWarning
  confirmText?: string
  cancelText?: string
  confirmVariant?: 'danger' | 'primary'
  loading?: boolean
}

export const ConfirmModal: React.FC<ConfirmModalProps> = ({
  open,
  onConfirm,
  onCancel,
  title,
  message,
  warning,
  confirmText,
  cancelText,
  confirmVariant = 'primary',
  loading = false,
}) => {
  const { t } = useTranslation('common')
  const resolvedConfirmText = confirmText ?? t('actions.confirm')
  const resolvedCancelText = cancelText ?? t('actions.cancel')

  return (
    <Modal
      open={open}
      onClose={loading ? () => {} : onCancel}
      title={title}
      description={message}
      contentClassName={warning ? 'modal-content--warning' : undefined}
      hideCloseButton
      dismissOnBackdrop={!loading}
      dismissOnEscape={!loading}
      footer={
        <>
          <Button variant="secondary" onClick={onCancel} disabled={loading}>
            {resolvedCancelText}
          </Button>
          <Button
            variant={confirmVariant}
            onClick={onConfirm}
            disabled={loading}
          >
            {loading ? t('actions.processing') : resolvedConfirmText}
          </Button>
        </>
      }
    >
      {warning && (
        <div className="modal-warning">
          <div className="modal-warning-title">{warning.title}</div>
          <ul className="modal-warning-items">
            {warning.items.map((item, i) => (
              <li key={i}>{item}</li>
            ))}
          </ul>
          <div className="modal-warning-note">{warning.note}</div>
        </div>
      )}
    </Modal>
  )
}
