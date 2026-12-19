import { useCallback, useEffect, useState } from 'react'
import type { ExecutionControlReasonCode, ExecutionProtectionStatus } from 'crabot-shared/dist/execution-protection-status.js'
import { Button } from '../../components/Common/Button'
import { Card } from '../../components/Common/Card'
import { hasErrorResponse, useExecutionProtectionSource } from '../../components/Layout/ExecutionProtectionNotice'
import { useToast } from '../../contexts/ToastContext'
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
    action: '请管理员运行 sudo crabot system status，并检查 crabot-execution-server.service、crabot-execution-engine.service 和 crabot-execution-uplink.service。若更换后端进程后仍未就绪，先按维护流程确认受影响的 Core 均已停止，再重启 crabot-execution.service。'
      + '如果还有旧沙盒待核对，请保留原账本和额度。控制服务恢复后，仅对仍提示旧沙盒未收口的实例再次执行 crabot stop。确认旧工作域与额度已收口后，只恢复原来运行的实例并重新核验。'
      + '如果 crabot system status 仍显示该实例未就绪，请先确认基础执行保护已就绪，再到该实例的「模块」页重启状态为 stopped 的 crabot-agent 或 memory-default，完成后重新查看 crabot system status。',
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
    summary: '请将「诊断详情」复制给系统管理员，核对本实例上次任务是否已退出、占用的额度是否已归还。',
    action: '请管理员运行 sudo crabot system status，找到本账号的状态。如果显示「执行设施待恢复」，核对原记录后按该行给出的命令处理。'
      + '原任务退出仍待确认时，按提示用 user recover 核对。原额度已归还、设施待复验时，按提示用 user add 复验原账号。'
      + '看到「执行设施已准备」后，仅在该实例原来运行且当前已停时按正常入口启动，再回到此页点「重新核验」。若没有恢复指引，请保留原记录，按核验时间检查 crabot-execution.service 日志。',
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

const unknownRepair = '本次未能确定原因。请展开「诊断详情」，点击「复制脱敏诊断」，将结果交给系统管理员。'
const unknownSystemDetails = '请管理员运行 sudo crabot system status 核对实例状态。'
  + '\n仅本实例异常时，请按核验时间核对账号、Core 进程身份及实际生效的 CPU、内存和进程数上限。'
  + '\n多个实例同时异常时，请检查 crabot-execution.service 的状态和日志。'

export function ExecutionProtectionCard() {
  const { current, standaloneRead } = useExecutionProtectionSource()
  const refetch = current?.refetch
  const scope = current?.scope ?? 'standalone'
  const toast = useToast()
  const [standalone, setStandalone] = useState<{ status?: ExecutionProtectionStatus; error?: unknown }>({})
  const { status, error } = current ?? (standaloneRead ? standalone : {})
  const [reading, setReading] = useState(true)
  const checking = reading || current?.pending === true
  const [refreshCount, setRefreshCount] = useState(0)
  const [desktopOpen, setDesktopOpen] = useState(false)
  const recheck = useCallback(() => {
    setReading(true)
    setRefreshCount(count => count + 1)
  }, [])
  useEffect(() => {
    const restore = (event: PageTransitionEvent) => {
      if (!event.persisted) return
      recheck()
    }
    window.addEventListener('pageshow', restore)
    return () => {
      window.removeEventListener('pageshow', restore)
    }
  }, [recheck, scope])
  useEffect(() => {
    const controller = new AbortController()
    async function readStatus() {
      try {
        if (refetch) {
          await refetch()
        } else if (standaloneRead) {
          const status = await standaloneRead(controller.signal)
          if (!controller.signal.aborted) setStandalone({ status })
        }
      } catch (error) {
        if (standaloneRead && !controller.signal.aborted) setStandalone({ error })
      } finally {
        if (!controller.signal.aborted) setReading(false)
      }
    }
    void readStatus()
    return () => controller.abort()
  }, [refreshCount, refetch, standaloneRead])
  if ((!current && !standaloneRead) || status?.deployment_mode === 'unverified') return null

  const state = status?.state ?? 'unknown'
  const serviceUnavailable = hasErrorResponse(error, 503, 'SERVICE_UNAVAILABLE')
  const readFailureDetails = serviceUnavailable
    ? '执行保护状态查询  HTTP 503（SERVICE_UNAVAILABLE）\n本次未取得有效状态回执。请检查本实例的 Crabot 安装和启动服务。'
      + '\n若 Crabot 运行在 Linux 上，请管理员核对本实例当前的 CPU、内存和进程数上限是否与启动时的配置一致。'
      + '\n修复后点「重新核验」。' : ''
  const readRepair = serviceUnavailable
    ? '管理后台已连接，本次无法读取本实例的执行保护状态。请点「重新核验」。如果仍然失败，展开「诊断详情」，点「复制脱敏诊断」，把诊断和失败时间发给管理员。'
    : '请重新连接管理后台，然后点「重新核验」查看本实例的执行保护状态。'
  const actualMessage = statusMessages[state]
  const message = checking ? '正在核验执行保护' : actualMessage
  const needsRepair = !checking && state !== 'ready'
  const reasons = [...new Set(status?.reason_codes ?? [])]
  const details = status ? [
    actualMessage,
    '部署模式  system mode',
    '当前发行  ' + (status.core_version ?? '尚未核验'),
    '核验时间  ' + status.observed_at,
    ...reasons.map(code => code + '  ' + repairs[code].title + '\n' + repairs[code].action),
    ...(state === 'unknown' && reasons.length === 0 ? [unknownSystemDetails] : []),
  ].join('\n') : readFailureDetails

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(details)
      toast.success('已复制脱敏诊断')
    } catch { toast.error('请选中详情中的诊断文本复制') }
  }

  return (
    <Card title="执行保护" className="settings-card" actions={
      <Button variant="secondary" disabled={checking} onClick={recheck}>重新核验</Button>
    }>
      <p role="status" className="settings-card__hint">{message}</p>
      {status?.deployment_mode === 'system' && <p className="settings-card__hint">此安装要求使用沙盒。管理后台已连接。</p>}
      {status?.deployment_mode === 'system' && !checking && state === 'ready' && <p className="settings-card__hint">
        如果任务仍不能运行，请到「模块」页检查 crabot-agent 和 memory-default。只重启状态为 stopped 的模块，再请管理员运行 crabot system status 确认实例恢复。
      </p>}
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
        ) : <p className="settings-card__hint">{status ? unknownRepair : readRepair}</p>}
        {status && <p className="settings-card__hint">处理后点「重新核验」，确认显示「基础执行保护已就绪」。</p>}
      </>}
      {!checking && details && <details>
        <summary>诊断详情</summary>
        <pre style={{ whiteSpace: 'pre-wrap' }}>{details}</pre>
        <Button variant="secondary" onClick={() => void copy()}>复制脱敏诊断</Button>
      </details>}
    </Card>
  )
}
