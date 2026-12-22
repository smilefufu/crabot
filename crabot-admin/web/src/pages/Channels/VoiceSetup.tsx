import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useNavigate, useSearchParams } from 'react-router-dom'
import type { VoiceInstanceConfig, VoiceTerminalState } from 'crabot-shared'
import { MainLayout } from '../../components/Layout/MainLayout'
import { Button } from '../../components/Common/Button'
import { channelService } from '../../services/channel'
import { voiceService } from '../../services/voice'
import { VoiceServices } from './VoiceServices'
import { VoiceConfigCard } from './VoiceConfigCard'
import './voice-config.css'

const stepKeys = ['voice.setup.steps.services', 'voice.setup.steps.pairing', 'voice.setup.steps.group', 'voice.setup.steps.review'] as const
export function VoiceSetup() {
  const { t } = useTranslation('channels')
  const [params, setParams] = useSearchParams(), navigate = useNavigate()
  const id = params.get('instance_id') ?? ''
  const [name, setName] = useState(id), [step, setStep] = useState(0), [running, setRunning] = useState(false)
  const [config, setConfig] = useState<VoiceInstanceConfig>({ asr: null, tts: null, wake_word: '你好螃蟹' }) // i18n-ignore default wake word
  const [ownerRequired, setOwnerRequired] = useState(!id)
  const [permissionDirty, setPermissionDirty] = useState(false)
  const [state, setState] = useState<VoiceTerminalState>(), [busy, setBusy] = useState(false), [error, setError] = useState('')
  useEffect(() => {
    if (!id) return
    let active = true
    void channelService.getInstance(id).then(async ({ instance }) => {
      if (!active) return
      if (instance.implementation_id !== 'channel-voice') throw new Error(t('voice.setup.invalidInstance'))
      if (instance.voice_setup?.status === 'complete') { navigate(`/channels/config?selected=${encodeURIComponent(id)}`, { replace: true }); return }
      setName(instance.name)
      setOwnerRequired(instance.voice_setup?.owner_activation_required === true)
      await voiceService.resume(id)
      if (active) setRunning(true)
    }).catch(e => { if (active) setError(e.message) })
    return () => { active = false }
  }, [id, t])
  async function run(work: () => Promise<void>) { setBusy(true); setError(''); try { await work() } catch (e) { setError(e instanceof Error ? e.message : t('voice.setup.failed')) } finally { setBusy(false) } }
  async function next() {
    if (step === 0) {
      let target = id
      if (!target) {
        // Remember the canonical ID before the request: a lost response can continue the same draft.
        target = name.trim().normalize('NFC')
        try { const result = await voiceService.setup(target, config); target = result.instance.id; setOwnerRequired(result.instance.voice_setup?.owner_activation_required === true) }
        catch (e) { const existing = await channelService.getInstance(target).catch(() => undefined); if (existing?.instance.implementation_id === 'channel-voice' && existing.instance.voice_setup?.status === 'draft') setParams({ instance_id: existing.instance.id }); throw e }
        setParams({ instance_id: target })
      } else await voiceService.saveConfig(target, config)
      await voiceService.resume(target); setRunning(true)
      for (const capability of ['asr', 'tts'] as const) {
        const result = await voiceService.test(target, capability)
        if (!result.ok) throw new Error(t('voice.setup.testFailed', { capability: capability.toUpperCase() }))
      }
    }
    if (step === 3) { await voiceService.finish(id); navigate(`/channels/config?selected=${encodeURIComponent(id)}`) }
    else setStep(value => value + 1)
  }
  return <MainLayout><div className="voice-config" style={{ maxWidth: 960, margin: '1.5rem auto', padding: '1.5rem' }}>
    <h1>{id ? t('voice.setup.titleContinue', { name }) : t('voice.setup.titleNew')}</h1>
    <ol>{stepKeys.map((key, index) => <li key={key} aria-current={step === index ? 'step' : undefined}>{index === step ? '→ ' : ''}{t(key)}</li>)}</ol>
    <p>{t('voice.setup.intro')}</p>
    {error && <p role="alert">{error}</p>}
    {step === 0 ? <><label>{t('voice.setup.nameLabel')}<input className="input" disabled={!!id || busy} value={name} onChange={e => setName(e.target.value)} placeholder={t('voice.setup.namePlaceholder')} /></label><VoiceServices key={id || 'new'} channelId={id || undefined} onChange={setConfig} /></> : <VoiceConfigCard channelId={id} running={running} stage={step === 1 ? 'phone' : step === 2 ? 'contacts' : 'summary'} ownerRequired={ownerRequired} onState={setState} onDirty={setPermissionDirty} />}
    {step === 3 && <p>{t('voice.setup.summary', { asr: config.asr?.model_id, tts: config.tts?.model_id, wakeWord: config.wake_word })}</p>}
    {permissionDirty && <p role="status">{t('voice.setup.dirtyWarning')}</p>}
    <div className="voice-actions">
      {step > 0 && <Button variant="secondary" disabled={busy || permissionDirty} onClick={() => setStep(value => value - 1)}>{t('voice.setup.prev')}</Button>}
      <Button disabled={busy || permissionDirty || (step === 0 && (!name.trim() || !config.asr || !config.tts || !config.wake_word.trim())) || (step === 1 && (!state?.paired || !state.connected || !state.foreground || (ownerRequired && state.owner_activation?.status !== 'completed')))} onClick={() => void run(next)}>{busy ? t('voice.setup.checking') : step === 3 ? t('voice.setup.finish') : t('voice.setup.next')}</Button>
      <Button variant="secondary" disabled={busy || permissionDirty} onClick={() => void run(async () => { if (id) { if (step === 0) await voiceService.saveConfig(id, config); await voiceService.pause(id) } navigate('/channels/config') })}>{id ? t('voice.setup.saveAndExit') : t('voice.setup.exit')}</Button>
    </div>
  </div></MainLayout>
}
