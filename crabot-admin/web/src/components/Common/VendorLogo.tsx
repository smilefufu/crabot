import { useTranslation } from 'react-i18next'

const logos: Record<string, string> = {
  openai: 'openai.svg', 'chatgpt-subscription': 'openai.svg', dashscope: 'bailian-color.svg', 'dashscope-coding': 'bailian-color.svg',
  'zhipu-coding': 'zhipu-color.svg', 'kimi-coding': 'kimi-color.svg', deepseek: 'deepseek-color.svg',
  siliconflow: 'siliconcloud-color.svg', openrouter: 'openrouter.svg', ollama: 'ollama.svg',
  wowpy: 'wowpy.png',
}

export function VendorLogo({ vendorId, name }: { vendorId?: string; name: string }) {
  const { t } = useTranslation('common')
  const logo = vendorId && logos[vendorId]
  return logo ? <img className="vendor-logo" src={`/assets/vendors/${logo}`} alt={`${name} Logo`} width="40" height="40" />
    : <span className="vendor-logo vendor-wordmark" role="img" aria-label={t('vendorLogo.wordmarkLabel', { name })}>{vendorId?.startsWith('xinshu-') ? 'xinshu' : name.slice(0, 4)}</span>
}
