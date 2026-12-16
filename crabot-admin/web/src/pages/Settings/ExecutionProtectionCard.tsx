import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { z } from 'crabot-client'
import { isSetUserSandboxPreferenceResult,
  type ExecutionControlReasonCode, type ExecutionProtectionStatus, type SetUserSandboxPreferenceRequest } from 'crabot-shared/dist/execution-protection-status.js'
import { Button } from '../../components/Common/Button'
import { Card } from '../../components/Common/Card'
import { ConfirmModal } from '../../components/Common/ConfirmModal'
import { hasErrorResponse, useExecutionProtectionSource } from '../../components/Layout/ExecutionProtectionNotice'
import { useToast } from '../../contexts/ToastContext'
import { getWebClient } from '../../services/api'
import { isDesktop, useDesktopState } from '../../services/desktop-host'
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
const unknownUserRepair = '本次核验没有取得具体原因。请重新核验，若仍无法确定，可复制诊断详情给管理员。'
const userPlatform = { linux: 'Linux', darwin: 'macOS', win32: 'Windows' }
const userBackendRepair = {
  linux: '检查本机是否已完成沙盒安装及资源控制授权。',
  darwin: '原生沙盒需要 macOS 15 或更高版本。请在苹果菜单的「关于本机」核对系统版本和芯片，然后使用匹配的完整安装包修复 Crabot。重新启动 Crabot 后，回到这里重新核验。',
  win32: '检查当前 Windows 版本与安装包是否支持所需的沙盒。',
}
const userRepairs: Record<Exclude<ExecutionControlReasonCode, 'BACKEND_UNAVAILABLE'>, string> = {
  CONTROL_UNVERIFIED: '检查 Crabot 当前安装的启动组件和系统授权。',
  PROFILE_UNQUALIFIED: '使用与当前操作系统版本和处理器架构匹配的完整 Crabot 安装包。',
  RESOURCE_UNVERIFIED: '检查本实例是否已取得所需的 CPU、内存和进程资源控制权限。',
  CAPACITY_EXHAUSTED: '等待正在使用沙盒的任务结束，再核验可用额度。',
  PRIOR_RUNTIME_UNSETTLED: '检查上一次运行留下的任务是否已退出，保留任务目录和成果。',
  STORAGE_UNAVAILABLE: '检查本实例的数据目录是否可访问，以及磁盘是否有可用空间。',
  OWNER_UNVERIFIED: '用安装 Crabot 的本机账号打开管理后台并重新核验。',
}

function reasonTitle(code: ExecutionControlReasonCode, platform?: keyof typeof userPlatform): string {
  if (platform && code === 'BACKEND_UNAVAILABLE') return '本机沙盒暂不可用'
  if (platform === 'darwin' && code === 'CONTROL_UNVERIFIED') return '这次启动的执行保护待核验'
  if (platform === 'darwin' && code === 'STORAGE_UNAVAILABLE') return '任务文件或原运行记录暂时无法核实'
  if (platform === 'darwin' && code === 'RESOURCE_UNVERIFIED') return '这台 Mac 的任务资源保护待核验'
  return repairs[code].title
}

