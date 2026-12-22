import React, { useState, useEffect } from 'react'
import { useTranslation } from 'react-i18next'
import { Link, useNavigate, useSearchParams } from 'react-router-dom'
import i18n from '../../i18n'
import { channelService } from '../../services/channel'
import { MainLayout } from '../../components/Layout/MainLayout'
import { Button } from '../../components/Common/Button'
import { Loading } from '../../components/Common/Loading'
import type {
  ChannelInstance,
  ChannelImplementation,
  ChannelPluginUpdateCheckItem,
  ChannelConfig as ChannelConfigType,
  JsonSchema,
  JsonSchemaProperty,
} from '../../types'
import { useToast } from '../../contexts/ToastContext'
import { VoiceConfigCard } from './VoiceConfigCard'

const CHANNEL_ONBOARDING_STORAGE_KEY = 'crabot:channel-onboarding-dismissed:v1'
const CLAIM_COMMAND = '/认主' // i18n-ignore protocol slash command

const ChannelOnboardingCallout: React.FC<{ visible: boolean; onDismiss: () => void }> = ({
  visible,
  onDismiss,
}) => {
  const { t } = useTranslation('channels')
  if (!visible) return null
  return (
    <aside className="channel-onboarding" role="note">
      <span className="channel-onboarding__eyebrow">{t('config.onboardingCallout.eyebrow')}</span>
      <h3 className="channel-onboarding__title">
        {t('config.onboardingCallout.titlePrefix')}<code>{CLAIM_COMMAND}</code>{t('config.onboardingCallout.titleSuffix')}
      </h3>
      <p className="channel-onboarding__text">
        {t('config.onboardingCallout.text1Prefix')}<strong>{t('config.onboardingCallout.text1Private')}</strong>{t('config.onboardingCallout.text1Middle')}<strong>{t('config.onboardingCallout.text1Group')}</strong>{t('config.onboardingCallout.text1BeforeCmd')}<code>{CLAIM_COMMAND}</code>{t('config.onboardingCallout.text1AfterCmd')}
      </p>
      <p className="channel-onboarding__text">
        {t('config.onboardingCallout.text2Prefix')}<Link to="/dialog-objects">{t('config.onboardingCallout.text2Link')}</Link>{t('config.onboardingCallout.text2Suffix')}
      </p>
      <div className="channel-onboarding__actions">
        <Link to="/dialog-objects" className="channel-onboarding__cta">{t('config.onboardingCallout.cta')}</Link>
        <button type="button" className="channel-onboarding__dismiss" onClick={onDismiss}>
          {t('config.onboardingCallout.dismiss')}
        </button>
      </div>
    </aside>
  )
}

// ============================================================================
// Schema 驱动的表单渲染
// ============================================================================

/** 根据 JSON Schema property 渲染单个表单字段 */
function SchemaField({ propKey, prop, value, required, onChange }: {
  propKey: string
  prop: JsonSchemaProperty
  value: string
  required: boolean
  onChange: (key: string, value: string) => void
}) {
  const { t } = useTranslation('channels')
  const inputType = prop.format === 'password' ? 'password' : 'text'
  const isReadOnly = prop.readOnly === true
  const isBoolean = prop.type === 'boolean'
    || (prop.enum?.length === 2 && prop.enum.every(v => v === 'true' || v === 'false'))
  const checked = (value || String(prop.default ?? 'false')) === 'true'

  return (
    <div className="form-group schema-field">
      <label className="form-label schema-field__label">
        {prop.title ?? propKey}
        {required && <span className="schema-field__required">*</span>}
        {isReadOnly && <span className="schema-field__readonly">{t('config.schema.readOnly')}</span>}
      </label>
      {prop.description && (
        <p className="schema-field__desc">{prop.description}</p>
      )}
      {prop.enum && !isBoolean ? (
        <select
          className="select"
          value={value}
          onChange={(e) => onChange(propKey, e.target.value)}
          disabled={isReadOnly}
        >
          {!required && <option value="">{t('config.schema.unset')}</option>}
          {prop.enum.map((v, i) => {
            const label = prop.enum_titles?.[i] ?? String(v)
            return (
              <option key={String(v)} value={String(v)}>{label}</option>
            )
          })}
        </select>
      ) : isBoolean ? (
        <div className="schema-field__bool">
          <label className="toggle-switch">
            <input
              type="checkbox"
              aria-label={prop.title ?? propKey}
              checked={checked}
              onChange={(e) => onChange(propKey, String(e.target.checked))}
              disabled={isReadOnly}
            />
            <span className="toggle-track" />
          </label>
          <span className={`schema-field__bool-label${checked ? ' schema-field__bool-label--on' : ''}`}>
            {checked ? t('config.schema.enabled') : t('config.schema.disabled')}
          </span>
        </div>
      ) : (
        <input
          className="input"
          type={inputType}
          value={value}
          onChange={(e) => onChange(propKey, e.target.value)}
          placeholder={prop.default !== undefined ? String(prop.default) : ''}
          disabled={isReadOnly}
        />
      )}
    </div>
  )
}

