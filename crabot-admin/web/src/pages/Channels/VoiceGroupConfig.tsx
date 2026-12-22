import { StoragePermissionEditor } from '../../components/StoragePermissionEditor'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Button } from '../../components/Common/Button'
import { sessionService, type GroupSessionPermissionConfig } from '../../services/session'
import { permissionTemplateService } from '../../services/permission-template'
import { TOOL_CATEGORY_LABELS, VISIBLE_TOOL_CATEGORIES, type PermissionTemplate } from '../../types'
import { buildGroupPermissionOverrides, resolveGroupPermissions } from '../DialogObjects/group-permission-utils'
import { CliAccessEditor } from '../DialogObjects/components/CliAccessEditor'

type Permissions = ReturnType<typeof resolveGroupPermissions>
export function VoiceGroupConfig({ channelId, onDirty }: { channelId: string; onDirty?: (dirty: boolean) => void }) {
  const { t } = useTranslation('channels')
  const [savedForm, setSavedForm] = useState('')
  const [sessionId, setSessionId] = useState(''), [templates, setTemplates] = useState<PermissionTemplate[]>([])
  const [template, setTemplate] = useState<PermissionTemplate>(), [previous, setPrevious] = useState<GroupSessionPermissionConfig | null>(null)
  const [value, setValue] = useState<Permissions>(), [error, setError] = useState(''), [notice, setNotice] = useState(''), [busy, setBusy] = useState(false)
  useEffect(() => {
    let active = true
    void sessionService.listSessions(channelId, 'group').then(async result => {
      const group = result.items.find(s => s.platform_session_id === 'household'); if (!group) throw new Error(t('voice.group.notReady'))
      const [{ config }, list] = await Promise.all([sessionService.getGroupConfig(channelId, group.id), permissionTemplateService.list({ page_size: 100 })])
      const selected = list.items.find(item => item.id === (config?.template_id ?? 'group_default')) ?? (await permissionTemplateService.get(config?.template_id ?? 'group_default')).template
      if (!active) return
      const resolved = resolveGroupPermissions(group.id, selected, config)
      setSessionId(group.id); setTemplates(list.items); setTemplate(selected); setPrevious(config); setValue(resolved); setSavedForm(JSON.stringify({ template: selected.id, value: resolved })); setError('')
    }).catch(e => { if (active) setError(e.message) })
    return () => { active = false }
  }, [channelId, t])
  const dirty = !!value && !!template && savedForm !== JSON.stringify({ template: template.id, value })
  useEffect(() => { onDirty?.(dirty); return () => onDirty?.(false) }, [dirty, onDirty])
  async function save() {
    if (!template || !value) return
    setBusy(true); setError(''); setNotice('')
    try {
      if (value.storage && 'workspace_path' in value.storage && !value.storage.workspace_path.trim()) throw new Error(t('voice.group.storageRequired'))
      if (!value.memory_scopes.length || value.memory_scopes.some(s => !s.trim())) throw new Error(t('voice.group.memoryRequired'))
      const result = await sessionService.updateGroupConfig(channelId, sessionId, buildGroupPermissionOverrides(sessionId, template, value, previous))
      setPrevious(result.config); setSavedForm(JSON.stringify({ template: template.id, value })); setNotice(t('voice.group.saved'))
    } catch (e) { setError(e instanceof Error ? e.message : t('voice.group.saveFailed')) } finally { setBusy(false) }
  }
  return <div><h4>{t('voice.group.title')}</h4><p>{t('voice.group.intro')}</p>
    {error && <p role="alert">{error}</p>}{notice && <p role="status">{notice}</p>}
    {value && template && <>
      <label>{t('voice.group.templateLabel')}<select className="select" value={template.id} disabled={busy} onChange={e => { const next = templates.find(item => item.id === e.target.value); if (next) { setTemplate(next); setValue(resolveGroupPermissions(sessionId, next, null)) } }}>{[...templates, ...(!templates.some(item => item.id === template.id) ? [template] : [])].map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</select></label>
      <div className="voice-fields">{VISIBLE_TOOL_CATEGORIES.filter(k => k !== 'desktop').map(key => <label key={key}><input type="checkbox" checked={value.tool_access[key]} onChange={e => setValue({ ...value, tool_access: { ...value.tool_access, [key]: e.target.checked } })} />{TOOL_CATEGORY_LABELS[key]}</label>)}</div>
      <CliAccessEditor value={value.cli_access} onChange={cli_access => setValue({ ...value, cli_access })} />
      <StoragePermissionEditor value={value.storage} onChange={storage => setValue({ ...value, storage })} />
      <label>{t('voice.group.memoryLabel')}<input className="input" value={value.memory_scopes.join(', ')} onChange={e => setValue({ ...value, memory_scopes: e.target.value.split(',').map(s => s.trim()) })} /></label>
      <Button disabled={busy} onClick={() => void save()}>{t('voice.group.save')}</Button>
    </>}
  </div>
}
