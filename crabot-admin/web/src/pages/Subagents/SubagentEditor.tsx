import React, { useState, useEffect } from 'react'
import { useTranslation } from 'react-i18next'
import i18n from '../../i18n'
import { Button } from '../../components/Common/Button'
import { Modal } from '../../components/Common/Modal'
import { Tooltip } from '../../components/Common/Tooltip'
import { subagentService } from '../../services/subagent'
import { providerService } from '../../services/provider'
import { mcpService } from '../../services/mcp'
import { skillService } from '../../services/skill'
import type {
  SubAgentRegistryEntry,
  BuiltinCapabilities,
  ModelRole,
  ModelInfo,
} from '../../types'
import { isValidSubagentName, getWhenToUseExampleTemplate, getRoleBoundaryTemplate } from './utils'
import { useToast } from '../../contexts/ToastContext'

type TabKey = 'basic' | 'when_to_use' | 'workflow' | 'model' | 'capabilities' | 'whitelist'
const TAB_KEYS: ReadonlyArray<TabKey> = ['basic', 'when_to_use', 'workflow', 'model', 'capabilities', 'whitelist']

type FormState = {
  name: string
  description: string
  enabled: boolean
  when_to_use: string
  role: string
  workflow: string
  deliverables: string
  verification: string
  model_mode: 'role' | 'specific'
  model_role: ModelRole
  provider_id: string
  model_id: string
  builtin_capabilities: BuiltinCapabilities
  allowed_mcp_server_ids: string[]
  allowed_skill_ids: string[]
  max_turns: number
  hook_preset: string
}

const DEFAULT_FORM: FormState = {
  name: '',
  description: '',
  enabled: true,
  when_to_use: '',
  role: '',
  workflow: '',
  deliverables: '',
  verification: '',
  model_mode: 'role',
  model_role: 'cost_effective',
  provider_id: '',
  model_id: '',
  builtin_capabilities: {
    file_system: true,
    shell: true,
    task_intel: true,
    crab_memory: false,
    crab_messaging: false,
  },
  allowed_mcp_server_ids: [],
  allowed_skill_ids: [],
  max_turns: 20,
  hook_preset: '',
}

function entryToForm(entry: SubAgentRegistryEntry): FormState {
  return {
    name: entry.name,
    description: entry.description,
    enabled: entry.enabled,
    when_to_use: entry.when_to_use,
    role: entry.role,
    workflow: entry.workflow,
    deliverables: entry.deliverables,
    verification: entry.verification ?? '',
    model_mode: entry.model_role !== null ? 'role' : 'specific',
    model_role: entry.model_role ?? 'cost_effective',
    provider_id: entry.provider_id ?? '',
    model_id: entry.model_id ?? '',
    builtin_capabilities: {
      ...entry.builtin_capabilities,
      crab_memory: false,
      crab_messaging: false,
    },
    allowed_mcp_server_ids: entry.allowed_mcp_server_ids,
    allowed_skill_ids: entry.allowed_skill_ids,
    max_turns: entry.max_turns,
    hook_preset: entry.hook_preset ?? '',
  }
}

function formToPayload(form: FormState): Partial<SubAgentRegistryEntry> {
  return {
    name: form.name,
    description: form.description,
    enabled: form.enabled,
    when_to_use: form.when_to_use,
    role: form.role,
    workflow: form.workflow,
    deliverables: form.deliverables,
    verification: form.verification || undefined,
    provider_id: form.model_mode === 'specific' ? (form.provider_id || null) : null,
    model_id: form.model_mode === 'specific' ? (form.model_id || null) : null,
    model_role: form.model_mode === 'role' ? form.model_role : null,
    builtin_capabilities: {
      ...form.builtin_capabilities,
      crab_memory: false,
      crab_messaging: false,
    },
    allowed_mcp_server_ids: form.allowed_mcp_server_ids,
    allowed_skill_ids: form.allowed_skill_ids,
    max_turns: form.max_turns,
    hook_preset: form.hook_preset || undefined,
  }
}

export interface SubagentEditorProps {
  mode: 'create' | 'edit'
  entry: SubAgentRegistryEntry | null
  onClose: () => void
  onSaved: () => void
}

