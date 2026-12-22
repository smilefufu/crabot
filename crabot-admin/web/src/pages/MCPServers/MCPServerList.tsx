import React, { useState, useEffect } from 'react'
import { Link } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import { computerUseService, desktopStatusText, type ComputerUseSetupStatus } from '../../services/computerUse'
import { mcpService } from '../../services/mcp'
import { MainLayout } from '../../components/Layout/MainLayout'
import { Card } from '../../components/Common/Card'
import { Button } from '../../components/Common/Button'
import { Input } from '../../components/Common/Input'
import { Select } from '../../components/Common/Select'
import { Loading } from '../../components/Common/Loading'
import type { MCPServerRegistryEntry } from '../../types'
import { useToast } from '../../contexts/ToastContext'

type FormData = {
  name: string
  command: string
  args: string
  description: string
  managed_runtime: 'auto' | 'custom' | 'python' | 'node'
  install_method: MCPServerRegistryEntry['install_method'] | ''
}

const EMPTY_FORM: FormData = {
  name: '',
  command: '',
  args: '',
  description: '',
  managed_runtime: 'auto',
  install_method: '',
}

type CreateTab = 'manual' | 'json'

export const MCPServerList: React.FC = () => {
  const { t } = useTranslation('agents')
  const toast = useToast()
  const [servers, setServers] = useState<MCPServerRegistryEntry[]>([])
  const [loading, setLoading] = useState(true)
  const [pausedServers, setPausedServers] = useState<string[] | null>(null)
  const [reconnectingId, setReconnectingId] = useState<string | null>(null)
  const [desktop, setDesktop] = useState<ComputerUseSetupStatus | null>(null)
  const [showForm, setShowForm] = useState(false)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [form, setForm] = useState<FormData>(EMPTY_FORM)
  const [saving, setSaving] = useState(false)
  const [createTab, setCreateTab] = useState<CreateTab>('manual')
  const [jsonInput, setJsonInput] = useState('')
  const [jsonParsed, setJsonParsed] = useState<Array<{ name: string; command: string }> | null>(null)

  useEffect(() => {
    load()
  }, [])

  const load = async () => {
    try {
      setLoading(true)
      const [next, callStatus] = await Promise.all([mcpService.list(), mcpService.callStatus().catch(() => null)])
      setServers(next)
      setPausedServers(callStatus?.paused_server_ids ?? null)
      if (next.some(server => server.name === 'computer-use')) setDesktop(await computerUseService.status().catch(() => null))
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t('mcp.loadFailed'))
    } finally {
      setLoading(false)
    }
  }

  const openCreate = () => {
    setEditingId(null)
    setForm(EMPTY_FORM)
    setCreateTab('manual')
    setJsonInput('')
    setJsonParsed(null)
    setShowForm(true)
  }

  const openEdit = (s: MCPServerRegistryEntry) => {
    setEditingId(s.id)
    setForm({
      name: s.name,
      command: s.command,
      args: (s.args ?? []).join(' '),
      description: s.description ?? '',
      managed_runtime: s.managed_runtime ?? 'custom',
      install_method: s.install_method ?? '',
    })
    setCreateTab('manual')
    setShowForm(true)
  }

  const handleSave = async () => {
    if (!form.name.trim() || !form.command.trim()) {
      toast.error(t('mcp.nameAndCommandRequired'))
      return
    }
    setSaving(true)
    try {
      const args = form.args.trim() ? form.args.trim().split(/\s+/) : undefined
      const payload = {
        name: form.name.trim(),
        command: form.command.trim(),
        managed_runtime: form.managed_runtime === 'auto' ? undefined : form.managed_runtime === 'custom' ? null : form.managed_runtime,
        args,
        description: form.description.trim() || undefined,
        install_method: (form.install_method || undefined) as MCPServerRegistryEntry['install_method'],
      }
      if (editingId) {
        await mcpService.update(editingId, payload)
        toast.success(t('mcp.updated'))
      } else {
        await mcpService.create(payload)
        toast.success(t('mcp.created'))
      }
      setShowForm(false)
      await load()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t('mcp.saveFailed'))
    } finally {
      setSaving(false)
    }
  }

  const handleParseJson = () => {
    try {
      const parsed = JSON.parse(jsonInput)
      const preview: Array<{ name: string; command: string }> = []
      if (parsed.mcpServers && typeof parsed.mcpServers === 'object') {
        for (const [name, cfg] of Object.entries(parsed.mcpServers as Record<string, { command?: string }>)) {
          if (cfg.command) preview.push({ name, command: cfg.command })
        }
      } else if (typeof parsed.command === 'string') {
        const parts = parsed.command.split(/[\s/\\]/)
        preview.push({ name: parts[parts.length - 1] || 'mcp-server', command: parsed.command })
      } else {
        toast.error(t('mcp.unrecognizedJson'))
        return
      }
      setJsonParsed(preview)
    } catch {
      toast.error(t('mcp.invalidJson'))
    }
  }

  const handleImportJson = async () => {
    if (!jsonInput.trim()) {
      toast.error(t('mcp.pasteJsonPrompt'))
      return
    }
    if (!jsonParsed) {
      handleParseJson()
      return
    }
    const commandList = jsonParsed.map(p => `• ${p.name}: ${p.command}`).join('\n')
    if (!confirm(t('mcp.confirmImportJson', { list: commandList }))) return
    setSaving(true)
    try {
      const result = await mcpService.importFromJson(jsonInput)
      toast.success(t('mcp.importedCount', { count: result.count }))
      setShowForm(false)
      setJsonInput('')
      setJsonParsed(null)
      await load()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t('mcp.importFailed'))
    } finally {
      setSaving(false)
    }
  }

  const handleToggle = async (s: MCPServerRegistryEntry) => {
    if (!s.can_disable && s.enabled) {
      toast.error(t('mcp.cannotDisable'))
      return
    }
    try {
      await mcpService.update(s.id, { enabled: !s.enabled })
      await load()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t('mcp.actionFailed'))
    }
  }

  const handleDelete = async (s: MCPServerRegistryEntry) => {
    if (s.is_builtin) {
      toast.error(t('mcp.cannotDeleteBuiltin'))
      return
    }
    if (!confirm(t('mcp.confirmDelete', { name: s.name }))) return
    try {
      await mcpService.delete(s.id)
      toast.success(t('mcp.deleted'))
      await load()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t('mcp.deleteFailed'))
    }
  }

  const reconnect = async (server: MCPServerRegistryEntry) => {
    if (reconnectingId || !window.confirm(t('mcp.confirmReconnect', { name: server.name }))) return
    setReconnectingId(server.id)
    try {
      const result = await mcpService.restart(server.id)
      if (result.restarted && result.status === 'connected') {
        toast.success(t('mcp.reconnected'))
        await load()
      } else {
        toast.error(result.error ?? t('mcp.reconnectFailed'))
      }
    } catch {
      toast.error(t('mcp.reconnectUnconfirmed'))
    } finally {
      setReconnectingId(null)
    }
  }

  if (loading) return <MainLayout><Loading /></MainLayout>

  const installMethods = [
    { value: '', label: t('mcp.installMethodUnspecified') },
    { value: 'npm', label: 'npm' },
    { value: 'pip', label: 'pip' },
    { value: 'binary', label: 'binary' },
    { value: 'local', label: 'local' },
  ]

  return (
    <MainLayout>
      <header className="page-header">
        <h1 className="page-header__title">{t('mcp.title')}</h1>
        <div className="page-header__actions">
          <Button variant="secondary" disabled={reconnectingId !== null} onClick={() => void load()}>{t('mcp.refreshStatus')}</Button>
          <Button variant="primary" onClick={openCreate}>{t('mcp.addServer')}</Button>
        </div>
      </header>

      {pausedServers === null && servers.length > 0 && (
        <p className="mcp-row__desc" role="status">{t('mcp.callStatusUnavailable')}</p>
      )}

      {showForm && (
        <div className="mcp-form-wrapper">
          <Card>
            <h3 className="mcp-form__title">
              {editingId ? t('mcp.editServer') : t('mcp.addServer')}
            </h3>

            {!editingId && (
              <div className="tabs-strip" role="tablist">
                <button
                  type="button"
                  role="tab"
                  aria-selected={createTab === 'manual'}
                  className={`tabs-strip__tab${createTab === 'manual' ? ' tabs-strip__tab--active' : ''}`}
                  onClick={() => setCreateTab('manual')}
                >{t('mcp.form.tabManual')}</button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={createTab === 'json'}
                  className={`tabs-strip__tab${createTab === 'json' ? ' tabs-strip__tab--active' : ''}`}
                  onClick={() => setCreateTab('json')}
                >{t('mcp.form.tabJson')}</button>
              </div>
            )}

            {createTab === 'manual' && (
              <div className="mcp-form__grid">
                <Input
                  label={t('mcp.form.name')}
                  value={form.name}
                  onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))}
                  placeholder="e.g. filesystem"
                />
                <Input
                  label={t('mcp.form.command')}
                  value={form.command}
                  onChange={(e) => setForm((f) => ({ ...f, command: e.target.value }))}
                  placeholder="e.g. npx @modelcontextprotocol/server-filesystem"
                />
                <Input
                  label={t('mcp.form.args')}
                  value={form.args}
                  onChange={(e) => setForm((f) => ({ ...f, args: e.target.value }))}
                  placeholder="e.g. /path/to/dir"
                />
                <Input
                  label={t('mcp.form.description')}
                  value={form.description}
                  onChange={(e) => setForm((f) => ({ ...f, description: e.target.value }))}
                />
                <Select
                  label={t('mcp.form.runtime')}
                  value={form.managed_runtime}
                  onChange={(e) => setForm((f) => ({ ...f, managed_runtime: e.target.value as FormData['managed_runtime'] }))}
                  options={[
                    ...(!editingId ? [{ value: 'auto', label: t('mcp.form.runtimeAuto') }] : []),
                    { value: 'node', label: t('mcp.form.runtimeNode') },
                    { value: 'python', label: t('mcp.form.runtimePython') },
                    { value: 'custom', label: t('mcp.form.runtimeCustom') },
                  ]}
                />
                <Select
                  label={t('mcp.form.installMethod')}
                  value={form.install_method ?? ''}
                  onChange={(e) => setForm((f) => ({ ...f, install_method: e.target.value as FormData['install_method'] }))}
                  options={installMethods}
                />
                <div className="mcp-form__actions">
                  <Button variant="primary" onClick={handleSave} disabled={saving}>
                    {saving ? t('mcp.form.saving') : t('mcp.form.save')}
                  </Button>
                  <Button variant="secondary" onClick={() => setShowForm(false)}>{t('mcp.form.cancel')}</Button>
                </div>
              </div>
            )}

            {createTab === 'json' && (
              <div className="mcp-form__grid">
                <div className="form-group">
                  <label className="form-label" htmlFor="mcp-json-input">
                    {t('mcp.form.jsonLabel')}
                  </label>
                  <textarea
                    id="mcp-json-input"
                    className="input mcp-form__json-input"
                    value={jsonInput}
                    onChange={(e) => { setJsonInput(e.target.value); setJsonParsed(null) }}
                    rows={8}
                    placeholder={'{\n  "mcpServers": {\n    "filesystem": {\n      "command": "npx",\n      "args": ["-y", "@modelcontextprotocol/server-filesystem", "/tmp"]\n    }\n  }\n}'}
                  />
                </div>
                {jsonParsed && (
                  <div className="mcp-form__preview" role="status">
                    <div className="mcp-form__preview-title">
                      {t('mcp.form.jsonPreviewTitle', { count: jsonParsed.length })}
                    </div>
                    {jsonParsed.map((p, i) => (
                      <div key={i} className="mcp-form__preview-row">
                        • {p.name}: <code>{p.command}</code>
                      </div>
                    ))}
                  </div>
                )}
                <div className="mcp-form__actions">
                  <Button variant="secondary" onClick={handleParseJson}>{t('mcp.form.parsePreview')}</Button>
                  <Button variant="primary" onClick={handleImportJson} disabled={saving}>
                    {saving ? t('mcp.form.importing') : t('mcp.form.confirmImport')}
                  </Button>
                  <Button variant="secondary" onClick={() => setShowForm(false)}>{t('mcp.form.cancel')}</Button>
                </div>
              </div>
            )}
          </Card>
        </div>
      )}

      {servers.length === 0 ? (
        <Card>
          <p className="empty-state__text">{t('mcp.empty')}</p>
        </Card>
      ) : (
        <div className="mcp-list">
          {servers.map((s) => (
            <Card key={s.id}>
              <div className="mcp-row">
                <div className="mcp-row__info">
                  <div className="mcp-row__header">
                    <span className="mcp-row__name">{s.name === 'computer-use' && desktop?.standard ? t('mcp.computerUseName') : s.name}</span>
                    {s.is_builtin && <span className="tag tag--info">{t('mcp.badgeBuiltin')}</span>}
                    {s.is_essential && <span className="tag tag--primary">{t('mcp.badgeEssential')}</span>}
                    <span className={`tag ${s.enabled ? 'tag--success' : ''}`}>
                      {s.enabled ? t('mcp.statusEnabled') : t('mcp.statusDisabled')}
                    </span>
                  </div>
                  <div className="mcp-row__cmd">
                    {s.managed_runtime ? t('mcp.cmdPrefixManaged', { runtime: s.managed_runtime }) : s.is_builtin ? t('mcp.cmdPrefixBuiltin') : t('mcp.cmdPrefixCustom')}{s.name === 'computer-use' && desktop?.standard ? 'computer-use · ' : ''}{s.command}{s.args?.length ? ' ' + s.args.join(' ') : ''}
                  </div>
                  {s.name === 'computer-use' && desktop && (
                    <p className="mcp-row__desc">{t('mcp.computerUseStatus', { status: desktopStatusText(desktop) })}<Link to="/settings#computer-use">{t('mcp.setupComputerUseLink')}</Link></p>
                  )}
                  {s.description && (
                    <div className="mcp-row__desc">{s.description}</div>
                  )}
                  {s.enabled && pausedServers?.includes(s.id) && (
                    <p className="mcp-row__desc" role="status">{t('mcp.pausedNotice')}</p>
                  )}
                </div>
                <div className="mcp-row__actions">
                  {s.enabled && pausedServers?.includes(s.id) && (
                    <Button variant="secondary" size="sm" aria-busy={reconnectingId === s.id}
                      disabled={reconnectingId !== null} onClick={() => void reconnect(s)}>
                      {reconnectingId === s.id ? t('mcp.reconnecting') : t('mcp.reconnect')}
                    </Button>
                  )}
                  {s.can_disable && (
                    <Button variant="secondary" size="sm" onClick={() => handleToggle(s)}>
                      {s.enabled ? t('mcp.disable') : t('mcp.enable')}
                    </Button>
                  )}
                  {!s.is_builtin && (
                    <>
                      <Button variant="secondary" size="sm" onClick={() => openEdit(s)}>{t('mcp.edit')}</Button>
                      <Button variant="danger" size="sm" onClick={() => handleDelete(s)}>{t('mcp.delete')}</Button>
                    </>
                  )}
                </div>
              </div>
            </Card>
          ))}
        </div>
      )}
    </MainLayout>
  )
}
