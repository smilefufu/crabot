import React, { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useAuth } from '../../contexts/AuthContext'
import { authService } from '../../services/auth'
import { useToast } from '../../contexts/ToastContext'
import { Input } from '../../components/Common/Input'
import { Button } from '../../components/Common/Button'
import { LanguageSwitcher } from '../../components/Common/LanguageSwitcher'

export const SetupPassword: React.FC = () => {
  const { t } = useTranslation('welcome')
  const { logout } = useAuth()
  const toast = useToast()
  const [newPwd, setNewPwd] = useState('')
  const [confirmPwd, setConfirmPwd] = useState('')
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)

  const handleSubmit = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault()
    setError('')

    if (newPwd.length < 4) {
      setError(t('setupPassword.minLength'))
      return
    }
    if (newPwd !== confirmPwd) {
      setError(t('setupPassword.mismatch'))
      return
    }

    setLoading(true)
    try {
      await authService.changePassword({ new_password: newPwd })
      toast.success(t('setupPassword.success'))
      logout()
    } catch (err) {
      const msg = err instanceof Error ? err.message : t('setupPassword.failed')
      setError(msg)
      setLoading(false)
    }
  }

  return (
    <div className="login-page" style={{ position: 'relative' }}>
      <div style={{ position: 'absolute', top: 16, right: 16, zIndex: 10 }}>
        <LanguageSwitcher />
      </div>
      <div className="login-container">
        <div className="login-brand">
          <h1 className="login-title--cn">{t('setupPassword.title')}</h1>
          <p className="login-subtitle--cn">{t('setupPassword.subtitle')}</p>
        </div>

        <div className="login-card">
          <form onSubmit={handleSubmit}>
            {error && <div className="error-message">{error}</div>}

            <Input
              type="password"
              label={t('setupPassword.newPasswordLabel')}
              autoComplete="new-password"
              placeholder={t('setupPassword.newPasswordPlaceholder')}
              value={newPwd}
              onChange={(e) => setNewPwd(e.target.value)}
              disabled={loading}
              required
            />
            <Input
              type="password"
              label={t('setupPassword.confirmPasswordLabel')}
              autoComplete="new-password"
              value={confirmPwd}
              onChange={(e) => setConfirmPwd(e.target.value)}
              disabled={loading}
              required
            />

            <Button
              type="submit"
              variant="primary"
              disabled={loading || !newPwd || !confirmPwd}
              className="setup-password__submit"
            >
              {loading ? t('setupPassword.submitting') : t('setupPassword.submit')}
            </Button>

            <Button
              type="button"
              variant="secondary"
              onClick={logout}
              disabled={loading}
              className="setup-password__logout"
            >
              {t('setupPassword.logout')}
            </Button>
          </form>
        </div>
      </div>
    </div>
  )
}