function userRepair(code: ExecutionControlReasonCode, platform: keyof typeof userPlatform): string {
  if (platform === 'linux' && code === 'PROFILE_UNQUALIFIED') {
    return '请确认使用与本机处理器架构匹配的完整安装包。若尚未准备，请系统管理员用同版安装包为此账号准备个人沙盒。完成后用本人账号重新启动 Crabot。'
  }
  if (platform === 'darwin') {
    if (code === 'CONTROL_UNVERIFIED') return '请确认正在使用原安装账号和数据目录。先保存手头的工作，完整退出并从原安装重新启动 Crabot，回到这里点「重新核验」。若仍有提示，请在「诊断详情」中点「复制脱敏诊断」，请管理员核对启动组件和保护状态。'
    if (code === 'PROFILE_UNQUALIFIED') return '本次启动未能确认这份 Crabot 可以在此 Mac 上运行沙盒。请在苹果菜单的「关于本机」查看 macOS 版本和芯片或处理器型号。原生沙盒需要 macOS 15 或更高版本。若系统已满足要求，请将这些信息和脱敏诊断交给管理员核对安装包。'
    if (code === 'STORAGE_UNAVAILABLE') return '请保留原安装和数据目录，检查读写权限和可用磁盘空间。若首次准备没有留下记录，反复重启无法补建。请展开「诊断详情」，点「复制脱敏诊断」，把诊断交给管理员核对。若原有记录丢失或被替换，请从原安装或备份恢复原件。修复后重新启动 Crabot，再点「重新核验」。'
    if (code === 'RESOURCE_UNVERIFIED') return '点「重新核验」查看当前状态。若仍未通过，请复制脱敏诊断，并从苹果菜单的「关于本机」记下 macOS 版本和芯片型号，交给管理员核对当前安装包是否已验证支持这台 Mac 的资源保护。'
    if (code === 'PRIOR_RUNTIME_UNSETTLED') return 'Crabot 会自动核对上次任务是否已退出，核实前保留它占用的额度。请保留原任务文件，稍后点「重新核验」。若一直没有变化，请复制脱敏诊断给管理员。'
  }
  if (platform === 'win32') {
    if (code === 'OWNER_UNVERIFIED') return '请用安装 Crabot 的账号登录 Windows。桌面版请完整退出 Crabot，再从「开始」菜单以普通权限打开。命令行版请在普通终端执行 crabot stop，停止成功后执行 crabot start。回到管理后台点「重新核验」。若仍看到这条提示，请在「诊断详情」中点「复制脱敏诊断」，让管理员核对安装账号能否以标准用户身份运行 Crabot。'
    if (code === 'RESOURCE_UNVERIFIED') return '请完整退出并重新启动 Crabot，再点「重新核验」。如果仍无法核验资源限额，请复制诊断详情，将 Windows 版本和处理器架构一起提供给管理员。'
    if (code === 'STORAGE_UNAVAILABLE') return '请保留原安装目录、数据目录和工作额度记录。检查目录读写权限和磁盘空间。若文件被占用，请等当前操作结束。若记录丢失或被替换，不要新建或覆盖文件，请把脱敏诊断交给管理员。处理后重新打开 Crabot，再点「重新核验」。'
    if (code === 'PRIOR_RUNTIME_UNSETTLED') return 'Crabot 还无法确认上次工作是否已退出，会保留它占用的额度。请保留原任务，避免重复执行。稍后重新打开 Crabot，它会自动核对原工作。再点「重新核验」查看结果。刷新页面只能查看状态。'
    if (code === 'PROFILE_UNQUALIFIED') return '本次核验未能确认这台 Windows 电脑具备所需的沙盒能力。请记下 Windows 版本和处理器架构，连同诊断详情交给管理员核对安装包是否支持。'
  }
  if (platform === 'linux' && code === 'PRIOR_RUNTIME_UNSETTLED') {
    return '先展开「诊断详情」，复制脱敏诊断并查看下次启动策略。方便暂停工作时，用安装 Crabot 的账号在终端执行 crabot stop。这会关闭本实例和管理后台。'
      + '停止成功后执行 crabot start -d，再回到这里点「重新核验」。如果停止失败或仍提示上次工作待核对，请保留原任务文件，把诊断和失败时间交给系统管理员核对原任务是否退出、资源是否归还。'
  }
  return code === 'BACKEND_UNAVAILABLE' ? userBackendRepair[platform] : userRepairs[code]
}

