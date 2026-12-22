import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import QRCode from 'qrcode'
import { parseVoiceConnection, voiceTerminalEntry } from 'crabot-shared/dist/voice-connection.js'
import type { VoiceConnectionConfig, VoicePairing, VoiceTerminalState } from 'crabot-shared'
import { Button } from '../../components/Common/Button'
import { providerService } from '../../services/provider'
import { voiceService } from '../../services/voice'
import { formatTime } from '../../utils/format'

export function defaultVoiceConnection(saved: VoiceConnectionConfig | null, publicUrl: string | undefined, origin: string, hosts: string[]): VoiceConnectionConfig | undefined {
  if (saved) return saved
  for (const candidate of [publicUrl, origin, ...hosts]) {
    if (!candidate) continue
    try {
      const url = new URL(candidate)
      if (['localhost', '0.0.0.0', '[::]', '[::1]'].includes(url.hostname) || /^127\./.test(url.hostname)) continue
      return parseVoiceConnection({ base_url: candidate, transport: url.protocol === 'https:' ? 'wss' : 'ws' })
    } catch { /* try the next reachable-address candidate */ }
  }
  return undefined
}

export function VoicePairing({ channelId, running, state, onChanged }: { channelId: string; running: boolean; state?: VoiceTerminalState; onChanged(): Promise<void> }) {
  const { t } = useTranslation('channels')
  const [connection, setConnection] = useState<VoiceConnectionConfig>({ base_url: '', transport: 'ws' })
  const [saved, setSaved] = useState<VoiceConnectionConfig | null>(null)
  const [pairing, setPairing] = useState<VoicePairing>(), [qr, setQr] = useState('')
  const [busy, setBusy] = useState(false), [error, setError] = useState('')
  const manual = useRef(false), edited = useRef(false), loaded = useRef(false)
  const hosts = JSON.stringify(state?.hosts ?? [])
  useEffect(() => {
    let active = true
    void Promise.all([voiceService.connection(channelId), providerService.getGlobalConfig().catch(() => undefined)]).then(([value, global]) => {
      if (!active) return
      setSaved(value); manual.current = !!value; loaded.current = true
      if (!edited.current) { const initial = defaultVoiceConnection(value, global?.public_base_url, window.location.origin, state?.hosts ?? []); if (initial) setConnection(initial) }
    }).catch(e => { if (active) setError(e.message) })
    return () => { active = false }
  }, [channelId])
  useEffect(() => {
    if (loaded.current && !edited.current) setConnection(value => value.base_url ? value : defaultVoiceConnection(saved, undefined, window.location.origin, state?.hosts ?? []) ?? value)
  }, [hosts, saved])
  useEffect(() => { let active = true; setQr(''); if (pairing) void QRCode.toDataURL(JSON.stringify(pairing)).then(value => { if (active) setQr(value) }); return () => { active = false } }, [pairing])
  let preview = ''
  try { preview = voiceTerminalEntry(connection, channelId).url } catch { /* incomplete input */ }
  const pairingOwner = state?.pairing_owner
  const changed = JSON.stringify(connection) !== JSON.stringify(saved)
  async function run(work: () => Promise<void>) { setBusy(true); setError(''); try { await work(); await onChanged() } catch (e) { setError(e instanceof Error ? e.message : t('voice.pairing.failed')) } finally { setBusy(false) } }
  return <div>
    <h4>{t('voice.pairing.title')}</h4>
    <p>{t('voice.pairing.intro')}</p>
    <p>{!running ? t('voice.pairing.notRunning') : state ? `${state.paired ? t('voice.pairing.paired') : t('voice.pairing.unpaired')} · ${state.connected ? t('voice.pairing.connected') : t('voice.pairing.offline')} · ${state.foreground ? t('voice.pairing.foreground') : t('voice.pairing.background')} · ${t('voice.pairing.microphone', { state: state.microphone === 'closed' ? t('voice.pairing.micClosed') : state.microphone === 'wake' ? t('voice.pairing.micWake') : t('voice.pairing.micRecording') })}` : t('voice.pairing.waitingState')}</p>
    {error && <p role="alert">{error}</p>}
    <div className="voice-fields">
      <label>{t('voice.pairing.baseUrlLabel')}<input className="input" list="voice-hosts" value={connection.base_url} placeholder="http://192.168.1.10:3000" onChange={e => {
        edited.current = true
        const base_url = e.target.value
        setConnection(value => ({ base_url, transport: manual.current ? value.transport : base_url.trim().startsWith('https://') ? 'wss' : 'ws' }))
      }} /><datalist id="voice-hosts">{state?.hosts.map(address => <option key={address} value={address} />)}</datalist></label>
      <label>{t('voice.pairing.transportLabel')}<select className="select" value={connection.transport} onChange={e => { manual.current = true; edited.current = true; setConnection({ ...connection, transport: e.target.value as 'ws' | 'wss' }) }}><option value="ws">WS</option><option value="wss">WSS</option></select></label>
    </div>
    <p>{t('voice.pairing.baseUrlHint')}</p>
    <p>{connection.transport === 'ws' ? t('voice.pairing.transportWs') : t('voice.pairing.transportWss')}</p>
    {preview && <p>{t('voice.pairing.preview', { url: preview })}</p>}
    <div className="voice-actions">
      <Button disabled={busy || !running || !preview || !changed || !!state?.paired} onClick={() => void run(async () => { const value = await voiceService.saveConnection(channelId, connection); setSaved(value); setConnection(value); setPairing(undefined) })}>{t('voice.pairing.saveConnection')}</Button>
      <Button disabled={busy || !running || !!state?.paired || changed || !preview} onClick={() => void run(async () => { const result = await voiceService.action(channelId, { action: 'create_pairing' }); if (result.action === 'create_pairing') setPairing(result.pairing) })}>{t('voice.pairing.createPairing')}</Button>
      <Button variant="danger" disabled={busy || !running || (!state?.paired && state?.owner_activation?.status !== 'pending')} onClick={() => void run(async () => { await voiceService.action(channelId, { action: 'revoke_terminal' }); setPairing(undefined) })}>{t('voice.pairing.revokeTerminal')}</Button>
    </div>
    {state?.paired && <p>{t('voice.pairing.replaceHint')}</p>}
    {pairing && <div className="voice-pairing">{pairingOwner && <p>{state?.owner_activation?.status === 'completed' ? t('voice.pairing.ownerRepair', { name: pairingOwner.display_name }) : t('voice.pairing.ownerNew', { name: pairingOwner.display_name })}</p>}{qr && <img src={qr} width={220} height={220} alt={t('voice.pairing.qrAlt')} />}<p>{t('voice.pairing.verifyHintPrefix')}<strong>{pairing.verification_code}</strong>{t('voice.pairing.verifyHintMiddle')}{formatTime(pairing.expires_at)}{t('voice.pairing.verifyHintSuffix')}</p><p>{t('voice.pairing.address', { url: pairing.url })}</p><Button disabled={busy || changed || !pairingOwner || state?.pairing_id !== pairing.pairing_id || state?.verification_code !== pairing.verification_code || Date.parse(pairing.expires_at) <= Date.now()} onClick={() => void run(async () => { await voiceService.action(channelId, { action: 'confirm_pairing', pairing_id: pairing.pairing_id }); setPairing(undefined) })}>{t('voice.pairing.confirmPairing')}</Button></div>}
  </div>
}
