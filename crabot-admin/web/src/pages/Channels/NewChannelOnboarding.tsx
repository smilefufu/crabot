/**
 * 通用 Channel onboarding 页：URL = /channels/new/:implId/:methodId
 *
 * 流程：
 *   1. 等用户填实例名 + 按 method.params_schema 声明的任意启动参数
 *   2. POST /channels/onboard/begin → 获得 ui_mode + verification_uri
 *   3. 按 ui_mode 渲（qrcode → SVG QR / redirect → 打开链接 / pending → 状态文本）
 *   4. 同时建 SSE poll → success → POST /channels/onboard/finish 拿到 instance → 跳转
 */

import React, { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useNavigate, useParams } from 'react-router-dom'
import i18n from '../../i18n'
import QRCode from 'qrcode'
import { MainLayout } from '../../components/Layout/MainLayout'
import { Button } from '../../components/Common/Button'
import { Loading } from '../../components/Common/Loading'
import { channelService } from '../../services/channel'
import { useToast } from '../../contexts/ToastContext'
import type {
  ChannelImplementation,
  ChannelOnboardingMethod,
  JsonSchema,
  JsonSchemaProperty,
  OnboardBeginResult,
  OnboardPollEvent,
} from '../../types'
import { SlackLocalOnboarding } from './SlackLocalOnboarding'
import { EventSubscriptionCard } from './EventSubscriptionCard'

type Step = 'idle' | 'starting' | 'pending' | 'authorized' | 'creating' | 'claim_master_name' | 'done' | 'error' | 'expired'

interface Status {
  step: Step
  message?: string
  begin?: OnboardBeginResult
  qrSvg?: string
  scopeGrantUrl?: string
  eventSubscription?: {
    url: string
    events: ReadonlyArray<{ name: string; identifier: string }>
    extra_instructions?: ReadonlyArray<string>
  }
  pushSent?: boolean
  pendingInstanceId?: string
  pendingInstanceName?: string
  masterFriendId?: string
  /** master 当前 display_name（pre-fill 输入框）。已有 master 时跨渠道复用；新建 master 时为空 */
  masterDisplayName?: string
}

// 与 crabot-shared/src/instance-id.ts 的 INSTANCE_ID_REGEX 保持一致（web 不依赖该包，字面量复制，改动需双向同步）
const NAME_PATTERN = /^[\p{Script=Han}A-Za-z0-9-]{2,50}$/u

function initOnboardingParamValues(schema?: JsonSchema): Record<string, string> {
  const initial: Record<string, string> = {}
  const properties = schema?.properties
  if (!properties) return initial
  for (const [key, prop] of Object.entries(properties)) {
    if (prop.type === 'boolean') {
      initial[key] = prop.default === true ? 'true' : 'false'
    } else if (prop.default !== undefined && prop.default !== null) {
      initial[key] = String(prop.default)
    } else {
      initial[key] = ''
    }
  }
  return initial
}

function buildOnboardingParamsPayload(
  schema: JsonSchema | undefined,
  paramValues: Record<string, string>,
): { ok: true; params: Record<string, unknown> } | { ok: false; error: string } {
  if (!schema) return { ok: true, params: {} }
  const properties = schema.properties ?? {}
  const requiredSet = new Set(schema.required ?? [])
  const params: Record<string, unknown> = {}

  for (const reqKey of requiredSet) {
    if (!Object.prototype.hasOwnProperty.call(properties, reqKey)) {
      const raw = (paramValues[reqKey] ?? '').trim()
      if (!raw) return { ok: false, error: i18n.t('channels:onboarding.params.required', { label: reqKey }) }
      params[reqKey] = paramValues[reqKey]
    }
  }

  for (const [key, prop] of Object.entries(properties)) {
    const label = prop.title?.trim() || key
    const isRequired = requiredSet.has(key)
    const raw = paramValues[key] ?? ''

    if (prop.type === 'boolean') {
      params[key] = raw === 'true'
      continue
    }

    if (raw.trim() === '') {
      if (isRequired) return { ok: false, error: i18n.t('channels:onboarding.params.required', { label }) }
      continue
    }

    if (prop.type === 'number' || prop.type === 'integer') {
      const num = Number(raw.trim())
      if (!Number.isFinite(num)) return { ok: false, error: i18n.t('channels:onboarding.params.mustBeNumber', { label }) }
      if (prop.type === 'integer' && !Number.isInteger(num)) return { ok: false, error: i18n.t('channels:onboarding.params.mustBeInteger', { label }) }
      if (Array.isArray(prop.enum) && !prop.enum.includes(num)) return { ok: false, error: i18n.t('channels:onboarding.params.enumInvalid', { label }) }
      params[key] = num
      continue
    }

    if (Array.isArray(prop.enum) && !prop.enum.includes(raw)) {
      return { ok: false, error: i18n.t('channels:onboarding.params.enumInvalid', { label }) }
    }
    params[key] = raw
  }

  return { ok: true, params }
}

