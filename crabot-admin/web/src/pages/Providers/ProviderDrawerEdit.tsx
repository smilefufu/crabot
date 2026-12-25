import React, { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { providerService } from '../../services/provider'
import { Button } from '../../components/Common/Button'
import { Input } from '../../components/Common/Input'
import { Select } from '../../components/Common/Select'
import { useToast } from '../../contexts/ToastContext'
import type { ModelProvider, ModelInfo } from '../../types'
import { parseMaxConcurrencyInput } from '../../utils/provider-concurrency'

interface ProviderDrawerEditProps {
  provider: ModelProvider
  onSave: () => void
  onCancel: () => void
}

export const ProviderDrawerEdit: React.FC<ProviderDrawerEditProps> = ({
  provider,
  onSave,
  onCancel,
}) => {
  const { t } = useTranslation('providers')
  const toast = useToast()
  const isOAuth = provider.auth_type === 'oauth'
  const [name, setName] = useState(provider.name)
  const [endpoint, setEndpoint] = useState(provider.endpoint)
  const [apiKey, setApiKey] = useState(provider.api_key)
  const [maxConcurrency, setMaxConcurrency] = useState(
    provider.max_concurrency !== undefined ? String(provider.max_concurrency) : '',
  )
  const [saving, setSaving] = useState(false)
  const [showApiKey, setShowApiKey] = useState(false)

  const llmModels = provider.models.filter(m => m.type === 'llm').map(m => m.model_id)
  const [llmText, setLlmText] = useState(llmModels.join('\n'))
  const parsedConcurrency = parseMaxConcurrencyInput(maxConcurrency)

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!parsedConcurrency.valid) return

    const updateData: {
      name: string
      endpoint: string
      api_key?: string
      max_concurrency?: number | null
      models: ModelInfo[]
    } = {
      name,
      endpoint,
      ...(!isOAuth ? { api_key: apiKey } : {}),
      ...(parsedConcurrency.value !== undefined
        ? { max_concurrency: parsedConcurrency.value }
        : provider.max_concurrency !== undefined
          ? { max_concurrency: null }
          : {}),
      models: [],
    }

    const parseLine = (text: string) =>
      text.split('\n').map(l => l.trim()).filter(Boolean)

    const models: ModelInfo[] = parseLine(llmText).map(id =>
      provider.models.find(model => model.type === 'llm' && model.model_id === id) ?? {
        model_id: id,
        display_name: id,
        type: 'llm' as const,
      }
    )
    updateData.models = [
      ...models,
      ...provider.models.filter(model => model.type !== 'llm'),
    ]

    try {
      setSaving(true)
      await providerService.updateProvider(provider.id, updateData)
      toast.success(t('edit.saveSuccess'))
      onSave()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t('edit.saveFailed'))
    } finally {
      setSaving(false)
    }
  }

  return (
    <div>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '1rem' }}>
        <h3 style={{ margin: 0, fontSize: '1.1rem', fontWeight: 600 }}>{t('edit.title')}</h3>
        <span style={{ color: 'var(--text-secondary)', cursor: 'pointer' }} onClick={onCancel}>{t('edit.cancel')}</span>
      </div>

      <form onSubmit={handleSubmit}>
        <Input label={t('edit.nameLabel')} value={name} onChange={e => setName(e.target.value)} required />

        <Select
          label={t('edit.formatLabel')}
          options={[
            { value: 'openai', label: 'OpenAI' },
            { value: 'anthropic', label: 'Anthropic' },
            { value: 'gemini', label: 'Gemini' },
          ]}
          value={provider.format}
          onChange={() => {}}
          disabled
        />

        <Input label={t('edit.endpointLabel')} value={endpoint} onChange={e => setEndpoint(e.target.value)} required />

        {!isOAuth && (
          <div className="form-group">
            <label className="form-label">{t('edit.apiKeyLabel')}</label>
            <div style={{ position: 'relative' }}>
              <input
                className="input"
                type={showApiKey ? 'text' : 'password'}
                value={apiKey}
                onChange={e => setApiKey(e.target.value)}
                required
                style={{ paddingRight: '2.5rem' }}
              />
              <button
                type="button"
                onClick={() => setShowApiKey(prev => !prev)}
                style={{
                  position: 'absolute',
                  right: '0.5rem',
                  top: '50%',
                  transform: 'translateY(-50%)',
                  background: 'none',
                  border: 'none',
                  cursor: 'pointer',
                  padding: '0.25rem',
                  color: 'var(--text-secondary)',
                  fontSize: '0.85rem',
                }}
                aria-label={showApiKey ? t('edit.hideApiKeyAria') : t('edit.showApiKeyAria')}
              >
                {showApiKey ? t('edit.hide') : t('edit.show')}
              </button>
            </div>
          </div>
        )}

        <Input
          inputMode="numeric"
          label={t('edit.maxConcurrencyLabel')}
          placeholder={t('edit.maxConcurrencyPlaceholder')}
          value={maxConcurrency}
          onChange={e => setMaxConcurrency(e.target.value)}
          error={!parsedConcurrency.valid ? t('edit.maxConcurrencyInvalid') : undefined}
        />

        <div className="form-group">
          <label className="form-label">{t('edit.llmModelsLabel')}</label>
          <textarea
            className="textarea"
            aria-label={t('edit.llmModelsLabel')}
            value={llmText}
            onChange={e => setLlmText(e.target.value)}
            rows={4}
            placeholder="gpt-4o&#10;gpt-4o-mini"
          />
        </div>

        <Button type="submit" variant="primary" disabled={saving || !name || !endpoint || (!isOAuth && !apiKey) || !parsedConcurrency.valid}
          style={{ width: '100%', marginTop: '0.5rem' }}>
          {saving ? t('edit.saving') : t('edit.save')}
        </Button>
      </form>
    </div>
  )
}
