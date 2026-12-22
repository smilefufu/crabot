import React, { useState, useEffect, useMemo } from 'react'
import { Link } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import { agentService } from '../../services/agent'
import { providerService } from '../../services/provider'
import { mcpService } from '../../services/mcp'
import { skillService } from '../../services/skill'
import { MainLayout } from '../../components/Layout/MainLayout'
import { Card } from '../../components/Common/Card'
import { Button } from '../../components/Common/Button'
import { Loading } from '../../components/Common/Loading'
import type {
  ModelProvider,
  LLMRoleRequirement,
  ModelSlotRef,
  SlotThinkingConfig,
  MCPServerRegistryEntry,
  SkillRegistryEntry,
  ExtraConfigSchema,
  VisibleWhenCondition,
} from '../../types'

function evaluateVisibleWhen(
  condition: VisibleWhenCondition | undefined,
  extra: Record<string, unknown>,
): boolean {
  if (!condition) return true
  if ('any_of' in condition) {
    return condition.any_of.some((k) => extra[k] === condition.equals)
  }
  return extra[condition.key] === condition.equals
}
import { useToast } from '../../contexts/ToastContext'

const DEFAULT_TIMEZONE_HINT = 'Asia/Shanghai'

const TIMEZONE_GROUP_DEFS: ReadonlyArray<{ groupKey: string; values: ReadonlyArray<string> }> = [
  {
    groupKey: 'asia',
    values: [
      'Asia/Shanghai',
      'Asia/Hong_Kong',
      'Asia/Taipei',
      'Asia/Singapore',
      'Asia/Tokyo',
      'Asia/Seoul',
      'Asia/Bangkok',
      'Asia/Kolkata',
      'Asia/Dubai',
    ],
  },
  {
    groupKey: 'americas',
    values: [
      'America/New_York',
      'America/Chicago',
      'America/Denver',
      'America/Los_Angeles',
      'America/Toronto',
      'America/Sao_Paulo',
    ],
  },
  {
    groupKey: 'europe',
    values: [
      'Europe/London',
      'Europe/Paris',
      'Europe/Berlin',
      'Europe/Moscow',
    ],
  },
  {
    groupKey: 'oceania',
    values: [
      'Australia/Sydney',
      'Pacific/Auckland',
    ],
  },
  {
    groupKey: 'other',
    values: ['UTC'],
  },
]

interface AgentUnifiedConfig {
  system_prompt: string
  timezone: string
  model_roles: Record<string, ModelSlotRef>
  /** 槽位思考强度（2026-08）；与 model_roles 独立，key 一致 */
  thinking: Record<string, SlotThinkingConfig>
  extra: Record<string, unknown>
}

/** 思考下拉选项值：'' 跟随默认；off~high 常用档；custom 自定义透传 */
type ThinkingSelectValue = '' | 'off' | 'low' | 'medium' | 'high' | 'custom'

/** 自定义值归一化：纯数字串 → number（数字 budget 仅 anthropic 支持，后端校验为准） */
function normalizeCustomThinking(raw: string): string | number {
  return /^\d+$/.test(raw) ? parseInt(raw, 10) : raw
}

function thinkingSelectValue(t: SlotThinkingConfig | undefined): ThinkingSelectValue {
  if (!t) return ''
  if (t.thinking_level) return t.thinking_level
  return 'custom'
}