const OnboardingParamField: React.FC<{
  propKey: string
  prop: JsonSchemaProperty
  value: string
  required: boolean
  onChange: (key: string, value: string) => void
}> = ({ propKey, prop, value, required, onChange }) => {
  const { t } = useTranslation('channels')
  const inputId = `onboard-param-${propKey}`
  const label = prop.title?.trim() || propKey
  const isReadOnly = prop.readOnly === true
  const isBoolean = prop.type === 'boolean'
  const inputType = prop.format === 'password'
    ? 'password'
    : prop.format === 'uri'
      ? 'url'
      : prop.format === 'email'
        ? 'email'
        : prop.type === 'number' || prop.type === 'integer'
          ? 'number'
          : 'text'

  return (
    <div className="form-group" style={{ marginBottom: '1rem' }}>
      <label className="form-label schema-field__label" htmlFor={inputId}>
        {label}
        {required && <span className="schema-field__required">*</span>}
        {isReadOnly && <span className="schema-field__readonly">{t('onboarding.params.readOnly')}</span>}
      </label>
      {prop.description && <p className="schema-field__desc">{prop.description}</p>}
      {isBoolean ? (
        <div className="schema-field__bool">
          <label className="toggle-switch">
            <input
              id={inputId}
              type="checkbox"
              aria-label={label}
              checked={value === 'true'}
              onChange={(e) => onChange(propKey, String(e.target.checked))}
              disabled={isReadOnly}
            />
            <span className="toggle-track" />
          </label>
          <span className={`schema-field__bool-label${value === 'true' ? ' schema-field__bool-label--on' : ''}`}>
            {value === 'true' ? t('onboarding.params.enabled') : t('onboarding.params.disabled')}
          </span>
        </div>
      ) : Array.isArray(prop.enum) ? (
        <select
          id={inputId}
          className="select"
          value={value}
          onChange={(e) => onChange(propKey, e.target.value)}
          disabled={isReadOnly}
          style={{ width: '100%' }}
        >
          {prop.default === undefined && (
            <option value="" disabled={required}>{required ? t('onboarding.params.selectPlaceholder') : t('onboarding.params.unset')}</option>
          )}
          {prop.enum.map((opt, idx) => (
            <option key={String(opt)} value={String(opt)}>
              {prop.enum_titles?.[idx] ?? String(opt)}
            </option>
          ))}
        </select>
      ) : (
        <input
          id={inputId}
          className="input"
          type={inputType}
          step={prop.type === 'integer' ? 1 : prop.type === 'number' ? 'any' : undefined}
          value={value}
          onChange={(e) => onChange(propKey, e.target.value)}
          placeholder={prop.default !== undefined && prop.default !== null ? String(prop.default) : ''}
          disabled={isReadOnly}
          style={{ width: '100%' }}
        />
      )}
    </div>
  )
}

export const NewChannelOnboarding: React.FC = () => {
  const { implId, methodId } = useParams()
  return implId === 'channel-slack' && methodId === 'local-cli' ? <SlackLocalOnboarding /> : <StandardChannelOnboarding />
}

