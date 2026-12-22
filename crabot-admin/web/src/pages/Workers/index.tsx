/**
 * Workers 配置页（P6-B §3.19.12）。
 *
 * 三方 worker 的登录凭证 crabot 不托管：要么在宿主机自行配好（existing_host，crabot 只
 * detect 登录态），要么用有限的页面选项配置（落成 admin_provider provider 引用）。
 * verify 是真实 CLI 最小 turn（可能产生费用），按钮有确认。
 */
import React, { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import i18n from '../../i18n'
import { Button } from '../../components/Common/Button'
import { Modal } from '../../components/Common/Modal'
import { Input } from '../../components/Common/Input'
import { Select } from '../../components/Common/Select'
import { Loading } from '../../components/Common/Loading'
import { MainLayout } from '../../components/Layout/MainLayout'
import { useExecutionProtectionSource } from '../../components/Layout/ExecutionProtectionNotice'
import {
  workerManagementService,
  type WorkerImplementationConfig,
  type WorkerImplementationStatus,
  type CLIWorkerImplId,
  type WorkerImplId,
  type WorkerInstallProfile,
  type WorkerImplementationPolicy,
} from '../../services/worker-management'
import { providerService } from '../../services/provider'
import './WorkersPage.css'

type ImplId = 'builtin' | CLIWorkerImplId

const IMPLEMENTATIONS = ['builtin', 'claude-code', 'codex'] as const

function implLabel(impl: ImplId): string {
  if (impl === 'builtin') return i18n.t('agents:workers.impl.builtin')
  if (impl === 'claude-code') return 'Claude Code'
  return 'Codex'
}

const VERIFICATION_KEYS = new Set(['never', 'running', 'passed', 'failed', 'grandfathered'])

type ReadinessTone = 'ready' | 'attention' | 'blocked' | 'inactive' | 'unknown'

interface ReadinessView {
  label: string
  tone: ReadinessTone
  detail?: string
}

function readinessView(
  policy: WorkerImplementationPolicy | undefined,
  status: WorkerImplementationStatus | undefined,
  agentStatus: 'available' | 'unavailable',
  restriction: string | undefined,
): ReadinessView {
  if (restriction) return { label: i18n.t('agents:workers.readiness.unavailable'), tone: 'blocked', detail: restriction }
  if (agentStatus === 'unavailable') return { label: i18n.t('agents:workers.readiness.unknown'), tone: 'unknown' }
  if (!policy?.enabled) return { label: i18n.t('agents:workers.readiness.disabled'), tone: 'inactive' }
  if (!status) return { label: i18n.t('agents:workers.readiness.pendingCheck'), tone: 'unknown' }
  if (status.degraded) return { label: i18n.t('agents:workers.readiness.blocked'), tone: 'blocked', detail: status.degraded }
  if (status.ready) return { label: i18n.t('agents:workers.readiness.ready'), tone: 'ready' }
  if (status.global_install_detected) return { label: i18n.t('agents:workers.readiness.needsUserInstall'), tone: 'attention' }
  if (!status.installed) return { label: i18n.t('agents:workers.readiness.notInstalled'), tone: 'attention' }
  if (!status.configured) return { label: i18n.t('agents:workers.readiness.needsConnection'), tone: 'attention' }
  return { label: i18n.t('agents:workers.readiness.notReady'), tone: 'attention', detail: status.detail }
}

function installationLabel(impl: ImplId, status: WorkerImplementationStatus | undefined, restriction: string | undefined): string {
  if (impl === 'builtin') return i18n.t('agents:workers.installation.builtin')
  if (restriction) return i18n.t('agents:workers.installation.uncheckedRestricted')
  if (!status) return i18n.t('agents:workers.installation.pendingCheck')
  if (status.installed) return status.version ? i18n.t('agents:workers.installation.userWithVersion', { version: status.version }) : i18n.t('agents:workers.installation.userInstalled')
  if (status.global_install_detected) return i18n.t('agents:workers.installation.globalOnly')
  return i18n.t('agents:workers.installation.none')
}

function connectionLabel(
  impl: ImplId,
  policy: WorkerImplementationPolicy | undefined,
  status: WorkerImplementationStatus | undefined,
): string {
  if (impl === 'builtin') return i18n.t('agents:workers.connection.builtin')
  const mode = status?.connection_mode ?? policy?.connection?.mode
  if (mode === 'existing_host') return i18n.t('agents:workers.connection.existing_host')
  if (mode === 'admin_provider') return i18n.t('agents:workers.connection.admin_provider')
  if (mode === 'native_account') return i18n.t('agents:workers.connection.native_account')
  return i18n.t('agents:workers.connection.unconfigured')
}

function verificationLabel(status: WorkerImplementationStatus | undefined): { label: string; title?: string } {
  if (!status) return { label: i18n.t('agents:workers.verification.pendingCheck') }
  if (status.verification_stale) {
    return { label: i18n.t('agents:workers.verification.stale'), title: i18n.t('agents:workers.verification.staleTitle') }
  }
  return { label: VERIFICATION_KEYS.has(status.verification) ? i18n.t(`agents:workers.verification.${status.verification}`) : '—' }
}

interface DialogState {
  impl: CLIWorkerImplId
  method: 'existing_host' | 'setup_token' | 'custom'
  token: string
  endpoint: string
  apiKey: string
  modelId: string
}

interface InstallRequest {
  impl: CLIWorkerImplId
  profile: WorkerInstallProfile
}

function preferenceDraftsFor(config: WorkerImplementationConfig): Record<CLIWorkerImplId, string> {
  return {
    'claude-code': config.implementations['claude-code'].preference ?? '',
    codex: config.implementations.codex.preference ?? '',
  }
}

export const WorkersPage: React.FC = () => {
  const { t } = useTranslation('agents')
  const systemMode = useExecutionProtectionSource().current?.status?.deployment_mode === 'system'
  const [config, setConfig] = useState<WorkerImplementationConfig | null>(null)
  const [statuses, setStatuses] = useState<WorkerImplementationStatus[]>([])
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [dialog, setDialog] = useState<DialogState | null>(null)
  const [installRequest, setInstallRequest] = useState<InstallRequest | null>(null)
  const [verifyImpl, setVerifyImpl] = useState<CLIWorkerImplId | null>(null)
  const [preferenceDrafts, setPreferenceDrafts] = useState<Record<CLIWorkerImplId, string>>({
    'claude-code': '',
    codex: '',
  })

  const [agentStatus, setAgentStatus] = useState<'available' | 'unavailable'>('available')

  const refresh = async () => {
    try {
      const result = await workerManagementService.getAll()
      setConfig(result.config)
      setPreferenceDrafts(preferenceDraftsFor(result.config))
      setStatuses(result.statuses)
      setAgentStatus(result.agent_status)
      if (result.agent_status === 'unavailable') {
        setError(t('workers.agentUnavailable', { reason: result.unavailable_reason ?? t('workers.noReason') }))
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => { void refresh() }, [])

  useEffect(() => {
    if (systemMode) {
      setDialog(null)
      setInstallRequest(null)
      setVerifyImpl(null)
    }
  }, [systemMode])

  const statusOf = (impl: ImplId) => statuses.find((s) => s.impl === impl)
  const restrictionOf = (impl: ImplId) => statusOf(impl)?.execution_restriction
    ?? (systemMode && impl !== 'builtin' ? t('workers.systemModeRestriction') : undefined)

  const applyConfig = async (impl: WorkerImplId, policy: WorkerImplementationPolicy, defaultImpl?: WorkerImplId) => {
    if (!config) return
    setBusy(true)
    setNotice(null)
    try {
      const next = {
        builtin: { ...config.implementations.builtin },
        'claude-code': { ...config.implementations['claude-code'] },
        codex: { ...config.implementations.codex },
      }
      next[impl] = policy
      // 禁用当前 default 时，同一份 PUT 把 default 切回 builtin（协议：default 必须 enabled）。
      const effectiveDefault = defaultImpl ?? (
        (!policy.enabled && config.default_impl === impl) ? 'builtin' : config.default_impl
      )
      const updated = await workerManagementService.putConfig(config.revision, {
        default_impl: effectiveDefault,
        implementations: next,
      })
      setConfig(updated)
      setNotice(t('workers.saved'))
      await refresh()
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (msg.includes('409') || msg.includes('revision')) {
        setError(t('workers.conflictError'))
        await refresh()
      } else {
        setError(t('workers.saveFailed', { error: msg }))
      }
      throw err // saveConnection 依赖失败不关对话框/清孤儿 provider
    } finally {
      setBusy(false)
    }
  }

  const saveConnection = async () => {
    if (!dialog) return
    const { impl, method, token, endpoint, apiKey, modelId } = dialog
    setBusy(true)
    setError(null)
    try {
      if (method === 'existing_host') {
        await applyConfig(impl, { enabled: true, connection: { mode: 'existing_host' } })
      } else {
        const isToken = method === 'setup_token'
        let provider: { id: string } | undefined
        try {
          provider = await providerService.createProvider({
            name: `worker-${impl}-${isToken ? 'setup-token' : 'custom'}-${Date.now() % 100000}`,
            type: 'custom',
            format: impl === 'claude-code' ? 'anthropic' : 'openai-responses',
            endpoint: isToken ? 'https://api.anthropic.com' : endpoint,
            api_key: isToken ? token : apiKey,
            models: [{ model_id: modelId, display_name: modelId, type: 'llm' }],
          } as never)
          await applyConfig(impl, {
            enabled: true,
            connection: { mode: 'admin_provider', provider_id: provider.id, model_id: modelId },
          })
        } catch (error) {
          // PUT 失败时清掉刚建的孤儿 provider（best-effort）。
          if (provider) await providerService.deleteProvider(provider.id).catch(() => {})
          throw error
        }
      }
      setDialog(null)
    } catch (err) {
      // 失败不关对话框（用户修正后可直接重试）。
      setError(t('workers.saveFailed', { error: err instanceof Error ? err.message : String(err) }))
    } finally {
      setBusy(false)
    }
  }

  const runVerification = async (impl: CLIWorkerImplId) => {
    if (!config) return
    setBusy(true)
    setError(null)
    try {
      const result = await workerManagementService.startVerify(impl, config.revision)
      if (result.passed) setNotice(t('workers.verifyPassed'))
      else setError(t('workers.verifyFailed', { error: result.detail ?? t('workers.noReason') }))
      await refresh()
    } catch (err) {
      setError(t('workers.verifyFailed', { error: err instanceof Error ? err.message : String(err) }))
    } finally {
      setBusy(false)
    }
  }

  const runInstallation = async (impl: CLIWorkerImplId, profile: WorkerInstallProfile) => {
    if (!config) return
    setBusy(true)
    setError(null)
    try {
      const result = await workerManagementService.startInstall(impl, config.revision, profile)
      if (result.state === 'completed') setNotice(t('workers.installCompleted', { label: implLabel(impl), versionSuffix: result.version ? ` · ${result.version}` : '' }))
      else setError(t('workers.installIncomplete', { error: result.detail ?? t('workers.noReason') }))
      await refresh()
    } catch (err) {
      setError(t('workers.installFailed', { error: err instanceof Error ? err.message : String(err) }))
    } finally {
      setBusy(false)
      setInstallRequest(null)
    }
  }

  const savePreference = async (impl: CLIWorkerImplId, policy: WorkerImplementationPolicy) => {
    const value = preferenceDrafts[impl].trim()
    if (value === (policy.preference ?? '')) {
      setPreferenceDrafts((drafts) => ({ ...drafts, [impl]: value }))
      return
    }
    const nextPolicy = { ...policy }
    if (value) nextPolicy.preference = value
    else delete nextPolicy.preference
    await applyConfig(impl, nextPolicy)
  }

  if (loading) return <MainLayout><Loading /></MainLayout>

  const renderCard = (impl: ImplId) => {
    const status = statusOf(impl)
    const policy = config?.implementations[impl]
    const isBuiltin = impl === 'builtin'
    const installable = !isBuiltin && agentStatus === 'available' && !!status
    const restriction = restrictionOf(impl)
    const readiness = readinessView(policy, status, agentStatus, restriction)
    const verification = verificationLabel(status)
    return (
      <article
        key={impl}
        className={`worker-implementation${config?.default_impl === impl ? ' is-default' : ''}`}
      >
        <div className="worker-implementation__identity">
          <h2>{implLabel(impl)}</h2>
          <span className={`worker-state worker-state--${readiness.tone}`} title={readiness.detail}>{readiness.label}</span>
        </div>
        <dl className="worker-implementation__facts">
          <div>
            <dt>{t('workers.columns.install')}</dt>
            <dd>{installationLabel(impl, status, restriction)}</dd>
          </div>
          <div>
            <dt>{t('workers.columns.connection')}</dt>
            <dd>{connectionLabel(impl, policy, status)}</dd>
          </div>
          <div>
            <dt>{t('workers.columns.verify')}</dt>
            <dd title={verification.title}>{verification.label}</dd>
          </div>
        </dl>
        {config && policy && !restriction && (
          <div className="worker-implementation__actions">
            <label className="worker-choice">
              <input
                type="radio"
                name="worker-default"
                checked={config.default_impl === impl}
                disabled={busy || !policy.enabled}
                onChange={() => void applyConfig(impl, { ...policy, enabled: true }, impl)}
              />
              <span>{t('workers.actions.defaultDispatch')}</span>
            </label>
            {!isBuiltin && (
              <>
                <label className="worker-choice">
                  <input
                    type="checkbox"
                    checked={policy.enabled}
                    disabled={busy}
                    onChange={() => void applyConfig(impl, { ...policy, enabled: !policy.enabled })}
                  />
                  <span>{t('workers.actions.enable')}</span>
                </label>
                <Button size="sm" variant="secondary" disabled={busy} onClick={() => setDialog({
                  impl: impl as CLIWorkerImplId, method: 'existing_host', token: '', endpoint: '', apiKey: '',
                  modelId: impl === 'claude-code' ? 'claude-sonnet-4-6' : '',
                })}>
                  {t('workers.actions.configureConnection')}
                </Button>
                {installable && (
                  status.installed ? (
                    <>
                      <Button size="sm" disabled={busy} onClick={() => setInstallRequest({ impl: impl as CLIWorkerImplId, profile: 'latest' })}>
                        {busy && installRequest?.impl === impl ? t('workers.actions.installing') : t('workers.actions.reinstallLatest')}
                      </Button>
                      <Button size="sm" variant="secondary" disabled={busy} onClick={() => setInstallRequest({ impl: impl as CLIWorkerImplId, profile: 'fallback' })}>
                        {busy && installRequest?.impl === impl ? t('workers.actions.installing') : t('workers.actions.switchFallback')}
                      </Button>
                    </>
                  ) : (
                    <Button size="sm" disabled={busy} onClick={() => setInstallRequest({ impl: impl as CLIWorkerImplId, profile: 'latest' })}>
                      {busy && installRequest?.impl === impl ? t('workers.actions.installing') : t('workers.actions.installLatest')}
                    </Button>
                  )
                )}
                {policy.enabled && (
                  <Button size="sm" disabled={busy} onClick={() => setVerifyImpl(impl as CLIWorkerImplId)}>{t('workers.actions.verify')}</Button>
                )}
              </>
            )}
          </div>
        )}
        {(readiness.detail ?? status?.detail) && (
          <p className={`worker-implementation__notice${readiness.tone === 'blocked' ? ' is-danger' : ''}`}>
            {readiness.detail ?? status?.detail}
          </p>
        )}
        {!isBuiltin && config && policy && !restriction && (
          <div className="worker-implementation__preference">
            <div className="worker-implementation__preference-field">
              <Input
                label={t('workers.preference.label')}
                value={preferenceDrafts[impl]}
                placeholder={t('workers.preference.placeholder')}
                disabled={busy}
                onChange={(e) => setPreferenceDrafts((drafts) => ({ ...drafts, [impl]: e.target.value }))}
              />
              <Button
                size="sm"
                disabled={busy || preferenceDrafts[impl] === (policy.preference ?? '')}
                onClick={() => void savePreference(impl, policy).catch(() => {})}
              >{t('workers.preference.save')}</Button>
            </div>
          </div>
        )}
      </article>
    )
  }

  const readyTypeCount = config && agentStatus === 'available'
    ? IMPLEMENTATIONS.filter(impl => readinessView(config.implementations[impl], statusOf(impl), agentStatus, restrictionOf(impl)).tone === 'ready').length
    : null

  return (
    <MainLayout>
      <div className="worker-config">
        <header className="worker-config__heading">
          <h1>{t('workers.title')}</h1>
          {config && (
            <dl className="worker-config__summary" aria-label={t('workers.summaryAria')}>
              <div>
                <dt>{t('workers.readyTypeCountLabel')}</dt>
                <dd>{readyTypeCount === null ? t('workers.pendingVerify') : t('workers.readyTypeCountValue', { count: readyTypeCount })}</dd>
              </div>
              <div><dt>{t('workers.defaultDispatchLabel')}</dt><dd>{implLabel(config.default_impl)}{restrictionOf(config.default_impl) ? t('workers.defaultSavedUnavailable') : ''}</dd></div>
            </dl>
          )}
        </header>
        {error && <div className="worker-config__message is-error" role="alert">{error}</div>}
        {notice && <div className="worker-config__message is-success" role="status">{notice}</div>}
        <section className="worker-config__list" aria-label={t('workers.listAria')}>
          <div className="worker-config__columns" aria-hidden="true">
            <span>{t('workers.columns.impl')}</span>
            <span>{t('workers.columns.install')}</span>
            <span>{t('workers.columns.connection')}</span>
            <span>{t('workers.columns.verify')}</span>
            <span>{t('workers.columns.actions')}</span>
          </div>
          {IMPLEMENTATIONS.map(renderCard)}
        </section>

        <Modal
          open={!systemMode && installRequest !== null}
          onClose={() => { if (!busy) setInstallRequest(null) }}
          title={installRequest
            ? (installRequest.profile === 'latest'
              ? t('workers.installModal.titleLatest', { label: implLabel(installRequest.impl) })
              : t('workers.installModal.titleFallback', { label: implLabel(installRequest.impl) }))
            : ''}
          footer={(
            <>
              <Button variant="secondary" disabled={busy} onClick={() => setInstallRequest(null)}>{t('workers.actions.cancel')}</Button>
              <Button
                disabled={busy || installRequest === null}
                onClick={() => { if (installRequest) void runInstallation(installRequest.impl, installRequest.profile) }}
              >{busy ? t('workers.actions.installing') : t('workers.actions.startInstall')}</Button>
            </>
          )}
        >
          <p>{installRequest?.profile === 'fallback'
            ? t('workers.installModal.bodyFallback', { label: installRequest ? implLabel(installRequest.impl) : 'CLI' })
            : t('workers.installModal.bodyLatest', { label: installRequest ? implLabel(installRequest.impl) : 'CLI' })}
          </p>
        </Modal>
        <Modal
          open={!systemMode && dialog !== null}
          onClose={() => setDialog(null)}
          title={dialog ? t('workers.connectionModal.title', { label: implLabel(dialog.impl) }) : ''}
          footer={(
            <>
              <Button variant="secondary" onClick={() => setDialog(null)}>{t('workers.actions.cancel')}</Button>
              <Button
                disabled={busy || (dialog !== null && (
                  (dialog.method === 'setup_token' && (!dialog.token.trim() || !dialog.modelId.trim())) ||
                  (dialog.method === 'custom' && (!dialog.endpoint.trim() || !dialog.apiKey.trim() || !dialog.modelId.trim()))
                ))}
                onClick={() => void saveConnection()}
              >{t('workers.actions.save')}</Button>
            </>
          )}
        >
          {dialog && (
            <div className="worker-config__dialog-fields">
              <Select
                label={t('workers.connectionModal.methodLabel')}
                value={dialog.method}
                onChange={(e) => setDialog({
                  ...dialog,
                  method: e.target.value as DialogState['method'],
                  ...(e.target.value === 'setup_token' && !dialog.modelId ? { modelId: 'claude-sonnet-4-6' } : {}),
                })}
                options={[
                  { value: 'existing_host', label: t('workers.connectionModal.methodExistingHost') },
                  ...(dialog.impl === 'claude-code' ? [{ value: 'setup_token', label: t('workers.connectionModal.methodSetupToken') }] : []),
                  { value: 'custom', label: t('workers.connectionModal.methodCustom') },
                ]}
              />
              {dialog.method === 'setup_token' && (
                <>
                  <Input
                    label={t('workers.connectionModal.setupTokenLabel')}
                    type="password"
                    value={dialog.token}
                    onChange={(e) => setDialog({ ...dialog, token: e.target.value })}
                    placeholder={t('workers.connectionModal.setupTokenPlaceholder')}
                  />
                  <Input
                    label={t('workers.connectionModal.modelIdLabel')}
                    value={dialog.modelId}
                    onChange={(e) => setDialog({ ...dialog, modelId: e.target.value })}
                  />
                </>
              )}
              {dialog.method === 'custom' && (
                <>
                  <Input
                    label={t('workers.connectionModal.endpointLabel')}
                    value={dialog.endpoint}
                    onChange={(e) => setDialog({ ...dialog, endpoint: e.target.value })}
                    placeholder={dialog.impl === 'codex' ? 'https://your-mirror.example' : t('workers.connectionModal.endpointPlaceholderAnthropic')}
                  />
                  <Input
                    label={t('workers.connectionModal.apiKeyLabel')}
                    type="password"
                    value={dialog.apiKey}
                    onChange={(e) => setDialog({ ...dialog, apiKey: e.target.value })}
                  />
                  <Input
                    label={t('workers.connectionModal.modelIdLabel')}
                    value={dialog.modelId}
                    onChange={(e) => setDialog({ ...dialog, modelId: e.target.value })}
                    placeholder={dialog.impl === 'codex' ? 'gpt-5.6' : 'claude-sonnet-4-6'}
                  />
                </>
              )}
              {dialog.method === 'existing_host' && (
                <p className="worker-config__host-note">{t('workers.connectionModal.existingHostNote')}</p>
              )}
            </div>
          )}
        </Modal>
        <Modal
          open={!systemMode && verifyImpl !== null}
          onClose={() => setVerifyImpl(null)}
          title={verifyImpl ? t('workers.verifyModal.title', { label: implLabel(verifyImpl) }) : ''}
          footer={(
            <>
              <Button variant="secondary" disabled={busy} onClick={() => setVerifyImpl(null)}>{t('workers.actions.cancel')}</Button>
              <Button
                disabled={busy || verifyImpl === null}
                onClick={() => {
                  if (!verifyImpl) return
                  const impl = verifyImpl
                  setVerifyImpl(null)
                  void runVerification(impl)
                }}
              >{t('workers.actions.startVerify')}</Button>
            </>
          )}
        >
          <p className="worker-config__verify-note">
            {t('workers.verifyModal.body')}
          </p>
        </Modal>
      </div>
    </MainLayout>
  )
}

export default WorkersPage