function settingFailureMessage(error: unknown): string {
  if (hasErrorResponse(error, 403, 'FORBIDDEN')) {
    return '本次设置未获得授权。请核对当前登录，关闭沙盒时需由安装用户在本机完成身份确认。'
  }
  if (hasErrorResponse(error, 503, 'SERVICE_UNAVAILABLE')) {
    return '本机沙盒设置服务暂不可用。请先核对刷新后的下次启动策略。服务恢复后，若仍需更改，请再次提交设置。'
  }
  if (hasErrorResponse(error, 409, 'NOT_READY')) {
    return '当前无法提交设置。请核对刷新后的选择和本机设置服务是否可用，再决定是否重试。'
  }
  return '本次请求没有返回可核实的保存结果。请先核对刷新后的下次启动策略，再决定是否重试。'
}

export function ExecutionProtectionCard() {
  const { current, standaloneRead } = useExecutionProtectionSource()
  const refetch = current?.refetch
  const scope = current?.scope ?? 'standalone'
  const host = useDesktopState()
  const connected = !isDesktop || host?.phase === 'ready'
  const toast = useToast()
  const { dismiss } = toast
  const savedNotice = useRef<string | undefined>(undefined)
  const [standalone, setStandalone] = useState<{ status?: ExecutionProtectionStatus; error?: unknown }>({})
  const { status, error } = current ?? (standaloneRead ? standalone : {})
  const [reading, setReading] = useState(true)
  const checking = reading || current?.pending === true
  const [refreshCount, setRefreshCount] = useState(0)
  const [desktopOpen, setDesktopOpen] = useState(false)
  const [confirmScope, setConfirmScope] = useState<string>()
  const [saving, setSaving] = useState(false)
  const [settingError, setSettingError] = useState('')
  const mutation = useRef<AbortController | null>(null)
  const recheck = useCallback(() => {
    setConfirmScope(undefined)
    setReading(true)
    setRefreshCount(count => count + 1)
  }, [])
  useEffect(() => {
    setSaving(false)
    setSettingError('')
    const cancel = () => {
      mutation.current?.abort()
      mutation.current = null
      if (savedNotice.current) {
        dismiss(savedNotice.current)
        savedNotice.current = undefined
      }
    }
    const restore = (event: PageTransitionEvent) => {
      if (!event.persisted) return
      setSaving(false)
      setSettingError('')
      recheck()
    }
    window.addEventListener('pagehide', cancel)
    window.addEventListener('pageshow', restore)
    return () => {
      window.removeEventListener('pagehide', cancel)
      window.removeEventListener('pageshow', restore)
      cancel()
    }
  }, [connected, dismiss, recheck, scope])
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
  const canDisable = connected && status?.deployment_mode === 'user' && status.user_sandbox.desired_policy === 'enabled'
    && status.user_sandbox.owner_verification === 'available'
  useLayoutEffect(() => { setConfirmScope(undefined) }, [scope, canDisable])
  if ((!current && !standaloneRead) || status?.deployment_mode === 'unverified') return null

  const state = status?.state ?? 'unknown'
  const user = !checking && status?.deployment_mode === 'user' ? status.user_sandbox : undefined
  const serviceUnavailable = hasErrorResponse(error, 503, 'SERVICE_UNAVAILABLE')
  const readFailureDetails = serviceUnavailable
    ? '执行保护状态查询  HTTP 503（SERVICE_UNAVAILABLE）\n本次未取得有效状态回执。请检查本实例的 Crabot 安装和启动服务。'
      + '\n若 Crabot 运行在 Linux 上，请管理员核对本实例当前的 CPU、内存和进程数上限是否与启动时的配置一致。'
      + '\n修复后点「重新核验」。' : ''
  const readRepair = serviceUnavailable
    ? '管理后台已连接，本次无法读取本实例的执行保护状态。请点「重新核验」。如果仍然失败，展开「诊断详情」，点「复制脱敏诊断」，把诊断和失败时间发给管理员。'
    : '请重新连接管理后台，然后点「重新核验」查看本实例的执行保护状态。'
  const disabled = user?.running_policy === 'disabled'
  const needsRestart = user && user.desired_policy !== user.running_policy
  const actualMessage = disabled ? '沙盒已关闭' : statusMessages[state]
  const message = checking ? '正在核验执行保护' : actualMessage
  const needsRepair = !checking && !disabled && state !== 'ready'
  const reasons = [...new Set(status?.reason_codes ?? [])]
  const details = status ? [
    actualMessage,
    user ? '部署模式  user mode · ' + userPlatform[user.platform] : '部署模式  system mode',
    '当前发行  ' + (status.core_version ?? '尚未核验'),
    '核验时间  ' + status.observed_at,
    ...(user ? [
      '当前策略  ' + (disabled ? '关闭沙盒' : '要求沙盒'),
      '下次启动策略  ' + (user.desired_policy === 'enabled' ? '要求沙盒' : '关闭沙盒'),
      '设置修订  ' + user.settings_revision,
    ] : []),
    ...reasons.map(code => code + '  ' + (user ? userRepair(code, user.platform) : repairs[code].title + '\n' + repairs[code].action)),
    ...(user?.platform === 'win32' && reasons.includes('BACKEND_UNAVAILABLE')
      ? ['在本人电脑的「事件查看器 → Windows 日志 → 应用程序」中，按任务失败时间查找 Application Error 或 Windows Error Reporting。如有对应记录，可记下故障模块名和异常代码。'] : []),
    ...(state === 'unknown' && reasons.length === 0
      ? [user ? unknownUserRepair : unknownSystemDetails] : []),
  ].join('\n') : readFailureDetails

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(details)
      toast.success('已复制脱敏诊断')
    } catch { toast.error('请选中详情中的诊断文本复制') }
  }

  const savePolicy = async (policy: SetUserSandboxPreferenceRequest['desired_policy']) => {
    if (!user || mutation.current) return
    const request = new AbortController()
    mutation.current = request
    setSaving(true)
    setSettingError('')
    try {
      const result = await getWebClient().request('/execution-protection/user/setting', z.unknown(), {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ desired_policy: policy, expected_revision: user.settings_revision }),
        signal: request.signal, timeoutMs: 65_000,
      })
      if (request.signal.aborted) return
      if (!isSetUserSandboxPreferenceResult(result) || result.desired_policy !== policy) {
        throw new Error('Unverified sandbox preference')
      }
      savedNotice.current = toast.success(result.restart_required ? '设置已保存，重启 Crabot 后生效。' : '沙盒设置已保存。',
        { id: 'user-sandbox-setting-' + scope })
    } catch (error) {
      if (!request.signal.aborted) setSettingError(settingFailureMessage(error))
    } finally {
      if (!request.signal.aborted) {
        mutation.current = null
        setSaving(false)
        recheck()
      }
    }
  }

  return (
    <Card title="执行保护" className={disabled ? 'settings-card settings-warning-card' : 'settings-card'} actions={
      <Button variant="secondary" disabled={checking} onClick={recheck}>重新核验</Button>
    }>
      <p role="status" className="settings-card__hint">{message}</p>
      {settingError && <p role="alert" className="settings-card__hint">{settingError}</p>}
      {disabled && <p role="alert" className="settings-card__hint">
        Crabot 正以你的账号直接运行命令和工具，可以访问该账号可用的文件和凭据。
      </p>}
      {needsRestart && <>
        <p className="settings-card__hint">{user.desired_policy === 'enabled' ? '已保存开启沙盒' : '已保存关闭沙盒'}，重启 Crabot 后生效。</p>
        <p className="settings-card__hint">
          请先保存手头的工作。桌面版请在菜单中选「退出 CRABOT」，按提示选「停止服务并退出」，等应用退出后重新打开。
          {!isDesktop && <>命令行版请在原实例所在电脑上运行 <code>crabot restart</code>。</>}
          重启完成后，回到这里点「重新核验」。
        </p>
      </>}
      {user?.desired_policy === 'disabled' && <Button variant="secondary" disabled={checking || saving}
        onClick={() => void savePolicy('enabled')}>重新开启沙盒</Button>}
      {!checking && canDisable &&
        <Button variant="secondary" disabled={checking || saving} onClick={() => setConfirmScope(scope)}>关闭沙盒…</Button>}
      {user?.desired_policy === 'enabled' && user.owner_verification === 'unavailable' &&
        <p className="settings-card__hint">此安装的本人验证暂不可用，关闭设置保持锁定。
          {user.platform === 'win32' && '如果使用 Windows 11 桌面版，请用安装 Crabot 的账号登录本机，在 Windows「设置 → 账户 → 登录选项」中检查 Windows Hello 是否可用。处理后请先保存工作，完整退出并重新启动 Crabot，再回到这里点「重新核验」。验证恢复后会出现「关闭沙盒…」按钮。'}
        </p>}
      {status?.deployment_mode === 'system' && <p className="settings-card__hint">此安装要求使用沙盒。管理后台已连接。</p>}
      {status?.deployment_mode === 'system' && !checking && state === 'ready' && <p className="settings-card__hint">
        如果任务仍不能运行，请到「模块」页检查 crabot-agent 和 memory-default。只重启状态为 stopped 的模块，再请管理员运行 crabot system status 确认实例恢复。
      </p>}
      {user?.platform === 'darwin' && user.running_policy === 'enabled' && state === 'ready' && <p className="settings-card__hint">
        Crabot 会合计检查由 Crabot 启动的任务用量，内存紧张时暂停启动新任务，超过限额时停止相关任务。两次检查之间仍可能短时占用较多资源。
      </p>}
      {user?.platform === 'linux' && user.running_policy === 'enabled' && state === 'ready' && <p className="settings-card__hint">
        如果任务仍不能运行，请到「模块」页的「运行状态」，先检查 memory-default，再检查 crabot-agent。只对显示 stopped（已停止）的模块点「重启」。「重新核验」只检查保护状态，已执行的任务无需重做。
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
                <strong>{reasonTitle(code, user?.platform)}</strong>
                <p>{user ? userRepair(code, user.platform) : repairs[code].summary}</p>
              </li>
            ))}
          </ul>
        ) : <p className="settings-card__hint">{user ? unknownUserRepair : status ? unknownRepair : readRepair}</p>}
        {status && <p className="settings-card__hint">{(user?.platform === 'win32' || user?.platform === 'darwin') && reasons.includes('PROFILE_UNQUALIFIED')
          ? '「重新核验」只读取本次启动时的检查结果。管理员确认有适用于这台电脑且已通过沙盒验证的 Crabot 版本后，请安装该版本，重新启动 Crabot，再回到这里查看。'
          : '处理后点「重新核验」，确认显示「基础执行保护已就绪」。'}</p>}
      </>}
      {!checking && details && <details>
        <summary>诊断详情</summary>
        <pre style={{ whiteSpace: 'pre-wrap' }}>{details}</pre>
        <Button variant="secondary" onClick={() => void copy()}>复制脱敏诊断</Button>
      </details>}
      <ConfirmModal open={!checking && canDisable && confirmScope === scope} title="关闭沙盒" loading={saving}
        message="关闭后，Crabot 会在重启时改为直接用你的账号运行命令和工具。"
        warning={{
          title: '关闭前请确认你了解这些风险',
          items: ['任务可能读取该账号可访问的文件、登录状态和凭据，也可能使用本机服务。',
            '任务可能改动或删除文件、泄露凭据，也可能启动后台程序并占用本机资源。',
            '关闭选择会长期保留。部分宿主程序可能无法执行硬性限额。'],
          note: '重新开启沙盒无法撤销已经发生的影响。继续时需要在本机完成系统身份确认。',
        }}
        cancelText="保持开启（推荐）" confirmText="了解风险，关闭沙盒" confirmVariant="danger"
        onCancel={() => setConfirmScope(undefined)} onConfirm={() => void savePolicy('disabled')} />
    </Card>
  )
}
