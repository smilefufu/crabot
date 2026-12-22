import React, { useState, useEffect, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import i18n from '../../i18n'
import { skillService, type GitSkillItem, isDuplicateSkillError, type DuplicateSkillErrorBody } from '../../services/skill'
import { formatDateTime } from '../../utils/format'
import { MainLayout } from '../../components/Layout/MainLayout'
import { Card } from '../../components/Common/Card'
import { Button } from '../../components/Common/Button'
import { Input } from '../../components/Common/Input'
import { Loading } from '../../components/Common/Loading'
import { StatusBadge } from '../../components/Common/StatusBadge'
import type { SkillRegistryEntry } from '../../types'
import { useToast } from '../../contexts/ToastContext'
import { SkillDiffModal } from './SkillDiffModal'

type FormData = {
  name: string
  description: string
  version: string
  content: string
  trigger_phrases: string
}

const EMPTY_FORM: FormData = {
  name: '',
  description: '',
  version: '1.0.0',
  content: '',
  trigger_phrases: '',
}

function parseSkillMdFrontmatter(content: string): { name?: string; version?: string; description?: string; trigger_phrases?: string[] } {
  const match = content.match(/^---\n([\s\S]*?)\n---/)
  if (!match) return {}
  const meta: Record<string, string | string[]> = {}
  for (const line of match[1].split('\n')) {
    const idx = line.indexOf(':')
    if (idx < 0) continue
    const key = line.slice(0, idx).trim()
    const val = line.slice(idx + 1).trim()
    if (key === 'trigger_phrases') {
      try {
        meta[key] = JSON.parse(val)
      } catch {
        meta[key] = val.split(',').map(s => s.trim()).filter(Boolean)
      }
    } else {
      meta[key] = val
    }
  }
  return meta as { name?: string; version?: string; description?: string; trigger_phrases?: string[] }
}

type CreateTab = 'git' | 'local' | 'upload'

function confirmOverwrite(body: DuplicateSkillErrorBody): boolean {
  const { existing, incoming } = body
  if (existing.is_builtin) {
    alert(i18n.t('agents:skills.overwriteBuiltinAlert', { name: existing.name }))
    return false
  }
  return confirm(i18n.t('agents:skills.overwriteConfirm', {
    name: existing.name,
    existingVersion: existing.version,
    incomingVersion: incoming.version,
  }))
}

async function importWithOverwritePrompt<T>(
  runImport: (overwrite?: boolean) => Promise<T>
): Promise<T | null> {
  try {
    return await runImport(false)
  } catch (err) {
    if (!isDuplicateSkillError(err)) throw err
    if (!confirmOverwrite(err.body)) return null
    return runImport(true)
  }
}

export const SkillList: React.FC = () => {
  const { t } = useTranslation('agents')
  const toast = useToast()
  const [skills, setSkills] = useState<SkillRegistryEntry[]>([])
  const [loading, setLoading] = useState(true)
  const [showForm, setShowForm] = useState(false)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [form, setForm] = useState<FormData>(EMPTY_FORM)
  const [saving, setSaving] = useState(false)
  const [previewId, setPreviewId] = useState<string | null>(null)
  const [createTab, setCreateTab] = useState<CreateTab>('git')
  const [gitUrl, setGitUrl] = useState('')
  const [gitScanning, setGitScanning] = useState(false)
  const [gitSkills, setGitSkills] = useState<GitSkillItem[] | null>(null)
  const [gitSelected, setGitSelected] = useState<Set<string>>(new Set())
  const [gitInstalling, setGitInstalling] = useState(false)
  const [localPath, setLocalPath] = useState('')
  const fileInputRef = useRef<HTMLInputElement>(null)
  const [diffSkill, setDiffSkill] = useState<SkillRegistryEntry | null>(null)
  const [restoringId, setRestoringId] = useState<string | null>(null)

  useEffect(() => { load() }, [])

  const load = async () => {
    try {
      setLoading(true)
      setSkills(await skillService.list())
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t('skills.loadFailed'))
    } finally {
      setLoading(false)
    }
  }

  const openCreate = () => {
    setEditingId(null)
    setForm(EMPTY_FORM)
    setCreateTab('git')
    setGitUrl('')
    setGitSkills(null)
    setGitSelected(new Set())
    setLocalPath('')
    setShowForm(true)
    setPreviewId(null)
  }

  const openEdit = (s: SkillRegistryEntry) => {
    setEditingId(s.id)
    setForm({
      name: s.name,
      description: s.description,
      version: s.version,
      content: s.content,
      trigger_phrases: (s.trigger_phrases ?? []).join(', '),
    })
    setShowForm(true)
    setPreviewId(null)
  }

  const handleContentChange = (content: string) => {
    const parsed = parseSkillMdFrontmatter(content)
    setForm(prev => ({
      ...prev,
      content,
      ...(parsed.name ? { name: parsed.name } : {}),
      ...(parsed.version ? { version: parsed.version } : {}),
      ...(parsed.description ? { description: parsed.description } : {}),
      ...(parsed.trigger_phrases ? { trigger_phrases: parsed.trigger_phrases.join(', ') } : {}),
    }))
  }

  const handleSave = async () => {
    if (!editingId) return
    if (!form.name.trim()) { toast.error(t('skills.nameRequired')); return }
    setSaving(true)
    try {
      const triggerPhrases = form.trigger_phrases
        .split(',')
        .map(s => s.trim())
        .filter(Boolean)
      await skillService.update(editingId, {
        name: form.name.trim(),
        description: form.description.trim(),
        version: form.version.trim(),
        content: form.content,
        trigger_phrases: triggerPhrases,
      })
      toast.success(t('skills.saveSuccess'))
      setShowForm(false)
      setEditingId(null)
      await load()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t('skills.saveFailed'))
    } finally {
      setSaving(false)
    }
  }

  const handleScanGit = async () => {
    if (!gitUrl.trim()) { toast.error(t('skills.gitUrlRequired')); return }
    setGitScanning(true)
    setGitSkills(null)
    setGitSelected(new Set())
    try {
      const result = await skillService.scanGitRepo(gitUrl.trim())
      setGitSkills(result.skills)
      if (result.skills.length === 1) {
        setGitSelected(new Set([result.skills[0].skill_md_url]))
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t('skills.scanFailed'))
    } finally {
      setGitScanning(false)
    }
  }

  const handleInstallGit = async () => {
    if (gitSelected.size === 0) { toast.error(t('skills.selectSkillToInstall')); return }
    setGitInstalling(true)
    const installedIds: string[] = []
    let skippedCount = 0
    for (const url of gitSelected) {
      try {
        const result = await importWithOverwritePrompt(overwrite =>
          skillService.installFromGit(url, gitUrl.trim(), overwrite)
        )
        if (result) installedIds.push(result.id)
        else skippedCount++
      } catch (err) {
        toast.error(t('skills.installFailed', { error: err instanceof Error ? err.message : url }))
      }
    }
    setGitInstalling(false)
    if (installedIds.length > 0) {
      toast.success(t('skills.installSuccessCount', { count: installedIds.length }))
      setShowForm(false)
      await load()
    } else if (skippedCount > 0) {
      toast.success(t('skills.overwriteCancelledCount', { count: skippedCount }))
    }
  }

  const handleImportLocal = async () => {
    if (!localPath.trim()) { toast.error(t('skills.localPathRequired')); return }
    setSaving(true)
    try {
      const imported = await importWithOverwritePrompt(overwrite =>
        skillService.importFromLocal(localPath.trim(), overwrite)
      )
      if (!imported) {
        toast.success(t('skills.cancelledNoChange'))
        return
      }
      toast.success(t('skills.importSuccess'))
      setShowForm(false)
      await load()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t('skills.importFailed'))
    } finally {
      setSaving(false)
    }
  }

  const handleFileUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    if (!file) return
    setSaving(true)
    try {
      const base64 = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader()
        reader.onload = () => {
          const result = reader.result as string
          resolve(result.split(',')[1] ?? '')
        }
        reader.onerror = () => reject(new Error(t('skills.fileReadFailed')))
        reader.readAsDataURL(file)
      })
      const imported = await importWithOverwritePrompt(overwrite =>
        skillService.importFromUpload(base64, file.name, overwrite)
      )
      if (!imported) {
        toast.success(t('skills.cancelledNoChange'))
        return
      }
      toast.success(t('skills.uploadSuccess'))
      setShowForm(false)
      await load()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t('skills.uploadFailed'))
    } finally {
      setSaving(false)
      if (fileInputRef.current) fileInputRef.current.value = ''
    }
  }

  const handleToggle = async (s: SkillRegistryEntry) => {
    if (!s.can_disable && s.enabled) {
      toast.error(t('skills.cannotDisable'))
      return
    }
    try {
      await skillService.update(s.id, { enabled: !s.enabled })
      await load()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t('skills.actionFailed'))
    }
  }

  const handleDelete = async (s: SkillRegistryEntry) => {
    if (s.is_builtin) { toast.error(t('skills.cannotDeleteBuiltin')); return }
    const hint = s.source_type === 'scanned'
      ? t('skills.confirmDeleteScannedHint')
      : ''
    if (!confirm(t('skills.confirmDelete', { name: s.name, hint }))) return
    try {
      await skillService.delete(s.id)
      toast.success(t('skills.deleted'))
      await load()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t('skills.deleteFailed'))
    }
  }

  const handleRestore = async (s: SkillRegistryEntry) => {
    if (!s.previous_snapshot) return
    if (!confirm(t('skills.confirmRestore', {
      name: s.name,
      current: s.version,
      prev: s.previous_snapshot.version,
    }))) return
    setRestoringId(s.id)
    try {
      await skillService.restore(s.id)
      toast.success(t('skills.restoreSuccess', { name: s.name }))
      await load()
    } catch (err) {
      toast.error(t('skills.restoreFailed', { error: err instanceof Error ? err.message : t('skills.unknownError') }))
    } finally {
      setRestoringId(null)
    }
  }

  const handleRescan = async () => {
    try {
      const result = await skillService.scanWorkspace()
      if (result.added > 0) {
        toast.success(t('skills.rescanAdded', { count: result.added }))
        await load()
      } else {
        toast.success(t('skills.rescanNone'))
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t('skills.scanFailed'))
    }
  }

  if (loading) return <MainLayout><Loading /></MainLayout>

  return (
    <MainLayout>
      <header className="page-header">
        <h1 className="page-header__title">{t('skills.title')}</h1>
        <div className="page-header__actions">
          <Button variant="secondary" onClick={handleRescan}>{t('skills.rescan')}</Button>
          <Button variant="primary" onClick={openCreate}>{t('skills.addSkill')}</Button>
        </div>
      </header>

      {showForm && (
        <div className="skill-form-wrapper">
          <Card>
            <h3 className="skill-form__title">
              {editingId ? t('skills.editSkill') : t('skills.addSkill')}
            </h3>

            {editingId ? (
              <div className="skill-form__grid">
                <Input
                  label={t('skills.form.name')}
                  value={form.name}
                  onChange={(e) => setForm(prev => ({ ...prev, name: e.target.value }))}
                />
                <div className="skill-form__two-col">
                  <Input
                    label={t('skills.form.version')}
                    value={form.version}
                    onChange={(e) => setForm(prev => ({ ...prev, version: e.target.value }))}
                  />
                  <Input
                    label={t('skills.form.triggerPhrases')}
                    value={form.trigger_phrases}
                    onChange={(e) => setForm(prev => ({ ...prev, trigger_phrases: e.target.value }))}
                    placeholder={t('skills.form.triggerPhrasesPlaceholder')}
                  />
                </div>
                <Input
                  label={t('skills.form.description')}
                  value={form.description}
                  onChange={(e) => setForm(prev => ({ ...prev, description: e.target.value }))}
                />
                <div className="form-group">
                  <label className="form-label" htmlFor="skill-content">{t('skills.form.content')}</label>
                  <textarea
                    id="skill-content"
                    className="input skill-form__content"
                    value={form.content}
                    onChange={(e) => handleContentChange(e.target.value)}
                    rows={12}
                  />
                </div>
                <div className="skill-form__actions">
                  <Button variant="primary" onClick={handleSave} disabled={saving}>
                    {saving ? t('skills.form.saving') : t('skills.form.save')}
                  </Button>
                  <Button variant="secondary" onClick={() => { setShowForm(false); setEditingId(null) }}>{t('skills.form.cancel')}</Button>
                </div>
              </div>
            ) : (
              <>
                <div className="tabs-strip" role="tablist">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={createTab === 'git'}
                    className={`tabs-strip__tab${createTab === 'git' ? ' tabs-strip__tab--active' : ''}`}
                    onClick={() => setCreateTab('git')}
                  >{t('skills.form.tabGit')}</button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={createTab === 'local'}
                    className={`tabs-strip__tab${createTab === 'local' ? ' tabs-strip__tab--active' : ''}`}
                    onClick={() => setCreateTab('local')}
                  >{t('skills.form.tabLocal')}</button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={createTab === 'upload'}
                    className={`tabs-strip__tab${createTab === 'upload' ? ' tabs-strip__tab--active' : ''}`}
                    onClick={() => setCreateTab('upload')}
                  >{t('skills.form.tabUpload')}</button>
                </div>

                {createTab === 'git' && (
                  <div className="skill-form__grid">
                    <div className="form-group">
                      <label className="form-label" htmlFor="skill-git-url">{t('skills.form.gitUrlLabel')}</label>
                      <div className="skill-form__inline">
                        <input
                          id="skill-git-url"
                          className="input"
                          value={gitUrl}
                          onChange={(e) => { setGitUrl(e.target.value); setGitSkills(null) }}
                          placeholder={t('skills.form.gitUrlPlaceholder')}
                        />
                        <Button variant="secondary" onClick={handleScanGit} disabled={gitScanning}>
                          {gitScanning ? t('skills.form.scanning') : t('skills.form.scan')}
                        </Button>
                      </div>
                    </div>
                    {gitSkills !== null && (
                      <div>
                        {gitSkills.length === 0 ? (
                          <div className="skill-form__hint">{t('skills.form.gitNoneFound')}</div>
                        ) : (
                          <>
                            <div className="skill-form__hint">
                              {t('skills.form.gitFoundCount', { count: gitSkills.length })}
                            </div>
                            <div className="skill-pick-list">
                              {gitSkills.map(skill => (
                                <label key={skill.skill_md_url} className="skill-pick-list__row">
                                  <input
                                    type="checkbox"
                                    checked={gitSelected.has(skill.skill_md_url)}
                                    onChange={(e) => {
                                      const next = new Set(gitSelected)
                                      if (e.target.checked) next.add(skill.skill_md_url)
                                      else next.delete(skill.skill_md_url)
                                      setGitSelected(next)
                                    }}
                                  />
                                  <div>
                                    <div className="skill-pick-list__name">{skill.name}</div>
                                    {skill.description && (
                                      <div className="skill-pick-list__desc">{skill.description}</div>
                                    )}
                                  </div>
                                </label>
                              ))}
                            </div>
                            <div className="skill-pick-list__quickactions">
                              <button
                                type="button"
                                className="link-button link-button--primary"
                                onClick={() => setGitSelected(new Set(gitSkills.map(s => s.skill_md_url)))}
                              >{t('skills.form.selectAll')}</button>
                              <button
                                type="button"
                                className="link-button"
                                onClick={() => setGitSelected(new Set())}
                              >{t('skills.form.deselectAll')}</button>
                            </div>
                          </>
                        )}
                      </div>
                    )}
                    <div className="skill-form__actions">
                      <Button
                        variant="primary"
                        onClick={handleInstallGit}
                        disabled={gitInstalling || gitSelected.size === 0}
                      >
                        {gitInstalling ? t('skills.form.installing') : t('skills.form.installSelected', { count: gitSelected.size })}
                      </Button>
                      <Button variant="secondary" onClick={() => setShowForm(false)}>{t('skills.form.cancel')}</Button>
                    </div>
                  </div>
                )}

                {createTab === 'local' && (
                  <div className="skill-form__grid">
                    <Input
                      label={t('skills.form.localPathLabel')}
                      value={localPath}
                      onChange={(e) => setLocalPath(e.target.value)}
                      placeholder="/path/to/my-skill"
                    />
                    <div className="skill-form__actions">
                      <Button variant="primary" onClick={handleImportLocal} disabled={saving}>
                        {saving ? t('skills.form.importing') : t('skills.form.import')}
                      </Button>
                      <Button variant="secondary" onClick={() => setShowForm(false)}>{t('skills.form.cancel')}</Button>
                    </div>
                  </div>
                )}

                {createTab === 'upload' && (
                  <div className="skill-form__grid">
                    <div className="form-group">
                      <label className="form-label" htmlFor="skill-file">{t('skills.form.uploadLabel')}</label>
                      <input
                        id="skill-file"
                        ref={fileInputRef}
                        type="file"
                        accept=".zip,.skill"
                        onChange={handleFileUpload}
                        disabled={saving}
                        className="skill-form__file"
                      />
                      {saving && <div className="skill-form__hint">{t('skills.form.uploading')}</div>}
                    </div>
                    <div className="skill-form__actions">
                      <Button variant="secondary" onClick={() => setShowForm(false)}>{t('skills.form.cancel')}</Button>
                    </div>
                  </div>
                )}
              </>
            )}
          </Card>
        </div>
      )}

      {skills.length === 0 ? (
        <Card>
          <p className="empty-state__text">{t('skills.empty')}</p>
        </Card>
      ) : (
        <div className="skill-list">
          {skills.map(s => (
            <Card key={s.id}>
              <div className="skill-row">
                <div className="skill-row__info">
                  <div className="skill-row__header">
                    <span className="skill-row__name">{s.name}</span>
                    <span className="skill-row__version">v{s.version}</span>
                    {s.previous_snapshot && (
                      <span className="skill-row__prev">{t('skills.prevVersionBadge', { version: s.previous_snapshot.version })}</span>
                    )}
                    {s.is_builtin && <span className="tag tag--info">{t('skills.badgeBuiltin')}</span>}
                    {s.source_type === 'scanned' && <span className="tag tag--warning">{t('skills.badgeScanned')}</span>}
                    {s.is_essential && <span className="tag tag--primary">{t('skills.badgeEssential')}</span>}
                    <StatusBadge status={s.enabled ? 'active' : 'inactive'}>
                      {s.enabled ? t('skills.statusEnabled') : t('skills.statusDisabled')}
                    </StatusBadge>
                  </div>
                  {s.description && (
                    <div className="skill-row__desc">{s.description}</div>
                  )}
                  {s.trigger_phrases?.length ? (
                    <div className="skill-row__triggers">
                      {t('skills.triggersPrefix', { triggers: s.trigger_phrases.join(', ') })}
                    </div>
                  ) : null}
                  {previewId === s.id && (
                    <pre className="skill-row__preview">{s.content}</pre>
                  )}
                  {!s.is_builtin && s.previous_snapshot && (
                    <div className="skill-snapshot">
                      <span className="skill-snapshot__label">{t('skills.snapshotLabel')}</span>
                      <span className="skill-snapshot__meta">
                        v{s.previous_snapshot.version}
                        {t('skills.snapshotMeta', { time: formatDateTime(s.previous_snapshot.snapshotted_at) })}
                      </span>
                      <div className="skill-snapshot__actions">
                        <Button variant="secondary" size="sm" onClick={() => setDiffSkill(s)}>
                          {t('skills.viewDiff')}
                        </Button>
                        <Button
                          variant="secondary"
                          size="sm"
                          onClick={() => handleRestore(s)}
                          disabled={restoringId === s.id}
                        >
                          {restoringId === s.id ? t('skills.applying') : t('skills.applyPrev')}
                        </Button>
                      </div>
                    </div>
                  )}
                </div>
                <div className="skill-row__actions">
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => setPreviewId(previewId === s.id ? null : s.id)}
                  >
                    {previewId === s.id ? t('skills.collapse') : t('skills.preview')}
                  </Button>
                  {s.can_disable && (
                    <Button variant="secondary" size="sm" onClick={() => handleToggle(s)}>
                      {s.enabled ? t('skills.disable') : t('skills.enable')}
                    </Button>
                  )}
                  {!s.is_builtin && (
                    <>
                      <Button variant="secondary" size="sm" onClick={() => openEdit(s)}>{t('skills.edit')}</Button>
                      <Button variant="danger" size="sm" onClick={() => handleDelete(s)}>{t('skills.delete')}</Button>
                    </>
                  )}
                </div>
              </div>
            </Card>
          ))}
        </div>
      )}

      {diffSkill && (
        <SkillDiffModal
          skill={diffSkill}
          open={!!diffSkill}
          onClose={() => setDiffSkill(null)}
        />
      )}
    </MainLayout>
  )
}
