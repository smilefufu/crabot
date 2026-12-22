import { useState, useEffect, useCallback } from 'react'
import { useParams, useNavigate } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import { legacyArchiveService, type LegacyAgentArchiveSummary, type DeleteLegacyAgentArchiveResult } from '../../services/legacy-archive'
import { MainLayout } from '../../components/Layout/MainLayout'
import { Card } from '../../components/Common/Card'
import { Button } from '../../components/Common/Button'
import { Loading } from '../../components/Common/Loading'
import { formatDateTime } from '../../utils/format'

/**
 * P6-D：Module detail 退役为两种形态——
 * - `crabot-agent`：唯一 live core Agent 静态身份（引导去 /agents/config）。
 * - `legacy:<archive_id>`：unsupported legacy archive 只读摘要 + 显式导出/卸载（§3.18）。
 * 不再渲染 legacy model_roles 为「当前能力」。
 */
export function ModuleDetail() {
  const { t } = useTranslation('settings')
  const { id } = useParams<{ id: string }>()
  const navigate = useNavigate()
  const [archive, setArchive] = useState<LegacyAgentArchiveSummary | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [deletePkg, setDeletePkg] = useState(false)
  const [deleteCfg, setDeleteCfg] = useState(false)
  const [confirmText, setConfirmText] = useState('')
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState<DeleteLegacyAgentArchiveResult | null>(null)

  const archiveId = id?.startsWith('legacy:') ? id.slice('legacy:'.length) : null

  const load = useCallback(async () => {
    if (!archiveId) { setLoading(false); return }
    try {
      setLoading(true)
      const items = await legacyArchiveService.list()
      setArchive(items.find((item) => item.archive_id === archiveId) ?? null)
      if (!items.some((item) => item.archive_id === archiveId)) setError(t('modules.detail.archiveNotFound'))
    } catch (err) {
      setError(err instanceof Error ? err.message : t('modules.detail.loadFailed'))
    } finally {
      setLoading(false)
    }
  }, [archiveId, t])

  useEffect(() => { void load() }, [load])

  if (id === 'crabot-agent') {
    return (
      <MainLayout>
        <div style={{ marginBottom: '2rem' }}>
          <h1 style={{ fontSize: '2rem', fontWeight: 700 }}>{t('modules.detail.coreTitle')}</h1>
          <span className="badge badge-primary">{t('modules.detail.builtinBadge')}</span>
        </div>
        <Card title={t('modules.detail.coreCardTitle')}>
          <p>{t('modules.detail.coreDescription')}</p>
          <Button onClick={() => navigate('/agents/config')}>{t('modules.detail.openConfig')}</Button>
        </Card>
      </MainLayout>
    )
  }

  if (loading) return <MainLayout><Loading /></MainLayout>
  if (!archive) return <MainLayout><div className="error-message">{error || t('modules.detail.notFound')}</div></MainLayout>

  const doExport = async () => {
    const record = await legacyArchiveService.export(archive.archive_id)
    const blob = new Blob([JSON.stringify(record, null, 2)], { type: 'application/json' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `${archive.archive_id.replace(/[^A-Za-z0-9_-]/g, '_')}.json`
    a.click()
    URL.revokeObjectURL(url)
  }

  const doDelete = async () => {
    if (!deletePkg && !deleteCfg) return
    if (confirmText !== archive.archive_id) return
    setBusy(true)
    try {
      const r = await legacyArchiveService.remove(archive.archive_id, { delete_package: deletePkg, delete_config: deleteCfg })
      setResult(r)
      if (r.archive_removed) navigate('/modules')
      else await load()
    } catch (err) {
      setError(err instanceof Error ? err.message : t('modules.detail.deleteFailed'))
    } finally {
      setBusy(false)
    }
  }

  return (
    <MainLayout>
      <div style={{ marginBottom: '2rem', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
        <div>
          <h1 style={{ fontSize: '2rem', fontWeight: 700 }}>{archive.display_name ?? archive.archive_id}</h1>
          <span className="badge badge-warning">{t('modules.detail.unsupportedBadge')}</span>
        </div>
        <Button variant="secondary" onClick={() => navigate('/modules')}>{t('modules.detail.back')}</Button>
      </div>

      {error && <div className="error-message">{error}</div>}
      {result && (
        <div className="info-message">
          {t('modules.detail.deletedPrefix', { deleted: result.deleted_resources.join(', ') || t('modules.detail.none') })}
          {result.retained_resources.length > 0 && t('modules.detail.retainedPrefix', { retained: result.retained_resources.join(', ') })}
        </div>
      )}

      <div style={{ display: 'grid', gap: '1.5rem' }}>
        <Card title={t('modules.detail.infoTitle')}>
          <table className="table">
            <tbody>
              <tr><td style={{ width: '150px', color: 'var(--text-secondary)' }}>{t('modules.detail.colArchiveId')}</td><td><code>{archive.archive_id}</code></td></tr>
              <tr><td style={{ color: 'var(--text-secondary)' }}>{t('modules.detail.colSourceKind')}</td><td>{archive.source_kind}</td></tr>
              {archive.module_id && <tr><td style={{ color: 'var(--text-secondary)' }}>{t('modules.detail.colModuleId')}</td><td>{archive.module_id}</td></tr>}
              <tr><td style={{ color: 'var(--text-secondary)' }}>{t('modules.detail.colArchivedAt')}</td><td>{formatDateTime(archive.archived_at)}</td></tr>
              <tr><td style={{ color: 'var(--text-secondary)' }}>{t('modules.detail.colSupportStatus')}</td><td>{t('modules.detail.supportStatusValue')}</td></tr>
            </tbody>
          </table>
        </Card>

        <Card title={t('modules.detail.exportTitle')}>
          <p style={{ color: 'var(--text-secondary)' }}>{t('modules.detail.exportDescription')}</p>
          <Button onClick={() => void doExport()}>{t('modules.detail.exportButton')}</Button>
        </Card>

        {archive.uninstallable ? (
          <Card title={t('modules.detail.deleteDangerTitle')}>
            <p style={{ color: 'var(--text-secondary)' }}>
              {t('modules.detail.deleteDescription')}
            </p>
            <label style={{ display: 'block', margin: '0.5rem 0' }}>
              <input type="checkbox" checked={deletePkg} onChange={(e) => setDeletePkg(e.target.checked)} /> {t('modules.detail.deletePackage')}
            </label>
            <label style={{ display: 'block', margin: '0.5rem 0' }}>
              <input type="checkbox" checked={deleteCfg} onChange={(e) => setDeleteCfg(e.target.checked)} /> {t('modules.detail.deleteConfig')}
            </label>
            <label style={{ display: 'block', margin: '0.5rem 0' }}>
              {t('modules.detail.confirmPromptPrefix')}<code>{archive.archive_id}</code>{t('modules.detail.confirmPromptSuffix')}
              <input value={confirmText} onChange={(e) => setConfirmText(e.target.value)} style={{ marginLeft: '0.5rem' }} />
            </label>
            <Button
              variant="danger"
              disabled={busy || (!deletePkg && !deleteCfg) || confirmText !== archive.archive_id}
              onClick={() => void doDelete()}
            >
              {t('modules.detail.confirmDelete')}
            </Button>
          </Card>
        ) : (
          <Card title={t('modules.detail.deleteUnavailableTitle')}>
            <p style={{ color: 'var(--text-secondary)' }}>{t('modules.detail.deleteUnavailableDesc')}</p>
          </Card>
        )}
      </div>
    </MainLayout>
  )
}