/** 根据 config_schema 渲染一组表单字段。x-ui-hidden=true 的字段不渲染 */
function SchemaForm({ schema, values, onChange }: {
  schema: JsonSchema
  values: Record<string, string>
  onChange: (key: string, value: string) => void
}) {
  const { t } = useTranslation('channels')
  const properties = schema.properties ?? {}
  const requiredSet = new Set(schema.required ?? [])
  const entries = Object.entries(properties).filter(([, prop]) => prop['x-ui-hidden'] !== true)

  if (entries.length === 0) {
    return <p style={{ fontSize: '0.8125rem', color: 'var(--text-muted)' }}>{t('config.schema.empty')}</p>
  }

  return (
    <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '1rem 1.5rem' }}>
      {entries.map(([key, prop]) => (
        <SchemaField
          key={key}
          propKey={key}
          prop={prop}
          value={values[key] ?? ''}
          required={requiredSet.has(key)}
          onChange={onChange}
        />
      ))}
    </div>
  )
}

// ============================================================================
// 工具函数
// ============================================================================

function getStatusInfo(status?: string) {
  switch (status) {
    case 'running':  return { label: i18n.t('channels:config.status.running'), cls: 'badge-success', dotCls: 'status-dot-running' }
    case 'starting': return { label: i18n.t('channels:config.status.starting'), cls: 'badge-warning', dotCls: 'status-dot-pending' }
    case 'stopping': return { label: i18n.t('channels:config.status.stopping'), cls: 'badge-warning', dotCls: 'status-dot-pending' }
    case 'failed':   return { label: i18n.t('channels:config.status.failed'),   cls: 'badge-error',   dotCls: 'status-dot-error' }
    default:         return { label: i18n.t('channels:config.status.stopped'), cls: 'badge-secondary', dotCls: 'status-dot-stopped' }
  }
}

function getConnectionInfo(connected?: boolean) {
  if (connected === undefined) return null
  return connected
    ? { label: i18n.t('channels:config.status.connected'), cls: 'badge-success' }
    : { label: i18n.t('channels:config.status.disconnected'), cls: 'badge-warning' }
}

function setNestedValue(obj: any, path: string, value: any): any {
  const keys = path.split('.')
  const result = { ...obj }
  let current: any = result
  for (let i = 0; i < keys.length - 1; i++) {
    current[keys[i]] = { ...current[keys[i]] }
    current = current[keys[i]]
  }
  current[keys[keys.length - 1]] = value
  return result
}

function getNestedValue(obj: any, path: string): unknown {
  return path.split('.').reduce<any>((cur, k) => (cur == null ? cur : cur[k]), obj)
}

/**
 * 按 schema 的 x-runtime-path 从嵌套 config 提取 SchemaForm 需要的扁平 values。
 * 用于「模块运行中」编辑面板：raw RPC 返回的是嵌套对象（credentials.app_id），
 * SchemaForm 期望的是 schema property key 索引的扁平 map（FEISHU_APP_ID）。
 */
function flattenByRuntimePath(
  config: Record<string, unknown>,
  schema: JsonSchema,
): Record<string, string> {
  const result: Record<string, string> = {}
  for (const [key, prop] of Object.entries(schema.properties ?? {})) {
    const path = prop['x-runtime-path']
    if (!path) continue
    const v = getNestedValue(config, path)
    result[key] = v == null ? '' : String(v)
  }
  return result
}

/** 按 x-runtime-path 把扁平 key 的新值写回嵌套 config，返回新对象 */
function applyRuntimePath(
  config: Record<string, unknown>,
  schema: JsonSchema,
  flatKey: string,
  newValue: string,
): Record<string, unknown> {
  const prop = schema.properties?.[flatKey]
  const path = prop?.['x-runtime-path']
  if (!path) return config
  return setNestedValue(config, path, newValue)
}

/**
 * 判断 schema 是否启用了 x-runtime-path 双向映射。只要任一 property 标了，
 * 就走 schema-driven 渲染；否则 fallback 到旧的 raw object 遍历（兼容存量
 * 还没加 x-runtime-path 的 channel 模块）。
 */
function hasRuntimePathMapping(schema?: JsonSchema): boolean {
  if (!schema?.properties) return false
  return Object.values(schema.properties).some((p) => !!p['x-runtime-path'])
}

// ============================================================================
// 主组件
// ============================================================================

