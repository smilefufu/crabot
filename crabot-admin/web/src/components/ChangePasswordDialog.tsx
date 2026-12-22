import React, { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useAuth } from '../contexts/AuthContext'
import { authService } from '../services/auth'
import { useToast } from '../contexts/ToastContext'
import { Button } from './Common/Button'
import { Input } from './Common/Input'
import { Modal } from './Common/Modal'
import { desktopBridge, isDesktop, useDesktopState } from '../services/desktop-host'

interface Props {
  onClose: () => void
}

export const ChangePasswordDialog: React.FC<Props> = ({ onClose }) => {
  const { t } = useTranslation('common')
  const { logout } = useAuth()
  const toast = useToast()
  const desktopState = useDesktopState()
  const browserUrl = isDesktop && desktopState?.phase === 'ready' ? desktopState.admin_url : null
  const [oldPwd, setOldPwd] = useState('')
  const [newPwd, setNewPwd] = useState('')
  const [confirmPwd, setConfirmPwd] = useState('')
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)
  const [configured, setConfigured] = useState<boolean | null>(isDesktop ? null : true)
  useEffect(() => {
    if (!isDesktop) return
    let disposed = false
    void authService.getMe().then(me => { if (!disposed) setConfigured(me.password_configured !== false) },
      () => { if (!disposed) setError(t('changePassword.readError')) })
    return () => { disposed = true }
  }, [t])

  const handleSubmit = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault()
    setError('')
    if (newPwd.length < 4) { setError(t('changePassword.minLength')); return }
    if (newPwd !== confirmPwd) { setError(t('changePassword.mismatch')); return }

    setLoading(true)
    try {
      await authService.changePassword({ ...(configured ? { old_password: oldPwd } : {}), new_password: newPwd })
      if (isDesktop) {
        toast.success(t('changePassword.browserSaved'))
        void desktopBridge!.reconnect()
        onClose()
      } else {
        toast.success(t('changePassword.changedRelogin'))
        logout()
      }
    } catch (err) {
      const e = err as Error & { body?: { error?: string } }
      if (e.body?.error === 'ADMIN_INVALID_OLD_PASSWORD') {
        setError(t('changePassword.invalidOld'))
      } else {
        setError(e.message || t('changePassword.failed'))
      }
      setLoading(false)
    }
  }

  return (
    <Modal
      open
      onClose={loading ? () => {} : onClose}
      title={isDesktop ? t('changePassword.browserTitle') : t('changePassword.title')}
      description={isDesktop ? t('changePassword.browserDescription') : t('changePassword.description')}
      dismissOnBackdrop={!loading}
      dismissOnEscape={!loading}
      hideCloseButton={loading}
    >
      <form onSubmit={handleSubmit} className="change-pwd-form">
        {browserUrl && (
          <div className="change-pwd-browser-url">
            <span className="change-pwd-browser-url__label">{t('changePassword.browserUrlLabel')}</span>
            <div className="change-pwd-browser-url__row">
              <code className="change-pwd-browser-url__code">{browserUrl}</code>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                onClick={() => {
                  if (!navigator.clipboard?.writeText) {
                    toast.info?.(t('changePassword.copyManual'))
                    return
                  }
                  void navigator.clipboard.writeText(browserUrl).then(
                    () => toast.success(t('changePassword.copySuccess')),
                    () => toast.info?.(t('changePassword.copyManual')),
                  )
                }}
              >
                {t('actions.copy')}
              </Button>
              {desktopBridge && (
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  onClick={() => { void desktopBridge?.openExternal(browserUrl)?.catch(() => {}) }}
                >
                  {t('actions.open')}
                </Button>
              )}
            </div>
          </div>
        )}
        {configured && <Input
          type="password"
          label={t('changePassword.oldPassword')}
          autoComplete="current-password"
          value={oldPwd}
          onChange={(e) => setOldPwd(e.target.value)}
          disabled={loading}
          required
        />}
        <Input
          type="password"
          label={t('changePassword.newPassword')}
          autoComplete="new-password"
          placeholder={t('changePassword.newPasswordPlaceholder')}
          value={newPwd}
          onChange={(e) => setNewPwd(e.target.value)}
          disabled={loading}
          required
        />
        <Input
          type="password"
          label={t('changePassword.confirmPassword')}
          autoComplete="new-password"
          value={confirmPwd}
          onChange={(e) => setConfirmPwd(e.target.value)}
          disabled={loading}
          required
        />
        {error && (
          <div className="change-pwd-error" role="alert">
            {error}
          </div>
        )}
        <div className="modal-actions">
          <Button
            type="button"
            variant="secondary"
            onClick={onClose}
            disabled={loading}
          >
            {t('actions.cancel')}
          </Button>
          <Button
            type="submit"
            variant="primary"
            disabled={loading || configured === null || configured && !oldPwd || !newPwd || !confirmPwd}
          >
            {loading ? t('actions.submitting') : t('actions.ok')}
          </Button>
        </div>
      </form>
    </Modal>
  )
}