const StandardChannelOnboarding: React.FC = () => {
  const { t } = useTranslation('channels')
  const navigate = useNavigate()
  const toast = useToast()
  const { implId = '', methodId = '' } = useParams()

  const [impl, setImpl] = useState<ChannelImplementation | null>(null)
  const [method, setMethod] = useState<ChannelOnboardingMethod | null>(null)
  const [implLoading, setImplLoading] = useState(true)
  const [implError, setImplError] = useState('')

  const [name, setName] = useState('')
  const [paramValues, setParamValues] = useState<Record<string, string>>({})
  const [status, setStatus] = useState<Status>({ step: 'idle' })
  const [now, setNow] = useState(Date.now())
  const sseRef = useRef<{ close: () => void } | null>(null)
  const sessionIdRef = useRef<string | null>(null)
  // handlePollEvent 是 useCallback([])，闭包里的 name 永远是初始 ''
  // 用 ref 把当前 name 暴露给 finishOnboarding
  const nameRef = useRef('')
  nameRef.current = name

  useEffect(() => {
    setImplLoading(true)
    setImplError('')
    setImpl(null)
    setMethod(null)
    setParamValues({})
    channelService.getImplementation(implId)
      .then((r) => {
        setImpl(r.implementation)
        const m = r.implementation.onboarding_methods?.find((x) => x.id === methodId) ?? null
        setMethod(m)
        if (!m) {
          setImplError(i18n.t('channels:onboarding.missingMethod', { implId, methodId }))
        } else {
          setParamValues(initOnboardingParamValues(m.params_schema))
        }
      })
      .catch((e) => setImplError(e instanceof Error ? e.message : i18n.t('channels:onboarding.loadImplFailed')))
      .finally(() => setImplLoading(false))
  }, [implId, methodId])

  // 倒计时显示需要 1Hz 刷新；只在有 expires_at 时跑
  const expiresAt = status.begin?.expires_at
  useEffect(() => {
    if (!expiresAt) return
    const t = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(t)
  }, [expiresAt])

  // unmount 时取消正在进行的 session
  useEffect(() => {
    return () => {
      sseRef.current?.close()
      const sessionId = sessionIdRef.current
      if (sessionId) channelService.onboardCancel(implId, methodId, sessionId).catch(() => {})
    }
  }, [implId, methodId])

  const remainingSec = expiresAt ? Math.max(0, Math.floor((expiresAt - now) / 1000)) : 0

  useEffect(() => {
    if (!expiresAt || remainingSec > 0) return
    if (status.step === 'expired' || status.step === 'done' || status.step === 'error' || status.step === 'creating') return
    sseRef.current?.close()
    setStatus((s) => ({ ...s, step: 'expired', message: i18n.t('channels:onboarding.sessionExpired') }))
  }, [expiresAt, remainingSec, status.step])

  const handleStart = useCallback(async () => {
    // 先 NFC 归一化再校验并提交，与后端 validateInstanceId 一致：
    // 否则 NFD 输入（如 macOS 组合字符）会被前端拒绝、后端却接受。
    const normalizedName = name.normalize('NFC')
    if (!NAME_PATTERN.test(normalizedName)) {
      toast.error(t('onboarding.instanceNameInvalid'))
      return
    }
    if (normalizedName !== name) {
      setName(normalizedName)
      nameRef.current = normalizedName
    }
    const built = buildOnboardingParamsPayload(method?.params_schema, paramValues)
    if (!built.ok) {
      toast.error(built.error)
      return
    }
    setStatus({ step: 'starting', message: t('onboarding.initializing') })
    try {
      const r = await channelService.onboardBegin(implId, methodId, built.params)
      let qrSvg: string | undefined
      if (r.ui_mode === 'qrcode' && r.verification_uri) {
        qrSvg = await QRCode.toString(r.verification_uri, { type: 'svg', margin: 1, width: 240 })
      }
      sessionIdRef.current = r.session_id
      setStatus({ step: 'pending', begin: r, qrSvg, message: r.display?.description })
      const conn = channelService.onboardPoll(implId, methodId, r.session_id, (ev) => handlePollEvent(r.session_id, ev))
      sseRef.current = conn
      if (r.ui_mode === 'redirect' && r.verification_uri) {
        window.open(r.verification_uri, '_blank', 'noopener,noreferrer')
      }
    } catch (err) {
      setStatus({ step: 'error', message: err instanceof Error ? err.message : t('onboarding.startFailed') })
    }
  }, [implId, method, methodId, name, paramValues, t, toast])

  const handlePollEvent = useCallback((sessionId: string, ev: OnboardPollEvent) => {
    if (ev.type === 'pending') {
      setStatus((s) => ({ ...s, step: 'pending', message: i18n.t('channels:onboarding.waitingAuth') }))
    } else if (ev.type === 'slow_down') {
      setStatus((s) => ({ ...s, step: 'pending', message: i18n.t('channels:onboarding.slowDown') }))
    } else if (ev.type === 'success') {
      setStatus((s) => ({ ...s, step: 'authorized', message: i18n.t('channels:onboarding.authorizedCreating') }))
      sseRef.current?.close()
      sseRef.current = null
      finishOnboarding(sessionId).catch(() => {})
    } else if (ev.type === 'error') {
      const codeMap: Record<string, string> = {
        access_denied: i18n.t('channels:onboarding.errorAccessDenied'),
        expired_token: i18n.t('channels:onboarding.sessionExpired'),
        session_not_found: i18n.t('channels:onboarding.errorSessionNotFound'),
        unknown: ev.message ?? i18n.t('channels:onboarding.errorUnknown'),
      }
      setStatus((s) => ({ ...s, step: 'error', message: codeMap[ev.code] ?? ev.message ?? ev.code }))
      sseRef.current?.close()
      sseRef.current = null
    }
  }, [])

  const finishOnboarding = async (sessionId: string) => {
    const instanceName = nameRef.current
    setStatus((s) => ({ ...s, step: 'creating', message: i18n.t('channels:onboarding.creating') }))
    try {
      const r = await channelService.onboardFinish(implId, methodId, sessionId, instanceName)
      sessionIdRef.current = null
      const instanceId = r.instance?.id
      toast.success(i18n.t('channels:onboarding.createdToast', { name: instanceName }))
      // 统一收口：onboarding 完成后弹"确认主人昵称"卡片。同时承载 push_sent /
      // scope_grant_url 的状态展示 + 完成按钮的 navigate。
      // master_friend_id 缺失（未提供核验身份或冲突未自动认主）就直接 navigate。
      if (!r.master_friend_id) {
        const target = instanceId ? `/channels/config?selected=${encodeURIComponent(instanceId)}` : '/channels/config'
        setStatus({ step: 'done', message: i18n.t('channels:onboarding.createdStatus') })
        navigate(target)
        return
      }
      setStatus({
        step: 'claim_master_name',
        masterFriendId: r.master_friend_id,
        masterDisplayName: r.master_display_name ?? '',
        ...(r.scope_grant_url ? { scopeGrantUrl: r.scope_grant_url } : {}),
        ...(r.event_subscription ? { eventSubscription: r.event_subscription } : {}),
        pushSent: !!r.push_sent,
        pendingInstanceId: instanceId,
        pendingInstanceName: instanceName,
      })
    } catch (err) {
      setStatus({ step: 'error', message: err instanceof Error ? err.message : i18n.t('channels:onboarding.createFailed') })
    }
  }

  const navigateAfterClaim = () => {
    const id = status.pendingInstanceId
    navigate(id ? `/channels/config?selected=${encodeURIComponent(id)}` : '/channels/config')
  }

  const handleClaimMasterName = async (displayName: string) => {
    const friendId = status.masterFriendId
    if (!friendId) {
      navigateAfterClaim()
      return
    }
    const trimmed = displayName.trim()
    if (!trimmed) {
      // 跳过：留空，去 navigate
      navigateAfterClaim()
      return
    }
    try {
      await channelService.updateMasterDisplayName(friendId, trimmed)
      toast.success(t('onboarding.masterNameSaved', { name: trimmed }))
      navigateAfterClaim()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t('onboarding.masterNameSaveFailed'))
    }
  }

  const handleRestart = () => {
    sseRef.current?.close()
    sseRef.current = null
    const sessionId = sessionIdRef.current
    if (sessionId) channelService.onboardCancel(implId, methodId, sessionId).catch(() => {})
    sessionIdRef.current = null
    setStatus({ step: 'idle' })
  }

  if (implLoading) return <MainLayout><Loading /></MainLayout>

  if (implError || !impl || !method) {
    return (
      <MainLayout>
        <div style={{ padding: '1.5rem 2rem', maxWidth: 720, margin: '0 auto' }}>
          <div className="error-message">{implError || t('onboarding.implNotFound')}</div>
          <Button variant="secondary" onClick={() => navigate('/channels/new')}>{t('onboarding.backToSelect')}</Button>
        </div>
      </MainLayout>
    )
  }

  const inProgress = status.step === 'starting' || status.step === 'pending' || status.step === 'authorized' || status.step === 'creating'

  return (
    <MainLayout>
      <div style={{ padding: '1.5rem 2rem', maxWidth: 720, margin: '0 auto' }}>
        <div style={{ marginBottom: '1.5rem' }}>
          <h1 style={{ fontFamily: 'var(--font-display)', fontSize: '1.375rem', fontWeight: 700, color: 'var(--text-primary)' }}>
            {impl.name} · {method.name}
          </h1>
          <p style={{ fontSize: '0.8125rem', color: 'var(--text-muted)', marginTop: '0.25rem' }}>
            {method.description}
          </p>
        </div>

        {/* idle: 表单 */}
        {status.step === 'idle' && (
          <div style={{ background: 'var(--surface)', border: '1px solid var(--border)', borderRadius: 8, padding: '1.25rem' }}>
            <div className="form-group" style={{ marginBottom: '1rem' }}>
              <label className="form-label" htmlFor="onboard-instance-name">{t('onboarding.instanceNameLabel')}</label>
              <input
                id="onboard-instance-name"
                className="input"
                type="text"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder={t('onboarding.instanceNamePlaceholder', { platform: impl.platform })}
                style={{ width: '100%' }}
              />
              <p style={{ fontSize: '0.7rem', color: 'var(--text-muted)', marginTop: '0.375rem' }}>
                {t('onboarding.instanceNameHint')}
              </p>
            </div>

            {/* 协议通用参数表单：由 method.params_schema 动态驱动 */}
            {Object.entries(method.params_schema?.properties ?? {})
              .filter(([, prop]) => prop['x-ui-hidden'] !== true)
              .map(([key, prop]) => (
                <OnboardingParamField
                  key={key}
                  propKey={key}
                  prop={prop}
                  value={paramValues[key] ?? ''}
                  required={(method.params_schema?.required ?? []).includes(key)}
                  onChange={(k, v) => setParamValues((prev) => ({ ...prev, [k]: v }))}
                />
              ))}

            <div style={{ display: 'flex', gap: '0.625rem' }}>
              <Button variant="primary" onClick={handleStart}>{method.type === 'device_code' ? t('onboarding.startScan') : t('onboarding.startAuth')}</Button>
              <Button variant="secondary" onClick={() => navigate('/channels/new')}>{t('onboarding.back')}</Button>
            </div>
          </div>
        )}

        {/* in-progress / expired */}
        {(status.step === 'starting' || status.step === 'pending' || status.step === 'authorized' || status.step === 'creating' || status.step === 'expired') && (
          <div style={{ background: 'var(--surface)', border: '1px solid var(--border)', borderRadius: 8, padding: '1.25rem' }}>
            {/* qrcode mode */}
            {status.begin?.ui_mode === 'qrcode' && (
              <div className="onboarding-qr-layout">
                <div className="onboarding-qr-card">
                  <div className="onboarding-qr-frame">
                    {status.qrSvg ? (
                      <div
                        className="onboarding-qr-svg"
                        dangerouslySetInnerHTML={{ __html: status.qrSvg }}
                      />
                    ) : (
                      <Loading />
                    )}
                  </div>
                </div>
                <OnboardingStatusPanel
                  display={status.begin?.display}
                  message={status.message}
                  step={status.step}
                  remainingSec={remainingSec}
                  expiresAt={status.begin?.expires_at}
                  onRestart={handleRestart}
                  inProgress={inProgress}
                />
              </div>
            )}

            {/* redirect mode */}
            {status.begin?.ui_mode === 'redirect' && (
              <div>
                <p style={{ fontSize: '0.8125rem', color: 'var(--text-secondary)', marginBottom: '0.75rem' }}>
                  {t('onboarding.redirectOpened')}
                </p>
                {status.begin.verification_uri && (
                  <a href={status.begin.verification_uri} target="_blank" rel="noopener noreferrer" style={{ fontSize: '0.8125rem' }}>
                    {t('onboarding.redirectManualLink')}
                  </a>
                )}
                <OnboardingStatusPanel
                  display={status.begin?.display}
                  message={status.message}
                  step={status.step}
                  remainingSec={remainingSec}
                  expiresAt={status.begin?.expires_at}
                  onRestart={handleRestart}
                  inProgress={inProgress}
                />
              </div>
            )}

            {/* pending mode */}
            {(!status.begin?.ui_mode || status.begin?.ui_mode === 'pending') && (
              <OnboardingStatusPanel
                display={status.begin?.display}
                message={status.message ?? t('onboarding.processing')}
                step={status.step}
                remainingSec={remainingSec}
                expiresAt={status.begin?.expires_at}
                onRestart={handleRestart}
                inProgress={inProgress}
              />
            )}
          </div>
        )}

        {/* claim_master_name：onboarding 完成，确认主人昵称 + 状态展示 + 收尾入口 */}
        {status.step === 'claim_master_name' && (
          <ClaimMasterNameCard
            initialDisplayName={status.masterDisplayName ?? ''}
            instanceName={status.pendingInstanceName ?? ''}
            platformName={impl.name}
            scopeGrantUrl={status.scopeGrantUrl}
            eventSubscription={status.eventSubscription}
            pushSent={!!status.pushSent}
            onConfirm={handleClaimMasterName}
            onSkip={navigateAfterClaim}
          />
        )}

        {/* error */}
        {status.step === 'error' && (
          <div style={{ background: 'rgba(239, 68, 68, 0.08)', border: '1px solid rgba(239, 68, 68, 0.4)', borderRadius: 8, padding: '1.25rem' }}>
            <h3 style={{ fontSize: '0.95rem', fontWeight: 700, color: 'var(--error, #ef4444)' }}>{t('onboarding.errorTitle')}</h3>
            <p style={{ fontSize: '0.8125rem', color: 'var(--text-primary)', marginTop: '0.5rem' }}>
              {status.message}
            </p>
            <div style={{ marginTop: '1rem', display: 'flex', gap: '0.5rem' }}>
              <Button variant="primary" onClick={handleRestart}>{t('onboarding.retry')}</Button>
              <Button variant="secondary" onClick={() => navigate('/channels/new')}>{t('onboarding.backToSelectPlain')}</Button>
            </div>
          </div>
        )}
      </div>
    </MainLayout>
  )
}

