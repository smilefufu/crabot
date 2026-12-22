import { useTranslation } from 'react-i18next'

export function formatModelContext(value: number): string {
  if (value >= 1000000) return `${Number((value / 1000000).toFixed(3))}M`
  if (value >= 1000) return `${Number((value / 1000).toFixed(3))}K`
  return String(value)
}

export function ModelCapabilities({ model }: { model: { supports_vision?: boolean; context_window?: number } }) {
  const { t } = useTranslation('common')
  return <div className="model-capabilities" aria-label={t('modelCapabilities.ariaLabel')}>
    <span>{model.supports_vision === undefined ? t('modelCapabilities.visionUnknown') : model.supports_vision ? t('modelCapabilities.textAndImage') : t('modelCapabilities.textOnly')}</span>
    <span>{model.context_window ? t('modelCapabilities.context', { value: formatModelContext(model.context_window) }) : t('modelCapabilities.contextUnknown')}</span>
  </div>
}
