import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { ModelClient, type ModelChoiceProvider } from 'crabot-client'
import { getWebClient } from '../services/api'
import { useServerScope } from '../services/server-state'
import { ProviderDrawerCreate } from './Providers/ProviderDrawerCreate'
import { Modal } from '../components/Common/Modal'
import { ExecutionProtectionNotice } from '../components/Layout/ExecutionProtectionNotice'
import { Button } from '../components/Common/Button'
import { Select } from '../components/Common/Select'
import { CrabotLogo } from '../components/Common/CrabotLogo'
import { ModelCapabilities } from '../components/Common/ModelCapabilities'
import { isDesktop } from '../services/desktop-host'
import './DesktopWelcome.css'

export function DesktopWelcome() {
  const navigate = useNavigate(), scope = useServerScope()
  const client = useMemo(() => new ModelClient(getWebClient()), [scope])
  const [phase, setPhase] = useState<'checking' | 'setup' | 'error'>('checking')
  const [providers, setProviders] = useState<ModelChoiceProvider[]>([])
  const [providerId, setProviderId] = useState(''), [modelId, setModelId] = useState('')
  const [creating, setCreating] = useState(false), [saving, setSaving] = useState(false)
  const [error, setError] = useState(''), [mustCheck, setMustCheck] = useState(false)
  const [needsSlotFix, setNeedsSlotFix] = useState(false)
  const [refresh, setRefresh] = useState(0)
  const mounted = useRef(false)
  useEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])
  useEffect(() => {
    const abort = new AbortController()
    setPhase('checking'); setError(''); setNeedsSlotFix(false)
    void (async () => {
      if (await client.hasManagerModel({ signal: abort.signal })) { if (!abort.signal.aborted) navigate('/chat', { replace: true }); return }
      const choices = (await client.choices({ signal: abort.signal })).items.filter(provider => provider.status === 'active' && provider.models.some(model => model.type === 'llm'))
      if (abort.signal.aborted) return
      setProviders(choices); setPhase('setup'); setMustCheck(false)
      setProviderId(previous => choices.some(provider => provider.id === previous) ? previous : choices[0]?.id ?? '')
    })().catch(() => { if (!abort.signal.aborted) { setError('未能读取已有模型配置。可以重新检查，设置与诊断仍可访问。'); setPhase('error') } })
    return () => abort.abort()
  }, [client, navigate, refresh])
  const selectingModel = providers.length > 0
  const modelCount = providers.reduce((total, provider) => total + provider.models.filter(model => model.type === 'llm').length, 0)
  const selected = providers.find(provider => provider.id === providerId)
  const models = selected?.models.filter(model => model.type === 'llm') ?? []
  const chosen = models.find(model => model.model_id === modelId)?.model_id ?? models[0]?.model_id ?? ''
  const save = useCallback(async () => {
    if (!providerId || !chosen || saving || mustCheck) return
    setSaving(true); setError('')
    try {
      await client.selectDefault({ provider_id: providerId, model_id: chosen })
      if (!mounted.current) return
      const ready = await client.hasManagerModel()
      if (!mounted.current) return
      if (ready) navigate('/chat')
      else {
        setMustCheck(true); setNeedsSlotFix(true)
        setError('全局默认模型已保存，但主控仍有单独配置需要修正。')
      }
    } catch {
      setMustCheck(true); setError('未能确认保存结果，已保留选择。请先重新检查配置。')
    } finally { setSaving(false) }
  }, [client, providerId, chosen, saving, mustCheck, navigate])
  return <main className="desktop-welcome">
    <ExecutionProtectionNotice />
    <section className="desktop-welcome-card">
      <div className="model-setup-brand"><CrabotLogo /><span><strong>CRABOT</strong><small>你的 AI 伙伴</small></span></div>
      <h1>{selectingModel ? '选择开始使用的模型' : '给伙伴接入一个模型服务'}</h1>
      <p>{selectingModel ? '模型服务已保存。确认一个默认模型后，就可以开始聊天。更多服务可稍后在模型设置中添加。' : '运行环境已随应用准备。接入一个模型服务，就可以开始聊天和处理任务。'}</p>
      <ol className="desktop-welcome-steps"><li aria-current={!selectingModel ? 'step' : undefined}>{selectingModel ? '接入模型服务 ✓' : '接入模型服务'}</li><li aria-current={selectingModel ? 'step' : undefined}>选择默认模型</li><li>发送第一条消息</li></ol>
      {phase === 'checking' ? <p role="status">正在检查已有配置…</p> : <>
        {providers.length > 0 && phase === 'setup' && <div className="desktop-welcome-models">
          <p role="status">已接入 {providers.length} 个模型服务，共 {modelCount} 个可选模型</p>
          <Select label="模型服务" value={providerId} options={providers.map(provider => ({ value: provider.id, label: provider.name }))}
            disabled={saving} onChange={event => { setProviderId(event.target.value); setModelId('') }} />
          <Select label="默认模型" value={chosen} options={models.map(model => ({ value: model.model_id, label: model.display_name }))}
            disabled={saving} onChange={event => setModelId(event.target.value)} />
          <ModelCapabilities model={models.find(model => model.model_id === chosen) ?? {}} />
          <p>能力和上下文自动识别，平时无需手动填写。</p>
          <Button onClick={() => { void save() }} disabled={saving || mustCheck || !chosen}>{saving ? '正在保存…' : '保存并开始聊天'}</Button>
        </div>}
        <div className="desktop-welcome-actions">
          {!selectingModel && <Button disabled={saving} onClick={() => setCreating(true)}>添加模型服务</Button>}
          {(phase === 'error' || mustCheck) && <Button variant="secondary" disabled={saving} onClick={() => setRefresh(value => value + 1)}>重新检查配置</Button>}
        </div>
      </>}
      {error && <p role="alert">{error}</p>}
      {needsSlotFix && <p><Link to="/agents/config">修正主控模型配置</Link></p>}
      <p className="desktop-welcome-note">连接检查和实际模型调用都由你发起，可能产生模型服务费用。收到真实回复后，才能确认配置可用。</p>
      <div className="desktop-welcome-links"><Link to="/chat">稍后设置，进入应用</Link><Link to="/providers">完整模型设置</Link></div>
      <p className="desktop-welcome-note">{isDesktop ? '桌面无需 CRABOT 密码。' : ''}截图、麦克风和桌面控制权限会在使用相应功能时再请求。</p>
    </section>
    {creating && <Modal open title="接入模型服务" size="lg" onClose={() => setCreating(false)}>
      <ProviderDrawerCreate onCancel={() => setCreating(false)} onCreated={id => {
        setCreating(false); setProviderId(id); setModelId(''); setRefresh(value => value + 1)
      }} />
    </Modal>}
  </main>
}
