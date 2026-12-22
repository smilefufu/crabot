import React, { useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { AudioServiceModel, AudioServiceFormat } from 'crabot-shared'
import { Button } from '../../components/Common/Button'
import { voiceService, type AudioServiceEdit, type AudioServicePublic } from '../../services/voice'

export function AudioServiceEditor({ provider, onSaved, onCancel }: { provider?: AudioServicePublic; onSaved(): Promise<void>; onCancel(): void }) {
  const { t } = useTranslation('channels')
  const [draft, setDraft] = useState<AudioServiceEdit>(() => ({ name: provider?.name ?? '', format: provider?.format ?? 'openai-audio', endpoint: provider?.endpoint ?? '',
    api_key: '', models: structuredClone(provider?.models ?? [{ model_id: '', display_name: '', capabilities: ['asr'] }]) }))
  const [saving, setSaving] = useState(false), [error, setError] = useState('')
  const format = (value: AudioServiceFormat) => setDraft(d => ({ ...d, format: value, models: d.models.map(m => ({ ...m, capabilities: value === 'openai-audio' ? m.capabilities : [value === 'mlx-audio-http' ? 'tts' : 'asr'] })) }))
  const model = (index: number, patch: Partial<AudioServiceModel>) => setDraft(d => ({ ...d, models: d.models.map((m, i) => i === index ? { ...m, ...patch } : m) }))
  async function submit(event: React.FormEvent) {
    event.preventDefault(); setSaving(true); setError('')
    try { await voiceService.save(draft, provider?.id); await onSaved() } catch (e) { setError(e instanceof Error ? e.message : t('voice.editor.saveFailed')) } finally { setSaving(false) }
  }
  return <form onSubmit={submit} className="voice-editor">
    <h4>{provider ? t('voice.editor.titleEdit') : t('voice.editor.titleNew')}</h4>
    <div className="voice-fields">
      <label>{t('voice.editor.nameLabel')}<input className="input" required value={draft.name} onChange={e => setDraft({ ...draft, name: e.target.value })} /></label>
      <label>{t('voice.editor.formatLabel')}<select className="select" value={draft.format} onChange={e => format(e.target.value as AudioServiceFormat)}><option value="openai-audio">{t('voice.editor.formatOpenai')}</option><option value="sherpa-offline-ws">{t('voice.editor.formatSherpa')}</option><option value="mlx-audio-http">{t('voice.editor.formatMlx')}</option></select></label>
      <label>{t('voice.editor.endpointLabel')}<input className="input" required value={draft.endpoint} placeholder={draft.format === 'sherpa-offline-ws' ? t('voice.editor.endpointPlaceholderWs') : t('voice.editor.endpointPlaceholderHttp')} onChange={e => setDraft({ ...draft, endpoint: e.target.value })} /></label>
      <label>{t('voice.editor.apiKeyLabel')}<input className="input" type="password" autoComplete="new-password" value={draft.api_key} placeholder={provider?.has_api_key ? t('voice.editor.apiKeyPlaceholderSaved') : t('voice.editor.apiKeyPlaceholderEmpty')} onChange={e => setDraft({ ...draft, api_key: e.target.value })} /></label>
      {provider?.has_api_key && <label><input type="checkbox" checked={draft.clear_api_key ?? false} onChange={e => setDraft({ ...draft, clear_api_key: e.target.checked })} /> {t('voice.editor.clearApiKey')}</label>}
    </div>
    <p>{t('voice.editor.description')}</p>
    {draft.models.map((m, index) => <fieldset className="voice-model" key={index}><legend>{t('voice.editor.modelLegend', { index: index + 1 })}</legend>
      <div className="voice-fields">
        <label>{t('voice.editor.modelIdLabel')}<input className="input" required value={m.model_id} onChange={e => model(index, { model_id: e.target.value })} /></label>
        <label>{t('voice.editor.displayNameLabel')}<input className="input" required value={m.display_name} onChange={e => model(index, { display_name: e.target.value })} /></label>
        <label>{t('voice.editor.voiceLabel')}<input className="input" required={m.capabilities.includes('tts')} value={m.voice ?? ''} onChange={e => model(index, { voice: e.target.value || undefined })} /></label>
        <label>{t('voice.editor.languageLabel')}<input className="input" value={m.language ?? ''} onChange={e => model(index, { language: e.target.value || undefined })} /></label>
      </div>
      <div className="voice-actions">{(['asr', 'tts'] as const).map(cap => <label key={cap}><input type="checkbox" checked={m.capabilities.includes(cap)} disabled={draft.format === 'sherpa-offline-ws' && cap === 'tts' || draft.format === 'mlx-audio-http' && cap === 'asr'} onChange={e => model(index, { capabilities: e.target.checked ? [...m.capabilities, cap] : m.capabilities.filter(c => c !== cap) })} /> {cap === 'asr' ? t('voice.editor.capAsr') : t('voice.editor.capTts')}</label>)}
        <Button type="button" variant="secondary" disabled={draft.models.length === 1} onClick={() => setDraft({ ...draft, models: draft.models.filter((_, i) => i !== index) })}>{t('voice.editor.removeModel')}</Button></div>
    </fieldset>)}
    {error && <p role="alert">{error}</p>}
    <div className="voice-actions"><Button type="button" variant="secondary" onClick={() => setDraft({ ...draft, models: [...draft.models, { model_id: '', display_name: '', capabilities: [draft.format === 'mlx-audio-http' ? 'tts' : 'asr'] }] })}>{t('voice.editor.addModel')}</Button><Button type="submit" disabled={saving}>{saving ? t('voice.editor.saving') : t('voice.editor.save')}</Button><Button type="button" variant="secondary" onClick={onCancel} disabled={saving}>{t('voice.editor.cancel')}</Button></div>
  </form>
}
