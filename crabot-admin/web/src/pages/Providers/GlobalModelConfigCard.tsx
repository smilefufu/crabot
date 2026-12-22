import React, { useState, useEffect } from 'react'
import { useTranslation } from 'react-i18next'
import { providerService } from '../../services/provider'
import { Card } from '../../components/Common/Card'
import { Button } from '../../components/Common/Button'
import { Select } from '../../components/Common/Select'
import { useToast } from '../../contexts/ToastContext'
import type { GlobalModelConfig, ModelProvider } from '../../types'
import { ModelCapabilities } from '../../components/Common/ModelCapabilities'

interface GlobalModelConfigCardProps {
  providers: ModelProvider[]
  /** 嵌入到引导/摘要容器中：去掉外框，紧贴上下文 */
  embedded?: boolean
  /** 保存成功后的回调（外部用来收起展开态、刷新摘要） */
  onSaved?: () => void
}

export const GlobalModelConfigCard: React.FC<GlobalModelConfigCardProps> = ({
  providers,
  embedded = false,
  onSaved,
}) => {
  const { t } = useTranslation('providers')
  const toast = useToast()
  const [config, setConfig] = useState<GlobalModelConfig>({})
  const [saving, setSaving] = useState(false)
  const [readError, setReadError] = useState(false)
  const [loading, setLoading] = useState(true)
  const [retry, setRetry] = useState(0)

  useEffect(() => {
    let active = true
    setLoading(true)
    setReadError(false)
    providerService.getGlobalConfig().then(value => { if (active) setConfig(value) })
      .catch(() => { if (active) setReadError(true) })
      .finally(() => { if (active) setLoading(false) })
    return () => { active = false }
  }, [retry])

  const handleSave = async () => {
    try {
      setSaving(true)
      await providerService.updateGlobalConfig(config)
      toast.success(t('global.saved'))
      onSaved?.()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t('global.saveFailed'))
    } finally {
      setSaving(false)
    }
  }

  const llmProviders = providers.filter(p => p.models.some(m => m.type === 'llm'))
  const selectedLlmProvider = providers.find(p => p.id === config.default_llm_provider_id)
  const imageProviders = providers.filter(p => p.models.some(m => m.type === 'image'))
  const selectedImageProvider = providers.find(p => p.id === config.default_image_provider_id)
  const canSave = !!config.default_llm_provider_id && !!config.default_llm_model_id
  const selectedModel = selectedLlmProvider?.models.find(model => model.model_id === config.default_llm_model_id)

  if (loading) return <p role="status">{t('global.loading')}</p>
  if (readError) return <div role="alert">{t('global.readError')}<Button variant="secondary" onClick={() => setRetry(value => value + 1)}>{t('global.recheck')}</Button></div>

  const body = (
    <div className="global-model-form">
      <div className="global-model-row">
        <Select
          label={t('global.providerLabel')}
          options={[
            { value: '', label: t('global.unset') },
            ...llmProviders.map(p => ({ value: p.id, label: `${p.name}  ·  ${p.format}` })),
          ]}
          value={config.default_llm_provider_id || ''}
          onChange={e => {
            const providerId = e.target.value || undefined
            const provider = providers.find(p => p.id === providerId)
            const firstLlm = provider?.models.find(m => m.type === 'llm')
            setConfig({
              ...config,
              default_llm_provider_id: providerId,
              default_llm_model_id: firstLlm?.model_id,
            })
          }}
        />
        {selectedLlmProvider && (
          <Select
            label={t('global.modelLabel')}
            options={selectedLlmProvider.models
              .filter(m => m.type === 'llm')
              .map(m => ({
                value: m.model_id,
                label: m.display_name,
              }))}
            value={config.default_llm_model_id || ''}
            onChange={e => setConfig({ ...config, default_llm_model_id: e.target.value || undefined })}
          />
        )}
      </div>
      {selectedModel && <><ModelCapabilities model={selectedModel} /><p className="global-model-hint">{t('global.capabilitiesHint')}</p></>}
      <details className="partner-advanced"><summary>{t('global.advancedImage')}</summary><div className="global-model-row">
        <Select
          label={t('global.imageProviderLabel')}
          options={[
            { value: '', label: t('global.unset') },
            ...imageProviders.map(p => ({ value: p.id, label: `${p.name}  ·  ${p.format}` })),
          ]}
          value={config.default_image_provider_id || ''}
          onChange={e => {
            const providerId = e.target.value || undefined
            const provider = providers.find(p => p.id === providerId)
            const firstImage = provider?.models.find(m => m.type === 'image')
            setConfig({
              ...config,
              default_image_provider_id: providerId,
              default_image_model_id: firstImage?.model_id,
              image_slot_user_set: true,
            })
          }}
        />
        {selectedImageProvider && (
          <Select
            label={t('global.imageModelLabel')}
            options={selectedImageProvider.models
              .filter(m => m.type === 'image')
              .map(m => ({ value: m.model_id, label: m.display_name }))}
            value={config.default_image_model_id || ''}
            onChange={e => setConfig({
              ...config,
              default_image_model_id: e.target.value || undefined,
              image_slot_user_set: true,
            })}
          />
        )}
      </div>
      </details>
      <div className="global-model-actions">
        <Button variant="primary" onClick={handleSave} disabled={saving || !canSave}>
          {saving ? t('global.saving') : t('global.saveButton')}
        </Button>
        {!canSave && (
          <span className="global-model-hint">
            {t('global.selectHint')}
          </span>
        )}
      </div>
    </div>
  )

  if (embedded) {
    return body
  }

  return (
    <Card>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.75rem' }}>
        <h3 style={{ margin: 0, color: 'var(--primary)' }}>{t('global.cardTitle')}</h3>
      </div>
      {body}
    </Card>
  )
}