interface StatusPanelProps {
  display?: { title?: string; description?: string }
  message?: string
  step: Step
  remainingSec: number
  expiresAt?: number
  onRestart: () => void
  inProgress: boolean
}

const OnboardingStatusPanel: React.FC<StatusPanelProps> = ({ display, message, step, remainingSec, expiresAt, onRestart, inProgress }) => {
  const { t } = useTranslation('channels')
  return (
  <div>
    {display?.title && (
      <h3 style={{ fontSize: '0.95rem', fontWeight: 700, color: 'var(--text-primary)', marginBottom: '0.5rem' }}>
        {display.title}
      </h3>
    )}
    {display?.description && (
      <p style={{ fontSize: '0.8125rem', color: 'var(--text-secondary)', marginBottom: '0.75rem' }}>
        {display.description}
      </p>
    )}
    <div style={{ marginTop: '0.5rem', padding: '0.625rem 0.875rem', background: 'var(--surface-subtle, rgba(0,0,0,0.03))', borderRadius: 4 }}>
      <div style={{ fontSize: '0.75rem', color: 'var(--text-muted)' }}>{t('onboarding.statusPanel.label')}</div>
      <div style={{ fontSize: '0.875rem', color: 'var(--text-primary)', marginTop: 4 }}>{message ?? t('onboarding.statusPanel.waiting')}</div>
      {expiresAt && step !== 'expired' && step !== 'creating' && (
        <div style={{ fontSize: '0.75rem', color: 'var(--text-muted)', marginTop: 4 }}>
          {t('onboarding.statusPanel.remaining', { seconds: remainingSec })}
        </div>
      )}
    </div>
    <div style={{ marginTop: '1rem', display: 'flex', gap: '0.5rem' }}>
      {step === 'expired' && <Button variant="primary" onClick={onRestart}>{t('onboarding.statusPanel.restart')}</Button>}
      {inProgress && step !== 'creating' && <Button variant="secondary" onClick={onRestart}>{t('onboarding.statusPanel.cancel')}</Button>}
    </div>
  </div>
  )
}

