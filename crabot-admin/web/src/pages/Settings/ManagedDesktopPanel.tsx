import { useCallback, useEffect, useRef, useState } from 'react'
import { z } from 'crabot-client'
import type RFB from '@novnc/novnc'
import { Button } from '../../components/Common/Button'
import { Modal } from '../../components/Common/Modal'
import { getWebClient } from '../../services/api'
import { desktopConnection, isDesktop } from '../../services/desktop-host'

const endpoint = '/execution-protection/desktop'
const status = z.object({ state: z.enum(['idle', 'pending', 'preparing', 'ready', 'stopping']) }).strict()
const ticket = z.object({ ticket: z.string().regex(/^[A-Za-z0-9_-]{43}$/), expires_in_ms: z.literal(30_000) }).strict()
const credentials = z.object({ credential: z.string().regex(/^[A-Za-z0-9]{8}$/) }).strict()
type State = z.infer<typeof status>['state']
const stateText: Record<State, string> = {
  idle: '桌面尚未准备',
  pending: '等待下一次浏览器任务',
  preparing: '正在准备专属桌面',
  ready: '专属桌面已就绪',
  stopping: '正在核验桌面退出',
}

function desktopFailure(error: unknown): string {
  switch (error instanceof Error ? error.message : undefined) {
    case 'CAPACITY_WAIT': return '浏览器或可用资源正在使用。请等相关任务结束后重试。'
    case 'FORBIDDEN': return '当前登录或访问地址无法打开桌面。请用原管理员登录，经 HTTPS 或本机地址重试。'
    case 'NOT_READY': return '桌面保护暂未就绪。请检查执行保护状态，再重新准备。'
    case 'OUTCOME_UNKNOWN': return '原桌面尚待核验。稍后可重试停止，或请系统管理员检查执行保护诊断。'
    default: return '暂时无法连接专属桌面。请重试，或请系统管理员查看执行保护诊断。'
  }
}

function nextStateNeedsCheck(state: State): boolean {
  return state === 'pending' || state === 'preparing' || state === 'stopping'
}

export function ManagedDesktopPanel({ executionReady }: { executionReady: boolean }) {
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

  return <section id="managed-desktop" aria-label="专属桌面">
    <p role="status">{state ? stateText[state] : '正在检查专属桌面'}</p>
    {state === 'idle' && <p className="settings-card__hint">在沙盒里打开可见浏览器时，可以和 CRABOT 一起操作本实例的桌面。</p>}
    {state === 'pending' && <p className="settings-card__hint">两分钟内向 CRABOT 提出浏览器任务，并注明「请用可见浏览器」。</p>}
    {error && <p role="alert">{error}</p>}
    <div className="browser-settings__actions">
      {state === 'idle' && <Button disabled={busy || !executionReady} onClick={() => void change('prepare')}>准备桌面</Button>}
      {state === 'ready' && <Button disabled={busy || !executionReady} onClick={() => setView(true)}>查看桌面</Button>}
      {state === 'pending' && <Button variant="secondary" disabled={busy} onClick={() => void change('stop')}>取消准备</Button>}
      {(state === 'ready' || state === 'preparing') && <Button variant="secondary" disabled={busy} onClick={() => setConfirmStop(true)}>停止桌面</Button>}
      {state === 'stopping' && <Button variant="secondary" disabled={busy} onClick={() => void change('stop')}>重试停止</Button>}
      {readingError && <Button variant="secondary" disabled={busy} onClick={() => setRefresh(value => value + 1)}>重新检查</Button>}
    </div>
    {view && <ManagedDesktopViewer onClose={closeView} />}
    <Modal open={confirmStop} title="停止专属桌面？" onClose={cancelStop}
      description="停止会结束同一桌面上的浏览器会话。请先完成正在进行的操作。"
      footer={<>
        <Button variant="secondary" onClick={cancelStop}>继续使用</Button>
        <Button onClick={() => void change('stop')}>确认停止</Button>
      </>}/>
  </section>
}

function ManagedDesktopViewer({ onClose }: { onClose: () => void }) {
  const target = useRef<HTMLDivElement>(null)
  const [message, setMessage] = useState('正在连接专属桌面')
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
        deadline = setTimeout(() => reportFailure('连接超时。关闭后可以重新打开。'), 18_000)
        connection.addEventListener('message', event => {
          try {
            if (lifetime.signal.aborted || connection.protocol !== 'binary' || typeof event.data !== 'string'
              || event.data.length > 64 || !target.current) throw new Error('Invalid desktop bootstrap')
            const value = credentials.parse(JSON.parse(event.data))
            desktop = new Viewer(target.current, connection, { credentials: { password: value.credential } })
            desktop.scaleViewport = true
            desktop.addEventListener('connect', () => { clearTimeout(deadline); setMessage('已连接专属桌面') })
          } catch { reportFailure('桌面连接未通过核验。请关闭后重新打开。') }
        }, { once: true })
        connection.addEventListener('close', () => reportFailure('桌面连接已结束。请关闭后重新打开。'))
      } catch (error) { reportFailure(desktopFailure(error)) }
    }
    void connect()
    return () => {
      lifetime.abort()
      clearTimeout(deadline)
      try { desktop?.disconnect() } finally { socket?.close() }
    }
  }, [])

  return <Modal open title="专属桌面" onClose={onClose} size="xl" dismissOnBackdrop={false} dismissOnEscape={false}
    footer={<Button variant="secondary" onClick={onClose}>退出查看</Button>}>
    <p role={failed ? 'alert' : 'status'}>{message}</p>
    <div ref={target} aria-label="专属桌面画面" style={{ width: '100%', aspectRatio: '16 / 9', overflow: 'hidden' }} />
  </Modal>
}