export const SubagentEditor: React.FC<SubagentEditorProps> = ({ mode, entry, onClose, onSaved }) => {
  const { t } = useTranslation('agents')
  const toast = useToast()
  const [tab, setTab] = useState<TabKey>('basic')
  const [form, setForm] = useState<FormState>(() => entry ? entryToForm(entry) : DEFAULT_FORM)
  const [saving, setSaving] = useState(false)

  const nameInvalid = form.name !== '' && !isValidSubagentName(form.name)
  const builtinRenameWarning = mode === 'edit' && entry?.is_builtin === true && form.name !== entry.name

  const handleSave = async () => {
    if (nameInvalid || form.name === '') {
      toast.error(t('subagents.editor.invalidNameToast'))
      return
    }
    setSaving(true)
    try {
      const payload = formToPayload(form)
      if (mode === 'create') {
        await subagentService.create(payload as never)
        toast.success(t('subagents.editor.created', { name: form.name }))
      } else if (entry) {
        await subagentService.update(entry.id, payload)
        toast.success(t('subagents.editor.updated', { name: form.name }))
      }
      onSaved()
    } catch (err) {
      toast.error(t('subagents.editor.saveFailed', { error: err instanceof Error ? err.message : String(err) }))
    } finally {
      setSaving(false)
    }
  }

  return (
    <Modal
      open
      onClose={saving ? () => {} : onClose}
      size="lg"
      title={mode === 'create' ? t('subagents.editor.createTitle') : t('subagents.editor.editTitle', { name: entry?.name ?? '' })}
      dismissOnBackdrop={!saving}
      dismissOnEscape={!saving}
      contentClassName="subagent-editor"
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={saving}>{t('subagents.editor.cancel')}</Button>
          <Button
            variant="primary"
            onClick={() => void handleSave()}
            disabled={saving || nameInvalid || form.name === ''}
          >
            {saving ? t('subagents.editor.saving') : t('subagents.editor.save')}
          </Button>
        </>
      }
    >
      <div className="subagent-editor__tabs" role="tablist">
        {TAB_KEYS.map((key) => (
          <button
            key={key}
            type="button"
            role="tab"
            aria-selected={tab === key}
            className={`subagent-editor__tab${tab === key ? ' subagent-editor__tab--active' : ''}`}
            onClick={() => setTab(key)}
          >
            {t(`subagents.editor.tabs.${key}`)}
          </button>
        ))}
      </div>

      <div className="subagent-editor__panel">
        {tab === 'basic' && (
          <BasicTab
            form={form}
            setForm={setForm}
            nameInvalid={nameInvalid}
            builtinRenameWarning={!!builtinRenameWarning}
          />
        )}
        {tab === 'when_to_use' && <WhenToUseTab form={form} setForm={setForm} />}
        {tab === 'workflow' && <WorkflowTab form={form} setForm={setForm} />}
        {tab === 'model' && <ModelTab form={form} setForm={setForm} />}
        {tab === 'capabilities' && <CapabilitiesTab form={form} setForm={setForm} />}
        {tab === 'whitelist' && <WhitelistTab form={form} setForm={setForm} />}
      </div>
    </Modal>
  )
}

// ============ Tab 子组件 ============

const BasicTab: React.FC<{
  form: FormState
  setForm: React.Dispatch<React.SetStateAction<FormState>>
  nameInvalid: boolean
  builtinRenameWarning: boolean
}> = ({ form, setForm, nameInvalid, builtinRenameWarning }) => {
  const { t } = useTranslation('agents')
  return (
  <div>
    <label style={{ display: 'block', marginBottom: 12 }}>
      <span>{t('subagents.editor.basic.name')}</span>
      <input
        aria-label={t('subagents.editor.basic.name')}
        type="text"
        value={form.name}
        onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))}
        style={{ width: '100%', padding: '6px 8px', fontFamily: 'var(--font-mono)' }}
      />
      {nameInvalid && (
        <div style={{ color: 'var(--error)', fontSize: 12 }}>
          {t('subagents.editor.basic.nameInvalid')}
        </div>
      )}
      {builtinRenameWarning && (
        <div style={{ color: 'var(--warning-text)', fontSize: 12, marginTop: 4 }}>
          {t('subagents.editor.basic.builtinRenameWarning')}
        </div>
      )}
      {form.name && !nameInvalid && (
        <div style={{ fontFamily: 'var(--font-mono)', color: 'var(--text-muted)', fontSize: 12, marginTop: 4 }}>
          {`delegate_task(subagent_type="${form.name}")`}
        </div>
      )}
    </label>
    <label style={{ display: 'block', marginBottom: 12 }}>
      <span>{t('subagents.editor.basic.description')}</span>
      <input
        type="text"
        value={form.description}
        onChange={(e) => setForm((f) => ({ ...f, description: e.target.value }))}
        style={{ width: '100%', padding: '6px 8px' }}
      />
    </label>
    <label style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
      <input
        type="checkbox"
        checked={form.enabled}
        onChange={(e) => setForm((f) => ({ ...f, enabled: e.target.checked }))}
      />
      <span>{t('subagents.editor.basic.enabled')}</span>
    </label>
  </div>
  )
}