export const AgentConfig: React.FC<{ profileOnly?: boolean }> = ({ profileOnly = false }) => {
  const { t } = useTranslation('agents')
  const toast = useToast()
  const [providers, setProviders] = useState<ModelProvider[]>([])
  const [llmRequirements, setLlmRequirements] = useState<LLMRoleRequirement[]>([])
  const [extraSchema, setExtraSchema] = useState<ExtraConfigSchema[]>([])
  const [allMCPServers, setAllMCPServers] = useState<MCPServerRegistryEntry[]>([])
  const [allSkills, setAllSkills] = useState<SkillRegistryEntry[]>([])
  const enabledMCPServers = useMemo(() => allMCPServers.filter(s => s.enabled), [allMCPServers])
  const enabledSkills = useMemo(() => allSkills.filter(s => s.enabled), [allSkills])
  const [config, setConfig] = useState<AgentUnifiedConfig>({
    system_prompt: '',
    timezone: '',
    model_roles: {},
    thinking: {},
    extra: {},
  })
  /** 全局默认 LLM provider id：slot 未覆盖模型时，思考下拉的 placeholder 按全局默认 format 提示 */
  const [globalDefaultProviderId, setGlobalDefaultProviderId] = useState<string | undefined>(undefined)
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    loadData()
  }, [])

  const loadData = async () => {
    try {
      setLoading(true)
      if (profileOnly) {
        const existing = await agentService.getConfig()
        setConfig(previous => ({ ...previous, system_prompt: existing.system_prompt || '' }))
        return
      }
      const [providersData, requirements, mcpServers, skills] = await Promise.all([
        providerService.listProviders(),
        agentService.getLLMRequirements(),
        mcpService.list(),
        skillService.list(),
      ])

      setProviders(providersData.items)
      setLlmRequirements(requirements.requirements)
      setExtraSchema(requirements.extra_schema || [])
      setAllMCPServers(mcpServers)
      setAllSkills(skills)

      // 全局默认仅用于思考下拉的 placeholder 提示：单独容错。它和 agent 配置共用 catch
      // 会让 placeholder 级失败把整个表单打回空初始值，此时点保存会把线上配置抹成空
      // （PR #127 review 意见 2）。
      providerService.getGlobalConfig()
        .then((globalConfig) => setGlobalDefaultProviderId(globalConfig.default_llm_provider_id))
        .catch(() => { /* placeholder 退化为通用提示 */ })
      try {
        const existingConfig = await agentService.getConfig()
        setConfig({
          system_prompt: existingConfig.system_prompt || '',
          timezone: existingConfig.timezone || '',
          model_roles: existingConfig.model_config || {},
          thinking: existingConfig.thinking || {},
          extra: existingConfig.extra || {},
        })
      } catch {
        // Agent config not available yet, use defaults
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : t('config.loadFailed'))
    } finally {
      setLoading(false)
    }
  }

  const handleSave = async () => {
    try {
      setSaving(true)
      if (profileOnly) {
        await agentService.updateConfig({ system_prompt: config.system_prompt })
        toast.success(t('config.profileSaved'))
        return
      }
      // 自定义思考值归一化 + 空值拦截（后端校验为准，这里只挡明显笔误）
      for (const [key, tCfg] of Object.entries(config.thinking)) {
        if (tCfg.thinking_custom !== undefined && typeof tCfg.thinking_custom === 'string' && tCfg.thinking_custom.trim() === '') {
          toast.error(t('config.customThinkingEmpty', { key }))
          setSaving(false)
          return
        }
      }
      const thinking = Object.fromEntries(
        Object.entries(config.thinking).map(([key, tCfg]) => [
          key,
          tCfg.thinking_custom !== undefined && typeof tCfg.thinking_custom === 'string'
            ? { thinking_custom: normalizeCustomThinking(tCfg.thinking_custom.trim()) }
            : tCfg,
        ])
      )
      await agentService.updateConfig({
        system_prompt: config.system_prompt,
        timezone: config.timezone || undefined,
        model_config: config.model_roles,
        thinking,
        extra: Object.keys(config.extra).length > 0 ? config.extra : undefined,
      })
      toast.success(t('config.agentSaved'))
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t('config.saveFailed'))
    } finally {
      setSaving(false)
    }
  }

  const handleProviderChange = (roleKey: string, providerId: string) => {
    const provider = providers.find((p) => p.id === providerId)
    if (provider) {
      const llmModels = provider.models.filter((m) => m.type === 'llm')
      const firstModel = llmModels.length > 0 ? llmModels[0] : provider.models[0]
      if (firstModel) {
        setConfig((prev) => ({
          ...prev,
          model_roles: {
            ...prev.model_roles,
            [roleKey]: {
              provider_id: providerId,
              model_id: firstModel.model_id,
            },
          },
        }))
      }
    }
  }

  const handleModelChange = (roleKey: string, modelId: string) => {
    setConfig((prev) => ({
      ...prev,
      model_roles: {
        ...prev.model_roles,
        [roleKey]: { ...prev.model_roles[roleKey], model_id: modelId },
      },
    }))
  }

  const getSelectedProvider = (roleKey: string): ModelProvider | undefined => {
    const roleConfig = config.model_roles[roleKey]
    if (!roleConfig) return undefined
    return providers.find((p) => p.id === roleConfig.provider_id)
  }

  // --- 槽位思考强度（2026-08） ---

  /** 该槽位生效 provider 的 format：槽位覆盖优先，回落全局默认；用于 placeholder/弱提示 */
  const effectiveFormat = (roleKey: string): string | undefined => {
    return getSelectedProvider(roleKey)?.format
      ?? providers.find((p) => p.id === globalDefaultProviderId)?.format
  }

  const thinkingPlaceholder = (roleKey: string): string => {
    switch (effectiveFormat(roleKey)) {
      case 'anthropic': return t('config.modelRoles.thinking.placeholderAnthropic')
      case 'openai': return t('config.modelRoles.thinking.placeholderOpenai')
      case 'openai-responses': return t('config.modelRoles.thinking.placeholderOpenai')
      case 'gemini': return t('config.modelRoles.thinking.placeholderGemini')
      default: return t('config.modelRoles.thinking.placeholderDefault')
    }
  }

  const handleThinkingChange = (roleKey: string, value: ThinkingSelectValue) => {
    setConfig((prev) => {
      const next = { ...prev.thinking }
      if (value === '') {
        delete next[roleKey]
      } else if (value === 'custom') {
        next[roleKey] = { thinking_custom: prev.thinking[roleKey]?.thinking_custom ?? '' }
      } else {
        next[roleKey] = { thinking_level: value }
      }
      return { ...prev, thinking: next }
    })
  }

  const handleCustomThinkingInput = (roleKey: string, raw: string) => {
    setConfig((prev) => ({
      ...prev,
      thinking: { ...prev.thinking, [roleKey]: { thinking_custom: raw } },
    }))
  }

  const configurableRoles = llmRequirements

  const llmProviders = providers.filter((p) => p.models.some((m) => m.type === 'llm'))

  if (loading) return <MainLayout><Loading /></MainLayout>

  return (
    <MainLayout>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '1.25rem' }}>
        <div>
          <h1 style={{ fontSize: '1.5rem', fontWeight: 700, letterSpacing: '-0.01em' }}>{profileOnly ? t('config.titleProfile') : t('config.titleFull')}</h1>
          <p style={{ color: 'var(--text-secondary)', fontSize: '0.8125rem', marginTop: '0.25rem' }}>
            {profileOnly ? t('config.subtitleProfile') : t('config.subtitleFull')}
          </p>
        </div>
        <Button variant="primary" onClick={handleSave} disabled={saving || !!error}>
          {saving ? t('config.savingButton') : t('config.saveButton')}
        </Button>
      </div>

      {error && <div className="error-message">{error}</div>}

      {/* System Prompt */}
      <Card>
        <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', marginBottom: '0.625rem' }}>
          <h3 style={{ fontSize: '0.9375rem', fontWeight: 600 }}>{t('config.personalityTitle')}</h3>
          <span style={{ fontSize: '0.75rem', color: 'var(--text-muted)' }}>{t('config.workflowBuiltinHint')}</span>
        </div>
        <textarea
          className="textarea"
          value={config.system_prompt}
          onChange={(e) => setConfig((prev) => ({ ...prev, system_prompt: e.target.value }))}
          rows={4}
          style={{ minHeight: '80px' }}
          placeholder={t('config.personalityPlaceholder')}
        />
        {!profileOnly && <div style={{ marginTop: '0.875rem' }}>
          <div style={{ display: 'flex', alignItems: 'baseline', gap: '0.5rem', marginBottom: '0.25rem' }}>
            <label style={{ fontWeight: 500, fontSize: '0.8125rem' }}>{t('config.timezone.label')}</label>
            <span style={{ color: 'var(--text-muted)', fontSize: '0.6875rem' }}>{t('config.timezone.hint')}</span>
          </div>
          <select
            className="select"
            value={config.timezone}
            onChange={(e) => setConfig((prev) => ({ ...prev, timezone: e.target.value }))}
          >
            <option value="">{t('config.timezone.defaultOption', { tz: DEFAULT_TIMEZONE_HINT })}</option>
            {TIMEZONE_GROUP_DEFS.map((group) => (
              <optgroup key={group.groupKey} label={t(`config.timezone.groups.${group.groupKey}`)}>
                {group.values.map((tz) => (
                  <option key={tz} value={tz}>{t(`config.timezone.labels.${tz}`)}</option>
                ))}
              </optgroup>
            ))}
          </select>
        </div>}
      </Card>

      {profileOnly && <p style={{ marginTop: 16, color: 'var(--text-secondary)' }}>{t('config.profileCapabilityHint')}</p>}
      {!profileOnly && <>
      {/* Model Roles */}
      <div style={{ marginTop: '1rem' }}>
        <Card>
          <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', marginBottom: '0.75rem' }}>
            <h3 style={{ fontSize: '0.9375rem', fontWeight: 600 }}>{t('config.modelRoles.title')}</h3>
            <span style={{ fontSize: '0.75rem', color: 'var(--text-muted)' }}>{t('config.modelRoles.hint')}</span>
          </div>
          {configurableRoles.length === 0 ? (
            <p style={{ color: 'var(--text-secondary)', fontSize: '0.8125rem' }}>{t('config.modelRoles.empty')}</p>
          ) : (
            <div style={{ display: 'grid', gap: '0.625rem' }}>
              {configurableRoles.map((role) => {
                const selectedProvider = getSelectedProvider(role.key)
                const llmModels = selectedProvider?.models.filter((m) => m.type === 'llm') || []
                return (
                  <div key={role.key} style={{
                    padding: '0.75rem',
                    background: 'var(--bg-secondary)',
                    borderRadius: '8px',
                    border: '1px solid var(--border)',
                  }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', marginBottom: '0.375rem' }}>
                      <span style={{ fontSize: '0.875rem', fontWeight: 600, color: 'var(--text-primary)' }}>{role.key}</span>
                      {role.required && <span style={{ color: 'var(--error)', fontSize: '0.75rem' }}>*</span>}
                      {!role.required && <span style={{ fontSize: '0.6875rem', color: 'var(--text-muted)', background: 'var(--surface-hover)', padding: '0.0625rem 0.375rem', borderRadius: '3px' }}>{t('config.modelRoles.optional')}</span>}
                      {role.recommended_capabilities && role.recommended_capabilities.length > 0 && (
                        <span style={{ fontSize: '0.6875rem', color: 'var(--primary)', background: 'var(--primary-subtle)', padding: '0.0625rem 0.375rem', borderRadius: '3px' }}>
                          {role.recommended_capabilities.join(' / ')}
                        </span>
                      )}
                    </div>
                    {role.description && (
                      <p style={{ color: 'var(--text-secondary)', fontSize: '0.75rem', marginBottom: '0.5rem', lineHeight: 1.4 }}>{role.description}</p>
                    )}
                    <div style={{ display: 'grid', gridTemplateColumns: llmModels.length > 0 ? '1fr 1fr 1fr' : '1fr 1fr', gap: '0.5rem' }}>
                      <div className="form-group" style={{ marginBottom: 0 }}>
                        <select
                          className="select"
                          value={config.model_roles[role.key]?.provider_id || ''}
                          onChange={(e) => {
                            if (e.target.value) {
                              handleProviderChange(role.key, e.target.value)
                            } else {
                              setConfig((prev) => {
                                const newRoles = { ...prev.model_roles }
                                delete newRoles[role.key]
                                return { ...prev, model_roles: newRoles }
                              })
                            }
                          }}
                        >
                          <option value="">{t('config.modelRoles.defaultOption')}</option>
                          {llmProviders.map((p) => (
                            <option key={p.id} value={p.id}>{p.name} [{p.format}]</option>
                          ))}
                        </select>
                      </div>
                      {llmModels.length > 0 ? (
                        <div className="form-group" style={{ marginBottom: 0 }}>
                          <select
                            className="select"
                            value={config.model_roles[role.key]?.model_id || ''}
                            onChange={(e) => handleModelChange(role.key, e.target.value)}
                          >
                            {llmModels.map((m) => (
                              <option key={m.model_id} value={m.model_id}>
                                {m.display_name}{m.supports_vision ? ' (Vision)' : ''}
                              </option>
                            ))}
                          </select>
                        </div>
                      ) : null}
                      <div className="form-group" style={{ marginBottom: 0 }}>
                        <select
                          className="select"
                          value={thinkingSelectValue(config.thinking[role.key])}
                          onChange={(e) => handleThinkingChange(role.key, e.target.value as ThinkingSelectValue)}
                        >
                          <option value="">{t('config.modelRoles.thinking.default')}</option>
                          <option value="off">{t('config.modelRoles.thinking.off')}</option>
                          <option value="low">{t('config.modelRoles.thinking.low')}</option>
                          <option value="medium">{t('config.modelRoles.thinking.medium')}</option>
                          <option value="high">{t('config.modelRoles.thinking.high')}</option>
                          <option value="custom">{t('config.modelRoles.thinking.custom')}</option>
                        </select>
                      </div>
                    </div>
                    {thinkingSelectValue(config.thinking[role.key]) === 'custom' && (
                      <div style={{ marginTop: '0.5rem' }}>
                        <input
                          className="input"
                          value={typeof config.thinking[role.key]?.thinking_custom === 'string'
                            ? (config.thinking[role.key].thinking_custom as string)
                            : config.thinking[role.key]?.thinking_custom !== undefined
                              ? String(config.thinking[role.key].thinking_custom)
                              : ''}
                          onChange={(e) => handleCustomThinkingInput(role.key, e.target.value)}
                          placeholder={thinkingPlaceholder(role.key)}
                        />
                        {typeof config.thinking[role.key]?.thinking_custom === 'string'
                          && /^\d+$/.test(config.thinking[role.key].thinking_custom as string)
                          && effectiveFormat(role.key) !== 'anthropic' && (
                          <div style={{ color: 'var(--warning)', fontSize: '0.6875rem', marginTop: '0.25rem' }}>
                            {t('config.modelRoles.thinking.numericBudgetWarning')}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                )
              })}
            </div>
          )}
        </Card>
      </div>

      {/* MCP Servers + Skills — read-only summary + link to mgmt */}
      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '1rem', marginTop: '1rem' }}>
        <Card>
          <div style={{ flex: 1 }}>
            <h3 style={{ fontSize: '0.9375rem', fontWeight: 600, marginBottom: '0.5rem' }}>
              {t('config.enabledMcp.title')}
            </h3>
            {enabledMCPServers.length === 0 ? (
              <p style={{ color: 'var(--text-secondary)', fontSize: '0.8125rem' }}>{t('config.enabledMcp.empty')}</p>
            ) : (
              <div>
                {enabledMCPServers.map((s) => (
                  <div
                    key={s.id}
                    style={{
                      padding: '0.5rem 0.75rem',
                      marginBottom: '0.25rem',
                      borderRadius: '0.375rem',
                      background: 'var(--surface-raised)',
                    }}
                  >
                    <strong style={{ fontSize: '0.875rem' }}>{s.name}</strong>
                    {s.is_builtin && (
                      <span style={{ marginLeft: '0.5rem', fontSize: '0.75rem', color: 'var(--primary-light)' }}>
                        {t('config.enabledMcp.builtinTag')}
                      </span>
                    )}
                    <span style={{ marginLeft: '0.5rem', color: 'var(--text-secondary)', fontSize: '0.8125rem' }}>
                      {s.description}
                    </span>
                  </div>
                ))}
              </div>
            )}
            <div style={{ marginTop: '0.75rem' }}>
              <Link to="/mcp-servers" style={{ color: 'var(--primary-light)', fontSize: '0.8125rem', textDecoration: 'none' }}>
                {t('config.enabledMcp.manageLink')}
              </Link>
            </div>
          </div>
        </Card>

        <Card>
          <div style={{ flex: 1 }}>
            <h3 style={{ fontSize: '0.9375rem', fontWeight: 600, marginBottom: '0.5rem' }}>
              {t('config.enabledSkills.title')}
            </h3>
            {enabledSkills.length === 0 ? (
              <p style={{ color: 'var(--text-secondary)', fontSize: '0.8125rem' }}>{t('config.enabledSkills.empty')}</p>
            ) : (
              <div>
                {enabledSkills.map((s) => (
                  <div
                    key={s.id}
                    style={{
                      padding: '0.5rem 0.75rem',
                      marginBottom: '0.25rem',
                      borderRadius: '0.375rem',
                      background: 'var(--surface-raised)',
                    }}
                  >
                    <strong style={{ fontSize: '0.875rem' }}>{s.name}</strong>
                    <span style={{ marginLeft: '0.5rem', color: 'var(--text-secondary)', fontSize: '0.8125rem' }}>
                      {s.description}
                    </span>
                  </div>
                ))}
              </div>
            )}
            <div style={{ marginTop: '0.75rem' }}>
              <Link to="/skills" style={{ color: 'var(--primary-light)', fontSize: '0.8125rem', textDecoration: 'none' }}>
                {t('config.enabledSkills.manageLink')}
              </Link>
            </div>
          </div>
        </Card>
      </div>

      {/* Extra Config */}
      {extraSchema.length > 0 && (
        <div style={{ marginTop: '1rem' }}>
          <Card>
            <h3 style={{ fontSize: '0.9375rem', fontWeight: 600, marginBottom: '0.625rem' }}>{t('config.extra.title')}</h3>
            <div style={{ display: 'grid', gap: '0.75rem' }}>
              {extraSchema.map((schema) => {
                const currentValue = config.extra[schema.key]
                const displayValue = currentValue ?? schema.default ?? ''

                // Evaluate visible_when — apply defaults for fields not yet touched
                const extraWithDefaults: Record<string, unknown> = { ...config.extra }
                for (const s of extraSchema) {
                  if (extraWithDefaults[s.key] === undefined && s.default !== undefined) {
                    extraWithDefaults[s.key] = s.default
                  }
                }
                if (!evaluateVisibleWhen(schema.visible_when, extraWithDefaults)) {
                  return null
                }

                return (
                  <div key={schema.key}>
                    <div style={{ display: 'flex', alignItems: 'baseline', gap: '0.5rem', marginBottom: '0.25rem' }}>
                      <label style={{ fontWeight: 500, fontSize: '0.8125rem' }}>{schema.title}</label>
                      {schema.default !== undefined && (
                        <span style={{ color: 'var(--text-muted)', fontSize: '0.6875rem' }}>
                          {t('config.extra.defaultValue', { value: String(schema.default) })}
                        </span>
                      )}
                    </div>
                    {schema.description && (
                      <p style={{ color: 'var(--text-secondary)', fontSize: '0.6875rem', marginBottom: '0.375rem' }}>{schema.description}</p>
                    )}
                    {schema.type === 'boolean' ? (
                      <label style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', cursor: 'pointer' }}>
                        <input
                          type="checkbox"
                          checked={displayValue === true || displayValue === 'true'}
                          onChange={(e) => setConfig((prev) => ({
                            ...prev,
                            extra: { ...prev.extra, [schema.key]: e.target.checked },
                          }))}
                        />
                        <span style={{ fontSize: '0.8125rem' }}>{displayValue ? t('config.extra.enabled') : t('config.extra.disabled')}</span>
                      </label>
                    ) : schema.type === 'select' && schema.options ? (
                      <div className="form-group" style={{ marginBottom: 0 }}>
                        <select
                          className="select"
                          value={String(displayValue)}
                          onChange={(e) => setConfig((prev) => ({
                            ...prev,
                            extra: { ...prev.extra, [schema.key]: e.target.value },
                          }))}
                        >
                          {schema.options.map((o) => (
                            <option key={o.value} value={o.value}>{o.label}</option>
                          ))}
                        </select>
                      </div>
                    ) : (
                      <input
                        className="input"
                        type={schema.type === 'number' ? 'number' : 'text'}
                        value={String(displayValue)}
                        onChange={(e) => {
                          const raw = e.target.value
                          const parsed = schema.type === 'number' ? (raw === '' ? '' : Number(raw)) : raw
                          setConfig((prev) => ({
                            ...prev,
                            extra: { ...prev.extra, [schema.key]: parsed },
                          }))
                        }}
                      />
                    )}
                  </div>
                )
              })}
            </div>
          </Card>
        </div>
      )}
      </>}
    </MainLayout>
  )
}
