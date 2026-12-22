import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { VoiceTerminalState } from 'crabot-shared'
import { voiceService } from '../../services/voice'
import { VoiceServices } from './VoiceServices'
import { VoicePairing } from './VoicePairing'
import { VoiceContacts } from './VoiceContacts'
import { VoiceGroupConfig } from './VoiceGroupConfig'
import './voice-config.css'

export function VoiceConfigCard({ channelId, running, stage, ownerRequired = false, onState, onDirty }: { channelId: string; running: boolean; stage?: 'phone' | 'contacts' | 'summary'; ownerRequired?: boolean; onState?: (state?: VoiceTerminalState) => void; onDirty?: (dirty: boolean) => void }) {
  const { t } = useTranslation('channels')
  const [state, setState] = useState<VoiceTerminalState>()
  async function status() {
    const result = await voiceService.action(channelId, { action: 'status' })
    if (result.action === 'status') { setState(result.state); onState?.(result.state) }
  }
  useEffect(() => {
    if (!running) { setState(undefined); onState?.(undefined); return }
    let active = true
    const poll = async () => { try { const result = await voiceService.action(channelId, { action: 'status' }); if (active && result.action === 'status') { setState(result.state); onState?.(result.state) } } catch { if (active) { setState(undefined); onState?.(undefined) } } }
    void poll(); const timer = setInterval(() => { void poll() }, 2000)
    return () => { active = false; clearInterval(timer) }
  }, [channelId, running])
  const activation = state?.owner_activation
  const ownerStatus = activation?.status === 'completed'
    ? t('voice.config.ownerCompleted', { name: activation.owner.display_name })
    : activation
      ? t('voice.config.ownerPending', { name: activation.owner.display_name })
      : ownerRequired
        ? t('voice.config.ownerRequired')
        : t('voice.config.ownerLegacy')
  return <section className="voice-config" aria-label={t('voice.config.aria')}>
    <p>{t('voice.config.foregroundHint')}</p>
    {!stage && <VoiceServices channelId={channelId} />}
    {(!stage || stage === 'phone') && <VoicePairing channelId={channelId} running={running} state={state} onChanged={status} />}
    <p role="status">{ownerStatus}</p>
    {!stage && <VoiceContacts channelId={channelId} state={state} onChanged={status} />}
    {(!stage || stage === 'contacts') && <VoiceGroupConfig channelId={channelId} onDirty={onDirty} />}
    {stage === 'summary' && <p>{state?.paired && state.connected && state.foreground ? t('voice.config.summaryReady') : t('voice.config.summaryPending')}{t('voice.config.summarySuffix')}</p>}
    <p>{t('voice.config.playbackHint')}</p>
  </section>
}
