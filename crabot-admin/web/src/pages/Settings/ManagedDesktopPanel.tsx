import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { z } from 'crabot-client'
import type RFB from '@novnc/novnc'
import { Button } from '../../components/Common/Button'
import { Modal } from '../../components/Common/Modal'
import i18n from '../../i18n'
import { getWebClient } from '../../services/api'
import { desktopConnection, isDesktop } from '../../services/desktop-host'

const endpoint = '/execution-protection/desktop'
const status = z.object({ state: z.enum(['idle', 'pending', 'preparing', 'ready', 'stopping']) }).strict()
const ticket = z.object({ ticket: z.string().regex(/^[A-Za-z0-9_-]{43}$/), expires_in_ms: z.literal(30_000) }).strict()
const credentials = z.object({ credential: z.string().regex(/^[A-Za-z0-9]{8}$/) }).strict()
type State = z.infer<typeof status>['state']

function desktopFailure(error: unknown): string {
  switch (error instanceof Error ? error.message : undefined) {
    case 'CAPACITY_WAIT': return i18n.t('settings:managedDesktop.errors.CAPACITY_WAIT')
    case 'FORBIDDEN': return i18n.t('settings:managedDesktop.errors.FORBIDDEN')
    case 'NOT_READY': return i18n.t('settings:managedDesktop.errors.NOT_READY')
    case 'OUTCOME_UNKNOWN': return i18n.t('settings:managedDesktop.errors.OUTCOME_UNKNOWN')
    default: return i18n.t('settings:managedDesktop.errors.default')
  }
}

function nextStateNeedsCheck(state: State): boolean {
  return state === 'pending' || state === 'preparing' || state === 'stopping'
}

export function ManagedDesktopPanel({ executionReady }: { executionReady: boolean }) {
  const { t } = useTranslation('settings')
  const [state, setState] = useState<State>()
  const [readingError, setReadingError] = useState<string>()
  const [operationError, setOperationError] = useState<string>()
  const [busy, setBusy] = useState(false)
  const [refresh, setRefresh] = useState(0)
  const [view, setView] = useState(false)
  const [confirmStop, setConfirmStop] = useState(false)
  const closeView = useCallback(() => { setView(false); setRefresh(value => value + 1) }, [])
  const cancelStop = useCallback(() => setConfirmStop(false), [])

  useEffect(() => {
    if (busy) return
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    async function read() {
      try {
        const result = await getWebClient().request(endpoint, status, { signal: controller.signal, timeoutMs: 5000 })
        if (controller.signal.aborted) return
        setState(result.state)
        setReadingError(undefined)
        if (nextStateNeedsCheck(result.state)) timer = setTimeout(read, 1500)
        else if (result.state === 'ready') timer = setTimeout(read, 5000)
      } catch (error) {
        if (!controller.signal.aborted) setReadingError(desktopFailure(error))
      }
    }
    void read()
    return () => { controller.abort(); clearTimeout(timer) }
  }, [busy, refresh])

  const change = async (operation: 'prepare' | 'stop') => {
    setBusy(true)
    setConfirmStop(false)
    setOperationError(undefined)
    try {
      const result = await getWebClient().request(endpoint + '/' + operation, status,
        { method: 'POST', timeoutMs: operation === 'stop' ? 65_000 : 6000 })
      setState(result.state)
    } catch (error) {
      setOperationError(desktopFailure(error))
    } finally {
      setBusy(false)
    }
  }
  const error = operationError ?? readingError

  return <section id="managed-desktop" aria-label={t('managedDesktop.ariaLabel')}>
    <p role="status">{state ? t(`managedDesktop.state.${state}`) : t('managedDesktop.checking')}</p>
    {state === 'idle' && <p className="settings-card__hint">{t('managedDesktop.idleHint')}</p>}
    {state === 'pending' && <p className="settings-card__hint">{t('managedDesktop.pendingHint')}</p>}
    {error && <p role="alert">{error}</p>}
    <div className="browser-settings__actions">
      {state === 'idle' && <Button disabled={busy || !executionReady} onClick={() => void change('prepare')}>{t('managedDesktop.prepare')}</Button>}
      {state === 'ready' && <Button disabled={busy || !executionReady} onClick={() => setView(true)}>{t('managedDesktop.view')}</Button>}
      {state === 'pending' && <Button variant="secondary" disabled={busy} onClick={() => void change('stop')}>{t('managedDesktop.cancelPrepare')}</Button>}
      {(state === 'ready' || state === 'preparing') && <Button variant="secondary" disabled={busy} onClick={() => setConfirmStop(true)}>{t('managedDesktop.stop')}</Button>}
      {state === 'stopping' && <Button variant="secondary" disabled={busy} onClick={() => void change('stop')}>{t('managedDesktop.retryStop')}</Button>}
      {readingError && <Button variant="secondary" disabled={busy} onClick={() => setRefresh(value => value + 1)}>{t('managedDesktop.recheck')}</Button>}
    </div>
    {view && <ManagedDesktopViewer onClose={closeView} />}
    <Modal open={confirmStop} title={t('managedDesktop.confirmStopTitle')} onClose={cancelStop}
      description={t('managedDesktop.confirmStopDescription')}
      footer={<>
        <Button variant="secondary" onClick={cancelStop}>{t('managedDesktop.keepUsing')}</Button>
        <Button onClick={() => void change('stop')}>{t('managedDesktop.confirmStop')}</Button>
      </>}/>
  </section>
}

