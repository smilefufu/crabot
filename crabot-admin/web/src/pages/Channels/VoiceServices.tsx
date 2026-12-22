import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { VoiceInstanceConfig } from 'crabot-shared'
import { Button } from '../../components/Common/Button'
import { voiceService, type AudioServicePublic } from '../../services/voice'
import { AudioServiceEditor } from './AudioServiceEditor'

export function VoiceServices({ channelId, onChange }: { channelId?: string; onChange?: (config: VoiceInstanceConfig) => void }) {
  const { t } = useTranslation('channels')
  const [config, setValue] = useState<VoiceInstanceConfig>({ asr: null, tts: null, wake_word: '你好螃蟹' }) // i18n-ignore default wake word
  const [savedConfig, setSavedConfig] = useState<VoiceInstanceConfig>()
  const [providers, setProviders] = useState<AudioServicePublic[]>([])
  const [editor, setEditor] = useState<AudioServicePublic | 'new'>()
  const [busy, setBusy] = useState(false), [error, setError] = useState(''), [notice, setNotice] = useState('')
  function setConfig(value: VoiceInstanceConfig) { setValue(value); onChange?.(value) }
  async function refresh() {
    const services = await voiceService.list(); setProviders(services.items)
    if (channelId) { const value = await voiceService.config(channelId); setConfig(value); setSavedConfig(value) }
  }
  useEffect(() => { void refresh().catch(e => setError(e.message)) }, [channelId])
  async function run(work: () => Promise<void>) { setBusy(true); setError(''); setNotice(''); try { await work() } catch (e) { setError(e instanceof Error ? e.message : t('voice.services.actionFailed')) } finally { setBusy(false) } }
  const changed = JSON.stringify(config) !== JSON.stringify(savedConfig)
  return <div>{error && <p role="alert">{error}</p>}{notice && <p role="status">{notice}</p>}
    <h4>{t('voice.services.title')}</h4><p>{t('voice.services.intro1')}</p>
    <p>{t('voice.services.intro2')}</p>
    <div className="voice-fields">{(['asr', 'tts'] as const).map(cap => <label key={cap}>{cap === 'asr' ? t('voice.services.asrLabel') : t('voice.services.ttsLabel')}<select className="select" value={config[cap] ? JSON.stringify(config[cap]) : ''} onChange={e => setConfig({ ...config, [cap]: e.target.value ? JSON.parse(e.target.value) : null })}><option value="">{t('voice.services.unconfigured')}</option>{providers.flatMap(p => p.models.filter(m => m.capabilities.includes(cap)).map(m => <option key={p.id + m.model_id} value={JSON.stringify({ provider_id: p.id, model_id: m.model_id })}>{p.name} · {m.display_name} · {p.endpoint}</option>))}</select></label>)}
      <label>{t('voice.services.wakeWordLabel')}<input className="input" value={config.wake_word} onChange={e => setConfig({ ...config, wake_word: e.target.value })} /></label>
    </div>
    <p>{t('voice.services.wakeWordHint')}</p>
    <div className="voice-actions">{channelId && <Button disabled={busy || !config.wake_word.trim()} onClick={() => void run(async () => { await voiceService.saveConfig(channelId!, config); setSavedConfig(config); setNotice(t('voice.services.saved')) })}>{t('voice.services.save')}</Button>}{(['asr', 'tts'] as const).map(cap => <Button key={cap} variant="secondary" disabled={busy || !channelId || changed || !config[cap]} onClick={() => void run(async () => { const result = await voiceService.test(channelId!, cap); setNotice(result.ok ? (result.text ? t('voice.services.testPassedWithText', { capability: cap.toUpperCase(), text: result.text }) : t('voice.services.testPassed', { capability: cap.toUpperCase() })) : t('voice.services.testFailed')) })}>{t('voice.services.test', { capability: cap.toUpperCase() })}</Button>)}</div>
    <p>{t('voice.services.testHint')}</p>
    {providers.map(p => <div className="voice-service-row" key={p.id}><span><strong>{p.name}</strong> · {p.format}<br /><small>{p.endpoint} · {p.has_api_key ? t('voice.services.hasKey') : t('voice.services.noKey')}</small></span><div className="voice-actions"><Button variant="secondary" disabled={busy} onClick={() => setEditor(p)}>{t('voice.services.edit')}</Button><Button variant="danger" disabled={busy} onClick={() => void run(async () => { await voiceService.remove(p.id); await refresh() })}>{t('voice.services.delete')}</Button></div></div>)}
    <Button variant="secondary" disabled={busy} onClick={() => setEditor('new')}>{t('voice.services.add')}</Button>
    {editor && <AudioServiceEditor key={editor === 'new' ? 'new' : editor.id} provider={editor === 'new' ? undefined : editor} onCancel={() => setEditor(undefined)} onSaved={async () => { await refresh(); setEditor(undefined); setNotice(t('voice.services.providerSaved')) }} />}
  </div>
}
