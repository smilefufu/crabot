import { useCallback, useEffect, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import type { ManagedCodexHumanApproval } from 'crabot-shared/dist/admin-managed-codex-approval.js'
import { Button } from '../../components/Common/Button'
import { Card } from '../../components/Common/Card'
import { codexApprovalErrorCode, managedCodexApprovalService, type CodexDecision } from '../../services/managed-codex-approval'
import { useServerScope } from '../../services/server-state'
import './ManagedCodexApproval.css'

interface Props {
  workerId: string
  incarnationId: string
  taskTitle: string
  updatedAt: string
}
type View = { phase: 'checking' | 'hidden' | 'empty' | 'expired' }
  | { phase: 'ready'; approval: ManagedCodexHumanApproval }
  | { phase: 'unavailable'; message: string }
type Outcome = { phase: 'sending' | 'acknowledged' | 'unknown' | 'refused'; decision: CodexDecision; command: string }

function failure(error: unknown): string {
  switch (codexApprovalErrorCode(error)) {
    case 'FORBIDDEN': return '原任务或登录已变化，请重新检查当前操作。'
    case 'CAPACITY_WAIT': return '当前操作正在处理，请稍后重新检查。'
    case 'NOT_READY': return '这项确认暂不可用，请查看任务和执行保护状态，处理后重新检查。'
    default: return '暂时无法核对当前操作，请检查连接或执行保护状态，再重新检查。'
  }
}

/** A different server, task or incarnation never inherits a previous confirmation. */
export function ManagedCodexApproval(props: Props) {
  const scope = useServerScope()
  return <TaskApproval key={`${scope}/${props.workerId}/${props.incarnationId}`} {...props} />
}

function TaskApproval({ workerId, incarnationId, taskTitle, updatedAt }: Props) {
  const [view, setView] = useState<View>({ phase: 'checking' })
  const [outcome, setOutcome] = useState<Outcome>()
  const operation = useRef<AbortController | null>(null)
  const automatic = useRef(true)
  const queuedUpdate = useRef(false)
  const lastUpdatedAt = useRef(updatedAt)
  const finishOperation = useCallback((controller: AbortController) => {
    if (operation.current !== controller) return false
    operation.current = null
    const queued = queuedUpdate.current
    queuedUpdate.current = false
    return queued && automatic.current && !controller.signal.aborted
  }, [])

  const inspect = useCallback(async (): Promise<void> => {
    if (operation.current) return
    const controller = new AbortController()
    operation.current = controller
    automatic.current = false
    setView({ phase: 'checking' })
    try {
      const protection = await managedCodexApprovalService.protection(controller.signal)
      if (controller.signal.aborted) return
      if (protection.deployment_mode === 'user') { setView({ phase: 'hidden' }); return }
      if (protection.deployment_mode !== 'system' || protection.state !== 'ready') {
        setView({ phase: 'unavailable', message: '沙盒保护暂未就绪。请到执行保护设置查看原因，处理后重新检查。' })
        return
      }
      const approval = await managedCodexApprovalService.observe(workerId, incarnationId, controller.signal)
      if (controller.signal.aborted) return
      automatic.current = approval === null
      setView(approval ? { phase: 'ready', approval } : { phase: 'empty' })
    } catch (error) {
      if (!controller.signal.aborted) setView({ phase: 'unavailable', message: failure(error) })
    } finally { if (finishOperation(controller)) void inspect() }
  }, [workerId, incarnationId, finishOperation])

  useEffect(() => {
    void inspect()
    return () => { const current = operation.current; operation.current = null; current?.abort() }
  }, [inspect])
  useEffect(() => {
    if (lastUpdatedAt.current === updatedAt) return
    lastUpdatedAt.current = updatedAt
    if (document.visibilityState === 'hidden') return
    if (operation.current) queuedUpdate.current = true
    else if (automatic.current) void inspect()
  }, [updatedAt, inspect])
  useEffect(() => {
    if (view.phase !== 'ready') return
    const id = view.approval.decision_id
    const timer = setTimeout(() => setView(current => current.phase === 'ready' && current.approval.decision_id === id
      ? { phase: 'expired' } : current), Math.max(0, view.approval.expires_at - Date.now()))
    return () => clearTimeout(timer)
  }, [view])

  const decide = async (decision: CodexDecision) => {
    if (operation.current || view.phase !== 'ready') return
    if (Date.now() >= view.approval.expires_at) { setView({ phase: 'expired' }); return }
    const approval = view.approval, controller = new AbortController()
    operation.current = controller
    automatic.current = false
    setView({ phase: 'empty' })
    setOutcome({ phase: 'sending', decision, command: approval.command })
    try {
      await managedCodexApprovalService.answer(approval.decision_id, decision, controller.signal)
      if (controller.signal.aborted) return
      setOutcome({ phase: 'acknowledged', decision, command: approval.command })
      automatic.current = true
    } catch (error) {
      if (controller.signal.aborted) return
      const refused = ['FORBIDDEN', 'INVALID_PARAMS', 'NOT_READY', 'CAPACITY_WAIT'].includes(codexApprovalErrorCode(error) ?? '')
      setOutcome({ phase: refused ? 'refused' : 'unknown', decision, command: approval.command })
      if (refused) setView({ phase: 'unavailable', message: failure(error) })
    } finally { if (finishOperation(controller)) void inspect() }
  }
  if (view.phase === 'hidden') return null
  const sending = outcome?.phase === 'sending'
  return <section className="managed-codex-approval" aria-label="Codex 操作确认">
    <Card title={view.phase === 'ready' ? '需要你确认' : 'Codex 操作确认'} subtitle={`任务：${taskTitle}`}>
      {outcome && <div role="status" className="managed-codex-approval__outcome">
        {outcome.phase === 'sending' && <p>正在提交本次{outcome.decision === 'accept' ? '批准' : '拒绝'}…</p>}
        {outcome.phase === 'acknowledged' && <p>{outcome.decision === 'accept' ? '本次批准已被接纳。请继续查看任务执行结果。' : '本次拒绝已被接纳。'}</p>}
        {outcome.phase === 'refused' && <p>本次确认未被接纳，请重新核对当前任务。</p>}
        {outcome.phase === 'unknown' && <p>结果待核实：本次{outcome.decision === 'accept' ? '批准' : '拒绝'}可能已经送达。请核对原任务结果，不要重复执行该操作。</p>}
        <pre aria-label="上次确认的命令">{outcome.command}</pre>
      </div>}
      {view.phase === 'checking' && <p role="status">正在核对当前操作…</p>}
      {view.phase === 'empty' && !outcome && <p>当前没有需要你确认的操作。</p>}
      {view.phase === 'expired' && <p role="status">这次确认已过期，请重新检查当前操作。</p>}
      {view.phase === 'unavailable' && <p role="alert">{view.message}</p>}
      {view.phase === 'ready' && <>
        <p>Codex 请求执行以下命令。请确认这是你想做的操作；不确定时可以拒绝，让 CRABOT 解释后再决定。</p>
        <pre aria-label="将要执行的命令">{view.approval.command}</pre>
        <p className="managed-codex-approval__hint">确认后仍在该任务的沙盒和资源限制内执行。</p>
        <div className="managed-codex-approval__actions">
          <Button disabled={sending} onClick={() => void decide('accept')}>仅批准此次</Button>
          <Button variant="secondary" disabled={sending} onClick={() => void decide('decline')}>拒绝</Button>
          <Button variant="secondary" onClick={() => void inspect()}>重新检查</Button>
        </div>
      </>}
      {view.phase !== 'ready' && <div className="managed-codex-approval__actions">
        <Button variant="secondary" disabled={view.phase === 'checking' || sending} onClick={() => void inspect()}>重新检查</Button>
        <Link to="/settings#execution-protection">查看执行保护设置</Link>
      </div>}
    </Card>
  </section>
}
