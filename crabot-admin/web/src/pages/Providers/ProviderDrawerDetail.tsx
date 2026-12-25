import React, { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { providerService } from '../../services/provider'
import { formatDateTime } from '../../utils/format'
import { Button } from '../../components/Common/Button'
import { StatusBadge } from '../../components/Common/StatusBadge'
import { Tooltip } from '../../components/Common/Tooltip'
import { Popover } from '../../components/Common/Popover'
import { useToast } from '../../contexts/ToastContext'
import type { ModelProvider, ModelInfo } from '../../types'
import { ProviderTestBadge, type ProviderTestState } from './ProviderTestBadge'
import { formatModelContext } from '../../components/Common/ModelCapabilities'
import {
  DEFAULT_PROVIDER_CONCURRENCY,
  PROVIDER_CONCURRENCY_PRESETS,
  parseMaxConcurrencyInput,
} from '../../utils/provider-concurrency'

interface ProviderDrawerDetailProps {
  provider: ModelProvider
  onEdit: () => void
  onDelete: () => void
  onRefresh: () => void
}

// --- 上下文窗口：常用档位 + 自定义（2026-08 主流档位调研：1M 旗舰标配，256K/200K 中档，128K 上代主力） ---
const CONTEXT_PRESETS: ReadonlyArray<{ label: string; value: number }> = [
  { label: '32K', value: 32_000 },
  { label: '128K', value: 128_000 },
  { label: '200K', value: 200_000 },
  { label: '256K', value: 256_000 },
  { label: '1M', value: 1_000_000 },
  { label: '2M', value: 2_000_000 },
]

/** 格式化显示：>=1M 用 M（如 1M / 1.5M），>=1K 用 K，其余原值 */
export function formatContext(n: number): string {
  return formatModelContext(n)
}

/** 解析用户输入：200K / 1m / 1.5M / 128000 均可；非法返回 null */
export function parseContextInput(raw: string): number | null {
  const m = raw.trim().match(/^(\d+(?:\.\d+)?)\s*([kKmM])?$/)
  if (!m) return null
  const base = parseFloat(m[1])
  if (!Number.isFinite(base) || base <= 0) return null
  const unit = m[2]?.toLowerCase()
  const value = unit === 'k' ? base * 1_000 : unit === 'm' ? base * 1_000_000 : base
  return Math.round(value)
}

export const ProviderDrawerDetail: React.FC<ProviderDrawerDetailProps> = ({
  provider,
  onEdit,
  onDelete,
  onRefresh,
}) => {
  const { t } = useTranslation('providers')
  const toast = useToast()
  const [refreshing, setRefreshing] = useState(false)
  const [togglingVision, setTogglingVision] = useState<string | null>(null)
  const [modelTestResults, setModelTestResults] = useState<Record<string, ProviderTestState>>({})
  // 上下文 chip 编辑器：ctxEditor 记录正在编辑的 model_id 与自定义输入草稿
  const [ctxEditor, setCtxEditor] = useState<{ modelId: string; draft: string } | null>(null)
  const [concurrencyEditor, setConcurrencyEditor] = useState<{ draft: string } | null>(null)
  const [savingConcurrency, setSavingConcurrency] = useState(false)
  const [keyVisible, setKeyVisible] = useState(false)
  const [editingCapabilities, setEditingCapabilities] = useState(false)

  const handleRefreshModels = async () => {
    try {
      setRefreshing(true)
      const result = await providerService.refreshModels(provider.id)
      if (result.added.length > 0 || result.removed.length > 0) {
        toast.success(t('detail.modelsSynced', { added: result.added.length, removed: result.removed.length }))
      } else {
        toast.success(t('detail.modelsUpToDate'))
      }
      onRefresh()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t('detail.syncFailed'))
    } finally {
      setRefreshing(false)
    }
  }

  const handleTestModel = async (modelId: string) => {
    setModelTestResults(prev => ({
      ...prev,
      [modelId]: { status: 'pending' },
    }))

    try {
      const result = await providerService.testProvider(provider.id, modelId)
      setModelTestResults(prev => ({
        ...prev,
        [modelId]: {
          status: result.success ? 'success' : 'error',
          latency_ms: result.latency_ms,
          error: result.error,
        },
      }))
    } catch (err) {
      setModelTestResults(prev => ({
        ...prev,
        [modelId]: {
          status: 'error',
          error: err instanceof Error ? err.message : t('detail.testFailed'),
        },
      }))
    }
  }

  const handleToggleVision = async (modelId: string, currentValue: boolean) => {
    try {
      setTogglingVision(modelId)
      const updatedModels = provider.models.map(m =>
        m.model_id === modelId ? { ...m, supports_vision: !currentValue } : m
      )
      await providerService.updateProvider(provider.id, { models: updatedModels })
      toast.success(t(!currentValue ? 'detail.visionEnabled' : 'detail.visionDisabled', { modelId }))
      onRefresh()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t('detail.updateFailed'))
    } finally {
      setTogglingVision(null)
    }
  }

  const maskApiKey = (key: string) => {
    if (key.length <= 12) return '****'
    return `${key.slice(0, 8)}...${key.slice(-4)}`
  }

  const copyText = async (text: string, label: string) => {
    try {
      await navigator.clipboard.writeText(text)
      toast.success(t('detail.copied', { label }))
    } catch {
      toast.error(t('detail.copyFailed'))
    }
  }

  // --- 上下文 chip 编辑器 ---

  const patchContext = async (modelId: string, contextWindow: number | undefined) => {
    try {
      const updatedModels = provider.models.map(m =>
        m.model_id === modelId ? { ...m, context_window: contextWindow } : m
      )
      await providerService.updateProvider(provider.id, { models: updatedModels })
      onRefresh()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t('detail.updateFailed'))
    }
  }

  /** 点常用档位：立即保存并关闭 */
  const handlePresetContext = async (model: ModelInfo, value: number) => {
    await patchContext(model.model_id, value)
    toast.success(t('detail.contextSet', { modelId: model.model_id, value: formatContext(value) }))
    setCtxEditor(null)
  }

  /** 自定义输入保存：支持 200K / 1M / 128000 */
  const handleSaveCustomContext = async (model: ModelInfo) => {
    if (!ctxEditor || ctxEditor.modelId !== model.model_id) return
    const parsed = parseContextInput(ctxEditor.draft)
    if (parsed === null) {
      toast.error(t('detail.contextInvalidToast'))
      return
    }
    await patchContext(model.model_id, parsed)
    toast.success(t('detail.contextSet', { modelId: model.model_id, value: formatContext(parsed) }))
    setCtxEditor(null)
  }

  /** 清除配置：回退 Agent 内置兜底 */
  const handleClearContext = async (model: ModelInfo) => {
    await patchContext(model.model_id, undefined)
    toast.success(t('detail.contextCleared', { modelId: model.model_id }))
    setCtxEditor(null)
  }

  const patchMaxConcurrency = async (value: number | null): Promise<boolean> => {
    try {
      setSavingConcurrency(true)
      await providerService.updateProvider(provider.id, { max_concurrency: value })
      onRefresh()
      return true
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t('detail.updateFailed'))
      return false
    } finally {
      setSavingConcurrency(false)
    }
  }

  const handlePresetConcurrency = async (value: number) => {
    if (await patchMaxConcurrency(value)) {
      toast.success(t('detail.concurrencySet', { count: value }))
      setConcurrencyEditor(null)
    }
  }

  const handleSaveCustomConcurrency = async () => {
    if (!concurrencyEditor) return
    const parsed = parseMaxConcurrencyInput(concurrencyEditor.draft)
    if (!parsed.valid || parsed.value === undefined) return
    if (await patchMaxConcurrency(parsed.value)) {
      toast.success(t('detail.concurrencySet', { count: parsed.value }))
      setConcurrencyEditor(null)
    }
  }

  const handleClearConcurrency = async () => {
    if (await patchMaxConcurrency(null)) {
      toast.success(t('detail.concurrencyCleared'))
      setConcurrencyEditor(null)
    }
  }

  const concurrencyEditorPanel = () => {
    const parsed = concurrencyEditor ? parseMaxConcurrencyInput(concurrencyEditor.draft) : { valid: true as const, value: undefined }
    const invalid = !parsed.valid
    return (
      <div className="ctx-editor">
        <div className="ctx-editor__title">{t('detail.concurrencyTitle')}</div>
        <div className="ctx-editor__presets">
          {PROVIDER_CONCURRENCY_PRESETS.map(preset => (
            <button
              key={preset}
              type="button"
              disabled={savingConcurrency}
              className={`ctx-editor__preset${provider.max_concurrency === preset ? ' ctx-editor__preset--active' : ''}`}
              onClick={() => void handlePresetConcurrency(preset)}
            >
              {preset}
            </button>
          ))}
        </div>
        <input
          className={`input ctx-editor__input${invalid ? ' ctx-editor__input--invalid' : ''}`}
          inputMode="numeric"
          value={concurrencyEditor?.draft ?? ''}
          placeholder={t('detail.concurrencyPlaceholder')}
          onChange={(e) => setConcurrencyEditor({ draft: e.target.value })}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && parsed.valid && parsed.value !== undefined) {
              void handleSaveCustomConcurrency()
            }
          }}
        />
        {invalid && <div className="ctx-editor__err">{t('detail.concurrencyInvalid')}</div>}
        <div className="ctx-editor__actions">
          {provider.max_concurrency !== undefined && (
            <Button size="sm" variant="secondary" disabled={savingConcurrency} onClick={() => void handleClearConcurrency()}>
              {t('detail.clear')}
            </Button>
          )}
          <Button
            size="sm"
            variant="primary"
            disabled={savingConcurrency || !parsed.valid || parsed.value === undefined}
            onClick={() => void handleSaveCustomConcurrency()}
          >
            {t('detail.save')}
          </Button>
        </div>
        <div className="ctx-editor__hint">{t('detail.concurrencyHint')}</div>
      </div>
    )
  }

  const editorOpen = (modelId: string) => ctxEditor?.modelId === modelId

  const ctxEditorPanel = (model: ModelInfo) => {
    const invalid = ctxEditor !== null && ctxEditor.draft.trim() !== '' && parseContextInput(ctxEditor.draft) === null
    return (
      <div className="ctx-editor">
        <div className="ctx-editor__title">{t('detail.ctxTitle')}</div>
        <div className="ctx-editor__presets">
          {CONTEXT_PRESETS.map(p => (
            <button
              key={p.value}
              type="button"
              className={`ctx-editor__preset${model.context_window === p.value ? ' ctx-editor__preset--active' : ''}`}
              onClick={() => void handlePresetContext(model, p.value)}
            >
              {p.label}
            </button>
          ))}
        </div>
        <input
          className={`input ctx-editor__input${invalid ? ' ctx-editor__input--invalid' : ''}`}
          value={ctxEditor?.draft ?? ''}
          placeholder={t('detail.ctxPlaceholder')}
          onChange={(e) => setCtxEditor(prev => (prev && prev.modelId === model.model_id ? { ...prev, draft: e.target.value } : prev))}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !invalid) void handleSaveCustomContext(model)
          }}
        />
        {invalid && <div className="ctx-editor__err">{t('detail.ctxInvalid')}</div>}
        <div className="ctx-editor__actions">
          {model.context_window !== undefined && (
            <Button size="sm" variant="secondary" onClick={() => void handleClearContext(model)}>{t('detail.clear')}</Button>
          )}
          <Button
            size="sm"
            variant="primary"
            disabled={ctxEditor?.draft.trim() === '' || invalid}
            onClick={() => void handleSaveCustomContext(model)}
          >
            {t('detail.save')}
          </Button>
        </div>
        <div className="ctx-editor__hint">{t('detail.ctxHint')}</div>
      </div>
    )
  }

  return (
    <div>
      {/* 头部：标题 + 状态 + 操作 */}
      <div className="provider-head">
        <div className="provider-head__titleline">
          <h3 className="provider-head__title">{provider.name}</h3>
          <StatusBadge status={provider.status}>
            {provider.status === 'active' ? t('detail.statusActive') : provider.status === 'inactive' ? t('detail.statusInactive') : t('detail.statusError')}
          </StatusBadge>
          <span style={{ flex: 1 }} />
          <Button size="sm" variant="secondary" onClick={onEdit}>{t('detail.edit')}</Button>
          <Button size="sm" variant="danger" onClick={onDelete}>{t('detail.delete')}</Button>
        </div>
        <div className="provider-head__sub">{provider.type} · {provider.format}</div>

        <div className="provider-head__meta">
          <span className="provider-head__meta-label">{t('detail.endpointLabel')}</span>
          <span className="provider-head__meta-value">
            <span className="provider-head__meta-text" title={provider.endpoint}>{provider.endpoint}</span>
            <button
              type="button"
              className="provider-head__meta-action"
              onClick={() => void copyText(provider.endpoint, t('detail.endpointLabel'))}
            >
              {t('detail.copy')}
            </button>
          </span>
        </div>
        {provider.auth_type === 'oauth' ? (
          <div className="provider-head__meta">
            <span className="provider-head__meta-label">{t('detail.oauthLabel')}</span>
            <span className="provider-head__meta-value">
              {provider.oauth_info?.email ? (
                <>
                  <span>{provider.oauth_info.email}</span>
                  {provider.oauth_info.expires_at && (
                    <span style={{
                      fontSize: '0.75rem',
                      color: Date.now() > provider.oauth_info.expires_at ? 'var(--error)' : 'var(--success)',
                    }}>
                      {Date.now() > provider.oauth_info.expires_at ? t('detail.expired') : t('detail.valid')}
                    </span>
                  )}
                </>
              ) : (
                <span style={{ color: 'var(--text-secondary)' }}>{t('detail.notLoggedIn')}</span>
              )}
            </span>
          </div>
        ) : (
          <div className="provider-head__meta">
            <span className="provider-head__meta-label">{t('detail.apiKeyLabel')}</span>
            <span className="provider-head__meta-value">
              <span className="provider-head__meta-text">{keyVisible ? provider.api_key : maskApiKey(provider.api_key)}</span>
              <button
                type="button"
                className="provider-head__meta-action"
                onClick={() => setKeyVisible(v => !v)}
              >
                {keyVisible ? t('detail.hide') : t('detail.show')}
              </button>
              <button
                type="button"
                className="provider-head__meta-action"
                onClick={() => void copyText(provider.api_key, t('detail.apiKeyLabel'))}
              >
                {t('detail.copy')}
              </button>
            </span>
          </div>
        )}
        <div className="provider-head__meta">
          <span className="provider-head__meta-label">{t('detail.concurrencyLabel')}</span>
          <span className="provider-head__meta-value">
            <Popover
              placement="bottom"
              open={concurrencyEditor !== null}
              onOpenChange={(open) =>
                setConcurrencyEditor(open ? {
                  draft: provider.max_concurrency !== undefined ? String(provider.max_concurrency) : '',
                } : null)}
              content={concurrencyEditor !== null ? concurrencyEditorPanel() : null}
            >
              <button
                type="button"
                className={`ctx-chip${provider.max_concurrency !== undefined ? ' ctx-chip--set' : ' ctx-chip--unset'}`}
              >
                {provider.max_concurrency !== undefined
                  ? t('detail.concurrencyValue', { count: provider.max_concurrency })
                  : t('detail.concurrencyDefaultValue', { count: DEFAULT_PROVIDER_CONCURRENCY })}
              </button>
            </Popover>
          </span>
        </div>
        <div className="provider-head__meta">
          <span className="provider-head__meta-label">{t('detail.validationLabel')}</span>
          <span className="provider-head__meta-value">
            {provider.last_validated_at ? (
              <span style={{ fontSize: '0.75rem', color: 'var(--text-secondary)' }}>
                {formatDateTime(provider.last_validated_at)}
              </span>
            ) : (
              <span style={{ fontSize: '0.75rem', color: 'var(--text-secondary)' }}>{t('detail.notValidated')}</span>
            )}
            {(provider.format === 'gemini' || (provider.type === 'preset' && provider.preset_vendor)) && (
              <button
                type="button"
                className="provider-head__meta-action"
                disabled={refreshing}
                onClick={() => void handleRefreshModels()}
              >
                {refreshing ? t('detail.syncing') : t('detail.syncModels')}
              </button>
            )}
          </span>
        </div>
        {provider.validation_error && (
          <div className="provider-head__error">{provider.validation_error}</div>
        )}
      </div>

      {/* 模型列表 */}
      <h4 className="provider-models-title">{t('detail.modelsTitle', { count: provider.models.length })}</h4>
      <button type="button" className="partner-link" onClick={() => setEditingCapabilities(value => !value)} aria-expanded={editingCapabilities}>{t('detail.advancedCapabilities')}</button>
      {editingCapabilities && <p>{t('detail.capabilitiesSourceNote')}</p>}
      {provider.models.length === 0 ? (
        <p style={{ color: 'var(--text-secondary)', fontSize: '0.85rem' }}>{t('detail.noModels')}</p>
      ) : (
        <div className="model-table">
          <div className="model-table-header">
            <span className="model-table-col-id">{t('detail.colModel')}</span>
            <span className="model-table-col-type">{t('detail.colType')}</span>
            <Tooltip content={t('detail.colContextTooltip')} size="lg">
              <span className="model-table-col-ctx">{t('detail.colContext')}</span>
            </Tooltip>
            <Tooltip content={t('detail.colTestTooltip')} size="lg">
              <span className="model-table-col-test">{t('detail.colTest')}</span>
            </Tooltip>
          </div>
          {provider.models.map(model => {
            const testResult = modelTestResults[model.model_id]
            return (
              <div className="model-table-row" key={model.model_id}>
                <span className="model-table-col-id" title={model.model_id}>{model.model_id}</span>
                <span className="model-table-col-type">
                  {model.type === 'image' ? (
                    <span className="badge badge-warning">{t('detail.typeImage')}</span>
                  ) : !editingCapabilities ? (
                    <span>{model.supports_vision === undefined ? t('detail.visionUnknown') : model.supports_vision ? t('detail.visionTextImage') : t('detail.visionText')}</span>
                  ) : (
                    <>
                      <span className="badge badge-success">LLM</span>
                      <Tooltip content={model.supports_vision ? t('detail.vlmTooltipOn') : t('detail.vlmTooltipOff')}>
                        <span
                          className={`badge ${model.supports_vision ? 'badge-info' : 'badge-muted'}`}
                          style={{
                            marginLeft: '0.25rem',
                            cursor: togglingVision === model.model_id ? 'wait' : 'pointer',
                            opacity: model.supports_vision ? 1 : 0.4,
                          }}
                          onClick={() => !togglingVision && handleToggleVision(model.model_id, !!model.supports_vision)}
                        >
                          VLM
                        </span>
                      </Tooltip>
                    </>
                  )}
                </span>
                <span className="model-table-col-ctx">
                  {model.type === 'image' ? (
                    <span style={{ color: 'var(--text-secondary)' }}>—</span>
                  ) : !editingCapabilities ? (
                    <span>{model.context_window ? formatContext(model.context_window) : t('detail.contextUnconfirmed')}</span>
                  ) : (
                    <Popover
                      placement="bottom"
                      open={editorOpen(model.model_id)}
                      onOpenChange={(open) =>
                        setCtxEditor(open ? { modelId: model.model_id, draft: '' } : null)}
                      content={editorOpen(model.model_id) ? ctxEditorPanel(model) : null}
                    >
                      <button
                        type="button"
                        className={`ctx-chip${model.context_window ? ' ctx-chip--set' : ' ctx-chip--unset'}`}
                      >
                        {model.context_window ? formatContext(model.context_window) : t('detail.contextSetButton')}
                      </button>
                    </Popover>
                  )}
                </span>
                <span className="model-table-col-test">
                  {model.type === 'image' ? null : (
                    <ProviderTestBadge
                      result={testResult}
                      successTooltip={t('detail.testSuccessTooltip')}
                      showErrorText
                      idleButton={
                        <Tooltip content={t('detail.testIdleTooltip')}>
                          <button
                            className="btn btn-secondary"
                            style={{ padding: '0.1rem 0.45rem', fontSize: '0.72rem' }}
                            onClick={() => handleTestModel(model.model_id)}
                          >
                            {t('detail.testButton')}
                          </button>
                        </Tooltip>
                      }
                    />
                  )}
                </span>
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}
