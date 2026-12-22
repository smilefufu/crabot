import { storagePermissionFromFields } from '../../components/storage-permission-form'
import { StoragePermissionEditor } from '../../components/StoragePermissionEditor'
import React, { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Button } from '../../components/Common/Button'
import { Tooltip } from '../../components/Common/Tooltip'
import { useToast } from '../../contexts/ToastContext'
import { permissionTemplateService } from '../../services/permission-template'
import type { PermissionTemplate, ToolCategory, ToolAccessConfig, CliDomain, CliPerm, CliAccessConfig } from '../../types'
import { VISIBLE_TOOL_CATEGORIES, TOOL_CATEGORY_LABELS, CLI_DOMAINS, CLI_DOMAIN_LABELS, createCliAccessConfig, TOOL_ENTRY_EXPLANATIONS } from '../../types'

interface PermissionTemplateFormProps {
  template?: PermissionTemplate
  onSave: () => void
  onCancel: () => void
}

const DEFAULT_TOOL_ACCESS: ToolAccessConfig = {
  memory: false,
  messaging: false,
  task: false,
  mcp_skill: false,
  file_io: false,
  browser: false,
  shell: false,
  remote_exec: false,
  desktop: false,
}

interface FormState {
  name: string
  description: string
  tool_access: ToolAccessConfig
  cli_access: CliAccessConfig
  storage_enabled: boolean
  storage_all: boolean
  workspace_path: string
  storage_access: 'read' | 'readwrite'
  memory_scopes_text: string
}

function buildInitialState(template?: PermissionTemplate): FormState {
  if (!template) {
    return {
      name: '',
      description: '',
      tool_access: { ...DEFAULT_TOOL_ACCESS },
      cli_access: createCliAccessConfig('none'),
      storage_enabled: false,
      storage_all: false,
      workspace_path: '',
      storage_access: 'read',
      memory_scopes_text: '',
    }
  }
  return {
    name: template.name,
    description: template.description ?? '',
    tool_access: { ...template.tool_access },
    cli_access: { ...template.cli_access },
    storage_enabled: template.storage !== null,
    storage_all: !!template.storage && 'scope' in template.storage,
    workspace_path: template.storage && 'workspace_path' in template.storage ? template.storage.workspace_path : '',
    storage_access: template.storage?.access ?? 'read',
    memory_scopes_text: template.memory_scopes.join(', '),
  }
}

const labelStyle: React.CSSProperties = {
  display: 'block',
  marginBottom: '0.25rem',
  fontSize: '0.875rem',
  color: 'var(--text-secondary)',
  fontWeight: 500,
}

const hintStyle: React.CSSProperties = {
  fontSize: '0.75rem',
  color: 'var(--text-tertiary)',
  marginTop: '0.25rem',
}