const WhenToUseTab: React.FC<{
  form: FormState
  setForm: React.Dispatch<React.SetStateAction<FormState>>
}> = ({ form, setForm }) => {
  const { t } = useTranslation('agents')
  return (
  <div>
    <div
      style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}
    >
      <span>{t('subagents.editor.whenToUse.label')}</span>
      <Button
        onClick={() =>
          setForm((f) => ({
            ...f,
            when_to_use: f.when_to_use + (f.when_to_use ? '\n\n' : '') + getWhenToUseExampleTemplate(),
          }))
        }
      >
        {t('subagents.editor.whenToUse.insertTemplate')}
      </Button>
    </div>
    <textarea
      aria-label="when_to_use"
      value={form.when_to_use}
      onChange={(e) => setForm((f) => ({ ...f, when_to_use: e.target.value }))}
      style={{ width: '100%', height: 200, fontFamily: 'var(--font-mono)', padding: 8 }}
    />
  </div>
  )
}

const WorkflowTab: React.FC<{
  form: FormState
  setForm: React.Dispatch<React.SetStateAction<FormState>>
}> = ({ form, setForm }) => {
  const { t } = useTranslation('agents')
  return (
  <div>
    <div
      style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 4 }}
    >
      <span>{t('subagents.editor.workflow.roleLabel')}</span>
      <Button
        onClick={() =>
          setForm((f) => ({
            ...f,
            role: f.role + (f.role ? '\n' : '') + getRoleBoundaryTemplate(),
          }))
        }
      >
        {t('subagents.editor.workflow.insertBoundary')}
      </Button>
    </div>
    <textarea
      aria-label="role"
      value={form.role}
      onChange={(e) => setForm((f) => ({ ...f, role: e.target.value }))}
      style={{ width: '100%', height: 100, fontFamily: 'var(--font-mono)', padding: 8, marginBottom: 12 }}
    />
    <div>{t('subagents.editor.workflow.workflowLabel')}</div>
    <textarea
      aria-label="workflow"
      value={form.workflow}
      onChange={(e) => setForm((f) => ({ ...f, workflow: e.target.value }))}
      style={{ width: '100%', height: 150, fontFamily: 'var(--font-mono)', padding: 8, marginBottom: 12 }}
    />
    <div>{t('subagents.editor.workflow.deliverablesLabel')}</div>
    <textarea
      aria-label="deliverables"
      value={form.deliverables}
      onChange={(e) => setForm((f) => ({ ...f, deliverables: e.target.value }))}
      style={{ width: '100%', height: 100, fontFamily: 'var(--font-mono)', padding: 8, marginBottom: 12 }}
    />
    <div>{t('subagents.editor.workflow.verificationLabel')}</div>
    <textarea
      aria-label="verification"
      value={form.verification}
      onChange={(e) => setForm((f) => ({ ...f, verification: e.target.value }))}
      style={{ width: '100%', height: 100, fontFamily: 'var(--font-mono)', padding: 8 }}
    />
  </div>
  )
}