function ManagedDesktopViewer({ onClose }: { onClose: () => void }) {
  const { t } = useTranslation('settings')
  const target = useRef<HTMLDivElement>(null)
  const [message, setMessage] = useState(() => i18n.t('settings:managedDesktop.viewer.connecting'))
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    const lifetime = new AbortController()
    let socket: WebSocket | undefined, desktop: RFB | undefined
    let deadline: ReturnType<typeof setTimeout> | undefined
    let ended = false
    function reportFailure(text: string) {
      if (lifetime.signal.aborted || ended) return
      ended = true
      clearTimeout(deadline)
      setFailed(true)
      setMessage(text)
      socket?.close()
    }

    async function connect() {
      try {
        const { default: Viewer } = await import('@novnc/novnc')
        if (lifetime.signal.aborted) return
        const grant = await getWebClient().request(endpoint + '/ticket', ticket,
          { method: 'POST', signal: lifetime.signal, timeoutMs: 5000 })
        if (lifetime.signal.aborted || !target.current) return
        const address = new URL('/ws/managed-desktop', isDesktop ? desktopConnection().origin : window.location.origin)
        address.protocol = address.protocol === 'https:' ? 'wss:' : 'ws:'
        const connection = socket = new WebSocket(address, ['binary', grant.ticket])
        deadline = setTimeout(() => reportFailure(i18n.t('settings:managedDesktop.viewer.timeout')), 18_000)
        connection.addEventListener('message', event => {
          try {
            if (lifetime.signal.aborted || connection.protocol !== 'binary' || typeof event.data !== 'string'
              || event.data.length > 64 || !target.current) throw new Error('Invalid desktop bootstrap')
            const value = credentials.parse(JSON.parse(event.data))
            desktop = new Viewer(target.current, connection, { credentials: { password: value.credential } })
            desktop.scaleViewport = true
            desktop.addEventListener('connect', () => { clearTimeout(deadline); setMessage(i18n.t('settings:managedDesktop.viewer.connected')) })
          } catch { reportFailure(i18n.t('settings:managedDesktop.viewer.verificationFailed')) }
        }, { once: true })
        connection.addEventListener('close', () => reportFailure(i18n.t('settings:managedDesktop.viewer.closed')))
      } catch (error) { reportFailure(desktopFailure(error)) }
    }
    void connect()
    return () => {
      lifetime.abort()
      clearTimeout(deadline)
      try { desktop?.disconnect() } finally { socket?.close() }
    }
  }, [])

  return <Modal open title={t('managedDesktop.viewer.title')} onClose={onClose} size="xl" dismissOnBackdrop={false} dismissOnEscape={false}
    footer={<Button variant="secondary" onClick={onClose}>{t('managedDesktop.viewer.close')}</Button>}>
    <p role={failed ? 'alert' : 'status'}>{message}</p>
    <div ref={target} aria-label={t('managedDesktop.viewer.canvasAria')} style={{ width: '100%', aspectRatio: '16 / 9', overflow: 'hidden' }} />
  </Modal>
}
