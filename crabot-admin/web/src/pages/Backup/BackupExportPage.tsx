/**
 * 备份导出页面。
 *
 * 选择要导出的类别，可选是否导出密钥，触发 tar.gz 下载。
 * 视觉对齐 Admin 设计系统（仿 OpenClawImportWizard 风格）。
 */
import React, { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { MainLayout } from '../../components/Layout/MainLayout'
import { useToast } from '../../contexts/ToastContext'
import { fetchBackupOptions, downloadBackup } from '../../services/backup'
import './BackupExportPage.css'

const CATEGORY_KEYS = new Set(['config', 'channels', 'skills', 'memory', 'tasks'])

export const BackupExportPage: React.FC = () => {
  const { t } = useTranslation('settings')
  const toast = useToast()
  const [all, setAll] = useState<string[]>([])
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [includeSecrets, setIncludeSecrets] = useState(false)
  const [busy, setBusy] = useState(false)
  const [loading, setLoading] = useState(true)

  useEffect(() => {
    fetchBackupOptions()
      .then((o) => {
        setAll(o.categories)
        setSelected(new Set(o.defaults))
      })
      .catch(() => {
        toast.error(t('backup.loadFailed'))
        setAll([])
      })
      .finally(() => setLoading(false))
  }, [toast, t])

  function toggle(cat: string) {
    setSelected((prev) => {
      const next = new Set(prev)
      if (next.has(cat)) {
        next.delete(cat)
      } else {
        next.add(cat)
      }
      return next
    })
  }

  async function handleExport() {
    if (selected.size === 0) return
    setBusy(true)
    try {
      await downloadBackup([...selected], includeSecrets)
      toast.success(t('backup.exportStarted'))
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t('backup.exportFailed'))
    } finally {
      setBusy(false)
    }
  }

  return (
    <MainLayout>
      <div className="bx-wrap">
        <header className="bx-head">
          <div className="bx-head-mark">📦</div>
          <div>
            <h1 className="bx-title">{t('backup.title')}</h1>
            <p className="bx-subtitle">{t('backup.subtitle')}</p>
          </div>
        </header>

        <section className="bx-card">
          <div className="bx-card-head">
            <h3 className="bx-card-title">{t('backup.categoriesTitle')}</h3>
          </div>

          {loading && <p className="bx-hint">{t('backup.loading')}</p>}

          {!loading && all.length === 0 && (
            <p className="bx-empty">{t('backup.empty')}</p>
          )}

          {all.map((cat, i) => (
            <label
              key={cat}
              className="bx-row"
              style={{ animationDelay: `${i * 28}ms` }}
            >
              <input
                className="bx-check"
                type="checkbox"
                checked={selected.has(cat)}
                onChange={() => toggle(cat)}
              />
              <span className="bx-row-main">
                <span className="bx-row-name">{CATEGORY_KEYS.has(cat) ? t(`backup.categories.${cat}`) : cat}</span>
              </span>
            </label>
          ))}
        </section>

        <section className="bx-card">
          <div className="bx-card-head">
            <h3 className="bx-card-title">{t('backup.secretsTitle')}</h3>
          </div>
          <label className="bx-row">
            <input
              className="bx-check"
              type="checkbox"
              checked={includeSecrets}
              onChange={(e) => setIncludeSecrets(e.target.checked)}
            />
            <span className="bx-row-main">
              <span className="bx-row-name">{t('backup.includeSecretsLabel')}</span>
              <span className="bx-row-meta">{t('backup.includeSecretsHint')}</span>
            </span>
          </label>
          {includeSecrets && (
            <div className="bx-warning">
              {t('backup.includeSecretsWarning')}
            </div>
          )}
        </section>

        <div className="bx-footer">
          <button
            className="btn btn-primary btn-lg"
            disabled={selected.size === 0 || busy}
            onClick={handleExport}
          >
            {busy ? t('backup.exporting') : t('backup.exportButton')}
          </button>
        </div>
      </div>
    </MainLayout>
  )
}