// ============================================================================
// ClaimMasterNameCard — onboarding 完成后的统一收尾卡片
//
// 三件事在一张卡片上呈现：
//   1. 主人昵称输入（pre-fill 来自已有 master 的 display_name，新建 master 时为空）
//   2. 权限批准状态（push_sent=true 已私聊推送 / 否则展示 scope_grant_url 引导）
//   3. 完成 / 跳过按钮 → 进入 /channels/config
// ============================================================================

interface ClaimMasterNameCardProps {
  initialDisplayName: string
  instanceName: string
  platformName?: string
  scopeGrantUrl?: string
  eventSubscription?: {
    url: string
    events: ReadonlyArray<{ name: string; identifier: string }>
    extra_instructions?: ReadonlyArray<string>
  }
  pushSent: boolean
  onConfirm: (displayName: string) => void | Promise<void>
  onSkip: () => void
}

const ClaimMasterNameCard: React.FC<ClaimMasterNameCardProps> = ({
  initialDisplayName,
  instanceName,
  platformName,
  scopeGrantUrl,
  eventSubscription,
  pushSent,
  onConfirm,
  onSkip,
}) => {
  const { t } = useTranslation('channels')
  const [name, setName] = useState(initialDisplayName)
  const [submitting, setSubmitting] = useState(false)
  const trimmedPlatform = platformName?.trim() ?? ''
  const consoleTarget = trimmedPlatform
    ? t('onboarding.claim.consoleTargetPlatform', { platform: trimmedPlatform })
    : t('onboarding.claim.consoleTargetDefault')
  const channelLabel = trimmedPlatform || t('onboarding.claim.channelLabelDefault')

  const handleConfirm = async () => {
    try {
      setSubmitting(true)
      await onConfirm(name)
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <div style={{ background: 'var(--surface)', border: '1px solid var(--border)', borderRadius: 8, padding: '1.25rem' }}>
      <h3 style={{ fontSize: '1rem', fontWeight: 700, color: 'var(--text-primary)' }}>
        {t('onboarding.claim.titlePrefix')}<strong>{instanceName}</strong>{t('onboarding.claim.titleSuffix')}
      </h3>

      <div className="form-group" style={{ marginTop: '1rem', marginBottom: 0 }}>
        <label className="form-label">{t('onboarding.claim.nicknameLabel')}</label>
        <input
          className="input"
          type="text"
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder={initialDisplayName ? initialDisplayName : t('onboarding.claim.nicknamePlaceholder')}
          style={{ width: '100%' }}
          autoFocus
        />
        <p style={{ fontSize: '0.7rem', color: 'var(--text-muted)', marginTop: '0.375rem' }}>
          {t('onboarding.claim.nicknameHintBase')}{initialDisplayName ? t('onboarding.claim.nicknameHintPrefilled') : t('onboarding.claim.nicknameHintOptional')}
        </p>
      </div>

      {/* 权限引导：scope_grant_url 存在时一并显示 */}
      {scopeGrantUrl && (
        <div style={{ marginTop: '1.25rem', padding: '0.875rem 1rem', background: 'rgba(245, 158, 11, 0.08)', border: '1px solid rgba(245, 158, 11, 0.4)', borderRadius: 6 }}>
          <p style={{ fontSize: '0.8125rem', fontWeight: 600, color: 'var(--text-primary)' }}>
            {trimmedPlatform
              ? t('onboarding.claim.scopeTitlePlatform', { platform: trimmedPlatform })
              : t('onboarding.claim.scopeTitleDefault')}
          </p>
          <p style={{ fontSize: '0.75rem', color: 'var(--text-secondary)', marginTop: '0.375rem', lineHeight: 1.55 }}>
            {pushSent
              ? t('onboarding.claim.scopeDescPushed', { channel: channelLabel })
              : t('onboarding.claim.scopeDescManual', { console: consoleTarget })}
          </p>
          <div style={{ marginTop: '0.625rem' }}>
            <Button
              variant="secondary"
              onClick={() => window.open(scopeGrantUrl, '_blank', 'noopener,noreferrer')}
            >
              {t('onboarding.claim.scopeButton', { console: consoleTarget })}
            </Button>
          </div>
          <p style={{ fontSize: '0.65rem', color: 'var(--text-muted)', marginTop: '0.5rem', wordBreak: 'break-all' }}>
            {scopeGrantUrl}
          </p>
        </div>
      )}

      {eventSubscription && (
        <EventSubscriptionCard
          title={trimmedPlatform
            ? t('onboarding.claim.eventTitlePlatform', { platform: trimmedPlatform })
            : t('onboarding.claim.eventTitleDefault')}
          description={t('onboarding.claim.eventDesc', { console: consoleTarget })}
          buttonLabel={t('onboarding.claim.eventButton')}
          url={eventSubscription.url}
          events={eventSubscription.events}
          extraInstructions={eventSubscription.extra_instructions}
        />
      )}

      <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '0.625rem', marginTop: '1.25rem' }}>
        <Button variant="secondary" onClick={onSkip} disabled={submitting}>{t('onboarding.claim.skip')}</Button>
        <Button variant="primary" onClick={handleConfirm} disabled={submitting}>
          {submitting ? t('onboarding.claim.saving') : t('onboarding.claim.done')}
        </Button>
      </div>
    </div>
  )
}
