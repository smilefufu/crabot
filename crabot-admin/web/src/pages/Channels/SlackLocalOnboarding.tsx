import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useNavigate } from 'react-router-dom'
import { MainLayout } from '../../components/Layout/MainLayout'
import { Button } from '../../components/Common/Button'
import { channelService } from '../../services/channel'
import type { OnboardBeginResult, OnboardPollEvent } from '../../types'
const IMPLEMENTATION = 'channel-slack', METHOD = 'local-cli'
type Phase = 'idle' | 'starting' | 'waiting' | 'submitting' | 'configuring' | 'creating' | 'finish_error' | 'created' | 'error'
type Identity = { platform_user_id: string; platform_display_name?: string }
export function SlackLocalOnboarding() {
  const { t } = useTranslation('channels')
  const navigate = useNavigate()
  const [name, setName] = useState('')
  const [phase, setPhase] = useState<Phase>('idle')
  const [begin, setBegin] = useState<OnboardBeginResult>()
  const [code, setCode] = useState('')
  const [error, setError] = useState('')
  const [copied, setCopied] = useState(false)
  const commandField = useRef<HTMLTextAreaElement>(null)
  const [now, setNow] = useState(Date.now())
  const [instanceId, setInstanceId] = useState('')
  const [identity, setIdentity] = useState<Identity>()
  const [master, setMaster] = useState<{ id: string; displayName: string }>()
  const [connected, setConnected] = useState(false)
  const active = useRef(true), generation = useRef(0)
  const session = useRef<string | undefined>(undefined)
  const connection = useRef<{ close(): void } | undefined>(undefined)
  const finishing = useRef(false)
  const remaining = begin?.expires_at ? Math.max(0, Math.ceil((begin.expires_at - now) / 1000)) : undefined
  useEffect(() => {
    active.current = true
    return () => {
      active.current = false
      generation.current++
      connection.current?.close()
      if (session.current) void channelService.onboardCancel(IMPLEMENTATION, METHOD, session.current).catch(() => {})
    }
  }, [])
  useEffect(() => {
    if (phase !== 'waiting' || !begin?.expires_at) return
    const tick = () => {
      setNow(Date.now())
      if (Date.now() >= begin.expires_at!) {
        connection.current?.close()
        if (session.current) void channelService.onboardCancel(IMPLEMENTATION, METHOD, session.current).catch(() => {})
        setError(t('slackLocal.commandExpired'))
        setPhase('error')
      }
    }
    tick()
    const timer = setInterval(tick, 1000)
    return () => clearInterval(timer)
  }, [phase, begin])
  useEffect(() => {
    if (!instanceId) return
    let cancelled = false
    const check = async () => {
      try {
        const health = await channelService.getHealth(instanceId)
        if (!cancelled) setConnected(health.details?.platform_connected === true)
      } catch { if (!cancelled) setConnected(false) }
    }
    void check()
    const timer = setInterval(() => { void check() }, 3000)
    return () => { cancelled = true; clearInterval(timer) }
  }, [instanceId])
  async function finish(sessionId: string, instanceName: string, current: number) {
    if (finishing.current) return
    finishing.current = true
    setPhase('creating')
    setError('')
    try {
      const result = await channelService.onboardFinish(IMPLEMENTATION, METHOD, sessionId, instanceName)
      if (!active.current || generation.current !== current) return
      if (result.master_friend_id) session.current = undefined
      setInstanceId(result.instance.id)
      setIdentity(result.authorized_identity)
      setMaster(result.master_friend_id ? { id: result.master_friend_id, displayName: result.master_display_name ?? '' } : undefined)
      setPhase('created')
    } catch (value) {
      if (!active.current || generation.current !== current) return
      setError(value instanceof Error ? value.message : t('slackLocal.createFailed'))
      setPhase('finish_error')
    } finally { finishing.current = false }
  }
  function event(id: string, instanceName: string, current: number, value: OnboardPollEvent) {
    if (!active.current || current !== generation.current) return
    if (value.type === 'success') {
      connection.current?.close()
      const completedGeneration = ++generation.current
      void finish(id, instanceName, completedGeneration)
    } else if (value.type === 'error') {
      generation.current++
      connection.current?.close()
      setCode('')
      setError(value.message ?? (value.code === 'expired_token' ? t('slackLocal.authExpired') : t('slackLocal.authIncomplete')))
      setPhase('error')
    }
  }
  async function start() {
    const instanceName = name.normalize('NFC')
    if (!/^[\p{Script=Han}A-Za-z0-9-]{2,50}$/u.test(instanceName)) { setError(t('slackLocal.nameInvalid')); return }
    const current = ++generation.current
    setName(instanceName); setError(''); setCopied(false); setCode(''); setPhase('starting')
    try {
      const result = await channelService.onboardBegin(IMPLEMENTATION, METHOD, { instance_name: instanceName })
      if (!active.current || current !== generation.current) {
        void channelService.onboardCancel(IMPLEMENTATION, METHOD, result.session_id).catch(() => {})
        return
      }
      session.current = result.session_id
      setBegin(result); setNow(Date.now()); setPhase('waiting')
      connection.current = channelService.onboardPoll(IMPLEMENTATION, METHOD, result.session_id, value => event(result.session_id, instanceName, current, value))
    } catch (value) {
      if (!active.current || current !== generation.current) return
      setError(value instanceof Error ? value.message : t('slackLocal.prepareFailed')); setPhase('error')
    }
  }
  async function copyCommand() {
    const current = generation.current
    setError(''); setCopied(false)
    try {
      await navigator.clipboard.writeText(begin?.authorization_command ?? '')
      if (active.current && current === generation.current) setCopied(true)
    } catch {
      if (!active.current || current !== generation.current) return
      commandField.current?.focus()
      commandField.current?.select()
      setError(t('slackLocal.copyFallback'))
    }
  }
  async function submit() {
    if (!session.current || phase !== 'waiting') return
    const current = generation.current
    setError(''); setPhase('submitting')
    try {
      await channelService.onboardSubmit(IMPLEMENTATION, METHOD, session.current, code.trim())
      if (active.current && current === generation.current) { setCode(''); setPhase(value => value === 'submitting' ? 'configuring' : value) }
    } catch (value) {
      if (!active.current || current !== generation.current) return
      setError(value instanceof Error ? value.message : t('slackLocal.submitUnconfirmed'))
      const failure = value as { status?: number; body?: { code?: string } }
      setPhase(previous => {
        if (previous !== 'submitting') return previous
        if (failure.body?.code === 'session_busy') return 'configuring'
        if (failure.status === 400) return 'waiting'
        if ([403, 404, 409].includes(failure.status ?? 0)) return 'error'
        return 'configuring' // Unknown submission outcome: continue SSE, do not reset the old countdown.
      })
    }
  }
  async function cancel() {
    const id = session.current
    const cancelledGeneration = ++generation.current
    connection.current?.close()
    session.current = undefined
    if (id) await channelService.onboardCancel(IMPLEMENTATION, METHOD, id).catch(() => {})
    if (!active.current || generation.current !== cancelledGeneration) return
    setBegin(undefined); setCode(''); setError(''); setCopied(false); setPhase('idle')
  }
  const busy = ['starting', 'submitting', 'configuring', 'creating'].includes(phase)
  return <MainLayout><div style={{ maxWidth: 720, margin: '0 auto', padding: '1.5rem 2rem' }}>
    <h1>{t('slackLocal.title')}</h1>
    {error && <p role="alert" className="error-message">{error}</p>}
    {phase === 'idle' && <>
      <p>{t('slackLocal.intro')}</p>
      <label htmlFor="slack-instance-name">{t('slackLocal.nameLabel')}</label>
      <input id="slack-instance-name" className="input" value={name} onChange={e => setName(e.target.value)} placeholder={t('slackLocal.namePlaceholder')} />
      <p>{t('slackLocal.nameHint')}</p>
      <p>{t('slackLocal.autoClaimHint')}</p>
      <Button onClick={start} disabled={!name.trim()}>{t('slackLocal.start')}</Button>
    </>}
    {phase === 'waiting' && <>
      <ol><li>{t('slackLocal.step1')}</li><li>{t('slackLocal.step2')}</li><li>{t('slackLocal.step3')}</li></ol>
      <p>{t('slackLocal.stepNote')}</p>
      <label htmlFor="slack-authorization-command">{t('slackLocal.commandLabel')}</label>
      <textarea id="slack-authorization-command" ref={commandField} className="input" rows={3} readOnly spellCheck={false}
        value={begin?.authorization_command ?? ''} onFocus={event => event.currentTarget.select()}
        onCopy={event => { event.clipboardData.setData('text/plain', event.currentTarget.value); event.preventDefault() }} />
      <Button variant="secondary" onClick={() => { void copyCommand() }}>{t('slackLocal.copyButton')}</Button>
      {copied && <p role="status">{t('slackLocal.copied')}</p>}
      {remaining !== undefined && <p>{t('slackLocal.remaining', { seconds: remaining })}</p>}
      <label htmlFor="slack-challenge">{t('slackLocal.codeLabel')}</label>
      <input id="slack-challenge" className="input" autoComplete="off" spellCheck={false} value={code} onChange={e => setCode(e.target.value)} />
      <Button onClick={submit} disabled={!code.trim()}>{t('slackLocal.confirmAndConfigure')}</Button>
    </>}
    {busy && <p role="status">{phase === 'starting' ? t('slackLocal.busyStarting') : phase === 'creating' ? t('slackLocal.busyCreating') : t('slackLocal.busyConfiguring')}</p>}
    {phase === 'finish_error' && <><p>{t('slackLocal.finishErrorHint')}</p><Button onClick={() => { if (session.current) void finish(session.current, name, generation.current) }}>{t('slackLocal.retryFinish')}</Button></>}
    {phase === 'error' && <><p>{t('slackLocal.errorHintPrefix')}<a href="https://api.slack.com/apps" target="_blank" rel="noreferrer">{t('slackLocal.errorHintLink')}</a>{t('slackLocal.errorHintSuffix')}</p><Button onClick={cancel}>{t('slackLocal.restart')}</Button></>}
    {phase !== 'idle' && phase !== 'created' && phase !== 'error' && <Button variant="secondary" disabled={phase === 'creating'} onClick={cancel}>{t('slackLocal.cancel')}</Button>}
    {phase === 'created' && <>
      <p>{t('slackLocal.createdTitlePrefix')}<strong>{instanceId}</strong>{t('slackLocal.createdTitleSuffix')}</p>
      <p role="status">{connected ? t('slackLocal.statusConnected') : t('slackLocal.statusUnconfirmed')}{t('slackLocal.statusMessageUnverified')}</p>
      {master ? <p>{t('slackLocal.masterClaimed', { name: master.displayName || identity?.platform_display_name || identity?.platform_user_id || t('slackLocal.masterFallbackName') })}</p> : <>
        <p role="alert">{t('slackLocal.masterIncomplete')}</p>
        <Button onClick={() => { if (session.current) void finish(session.current, name, generation.current) }}>{t('slackLocal.retryClaim')}</Button>
        <p><a href="/friends">{t('slackLocal.manageDialogObjects')}</a></p>
      </>}
      <p>{t('slackLocal.testHint')}</p>
      <Button onClick={() => navigate(`/channels/config?selected=${encodeURIComponent(instanceId)}`)}>{t('slackLocal.done')}</Button>
    </>}
    {phase === 'idle' && <p><a href="/channels/config?implementation_id=channel-slack">{t('slackLocal.manualLink')}</a></p>}
  </div></MainLayout>
}