export const ChannelConfig: React.FC = () => {
  const { t } = useTranslation('channels')
  const toast = useToast()
  const navigate = useNavigate()
  const [searchParams, setSearchParams] = useSearchParams()
  const [instances, setInstances] = useState<ChannelInstance[]>([])
  const [implementations, setImplementations] = useState<ChannelImplementation[]>([])
  const [selectedInstanceId, setSelectedInstanceId] = useState<string | null>(null)
  // 运行时配置（模块运行中通过 RPC 读取）
  const [config, setConfig] = useState<ChannelConfigType | null>(null)
  const [editingConfig, setEditingConfig] = useState<ChannelConfigType | null>(null)
  // 本地配置（模块停止时编辑，启动时作为 env 注入）
  const [localConfig, setLocalConfig] = useState<Record<string, string>>({})
  const [editingLocalConfig, setEditingLocalConfig] = useState<Record<string, string>>({})
  const [loading, setLoading] = useState(true)
  const [configLoading, setConfigLoading] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')

  // 健康状态（platform_connected，protocol-channel §7.1）
  const [healthMap, setHealthMap] = useState<Record<string, { platform_connected?: boolean }>>({})

  // 创建表单
  const [showCreateForm, setShowCreateForm] = useState(false)
  const [onboardingDismissed, setOnboardingDismissed] = useState(() => {
    if (typeof window === 'undefined') return true
    return window.localStorage.getItem(CHANNEL_ONBOARDING_STORAGE_KEY) === '1'
  })

  const dismissOnboarding = () => {
    if (typeof window !== 'undefined') {
      window.localStorage.setItem(CHANNEL_ONBOARDING_STORAGE_KEY, '1')
    }
    setOnboardingDismissed(true)
  }
  const [createImplId, setCreateImplId] = useState('')
  const [createName, setCreateName] = useState('')
  const [createPlatform, setCreatePlatform] = useState('')
  const [createEnv, setCreateEnv] = useState<Record<string, string>>({})
  const [creating, setCreating] = useState(false)
  const [upgradablePlugins, setUpgradablePlugins] = useState<ChannelPluginUpdateCheckItem[]>([])
  const [upgradingPluginId, setUpgradingPluginId] = useState<string | null>(null)

  useEffect(() => {
    let active = true
    loadInstances()
    loadImplementations()
    const checkUpdates = channelService.checkPluginUpdates?.(undefined, { force: false })
    if (checkUpdates && typeof checkUpdates.then === 'function') {
      void checkUpdates
        .then((result) => {
          if (!active || !Array.isArray(result?.items)) return
          setUpgradablePlugins(
            result.items.filter(
              (item) => Boolean(item.update_available && item.installed_version && item.latest_compatible_version),
            ),
          )
        })
        .catch(() => {
          // 静默降级，不影响协作入口主列表与配置
        })
    }
    return () => { active = false }
  }, [])

  // 生命周期请求可能先返回处理中状态，持续刷新以便停止完成后显示删除入口。
  useEffect(() => {
    let active = true
    let loadingStatus = false
    const timer = window.setInterval(async () => {
      if (loadingStatus) return
      loadingStatus = true
      try {
        const response = await channelService.listInstances()
        if (active) setInstances(response.items)
      } catch {
        // 保留已有列表；后续轮询可恢复，不将查询失败当成停止成功。
      } finally {
        loadingStatus = false
      }
    }, 2000)
    return () => { active = false; window.clearInterval(timer) }
  }, [])

  // 来自 /channels/new "手动填写" 入口：?implementation_id=xxx
  useEffect(() => {
    const implId = searchParams.get('implementation_id')
    if (!implId || implementations.length === 0) return
    if (!implementations.some((i) => i.id === implId)) return
    if (implId === 'channel-feishu') {
      navigate('/channels/new/channel-feishu/device_code_oauth', { replace: true })
      return
    }
    handleImplChange(implId)
    setShowCreateForm(true)
    const next = new URLSearchParams(searchParams)
    next.delete('implementation_id')
    setSearchParams(next, { replace: true })
  }, [implementations, searchParams, setSearchParams])

  // 来自 onboarding finish 跳转：?selected=xxx
  useEffect(() => {
    const selected = searchParams.get('selected')
    if (!selected || instances.length === 0) return
    if (!instances.some((i) => i.id === selected)) return
    handleSelectInstance(selected)
    const next = new URLSearchParams(searchParams)
    next.delete('selected')
    setSearchParams(next, { replace: true })
  }, [instances, searchParams, setSearchParams])

  const loadInstances = async () => {
    try {
      setLoading(true)
      const response = await channelService.listInstances()
      setInstances(response.items)
      // 异步拉取运行中实例的健康状态
      fetchHealthForRunning(response.items)
    } catch (err) {
      setError(err instanceof Error ? err.message : t('config.loadFailed'))
    } finally {
      setLoading(false)
    }
  }

  const fetchHealthForRunning = (items: ChannelInstance[]) => {
    const running = items.filter((i) => i.runtime_status === 'running')
    for (const inst of running) {
      channelService.getHealth(inst.id).then((health) => {
        const connected = health.details?.platform_connected ?? health.details?.socket_connected
        setHealthMap((prev) => ({
          ...prev,
          [inst.id]: { platform_connected: typeof connected === 'boolean' ? connected : undefined },
        }))
      }).catch(() => {
        // 健康检查失败，不更新
      })
    }
  }

  const loadImplementations = async () => {
    try {
      const response = await channelService.listImplementations()
      setImplementations(response.items)
      if (response.items.length > 0 && !createImplId) {
        setCreateImplId(response.items[0].id)
      }
    } catch {
      // 非致命错误，静默处理
    }
  }

  // 查找实例对应的 implementation
  const getImplForInstance = (instance: ChannelInstance): ChannelImplementation | undefined =>
    implementations.find((i) => i.id === instance.implementation_id)

  const handleUpgradePlugin = async (item: ChannelPluginUpdateCheckItem) => {
    if (upgradingPluginId) return
    setUpgradingPluginId(item.implementation_id)
    try {
      const result = await channelService.upgradePlugin(item.implementation_id)
      setUpgradablePlugins((prev) => prev.filter((p) => p.implementation_id !== item.implementation_id))
      const notice = result.restarted_instances.length > 0
        ? t('config.upgrade.successWithRestart', {
            version: result.implementation.version,
            instances: result.restarted_instances.join(t('config.upgrade.instanceSeparator')),
          })
        : t('config.upgrade.success', { version: result.implementation.version })
      toast.success(notice)
      await Promise.all([loadImplementations(), loadInstances()])
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t('config.upgrade.failed'))
      await Promise.all([loadImplementations(), loadInstances()])
    } finally {
      setUpgradingPluginId(null)
    }
  }

  // ---------- 运行时配置（模块运行中） ----------

  const loadConfig = async (instanceId: string) => {
    try {
      setConfigLoading(true)
      const response = await channelService.getInstanceConfig(instanceId)
      setConfig(response.config)
      setEditingConfig(response.config)
    } catch {
      // 模块可能刚停，fallback 到 local config
      setConfig(null)
      setEditingConfig(null)
      await loadLocalConfig(instanceId)
    } finally {
      setConfigLoading(false)
    }
  }

  const handleSaveRuntimeConfig = async () => {
    if (!selectedInstanceId || !editingConfig) return
    try {
      setSaving(true)
      const result = await channelService.updateInstanceConfig(selectedInstanceId, editingConfig)
      setConfig(result.config)
      setEditingConfig(result.config)
      if (result.requires_restart) {
        toast.info(t('config.toast.runtimeUpdatedRestart'))
      } else {
        toast.success(t('config.toast.runtimeUpdatedImmediate'))
      }
    } catch (err) {
      toast.error(t('config.toast.saveFailed', { error: err instanceof Error ? err.message : t('config.unknownError') }))
    } finally {
      setSaving(false)
    }
  }

  // ---------- 本地配置（模块停止时） ----------

  const loadLocalConfig = async (instanceId: string) => {
    try {
      setConfigLoading(true)
      const response = await channelService.getLocalConfig(instanceId)
      setLocalConfig(response.config)
      setEditingLocalConfig(response.config)
    } catch {
      setLocalConfig({})
      setEditingLocalConfig({})
    } finally {
      setConfigLoading(false)
    }
  }

  const handleSaveLocalConfig = async () => {
    if (!selectedInstanceId) return
    try {
      setSaving(true)
      await channelService.saveLocalConfig(selectedInstanceId, editingLocalConfig)
      setLocalConfig(editingLocalConfig)
      toast.success(t('config.toast.localSaved'))
    } catch (err) {
      toast.error(t('config.toast.saveFailed', { error: err instanceof Error ? err.message : t('config.unknownError') }))
    } finally {
      setSaving(false)
    }
  }

  // ---------- 实例选择 ----------

  const handleSelectInstance = (instanceId: string) => {
    if (selectedInstanceId === instanceId) {
      setSelectedInstanceId(null)
      setConfig(null)
      setEditingConfig(null)
      setLocalConfig({})
      setEditingLocalConfig({})
    } else {
      setSelectedInstanceId(instanceId)
      const inst = instances.find((i) => i.id === instanceId)
      if (inst?.runtime_status === 'running') {
        loadConfig(instanceId)
      } else {
        setConfig(null)
        setEditingConfig(null)
        loadLocalConfig(instanceId)
      }
    }
  }

  // ---------- 生命周期操作 ----------

  const handleStart = async (instanceId: string) => {
    try {
      await channelService.startInstance(instanceId)
      toast.success(t('config.toast.started'))
      loadInstances()
    } catch (err) {
      toast.error(t('config.toast.startFailed', { error: err instanceof Error ? err.message : t('config.unknownError') }))
    }
  }

  const handleStop = async (instanceId: string) => {
    try {
      const result = await channelService.stopInstance(instanceId)
      if (result.status === 'stopped') {
        toast.success(t('config.toast.stopped'))
      } else if (['running', 'starting', 'stopping'].includes(result.status)) {
        toast.info(t('config.toast.stopPending'))
      } else {
        toast.error(t('config.toast.stopUnconfirmed'))
      }
      setHealthMap((prev) => {
        const next = { ...prev }
        delete next[instanceId]
        return next
      })
      loadInstances()
    } catch (err) {
      toast.error(t('config.toast.stopFailed', { error: err instanceof Error ? err.message : t('config.unknownError') }))
    }
  }

  const handleRestart = async (instanceId: string) => {
    try {
      await channelService.restartInstance(instanceId)
      toast.success(t('config.toast.restarted'))
      loadInstances()
    } catch (err) {
      toast.error(t('config.toast.restartFailed', { error: err instanceof Error ? err.message : t('config.unknownError') }))
    }
  }

  const handleDelete = async (instance: ChannelInstance) => {
    if (!window.confirm(t('config.toast.deleteConfirm', { name: instance.name }))) return
    try {
      await channelService.deleteInstance(instance.id)
      toast.success(t('config.toast.deleted'))
      if (selectedInstanceId === instance.id) {
        setSelectedInstanceId(null)
        setConfig(null)
        setEditingConfig(null)
      }
      loadInstances()
    } catch (err) {
      toast.error(t('config.toast.deleteFailed', { error: err instanceof Error ? err.message : t('config.unknownError') }))
    }
  }

  const handleToggleAutoStart = async (instance: ChannelInstance) => {
    try {
      await channelService.updateInstance(instance.id, { auto_start: !instance.auto_start })
      toast.success(instance.auto_start ? t('config.toast.autoStartDisabled') : t('config.toast.autoStartEnabled'))
      loadInstances()
    } catch (err) {
      toast.error(t('config.toast.updateFailed', { error: err instanceof Error ? err.message : t('config.unknownError') }))
    }
  }

  // ---------- 创建表单 ----------

  const handleImplChange = (implId: string) => {
    if (implId === 'channel-voice') { navigate('/channels/new/voice'); return }
    if (implId === 'channel-feishu') { navigate('/channels/new/channel-feishu/device_code_oauth'); return }
    setCreateImplId(implId)
    setCreateEnv({})
    const impl = implementations.find((i) => i.id === implId)
    if (impl && impl.platform !== '*') {
      setCreatePlatform(impl.platform)
    } else {
      setCreatePlatform('')
    }
  }

  const handleCreate = async () => {
    if (!createName.trim()) {
      toast.error(t('config.create.nameRequired'))
      return
    }
    // 校验 config_schema 的 required 字段
    const impl = implementations.find((i) => i.id === createImplId)
    const schema = impl?.config_schema
    if (schema?.required) {
      for (const key of schema.required) {
        if (!createEnv[key]?.trim()) {
          const label = schema.properties?.[key]?.title ?? key
          toast.error(t('config.create.fieldRequired', { label }))
          return
        }
      }
    }
    try {
      setCreating(true)
      const envToSave = Object.fromEntries(
        Object.entries(createEnv).filter(([, v]) => v.trim())
      )
      await channelService.createInstance({
        implementation_id: createImplId,
        name: createName.trim(),
        platform: createPlatform || undefined,
        ...(Object.keys(envToSave).length > 0 && { env: envToSave }),
        auto_start: false,
      })
      toast.success(t('config.create.success', { command: CLAIM_COMMAND }))
      setShowCreateForm(false)
      setCreateName('')
      setCreatePlatform('')
      setCreateEnv({})
      // 创建成功重新展示引导：用户可能已忘记或上次操作的是别的实例
      if (typeof window !== 'undefined') {
        window.localStorage.removeItem(CHANNEL_ONBOARDING_STORAGE_KEY)
      }
      setOnboardingDismissed(false)
      loadInstances()
    } catch (err) {
      toast.error(t('config.create.failed', { error: err instanceof Error ? err.message : t('config.unknownError') }))
    } finally {
      setCreating(false)
    }
  }

  // ---------- 渲染 ----------

  if (loading) return <MainLayout><Loading /></MainLayout>

  const selectedImpl = implementations.find((i) => i.id === createImplId)
  const createSchema = selectedImpl?.config_schema

  return (
    <MainLayout>
      <div style={{ padding: '1.5rem 2rem', maxWidth: '900px', margin: '0 auto' }}>

        {/* Page Header */}
        <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', marginBottom: '1.75rem' }}>
          <div>
            <h1 style={{ fontFamily: 'var(--font-display)', fontSize: '1.375rem', fontWeight: 700, color: 'var(--text-primary)', letterSpacing: '0.02em' }}>
              {t('config.pageTitle')}
            </h1>
            <p style={{ fontSize: '0.8125rem', color: 'var(--text-muted)', marginTop: '0.25rem' }}>
              {t('config.pageSubtitle')}
            </p>
          </div>
          <div style={{ display: 'flex', gap: '0.625rem' }}>
            <Button variant="primary" onClick={() => navigate('/channels/new')}>
              {t('config.addButton')}
            </Button>
          </div>
        </div>

        {error && <div className="error-message">{error}</div>}

        {upgradablePlugins.length > 0 && (
          <section aria-label={t('config.upgrade.sectionAria')} style={{ display: 'grid', gap: '0.5rem', marginBottom: '1rem' }}>
            {upgradablePlugins.map((item) => {
              const pluginName = implementations.find((impl) => impl.id === item.implementation_id)?.name ?? item.implementation_id
              const busy = upgradingPluginId === item.implementation_id
              return (
                <div
                  key={item.implementation_id}
                  className="collaboration-card"
                  role="status"
                  style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '0.75rem', flexWrap: 'wrap', padding: '0.75rem 1rem', borderColor: 'var(--accent)' }}
                >
                  <span style={{ fontSize: '0.875rem', color: 'var(--text-primary)' }}>
                    <strong>{pluginName}</strong>{t('config.upgrade.bannerPrefix')}<code>v{item.latest_compatible_version}</code>{t('config.upgrade.bannerCurrentOpen')}<code>v{item.installed_version}</code>{t('config.upgrade.bannerCurrentClose')}
                  </span>
                  <Button
                    type="button"
                    variant="primary"
                    disabled={Boolean(upgradingPluginId)}
                    onClick={() => void handleUpgradePlugin(item)}
                  >
                    {busy ? t('config.upgrade.upgrading') : t('config.upgrade.button', { version: item.latest_compatible_version })}
                  </Button>
                </div>
              )
            })}
          </section>
        )}

        <ChannelOnboardingCallout
          visible={!onboardingDismissed && !(showCreateForm && selectedImpl?.id === 'channel-voice') && instances.some(instance => instance.implementation_id !== 'channel-voice')}
          onDismiss={dismissOnboarding}
        />

        {/* Create Form */}
        {showCreateForm && (
          <div className="channel-create-panel">
            <h2 className="channel-create-panel__title">{selectedImpl?.id === 'channel-voice' ? t('config.create.titleVoice') : t('config.create.titleDefault')}</h2>
            {selectedImpl?.id === 'channel-voice' && <p className="schema-field__desc">{t('config.create.voiceHint')}</p>}
            <div className="channel-create-grid">
              <div className="form-group form-group--flush">
                <label className="form-label">{t('config.create.implementationLabel')}</label>
                <select className="select" value={createImplId} onChange={(e) => handleImplChange(e.target.value)}>
                  {implementations.filter((impl) => impl.id !== 'channel-feishu').map((impl) => (
                    <option key={impl.id} value={impl.id}>{impl.name} ({impl.id})</option>
                  ))}
                </select>
              </div>
              <div className="form-group form-group--flush">
                <label className="form-label">{t('config.create.nameLabel')}</label>
                <input className="input" type="text" value={createName} onChange={(e) => setCreateName(e.target.value)} placeholder={selectedImpl?.id === 'channel-voice' ? t('config.create.namePlaceholderVoice') : t('config.create.namePlaceholderDefault')} />
              </div>
              <div className="form-group form-group--flush">
                <label className="form-label">{t('config.create.platformLabel')}</label>
                <input
                  className="input"
                  type="text"
                  value={createPlatform}
                  onChange={(e) => setCreatePlatform(e.target.value)}
                  placeholder={t('config.create.platformPlaceholder')}
                  disabled={selectedImpl?.platform !== '*'}
                />
              </div>
            </div>

            {createSchema && Object.keys(createSchema.properties ?? {}).length > 0 && (
              <div className="channel-create-panel__schema">
                <p className="channel-create-panel__schema-label">{t('config.create.moduleConfigLabel')}</p>
                <SchemaForm
                  schema={createSchema}
                  values={createEnv}
                  onChange={(key, value) => setCreateEnv((prev) => ({ ...prev, [key]: value }))}
                />
              </div>
            )}

            <div className="channel-create-panel__actions">
              <Button variant="secondary" onClick={() => setShowCreateForm(false)}>{t('config.create.cancel')}</Button>
              <Button variant="primary" onClick={handleCreate} disabled={creating}>
                {creating ? t('config.create.creating') : t('config.create.submit')}
              </Button>
            </div>
          </div>
        )}

        {/* Instance List */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: '0.875rem' }}>
          {instances.length === 0 ? (
            <div className="channel-empty-state">
              <div className="channel-empty-icon">⬡</div>
              <p style={{ color: 'var(--text-secondary)', fontSize: '0.9375rem', fontWeight: 500 }}>{t('config.empty.title')}</p>
              <p style={{ color: 'var(--text-muted)', fontSize: '0.8125rem', marginTop: '0.375rem' }}>
                {t('config.empty.subtitle')}
              </p>
              <p style={{ color: 'var(--text-muted)', fontSize: '0.75rem', marginTop: '0.875rem', maxWidth: '420px', lineHeight: 1.55 }}>
                {t('config.empty.hintPrefix')}<code>{CLAIM_COMMAND}</code>{t('config.empty.hintSuffix')}
              </p>
            </div>
          ) : (
            instances.map((instance) => {
              const statusInfo = getStatusInfo(instance.runtime_status)
              const isSelected = selectedInstanceId === instance.id
              const isRunning = instance.runtime_status === 'running'
              const impl = getImplForInstance(instance)
              const schema = impl?.config_schema
              const connInfo = isRunning ? getConnectionInfo(healthMap[instance.id]?.platform_connected) : null

              return (
                <div key={instance.id} className={`channel-instance-card channel-instance-card--${instance.runtime_status ?? 'stopped'}`}>

                  {/* Card Header Row */}
                  <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: '1rem' }}>

                    {/* Left: Info */}
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '0.625rem', flexWrap: 'wrap' }}>
                        <span className={`status-dot ${statusInfo.dotCls}`} />
                        <span style={{ fontWeight: 600, fontSize: '0.9375rem', color: 'var(--text-primary)' }}>
                          {instance.name}
                        </span>
                        <span className="badge badge-secondary" style={{ fontSize: '0.65rem' }}>
                          {instance.platform}
                        </span>
                        <span className={`badge ${statusInfo.cls}`}>
                          {statusInfo.label}
                        </span>
                        {instance.voice_setup?.status === 'draft' && <span className="badge badge-secondary">{t('config.status.draft')}</span>}
                        {connInfo && (
                          <span className={`badge ${connInfo.cls}`}>
                            {connInfo.label}
                          </span>
                        )}
                      </div>

                      {instance.runtime_error && <p role="alert" className="error-message">{instance.runtime_error}</p>}

                      {/* Auto-start toggle */}
                      <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', marginTop: '0.75rem' }}>
                        <label className="toggle-switch">
                          <input type="checkbox" disabled={instance.voice_setup?.status === 'draft'} checked={instance.auto_start} onChange={() => handleToggleAutoStart(instance)} />
                          <span className="toggle-track" />
                        </label>
                        <span style={{ fontSize: '0.75rem', color: instance.auto_start ? 'var(--text-secondary)' : 'var(--text-muted)' }}>
                          {t('config.item.autoStart')}
                        </span>
                      </div>
                    </div>

                    {/* Right: Actions */}
                    <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', flexShrink: 0, paddingTop: '0.125rem' }}>
                      {isRunning ? (
                        <>
                          <Button variant="secondary" onClick={() => handleRestart(instance.id)}>{t('config.item.restart')}</Button>
                          <Button variant="danger" onClick={() => handleStop(instance.id)}>{t('config.item.stop')}</Button>
                        </>
                      ) : (
                        <>
                          <Button variant="primary" onClick={() => handleStart(instance.id)}>{t('config.item.start')}</Button>
                          <Button variant="danger" onClick={() => handleDelete(instance)}>{t('config.item.delete')}</Button>
                        </>
                      )}
                      {instance.implementation_id === 'channel-voice' && instance.voice_setup?.status !== 'complete' && <Button variant="secondary" onClick={() => navigate(`/channels/new/voice?instance_id=${encodeURIComponent(instance.id)}`)}>{instance.voice_setup?.status === 'draft' ? t('config.item.continueConfig') : t('config.item.openWizard')}</Button>}
                      <button
                        className={`btn channel-config-toggle ${isSelected ? 'channel-config-toggle--active' : ''}`}
                        onClick={() => handleSelectInstance(instance.id)}
                      >
                        {t('config.item.configToggle')}
                        <span className="channel-config-toggle-arrow">{isSelected ? '▲' : '▼'}</span>
                      </button>
                    </div>
                  </div>

                  {/* Config Panel */}
                  {isSelected && (
                    <div className="channel-config-panel">
                      {instance.implementation_id === 'channel-voice' ? (
                        <VoiceConfigCard key={instance.id} channelId={instance.id} running={isRunning} />
                      ) : configLoading ? (
                        <Loading />
                      ) : isRunning && editingConfig ? (
                        <>
                          {/* 运行时配置：通过 RPC 读取的实时配置。
                              schema 含 x-runtime-path 映射时走 schema-driven 渲染（中文标题 / 下拉 / 只读 / 隐藏字段）。
                              否则 fallback 到 raw object 遍历（兼容存量没加 x-runtime-path 的 channel 模块）。 */}
                          {hasRuntimePathMapping(schema) ? (
                            <SchemaForm
                              schema={schema!}
                              values={flattenByRuntimePath(editingConfig as Record<string, unknown>, schema!)}
                              onChange={(flatKey, value) => {
                                if (!editingConfig) return
                                setEditingConfig(applyRuntimePath(editingConfig as Record<string, unknown>, schema!, flatKey, value) as ChannelConfigType)
                              }}
                            />
                          ) : (
                            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '1rem 1.5rem' }}>
                              {Object.entries(editingConfig).map(([key, value]) => {
                                if (typeof value === 'object' && value !== null) {
                                  // 嵌套对象展开
                                  return Object.entries(value as Record<string, unknown>).map(([subKey, subVal]) => (
                                    <div key={`${key}.${subKey}`} className="form-group" style={{ marginBottom: 0 }}>
                                      <label style={{ fontSize: '0.8125rem', fontWeight: 500, color: 'var(--text-secondary)', marginBottom: '0.375rem', display: 'block' }}>
                                        {key}.{subKey}
                                      </label>
                                      {typeof subVal === 'boolean' ? (
                                        <label className="toggle-switch">
                                          <input
                                            type="checkbox"
                                            aria-label={`${key}.${subKey}`}
                                            checked={subVal}
                                            onChange={(e) => setEditingConfig(setNestedValue(editingConfig!, `${key}.${subKey}`, e.target.checked))}
                                          />
                                          <span className="toggle-track" />
                                        </label>
                                      ) : <input
                                        className="input"
                                        type={subKey.includes('secret') || subKey.includes('token') || subKey.includes('password') ? 'password' : 'text'}
                                        value={String(subVal ?? '')}
                                        onChange={(e) => {
                                          if (!editingConfig) return
                                          setEditingConfig(setNestedValue(editingConfig, `${key}.${subKey}`, e.target.value))
                                        }}
                                      />}
                                    </div>
                                  ))
                                }
                                return (
                                  <div key={key} className="form-group" style={{ marginBottom: 0 }}>
                                    <label style={{ fontSize: '0.8125rem', fontWeight: 500, color: 'var(--text-secondary)', marginBottom: '0.375rem', display: 'block' }}>
                                      {key}
                                    </label>
                                    {typeof value === 'boolean' ? (
                                      <div style={{ display: 'flex', alignItems: 'center', gap: '0.625rem' }}>
                                        <label className="toggle-switch">
                                          <input
                                            type="checkbox"
                                            checked={value}
                                            onChange={(e) => setEditingConfig(setNestedValue(editingConfig!, key, e.target.checked))}
                                          />
                                          <span className="toggle-track" />
                                        </label>
                                      </div>
                                    ) : (
                                      <input
                                        className="input"
                                        type={key.includes('secret') || key.includes('token') || key.includes('password') ? 'password' : 'text'}
                                        value={String(value ?? '')}
                                        onChange={(e) => setEditingConfig(setNestedValue(editingConfig!, key, e.target.value))}
                                      />
                                    )}
                                  </div>
                                )
                              })}
                            </div>
                          )}
                          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '0.625rem', marginTop: '1.25rem', paddingTop: '1rem', borderTop: '1px solid var(--border)' }}>
                            <Button variant="secondary" onClick={() => setEditingConfig(config)}>{t('config.item.reset')}</Button>
                            <Button variant="primary" onClick={handleSaveRuntimeConfig} disabled={saving}>
                              {saving ? t('config.item.saving') : t('config.item.save')}
                            </Button>
                          </div>
                        </>
                      ) : schema && Object.keys(schema.properties ?? {}).length > 0 ? (
                        <>
                          {/* 模块未运行：根据 config_schema 编辑启动配置 */}
                          <p style={{ fontSize: '0.75rem', color: 'var(--text-muted)', marginBottom: '1rem' }}>
                            {t('config.item.stoppedEditHint')}
                          </p>
                          <SchemaForm
                            schema={schema}
                            values={editingLocalConfig}
                            onChange={(key, value) => setEditingLocalConfig((prev) => ({ ...prev, [key]: value }))}
                          />
                          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '0.625rem', marginTop: '1.25rem', paddingTop: '1rem', borderTop: '1px solid var(--border)' }}>
                            <Button variant="secondary" onClick={() => setEditingLocalConfig(localConfig)}>{t('config.item.reset')}</Button>
                            <Button variant="primary" onClick={handleSaveLocalConfig} disabled={saving}>
                              {saving ? t('config.item.saving') : t('config.item.save')}
                            </Button>
                          </div>
                        </>
                      ) : (
                        <p style={{ fontSize: '0.8125rem', color: 'var(--text-muted)' }}>
                          {t('config.item.notRunningUnavailable')}
                        </p>
                      )}
                    </div>
                  )}
                </div>
              )
            })
          )}
        </div>
      </div>
    </MainLayout>
  )
}
