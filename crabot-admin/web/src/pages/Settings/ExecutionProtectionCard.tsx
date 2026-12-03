import { useEffect, useState } from 'react'
import { z } from 'crabot-client'
import { isExecutionProtectionStatus, type ExecutionControlReasonCode, type ExecutionProtectionStatus } from 'crabot-shared/dist/execution-protection-status.js'
import { Button } from '../../components/Common/Button'
import { Card } from '../../components/Common/Card'
import { useToast } from '../../contexts/ToastContext'
import { getWebClient } from '../../services/api'
import { ManagedDesktopPanel } from './ManagedDesktopPanel'

const statusMessages = {
  ready: '基础执行保护已就绪',
  not_ready: '基础执行保护暂未就绪',
  unknown: '当前执行保护状态暂无法核验',
}

const repairs: Record<ExecutionControlReasonCode, { title: string; summary: string; action: string }> = {
  CONTROL_UNVERIFIED: {
    title: '控制服务待核验',
    summary: '请系统管理员检查负责启动和保护本实例的服务。',
    action: '查看 crabot-execution.service 的状态和最近日志，确认服务已发布可信启动状态。',
  },
  BACKEND_UNAVAILABLE: {
    title: '专用沙盒服务暂不可用',
    summary: '请系统管理员检查共享沙盒服务。使用同一服务的实例可能受影响。',
    action: '检查 crabot-execution-server.service、crabot-execution-engine.service 和 crabot-execution-uplink.service。若更换后端进程后仍未就绪，请先通过维护流程停止受影响的实例，确认在途工作已收口，再重启 crabot-execution.service。启动实例后重新核验。',
  },
  PROFILE_UNQUALIFIED: {
    title: '当前发行或宿主的保护配置待核验',
    summary: '请系统管理员确认服务器符合沙盒要求，并检查安装包是否完整。',
    action: '核对当前发行支持的架构和容量配置，使用匹配的完整安装包。',
  },
  RESOURCE_UNVERIFIED: {
    title: '实际资源限额待核验',
    summary: '请系统管理员检查本实例的资源限制。',
    action: '查看本实例的执行诊断，核对 CPU、内存和进程数的实际限制。',
  },
  CAPACITY_EXHAUSTED: {
    title: '可用额度暂时不足',
    summary: '等正在运行的任务释放额度。如长期等待，请联系系统管理员。',
    action: '核对实例和平台可用额度以及仍占用额度的工作。',
  },
  PRIOR_RUNTIME_UNSETTLED: {
    title: '本实例的上次工作仍待核对',
    summary: '请系统管理员核对本实例上次任务和额度。',
    action: '用服务器当前发行的 crabot system status 查看本实例，按诊断核对原工作域和额度。',
  },
  STORAGE_UNAVAILABLE: {
    title: '执行账本暂不可用',
    summary: '请系统管理员检查记录任务和额度的存储。',
    action: '检查原执行账本的权限和磁盘可用空间，保留原记录。',
  },
  OWNER_UNVERIFIED: {
    title: '本实例归属待核验',
    summary: '请系统管理员确认本实例对应的服务器账号。',
    action: '使用服务器当前发行的 crabot system status 核对 Linux 用户和实例绑定。',
  },
}

const unknownRepair = '还无法确定原因。请系统管理员检查服务器上的执行保护状态。'

export function ExecutionProtectionCard() {
  const toast = useToast()
  const [status, setStatus] = useState<ExecutionProtectionStatus>()
  const [checking, setChecking] = useState(true)
  const [refreshCount, setRefreshCount] = useState(0)
  const [desktopOpen, setDesktopOpen] = useState(false)
  useEffect(() => {
    const controller = new AbortController()
    async function readStatus() {
      try {
        const result = await getWebClient().request('/execution-protection/status', z.unknown(), { signal: controller.signal, timeoutMs: 5000 })
        if (!controller.signal.aborted) setStatus(isExecutionProtectionStatus(result) ? result : undefined)
      } catch {
        if (!controller.signal.aborted) setStatus(undefined)
      } finally {
        if (!controller.signal.aborted) setChecking(false)
      }
    }
    void readStatus()
    return () => controller.abort()
  }, [refreshCount])
  if (status?.deployment_mode === 'unverified') return null

  const state = status?.state ?? 'unknown'
  const message = checking ? '正在核验执行保护' : statusMessages[state]
  const needsRepair = !checking && state !== 'ready'
  const reasons = [...new Set(status?.reason_codes ?? [])]
  const details = status ? [
    statusMessages[state],
    '部署模式  system mode',
    '当前发行  ' + (status.core_version ?? '尚未核验'),
    '核验时间  ' + status.observed_at,
    ...reasons.map(code => code + '  ' + repairs[code].title + '\n' + repairs[code].action),
    ...(state === 'unknown' && reasons.length === 0 ? ['用服务器当前发行的 crabot system status 核对实际状态。'] : []),
  ].join('\n') : ''

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(details)
      toast.success('已复制脱敏诊断')
    } catch { toast.error('请选中详情中的诊断文本复制') }
  }

  const recheck = () => {
    setChecking(true)
    setRefreshCount(count => count + 1)
  }

  return (
    <Card title="执行保护" className="settings-card" actions={
      <Button variant="secondary" disabled={checking} onClick={recheck}>重新核验</Button>
    }>
      <p role="status" className="settings-card__hint">{message}</p>
      {status?.deployment_mode === 'system' && <p className="settings-card__hint">此安装要求使用沙盒。管理后台已连接。</p>}
      {status?.deployment_mode === 'system' && <>
        <Button variant="secondary" aria-expanded={desktopOpen} onClick={() => setDesktopOpen(open => !open)}>专属桌面</Button>
        {desktopOpen && <ManagedDesktopPanel executionReady={state === 'ready' && !checking} />}
      </>}
      {needsRepair && <>
        {state === 'not_ready' && <p className="settings-card__hint">当前无法启动需要沙盒的新任务。</p>}
        {reasons.length ? (
          <ul>
            {reasons.map(code => (
              <li key={code}>
                <strong>{repairs[code].title}</strong>
                <p>{repairs[code].summary}</p>
              </li>
            ))}
          </ul>
        ) : <p className="settings-card__hint">{unknownRepair}</p>}
        <p className="settings-card__hint">处理后点「重新核验」，确认显示「基础执行保护已就绪」。</p>
      </>}
      {status && <details>
        <summary>诊断详情</summary>
        <pre style={{ whiteSpace: 'pre-wrap' }}>{details}</pre>
        <Button variant="secondary" onClick={() => void copy()}>复制脱敏诊断</Button>
      </details>}
    </Card>
  )
}