const ModelTab: React.FC<{
  form: FormState
  setForm: React.Dispatch<React.SetStateAction<FormState>>
}> = ({ form, setForm }) => {
  const { t } = useTranslation('agents')
  const [providers, setProviders] = useState<Array<{ id: string; name: string; models: ModelInfo[] }>>([])

  useEffect(() => {
    void providerService.listProviders().then((paginated) => {
      setProviders(paginated.items.map((p) => ({ id: p.id, name: p.name, models: p.models ?? [] })))
    })
  }, [])

  const selectedProvider = providers.find((p) => p.id === form.provider_id)
  const modelsForSelected = (selectedProvider?.models ?? []).filter((m) => m.type === 'llm')

  return (
    <div>
      <div style={{ marginBottom: 12 }}>
        <label style={{ display: 'block', marginBottom: 6 }}>
          <input
            type="radio"
            name="model_mode"
            aria-label={t('subagents.editor.model.useRoleDefaultAria')}
            checked={form.model_mode === 'role'}
            onChange={() =>
              setForm((f) => ({ ...f, model_mode: 'role', provider_id: '', model_id: '' }))
            }
          />
          <span style={{ marginLeft: 6 }}>{t('subagents.editor.model.useRoleDefaultLabel')}</span>
        </label>
        {form.model_mode === 'role' && (
          <div style={{ marginLeft: 24 }}>
            <select
              aria-label="model_role"
              value={form.model_role}
              onChange={(e) => setForm((f) => ({ ...f, model_role: e.target.value as ModelRole }))}
              style={{ padding: '4px 8px' }}
            >
              <option value="powerful">{t('subagents.editor.model.rolePowerful')}</option>
              <option value="cost_effective">{t('subagents.editor.model.roleCostEffective')}</option>
            </select>
            <span style={{ color: 'var(--text-muted)', marginLeft: 12, fontSize: 12 }}>
              {t('subagents.editor.model.roleHint')}
            </span>
          </div>
        )}
      </div>

      <div>
        <label style={{ display: 'block', marginBottom: 6 }}>
          <input
            type="radio"
            name="model_mode"
            aria-label={t('subagents.editor.model.specifyProviderAria')}
            checked={form.model_mode === 'specific'}
            onChange={() =>
              setForm((f) => ({ ...f, model_mode: 'specific', model_role: 'cost_effective' }))
            }
          />
          <span style={{ marginLeft: 6 }}>{t('subagents.editor.model.specifyProviderLabel')}</span>
        </label>
        {form.model_mode === 'specific' && (
          <div style={{ marginLeft: 24 }}>
            <select
              aria-label="provider_id"
              value={form.provider_id}
              onChange={(e) => setForm((f) => ({ ...f, provider_id: e.target.value, model_id: '' }))}
              style={{ padding: '4px 8px', marginRight: 8 }}
            >
              <option value="">{t('subagents.editor.model.selectProvider')}</option>
              {providers.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
            <select
              aria-label="model_id"
              value={form.model_id}
              onChange={(e) => setForm((f) => ({ ...f, model_id: e.target.value }))}
              style={{ padding: '4px 8px' }}
              disabled={!form.provider_id}
            >
              <option value="">{t('subagents.editor.model.selectModel')}</option>
              {modelsForSelected.map((m) => (
                <option key={m.model_id} value={m.model_id}>
                  {m.model_id}
                </option>
              ))}
            </select>
          </div>
        )}
      </div>
    </div>
  )
}

function capabilityTooltip(key: keyof BuiltinCapabilities): string {
  switch (key) {
    case 'file_system': return 'Read, Write, Edit, Glob, Grep'
    case 'shell': return 'Bash + Output, Kill, ListEntities'
    case 'task_intel': return 'search_traces, get_task_details, search_short_term'
    case 'crab_memory': return i18n.t('agents:subagents.editor.capabilities.tools.crab_memory')
    case 'crab_messaging': return i18n.t('agents:subagents.editor.capabilities.tools.crab_messaging')
  }
}

const DIRECT_CHILD_EXCLUDED_CRABOT_SKILL_NAMES = new Set([
  'tmp-page',
  'workspace-context-maintenance',
  'memory-graph-linking',
  'crabot-cli',
])

const CapabilitiesTab: React.FC<{
  form: FormState
  setForm: React.Dispatch<React.SetStateAction<FormState>>
}> = ({ form, setForm }) => {
  const { t } = useTranslation('agents')
  const toggle = (key: keyof BuiltinCapabilities) => {
    setForm((f) => ({
      ...f,
      builtin_capabilities: { ...f.builtin_capabilities, [key]: !f.builtin_capabilities[key] },
    }))
  }

  return (
    <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 20 }}>
      <div>
        <div style={{ color: 'var(--text-muted)', marginBottom: 8, fontSize: 12 }}>{t('subagents.editor.capabilities.commonGroup')}</div>
        {(['file_system', 'shell', 'task_intel'] as const).map((key) => (
          <label
            key={key}
            style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 6 }}
          >
            <input
              type="checkbox"
              aria-label={key}
              checked={form.builtin_capabilities[key]}
              onChange={() => toggle(key)}
            />
            <Tooltip content={capabilityTooltip(key)}>
              <span style={{ fontFamily: 'var(--font-mono)' }}>{key}</span>
            </Tooltip>
          </label>
        ))}
      </div>
      <div>
        <div style={{ color: 'var(--text-muted)', marginBottom: 8, fontSize: 12 }}>{t('subagents.editor.capabilities.fixedOffGroup')}</div>
        {/* 两项都由协议强制 false，下发时 Admin 也硬置 false。允许勾选只会制造无效配置。 */}
        {(['crab_memory', 'crab_messaging'] as const).map((key) => (
          <label
            key={key}
            style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 6, opacity: 0.55, cursor: 'not-allowed' }}
          >
            <input
              type="checkbox"
              aria-label={key}
              checked={false}
              disabled
              onChange={() => {}}
            />
            <Tooltip content={capabilityTooltip(key)}>
              <span style={{ fontFamily: 'var(--font-mono)' }}>{t('subagents.editor.capabilities.fixedOffSuffix', { key })}</span>
            </Tooltip>
          </label>
        ))}
      </div>
    </div>
  )
}

