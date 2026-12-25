import React, { useState, useEffect, useRef } from 'react'
import { Trans, useTranslation } from 'react-i18next'
import { providerService } from '../../services/provider'
import { Button } from '../../components/Common/Button'
import { Input } from '../../components/Common/Input'
import { Select } from '../../components/Common/Select'
import { useToast } from '../../contexts/ToastContext'
import type { PresetVendor, ModelInfo, ApiFormat } from '../../types'
import { isDesktop } from '../../services/desktop-host'
import { VendorLogo } from '../../components/Common/VendorLogo'
import { parseMaxConcurrencyInput } from '../../utils/provider-concurrency'

interface ProviderDrawerCreateProps {
  onCreated: (providerId: string) => void
  onCancel: () => void
}

// OpenAI OAuth 白名单只接受 http://localhost:1455 的回调，浏览器从非 loopback 地址访问 Admin 时
// 无法把 code 自动送回 callback server，必须走"用户复制 redirect URL 粘贴回来"的兜底路径。
const LOOPBACK_HOSTNAMES = ['localhost', '127.0.0.1', '::1']
const isLoopbackAccess =
  isDesktop || typeof window !== 'undefined' && LOOPBACK_HOSTNAMES.includes(window.location.hostname)

export const ProviderDrawerCreate: React.FC<ProviderDrawerCreateProps> = ({
  onCreated,
  onCancel,
}) => {
  const { t } = useTranslation('providers')
  const toast = useToast()
  const [vendors, setVendors] = useState<PresetVendor[]>([])
  const [mode, setMode] = useState<'preset' | 'manual'>('preset')
  const [saving, setSaving] = useState(false)

  // preset mode
  const [selectedVendor, setSelectedVendor] = useState('')
  const [apiKey, setApiKey] = useState('')
  const [customEndpoint, setCustomEndpoint] = useState('')
  const [presetMaxConcurrency, setPresetMaxConcurrency] = useState('')
  const [oauthStatus, setOauthStatus] = useState<'idle' | 'pending' | 'success' | 'failed'>('idle')
  const [oauthEmail, setOauthEmail] = useState('')
  const [authUrl, setAuthUrl] = useState('')
  const [manualCallback, setManualCallback] = useState('')
  const [submittingManual, setSubmittingManual] = useState(false)
  const pollRef = useRef<{ interval?: ReturnType<typeof setInterval>; timeout?: ReturnType<typeof setTimeout> }>({})
  const finalizingRef = useRef(false)
  const mounted = useRef(false)

  // auth.json 导入相关状态
  const [authJsonOpen, setAuthJsonOpen] = useState(false)
  const [authJsonText, setAuthJsonText] = useState('')
  const [authJsonFileName, setAuthJsonFileName] = useState('')
  const [authJsonImporting, setAuthJsonImporting] = useState(false)

  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      if (pollRef.current.interval) clearInterval(pollRef.current.interval)
      if (pollRef.current.timeout) clearTimeout(pollRef.current.timeout)
    }
  }, [])

  // manual mode
  const [name, setName] = useState('')
  const [format, setFormat] = useState<ApiFormat>('openai')
  const [endpoint, setEndpoint] = useState('')
  const [manualApiKey, setManualApiKey] = useState('')
  const [manualMaxConcurrency, setManualMaxConcurrency] = useState('')
  const [llmText, setLlmText] = useState('')
  /**
   * 实战验证结果。pending=正在打实战请求；error=验证失败（show 完整错误体，禁止创建）；
   * success=验证通过，可以保存。
   */
  const [validation, setValidation] = useState<
    | { status: 'idle' }
    | { status: 'pending' }
    | { status: 'error'; error: string; failedStage?: 'endpoint' | 'model'; latency_ms: number }
    | { status: 'success'; latency_ms: number }
  >({ status: 'idle' })

  // 任何配置字段变了，之前的"通过/失败"结果都过期，必须重新跑一次
  const invalidateValidation = () => {
    setValidation({ status: 'idle' })
  }

  useEffect(() => {
    providerService.listPresetVendors().then(r => setVendors(r.items.filter(v => v.id !== 'dashscope-coding'))).catch(() => {
      toast.error(t('create.loadVendorsError'))
    })
  }, [])

  const currentVendor = vendors.find(v => v.id === selectedVendor)
  const isOAuthVendor = currentVendor?.auth_type === 'oauth'

  const clearPoll = () => {
    if (pollRef.current.interval) clearInterval(pollRef.current.interval)
    if (pollRef.current.timeout) clearTimeout(pollRef.current.timeout)
    pollRef.current = {}
  }

  const finalizeOAuthSuccess = async (email: string) => {
    if (!mounted.current || finalizingRef.current) return
    finalizingRef.current = true
    setOauthStatus('success')
    setOauthEmail(email)
    setSaving(true)
    try {
      const result = await providerService.importFromVendor(selectedVendor, 'oauth-pending')
      if (!mounted.current) return
      toast.success(t('create.oauthSuccess'))
      const providerId =
        (result as { id?: string; provider?: { id: string } }).provider?.id ??
        (result as { id?: string }).id ??
        ''
      onCreated(providerId)
    } finally {
      setSaving(false)
    }
  }

  const handleOAuthLogin = async () => {
    try {
      finalizingRef.current = false
      const { auth_url } = await providerService.startOAuthLogin()
      if (!mounted.current) return
      setAuthUrl(auth_url)
      setManualCallback('')
      setOauthStatus('pending')

      if (isLoopbackAccess) {
        window.open(auth_url, '_blank', 'width=600,height=700')
        clearPoll()
        pollRef.current.interval = setInterval(async () => {
          let status: Awaited<ReturnType<typeof providerService.getOAuthStatus>>
          try {
            status = await providerService.getOAuthStatus()
          } catch {
            return
          }
          if (status.status === 'success') {
            clearPoll()
            try {
              await finalizeOAuthSuccess(status.email ?? '')
            } catch (err) {
              setOauthStatus('failed')
              toast.error(err instanceof Error ? err.message : t('create.importProviderFailed'))
            }
          } else if (status.status === 'failed') {
            clearPoll()
            setOauthStatus('failed')
            toast.error(status.error ?? t('create.oauthFailed'))
          }
        }, 2000)
        pollRef.current.timeout = setTimeout(clearPoll, 5 * 60 * 1000)
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t('create.oauthStartFailed'))
    }
  }

  const handleSubmitManualCallback = async () => {
    const value = manualCallback.trim()
    if (!value) {
      toast.error(t('create.pasteCallbackPrompt'))
      return
    }
    setSubmittingManual(true)
    try {
      const result = await providerService.submitOAuthManualCallback(value)
      await finalizeOAuthSuccess(result.email ?? '')
    } catch (err) {
      // 校验类错误（state mismatch / 没有 code）后端会保留 pending flow，UI 留在 pending 让用户改了再交。
      // token 兑换失败才会真正终结流程，此时返回 pending 视觉态依然 OK：用户点"重新登录"会走 idle 路径。
      toast.error(err instanceof Error ? err.message : t('create.callbackFailed'))
    } finally {
      setSubmittingManual(false)
    }
  }

  const copyAuthUrl = async () => {
    try {
      await navigator.clipboard.writeText(authUrl)
      toast.success(t('create.authUrlCopied'))
    } catch {
      toast.error(t('create.authUrlCopyFailed'))
    }
  }

  const handleAuthJsonFile = (file: File | null) => {
    if (!file) return
    const reader = new FileReader()
    reader.onload = () => {
      setAuthJsonText(typeof reader.result === 'string' ? reader.result : '')
      setAuthJsonFileName(file.name)
    }
    reader.onerror = () => {
      toast.error(t('create.readFileFailed'))
    }
    reader.readAsText(file)
  }

  const handleImportAuthJson = async () => {
    const text = authJsonText.trim()
    if (!text) {
      toast.error(t('create.authJsonEmpty'))
      return
    }
    setAuthJsonImporting(true)
    try {
      const result = await providerService.importChatGPTAuthJson(text)
      // 沿用扫码登录的成功路径：lastOAuthResult 已写入服务端，
      // finalizeOAuthSuccess 会调 importFromVendor 拉模型 + 创建 provider。
      await finalizeOAuthSuccess(result.email ?? '')
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t('create.authJsonImportFailed'))
    } finally {
      setAuthJsonImporting(false)
    }
  }

  const handlePresetSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!selectedVendor) return
    if (isOAuthVendor) return // OAuth 通过按钮处理

    if (!apiKey && selectedVendor !== 'ollama') return
    const parsedConcurrency = parseMaxConcurrencyInput(presetMaxConcurrency)
    if (!parsedConcurrency.valid) return

    const vendor = vendors.find(v => v.id === selectedVendor)
    const ep = vendor?.allows_custom_endpoint ? customEndpoint.trim() || undefined : undefined

    try {
      setSaving(true)
      const result = parsedConcurrency.value !== undefined
        ? await providerService.importFromVendor(selectedVendor, apiKey || 'ollama', ep, parsedConcurrency.value)
        : await providerService.importFromVendor(selectedVendor, apiKey || 'ollama', ep)
      if (!mounted.current) return
      toast.success(t('create.importSuccess'))
      const typed = result as { id?: string; provider?: { id: string } }
      onCreated(typed.provider?.id ?? typed.id ?? '')
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t('create.importFailed'))
    } finally {
      setSaving(false)
    }
  }

  const handleManualSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!name || !endpoint || !manualApiKey) return
    const parsedConcurrency = parseMaxConcurrencyInput(manualMaxConcurrency)
    if (!parsedConcurrency.valid) return

    const parseLine = (text: string) =>
      text.split('\n').map(l => l.trim()).filter(Boolean)

    const models: ModelInfo[] = parseLine(llmText).map(id => ({
      model_id: id,
      display_name: id,
      type: 'llm' as const,
    }))

    const draft = {
      name,
      type: 'manual' as const,
      format,
      endpoint,
      api_key: manualApiKey,
      ...(parsedConcurrency.value !== undefined ? { max_concurrency: parsedConcurrency.value } : {}),
      models,
    }

    // 实战验证：保存前用和生产 adapter 一样的请求形态打一次，确保 endpoint+key+model
    // 真的通。失败时把中转返回的完整错误暴露出来，让用户当场看到根因，避免出现
    // "测速通了但实际调用 4xx" 的鬼故事。
    setValidation({ status: 'pending' })
    setSaving(true)
    try {
      const validateResult = await providerService.validateDraftProvider(draft)
      if (!mounted.current) return
      if (!validateResult.success) {
        setValidation({
          status: 'error',
          error: validateResult.error ?? t('create.validateNoError'),
          ...(validateResult.failed_stage ? { failedStage: validateResult.failed_stage } : {}),
          latency_ms: validateResult.latency_ms,
        })
        return
      }
      setValidation({ status: 'success', latency_ms: validateResult.latency_ms })

      const result = await providerService.createProvider(draft)
      if (!mounted.current) return
      toast.success(t('create.createSuccess'))
      onCreated(result.id)
    } catch (err) {
      setValidation({
        status: 'error',
        error: err instanceof Error ? err.message : t('create.validateOrCreateFailed'),
        latency_ms: 0,
      })
    } finally {
      setSaving(false)
    }
  }

  return (
    <div>
      <div className="provider-create-head">
        <div>
          <span className="provider-create-eyebrow">{t('create.eyebrow')}</span>
          <h3 className="provider-create-title">{t('create.title')}</h3>
        </div>
        <span className="provider-create-close" onClick={onCancel}>×</span>
      </div>

      <div className="provider-create-modes">
        <button
          type="button"
          className={`provider-create-mode-btn ${mode === 'preset' ? 'active' : ''}`}
          onClick={() => setMode('preset')}
        >
          <span className="provider-create-mode-title">{t('create.modePresetTitle')}</span>
          <span className="provider-create-mode-sub">{t('create.modePresetSub')}</span>
        </button>
        <button
          type="button"
          className={`provider-create-mode-btn ${mode === 'manual' ? 'active' : ''}`}
          onClick={() => setMode('manual')}
        >
          <span className="provider-create-mode-title">{t('create.modeManualTitle')}</span>
          <span className="provider-create-mode-sub">{t('create.modeManualSub')}</span>
        </button>
      </div>

      {mode === 'preset' ? (
        <form onSubmit={handlePresetSubmit}>
          {!selectedVendor ? <div className="vendor-choice-grid" aria-label={t('create.vendorGridAria')}>
            {[...vendors].sort((a, b) => Number(!!b.recommended) - Number(!!a.recommended)).map(vendor => <button
              key={vendor.id} type="button" className="vendor-choice" aria-pressed="false"
              onClick={() => { setSelectedVendor(vendor.id); setCustomEndpoint(vendor.endpoint); setApiKey(''); setPresetMaxConcurrency(''); setOauthStatus('idle'); clearPoll() }}>
              <VendorLogo vendorId={vendor.id} name={vendor.name} /><span>{vendor.name}<small>{vendor.auth_type === 'oauth' ? t('create.authOAuth') : vendor.id === 'ollama' ? t('create.authLocal') : t('create.authApiKey')}</small></span>
            </button>)}
          </div> : <div className="vendor-choice">
            <VendorLogo vendorId={currentVendor?.id} name={currentVendor?.name ?? t('title')} />
            <span>{currentVendor?.name}</span>
            <Button type="button" variant="secondary" disabled={saving || oauthStatus === 'pending'} onClick={() => setSelectedVendor('')}>{t('create.reselectVendor')}</Button>
          </div>}

          {currentVendor?.recommended && (
            <div className="provider-recommended-badge" role="note">
              <span className="provider-recommended-badge-star">★</span>
              <span className="provider-recommended-badge-text">{t('create.recommendedBadge')}</span>
            </div>
          )}

          {selectedVendor && (() => {
            const vendor = vendors.find(v => v.id === selectedVendor)
            return vendor?.api_key_help_url ? (
              <p style={{ color: 'var(--text-secondary)', fontSize: '0.8rem', marginBottom: '0.75rem' }}>
                {t('create.getApiKey')}{' '}
                <a href={vendor.api_key_help_url} target="_blank" rel="noreferrer" style={{ color: 'var(--primary)' }}>
                  {vendor.api_key_help_url}
                </a>
              </p>
            ) : null
          })()}

          {selectedVendor && vendors.find(v => v.id === selectedVendor)?.allows_custom_endpoint && (
            <Input
              label={t('create.customEndpointLabel')}
              placeholder={t('create.customEndpointPlaceholder')}
              value={customEndpoint}
              onChange={e => setCustomEndpoint(e.target.value)}
            />
          )}

          {selectedVendor && (isOAuthVendor ? (
            <>
              {!isLoopbackAccess && oauthStatus === 'idle' && (
                <div style={{
                  background: 'var(--surface-2, #1a1a1d)',
                  border: '1px solid var(--border-color, #2a2a2e)',
                  borderRadius: '4px',
                  padding: '0.75rem',
                  fontSize: '0.8rem',
                  color: 'var(--text-secondary)',
                  marginTop: '0.5rem',
                }}>
                  <Trans t={t} i18nKey="create.nonLoopbackNotice" components={{ code: <code /> }} />
                </div>
              )}

              {oauthStatus === 'idle' && (
                <Button type="button" variant="primary" onClick={handleOAuthLogin}
                  disabled={saving || !selectedVendor}
                  style={{ width: '100%', marginTop: '0.5rem' }}>
                  {isLoopbackAccess ? t('create.loginChatGPT') : t('create.startManualLogin')}
                </Button>
              )}

              {oauthStatus === 'idle' && (
                <div style={{ marginTop: '0.75rem' }}>
                  <button
                    type="button"
                    onClick={() => setAuthJsonOpen(o => !o)}
                    style={{
                      background: 'none',
                      border: 'none',
                      padding: 0,
                      color: 'var(--text-secondary)',
                      fontSize: '0.8rem',
                      cursor: 'pointer',
                      textDecoration: 'underline dotted',
                    }}
                  >
                    {authJsonOpen ? t('create.collapseAuthJson') : t('create.expandAuthJson')}
                  </button>

                  {authJsonOpen && (
                    <div style={{
                      marginTop: '0.5rem',
                      background: 'var(--surface-2, #1a1a1d)',
                      border: '1px solid var(--border-color, #2a2a2e)',
                      borderRadius: '4px',
                      padding: '0.75rem',
                      display: 'flex',
                      flexDirection: 'column',
                      gap: '0.5rem',
                    }}>
                      <div style={{ fontSize: '0.78rem', color: 'var(--text-secondary)', lineHeight: 1.5 }}>
                        <Trans
                          t={t}
                          i18nKey="create.authJsonHint"
                          components={{
                            code: <code />,
                            br: <br />,
                            strong: <strong style={{ color: 'var(--warning, #d4a017)' }} />,
                          }}
                        />
                      </div>

                      <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                        <label
                          htmlFor="auth-json-file"
                          style={{
                            background: 'var(--surface-3, #262629)',
                            border: '1px solid var(--border-color, #2a2a2e)',
                            borderRadius: '4px',
                            padding: '0.4rem 0.75rem',
                            fontSize: '0.78rem',
                            cursor: 'pointer',
                            flexShrink: 0,
                          }}
                        >
                          {t('create.chooseFile')}
                        </label>
                        <input
                          id="auth-json-file"
                          type="file"
                          accept=".json,application/json"
                          style={{ display: 'none' }}
                          onChange={e => handleAuthJsonFile(e.target.files?.[0] ?? null)}
                        />
                        <span style={{ fontSize: '0.78rem', color: 'var(--text-secondary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                          {authJsonFileName || t('create.noFileSelected')}
                        </span>
                      </div>

                      <textarea
                        className="textarea"
                        placeholder={t('create.authJsonPlaceholder')}
                        rows={6}
                        value={authJsonText}
                        onChange={e => {
                          setAuthJsonText(e.target.value)
                          if (authJsonFileName) setAuthJsonFileName('')
                        }}
                        style={{ fontSize: '0.75rem', fontFamily: 'var(--font-mono)' }}
                      />

                      <Button
                        type="button"
                        variant="primary"
                        onClick={handleImportAuthJson}
                        disabled={authJsonImporting || saving || !selectedVendor || !authJsonText.trim()}
                        style={{ width: '100%' }}
                      >
                        {authJsonImporting ? t('create.verifying') : t('create.importAuthJson')}
                      </Button>
                    </div>
                  )}
                </div>
              )}

              {oauthStatus === 'pending' && isLoopbackAccess && (
                <p style={{ color: 'var(--text-secondary)', fontSize: '0.85rem', textAlign: 'center', padding: '1rem 0' }}>
                  {t('create.waitingBrowserLogin')}
                </p>
              )}

              {oauthStatus === 'pending' && !isLoopbackAccess && (
                <div style={{ marginTop: '0.75rem', display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
                  <div style={{ fontSize: '0.8rem', color: 'var(--text-secondary)', lineHeight: 1.5 }}>
                    <Trans
                      t={t}
                      i18nKey="create.manualCallbackSteps"
                      components={{
                        strong: <strong />,
                        br: <br />,
                        code: <code style={{ wordBreak: 'break-all' }} />,
                      }}
                    />
                  </div>
                  <div style={{
                    display: 'flex',
                    gap: '0.5rem',
                    background: 'var(--surface-2, #1a1a1d)',
                    border: '1px solid var(--border-color, #2a2a2e)',
                    borderRadius: '4px',
                    padding: '0.5rem',
                    alignItems: 'center',
                  }}>
                    <a href={authUrl} target="_blank" rel="noreferrer"
                      style={{
                        flex: 1, fontSize: '0.75rem', color: 'var(--primary)',
                        wordBreak: 'break-all', textDecoration: 'underline',
                      }}>
                      {authUrl}
                    </a>
                    <Button type="button" variant="secondary" onClick={copyAuthUrl}
                      style={{ flexShrink: 0, fontSize: '0.75rem' }}>
                      {t('create.copy')}
                    </Button>
                  </div>
                  <Input
                    label={t('create.callbackUrlLabel')}
                    placeholder="http://localhost:1455/auth/callback?code=...&state=..."
                    value={manualCallback}
                    onChange={e => setManualCallback(e.target.value)}
                  />
                  <Button type="button" variant="primary" onClick={handleSubmitManualCallback}
                    disabled={submittingManual || saving}
                    style={{ width: '100%' }}>
                    {submittingManual ? t('create.submitting') : t('create.submit')}
                  </Button>
                </div>
              )}

              {oauthStatus === 'success' && (
                <p style={{ color: 'var(--success)', fontSize: '0.85rem', textAlign: 'center', padding: '1rem 0' }}>
                  {t('create.loggedIn', { email: oauthEmail })}
                </p>
              )}
              {oauthStatus === 'failed' && (
                <Button type="button" variant="primary" onClick={handleOAuthLogin}
                  style={{ width: '100%', marginTop: '0.5rem' }}>
                  {t('create.relogin')}
                </Button>
              )}
            </>
          ) : (
            <>
              <Input
                type="password"
                label={selectedVendor === 'ollama' ? t('create.apiKeyOllamaLabel') : t('create.apiKeyLabel')}
                placeholder={t('create.apiKeyPlaceholder')}
                value={apiKey}
                onChange={e => setApiKey(e.target.value)}
              />

              <Input
                inputMode="numeric"
                label={t('create.maxConcurrencyLabel')}
                placeholder={t('create.maxConcurrencyPlaceholder')}
                value={presetMaxConcurrency}
                onChange={e => setPresetMaxConcurrency(e.target.value)}
                error={!parseMaxConcurrencyInput(presetMaxConcurrency).valid ? t('create.maxConcurrencyInvalid') : undefined}
              />

              <Button type="submit" variant="primary" disabled={saving || (!apiKey && selectedVendor !== 'ollama') || !parseMaxConcurrencyInput(presetMaxConcurrency).valid}
                style={{ width: '100%', marginTop: '0.5rem' }}>
                {saving ? t('create.importing') : t('create.importButton')}
              </Button>
            </>
          ))}
        </form>
      ) : (
        <form onSubmit={handleManualSubmit}>
          <Input label={t('create.nameLabel')} placeholder={t('create.namePlaceholder')} value={name} onChange={e => { setName(e.target.value); invalidateValidation() }} required />

          <Select
            label={t('create.formatLabel')}
            options={[
              { value: 'openai', label: 'OpenAI' },
              { value: 'anthropic', label: 'Anthropic' },
              { value: 'gemini', label: 'Gemini' },
            ]}
            value={format}
            onChange={e => { setFormat(e.target.value as ApiFormat); invalidateValidation() }}
          />

          <Input label={t('create.endpointLabel')} placeholder={t('create.endpointPlaceholder')} value={endpoint} onChange={e => { setEndpoint(e.target.value); invalidateValidation() }} required />

          <Input type="password" label={t('create.apiKeyLabel')} placeholder={t('create.apiKeyPlaceholder')} value={manualApiKey} onChange={e => { setManualApiKey(e.target.value); invalidateValidation() }} required />

          <Input
            inputMode="numeric"
            label={t('create.maxConcurrencyLabel')}
            placeholder={t('create.maxConcurrencyPlaceholder')}
            value={manualMaxConcurrency}
            onChange={e => { setManualMaxConcurrency(e.target.value); invalidateValidation() }}
            error={!parseMaxConcurrencyInput(manualMaxConcurrency).valid ? t('create.maxConcurrencyInvalid') : undefined}
          />

          <div className="form-group">
            <label className="form-label">{t('create.llmModelsLabel')}</label>
            <textarea
              className="textarea"
              placeholder={"gpt-4o\ngpt-4o-mini"}
              value={llmText}
              onChange={e => { setLlmText(e.target.value); invalidateValidation() }}
              rows={4}
            />
          </div>

          {validation.status === 'error' && (
            <div
              style={{
                background: 'var(--surface-2, #1a1a1d)',
                border: '1px solid var(--danger, #c0392b)',
                borderRadius: '4px',
                padding: '0.75rem',
                fontSize: '0.8rem',
                color: 'var(--danger, #c0392b)',
                marginTop: '0.5rem',
                whiteSpace: 'pre-wrap',
                wordBreak: 'break-word',
                fontFamily: 'var(--font-mono)',
                lineHeight: 1.5,
              }}
            >
              <div style={{ fontWeight: 600, marginBottom: '0.35rem' }}>
                {t('create.validationFailed')}
                {validation.failedStage === 'endpoint'
                  ? t('create.validationFailedEndpoint')
                  : validation.failedStage === 'model'
                    ? t('create.validationFailedModel')
                    : ''}
                {validation.latency_ms > 0 ? ` · ${validation.latency_ms}ms` : ''}
              </div>
              <div>{validation.error}</div>
            </div>
          )}
          {validation.status === 'success' && (
            <div
              style={{
                background: 'var(--surface-2, #1a1a1d)',
                border: '1px solid var(--success, #27ae60)',
                borderRadius: '4px',
                padding: '0.5rem 0.75rem',
                fontSize: '0.8rem',
                color: 'var(--success, #27ae60)',
                marginTop: '0.5rem',
              }}
            >
              {t('create.validationSuccess', { latency: validation.latency_ms })}
            </div>
          )}

          <Button
            type="submit"
            variant="primary"
            disabled={saving || !name || !endpoint || !manualApiKey}
            style={{ width: '100%', marginTop: '0.5rem' }}
          >
            {validation.status === 'pending'
              ? t('create.validating')
              : saving
                ? t('create.creating')
                : validation.status === 'error'
                  ? t('create.retryAfterFix')
                  : t('create.validateAndCreate')}
          </Button>
        </form>
      )}
    </div>
  )
}
