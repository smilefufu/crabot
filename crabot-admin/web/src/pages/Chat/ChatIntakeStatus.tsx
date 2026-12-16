import type { ChatIntakeAction, ChatIntakeResult, ChatIntakeState, ChatMessage } from 'crabot-client'
import { Button } from '../../components/Common/Button'

export function messageIntake(message: ChatMessage): ChatIntakeResult | undefined {
  const { content, intake } = message
  if (message.role === 'user' && content.type === 'text' && !content.media?.length && !content.media_url
    && !content.file_path && !content.handle && intake && intake.request_id === message.request_id) return intake
}

const stateText: Record<ChatIntakeState, string> = {
  waiting: '已排队，等待执行名额。关闭本页后，授权有效时仍会继续。',
  authorization_required: '发送前需要你重新确认这条消息。',
  needs_review: '发送结果待核实，后台会保留原请求。',
  cancelled: '已取消等待。',
  received: 'Agent 已收到这条消息。',
  delivered: '回复已送达。',
  execution_protection_blocked: '执行保护阻止了这条请求。可在「设置 → 执行保护」查看原因。',
  expired: '等待已过期。',
}

export type IntakeCheck = 'busy' | 'unverified'
export function ChatIntakeStatus({ intake, check, onAction }: {
  intake: ChatIntakeResult
  check?: IntakeCheck
  onAction: (requestId: string, action?: ChatIntakeAction) => void
}) {
  const { request_id, state } = intake
  const unknown = check === 'unverified'
  let text = stateText[state]
  if (unknown) text = '未能核实这条消息的最新状态。'
  else if (check === 'busy') text = '正在核实这条消息的状态…'
  return <div className="chat-intake">
    <span role="status">{text}</span>
    {!unknown && state === 'authorization_required' && <Button type="button" variant="secondary" size="sm"
      disabled={check === 'busy'} onClick={() => onAction(request_id, 'reauthorize')}>重新确认发送</Button>}
    {!unknown && (state === 'waiting' || state === 'authorization_required') && <Button type="button" variant="secondary" size="sm"
      disabled={check === 'busy'} onClick={() => onAction(request_id, 'cancel_wait')}>取消等待</Button>}
    {(unknown || state === 'needs_review') && <Button type="button" variant="secondary" size="sm"
      disabled={check === 'busy'} onClick={() => onAction(request_id)}>查看最新状态</Button>}
  </div>
}

export function intakeSendFailure(error: { status?: number; body?: unknown }): string | undefined {
  if (!error.body || typeof error.body !== 'object' || !('code' in error.body)) return
  const code = error.body.code
  if (error.status === 503 && code === 'EXECUTION_PROTECTION_UNAVAILABLE') return '执行保护暂不可用。草稿仍在本页，离开前请先复制。到「设置 → 执行保护」查看原因，修复后再发送。'
  if (error.status === 429 && code === 'ADMIN_CHAT_INTAKE_FULL') return '本人的等待队列已满。草稿已保留，等队列有空位后可再提交。'
  if (error.status === 413 && code === 'ADMIN_CHAT_INTAKE_TOO_LARGE') return '这条文字过长，未能排队。草稿已保留，请缩短后再提交。'
  if (error.status === 503 && code === 'ADMIN_CHAT_INTAKE_UNAVAILABLE') return '后台暂时无法核实这条消息是否已保存。请保持本页打开，稍后原样点「发送」，系统会核对同一条消息。'
}