export const PermissionTemplateForm: React.FC<PermissionTemplateFormProps> = ({
  template,
  onSave,
  onCancel,
}) => {
  const { t } = useTranslation('social')
  const toast = useToast()
  const isEdit = !!template
  const isSystem = template?.is_system ?? false
  const [form, setForm] = useState<FormState>(() => buildInitialState(template))
  const [saving, setSaving] = useState(false)

  const updateField = <K extends keyof FormState>(key: K, value: FormState[K]) => {
    setForm(prev => ({ ...prev, [key]: value }))
  }

  const toggleToolAccess = (category: ToolCategory) => {
    setForm(prev => ({
      ...prev,
      tool_access: {
        ...prev.tool_access,
        [category]: !prev.tool_access[category],
      },
    }))
  }

  const setCliAccess = (domain: CliDomain, value: CliPerm) => {
    setForm(prev => ({
      ...prev,
      cli_access: {
        ...prev.cli_access,
        [domain]: value,
      },
    }))
  }

  const handleSave = async () => {
    const name = form.name.trim()
    if (!name) {
      toast.error(t('permissions.form.nameRequired'))
      return
    }

    const storage = storagePermissionFromFields(form.storage_enabled, form.storage_all, form.workspace_path.trim(), form.storage_access)

    const memory_scopes = form.memory_scopes_text.trim()
      ? form.memory_scopes_text.split(',').map(s => s.trim()).filter(Boolean)
      : []

    setSaving(true)
    try {
      const payload = {
        name,
        description: form.description.trim() || undefined,
        tool_access: form.tool_access,
        cli_access: form.cli_access,
        storage,
        memory_scopes,
      }

      if (isEdit && template) {
        await permissionTemplateService.update(template.id, payload)
        toast.success(t('permissions.form.updated'))
      } else {
        await permissionTemplateService.create(payload)
        toast.success(t('permissions.form.created'))
      }
      onSave()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t('permissions.form.saveFailed'))
    } finally {
      setSaving(false)
    }
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '1.25rem' }}>
      <h3 style={{ fontWeight: 600, fontSize: '1.125rem', margin: 0 }}>
        {isEdit ? t('permissions.form.titleEdit') : t('permissions.form.titleCreate')}
      </h3>

      {isSystem && (
        <div style={{
          padding: '0.5rem 0.75rem',
          background: 'var(--warning-bg)',
          border: '1px solid var(--warning-border)',
          borderRadius: '6px',
          fontSize: '0.85rem',
          color: 'var(--warning-text)',
        }}>
          {t('permissions.form.systemReadonly')}
        </div>
      )}

      {/* Name */}
      <div>
        <label style={labelStyle}>{t('permissions.form.nameLabel')}</label>
        <input
          className="input"
          value={form.name}
          onChange={e => updateField('name', e.target.value)}
          placeholder={t('permissions.form.namePlaceholder')}
          disabled={isSystem}
        />
      </div>

      {/* Description */}
      <div>
        <label style={labelStyle}>{t('permissions.form.descriptionLabel')}</label>
        <input
          className="input"
          value={form.description}
          onChange={e => updateField('description', e.target.value)}
          placeholder={t('permissions.form.descriptionPlaceholder')}
          disabled={isSystem}
        />
      </div>

      {/* Tool Access */}
      <div>
        <label style={labelStyle}>{t('permissions.form.toolAccessLabel')}</label>
        <div style={{
          display: 'grid',
          gridTemplateColumns: '1fr 1fr',
          gap: '0.5rem',
          marginTop: '0.25rem',
        }}>
          {VISIBLE_TOOL_CATEGORIES.map(cat => {
            // desktop 仅 master_private 模板可启用，其他模板（系统或自定义）一律禁用
            const isDesktop = cat === 'desktop'
            const isMasterPrivate = template?.id === 'master_private'
            const disabled = isSystem || (isDesktop && !isMasterPrivate)
            const hint = isDesktop && !isMasterPrivate
              ? t('permissions.form.desktopMasterOnly')
              : TOOL_ENTRY_EXPLANATIONS[cat]
            return (
              <Tooltip key={cat} content={hint}>
              <label
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: '0.5rem',
                  padding: '0.5rem 0.75rem',
                  borderRadius: '6px',
                  background: 'var(--bg-secondary)',
                  cursor: disabled ? 'not-allowed' : 'pointer',
                  fontSize: '0.875rem',
                  opacity: disabled && !isSystem ? 0.6 : 1,
                }}
              >
                <input
                  type="checkbox"
                  checked={form.tool_access[cat]}
                  onChange={() => toggleToolAccess(cat)}
                  disabled={disabled}
                  style={{ accentColor: 'var(--primary)' }}
                />
                {TOOL_CATEGORY_LABELS[cat]}
              </label>
              </Tooltip>
            )
          })}
        </div>
      </div>

      {/* CLI Access */}
      <div>
        <label style={labelStyle}>{t('permissions.form.cliAccessLabel')}</label>
        <div style={{ ...hintStyle, marginBottom: '0.5rem' }}>
          {t('permissions.form.cliAccessHint')}
        </div>
        <div style={{
          display: 'grid',
          gridTemplateColumns: '1fr 1fr',
          gap: '0.5rem',
          marginTop: '0.25rem',
        }}>
          {CLI_DOMAINS.map(domain => (
            <label
              key={domain}
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: '0.5rem',
                padding: '0.5rem 0.75rem',
                borderRadius: '6px',
                background: 'var(--bg-secondary)',
                fontSize: '0.875rem',
              }}
            >
              <span style={{ flex: 1 }}>{CLI_DOMAIN_LABELS[domain]}</span>
              <select
                className="input"
                style={{ width: '7rem' }}
                value={form.cli_access[domain]}
                onChange={e => setCliAccess(domain, e.target.value as CliPerm)}
                disabled={isSystem}
              >
                <option value="none">none</option>
                <option value="read">read</option>
                <option value="write">write</option>
              </select>
            </label>
          ))}
        </div>
      </div>

      {/* Storage */}
      <div style={hintStyle}>{t('permissions.form.storageHint')}</div>
      <StoragePermissionEditor value={storagePermissionFromFields(form.storage_enabled, form.storage_all, form.workspace_path, form.storage_access)}
        disabled={isSystem} onChange={storage => setForm({ ...form, storage_enabled: !!storage, storage_all: !!storage && 'scope' in storage,
          workspace_path: storage && 'workspace_path' in storage ? storage.workspace_path : form.workspace_path, storage_access: storage?.access ?? form.storage_access })} />

      {/* Memory Scopes */}
      <div>
        <label style={labelStyle}>{t('permissions.form.memoryScopesLabel')}</label>
        <input
          className="input"
          value={form.memory_scopes_text}
          onChange={e => updateField('memory_scopes_text', e.target.value)}
          placeholder={t('permissions.form.memoryScopesPlaceholder')}
          disabled={isSystem}
        />
        <div style={hintStyle}>{t('permissions.form.memoryScopesHint')}</div>
      </div>

      {/* Actions */}
      {!isSystem && (
        <div style={{ display: 'flex', gap: '0.75rem', marginTop: '0.5rem' }}>
          <Button variant="primary" onClick={handleSave} disabled={saving}>
            {saving ? t('permissions.form.saving') : t('permissions.form.save')}
          </Button>
          <Button variant="secondary" onClick={onCancel}>{t('permissions.form.cancel')}</Button>
        </div>
      )}

      {isSystem && (
        <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
          <Button variant="secondary" onClick={onCancel}>{t('permissions.form.close')}</Button>
        </div>
      )}
    </div>
  )
}
