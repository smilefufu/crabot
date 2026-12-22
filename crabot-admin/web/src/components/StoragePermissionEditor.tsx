import { useTranslation } from 'react-i18next'
import type { StoragePermission } from '../types'

export function StoragePermissionEditor({ value, onChange, disabled = false }: {
  value: StoragePermission | null
  onChange: (value: StoragePermission | null) => void
  disabled?: boolean
}) {
  const { t } = useTranslation('common')
  const all = !!value && 'scope' in value
  return <div style={{ display: 'grid', gap: '0.5rem' }}>
    <label><input aria-label={t('storagePermission.authorizeExtra')} type="checkbox" checked={!!value} disabled={disabled}
      onChange={event => onChange(event.target.checked ? { workspace_path: '', access: 'read' } : null)} />{t('storagePermission.authorizeExtra')}</label>
    {!value && <small><span>{t('storagePermission.none')}</span>{t('storagePermission.defaultWorkspaceHint')}</small>}
    {value && <>
      <label>{t('storagePermission.mode')}<select className="select" value={all ? 'all' : 'directory'} disabled={disabled}
        onChange={event => onChange(event.target.value === 'all' ? { scope: 'all', access: value.access } : { workspace_path: '', access: value.access })}>
        <option value="directory">{t('storagePermission.modeDirectory')}</option><option value="all">{t('storagePermission.modeAll')}</option>
      </select></label>
      {'workspace_path' in value && <label>{t('storagePermission.extraPath')}<input aria-label={t('storagePermission.extraPath')} className="input" value={value.workspace_path} disabled={disabled}
        onChange={event => onChange({ workspace_path: event.target.value, access: value.access })} /></label>}
      <label>{t('storagePermission.accessLevel')}<select aria-label={t('storagePermission.accessLevel')} className="select" value={value.access} disabled={disabled}
        onChange={event => onChange({ ...value, access: event.target.value as 'read' | 'readwrite' })}>
        <option value="read">{t('storagePermission.accessRead')}</option><option value="readwrite">{t('storagePermission.accessReadWrite')}</option>
      </select></label>
      {all && <small>{t('storagePermission.allHint')}</small>}
    </>}
  </div>
}