const WhitelistTab: React.FC<{
  form: FormState
  setForm: React.Dispatch<React.SetStateAction<FormState>>
}> = ({ form, setForm }) => {
  const { t } = useTranslation('agents')
  const [mcpOptions, setMcpOptions] = useState<Array<{ id: string; name: string }>>([])
  const [skillOptions, setSkillOptions] = useState<Array<{ id: string; name: string }>>([])

  useEffect(() => {
    void mcpService.list().then((list) => {
      setMcpOptions(list.filter((m) => m.enabled).map((m) => ({ id: m.id, name: m.name })))
    })
    void skillService.list().then((list) => {
      setSkillOptions(list
        .filter((s) => s.enabled && !DIRECT_CHILD_EXCLUDED_CRABOT_SKILL_NAMES.has(s.name))
        .map((s) => ({ id: s.id, name: s.name })))
    })
  }, [])

  // 白名单存 MCP server **name**，不是 id：运行时工具名是 mcp__<name>__*，agent 侧 subagent-tool-filter
  // 按 name 过滤；内置 server 的 id 还是每实例随机的（generateId），存 id 永远匹配不上。
  const toggleMcp = (name: string) =>
    setForm((f) => ({
      ...f,
      allowed_mcp_server_ids: f.allowed_mcp_server_ids.includes(name)
        ? f.allowed_mcp_server_ids.filter((x) => x !== name)
        : [...f.allowed_mcp_server_ids, name],
    }))

  const toggleSkill = (id: string) =>
    setForm((f) => ({
      ...f,
      allowed_skill_ids: f.allowed_skill_ids.includes(id)
        ? f.allowed_skill_ids.filter((x) => x !== id)
        : [...f.allowed_skill_ids, id],
    }))

  return (
    <div>
      <div style={{ marginBottom: 16 }}>
        <div style={{ marginBottom: 4 }}>{t('subagents.editor.whitelist.mcpTitle')}</div>
        {mcpOptions.length === 0 && (
          <div style={{ color: 'var(--text-muted)', fontSize: 12 }}>{t('subagents.editor.whitelist.mcpEmpty')}</div>
        )}
        {mcpOptions.map((m) => (
          <label
            key={m.id}
            style={{ display: 'inline-flex', alignItems: 'center', gap: 6, marginRight: 12 }}
          >
            <input
              type="checkbox"
              checked={form.allowed_mcp_server_ids.includes(m.name)}
              onChange={() => toggleMcp(m.name)}
            />
            <span>{m.name}</span>
          </label>
        ))}
      </div>
      <div style={{ marginBottom: 16 }}>
        <div style={{ marginBottom: 4 }}>{t('subagents.editor.whitelist.skillTitle')}</div>
        {skillOptions.length === 0 && (
          <div style={{ color: 'var(--text-muted)', fontSize: 12 }}>{t('subagents.editor.whitelist.skillEmpty')}</div>
        )}
        {skillOptions.map((s) => (
          <label
            key={s.id}
            style={{ display: 'inline-flex', alignItems: 'center', gap: 6, marginRight: 12 }}
          >
            <input
              type="checkbox"
              checked={form.allowed_skill_ids.includes(s.id)}
              onChange={() => toggleSkill(s.id)}
            />
            <span>{s.name}</span>
          </label>
        ))}
        {form.allowed_skill_ids.length === 0 && skillOptions.length > 0 && (
          <div style={{ color: 'var(--warning-text)', fontSize: 12, marginTop: 4 }}>
            {t('subagents.editor.whitelist.skillEmpty')}
          </div>
        )}
      </div>
      <label style={{ display: 'block' }}>
        <span>max_turns</span>
        <input
          type="number"
          value={form.max_turns}
          onChange={(e) => setForm((f) => ({ ...f, max_turns: Number(e.target.value) || 0 }))}
          style={{ width: 120, padding: '4px 8px', marginLeft: 8 }}
          min={1}
        />
      </label>
    </div>
  )
}
