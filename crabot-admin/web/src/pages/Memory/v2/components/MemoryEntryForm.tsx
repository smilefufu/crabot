import React, { useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { CreateEntryParams, MemoryEntryV2, MemoryType } from '../../../../services/memoryV2'

export type MemoryFormMode =
  | { kind: 'create'; defaultType?: MemoryType }
  | { kind: 'edit'; entry: MemoryEntryV2 }

export interface MemoryEntryFormProps {
  mode: MemoryFormMode
  onCancel: () => void
  onSubmitCreate?: (payload: CreateEntryParams) => Promise<void>
  onSubmitEdit?: (id: string, patch: { brief?: string; body?: string; tags?: string[] }) => Promise<void>
}

export const MemoryEntryForm: React.FC<MemoryEntryFormProps> = ({
  mode, onCancel, onSubmitCreate, onSubmitEdit,
}) => {
  const { t } = useTranslation('memory')
  const isEdit = mode.kind === 'edit'
  const entry = isEdit ? mode.entry : null

  const [type, setType] = useState<MemoryType>(
    isEdit ? entry!.frontmatter!.type : (mode.kind === 'create' ? (mode.defaultType ?? 'fact') : 'fact'),
  )
  const [brief, setBrief] = useState(entry?.brief ?? '')
  const [body, setBody] = useState(entry?.body ?? '')
  const [tagsInput, setTagsInput] = useState(
    entry ? (entry.frontmatter?.tags ?? []).join(', ') : '',
  )
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')

  async function save() {
    setBusy(true); setErr('')
    try {
      if (isEdit) {
        await onSubmitEdit?.(entry!.id, {
          brief,
          body,
          tags: tagsInput.split(',').map(s => s.trim()).filter(Boolean),
        })
      } else {
        await onSubmitCreate?.({
          type,
          brief,
          content: body,
          source_ref: { type: 'manual' },
          source_trust: 5,
          content_confidence: 5,
          importance_factors: { proximity: 0.5, surprisal: 0.5, entity_priority: 0.5, unambiguity: 0.5 },
          entities: [],
          tags: tagsInput.split(',').map(s => s.trim()).filter(Boolean),
          event_time: new Date().toISOString(),
        })
      }
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e))
      setBusy(false)
      return
    }
    setBusy(false)
    onCancel()
  }

  return (
    <form className="mem-form" onSubmit={e => { e.preventDefault(); void save() }}>
      <div className="mem-form__body">
        {!isEdit && (
          <label className="mem-form__field">
            <span className="mem-form__label">{t('form.type')}</span>
            <select
              aria-label={t('form.type')}
              value={type}
              onChange={e => setType(e.target.value as MemoryType)}
              className="mem-form__select"
            >
              {(['fact', 'lesson', 'concept'] as MemoryType[]).map(item => (
                <option key={item} value={item}>{t(`types.${item}`)}</option>
              ))}
            </select>
          </label>
        )}

        <label className="mem-form__field">
          <span className="mem-form__label">{t('form.brief')}</span>
          <input
            aria-label={t('form.brief')}
            value={brief}
            onChange={e => setBrief(e.target.value)}
            maxLength={80}
            className="mem-form__input"
            placeholder={t('form.briefPlaceholder')}
            autoFocus
          />
          <span className="mem-form__hint">{brief.length} / 80</span>
        </label>

        <label className="mem-form__field mem-form__field--grow">
          <span className="mem-form__label">{t('form.bodyLabel')}</span>
          <textarea
            aria-label={t('form.bodyAria')}
            value={body}
            onChange={e => setBody(e.target.value)}
            className="mem-form__textarea"
            placeholder={t('form.bodyPlaceholder')}
          />
        </label>

        <label className="mem-form__field">
          <span className="mem-form__label">{t('form.tagsLabel')}</span>
          <input
            aria-label={t('form.tagsAria')}
            value={tagsInput}
            onChange={e => setTagsInput(e.target.value)}
            className="mem-form__input"
            placeholder={t('form.tagsPlaceholder')}
          />
        </label>

        {err && <div className="mem-form__error">{err}</div>}
      </div>

      <div className="mem-form__footer">
        <button type="button" className="mem-form__btn" onClick={onCancel} disabled={busy}>{t('common.cancel')}</button>
        <button
          type="submit"
          className="mem-form__btn mem-form__btn--primary"
          disabled={busy || !brief.trim() || !body.trim()}
        >
          {busy ? t('common.saving') : (isEdit ? t('form.saveEdit') : t('form.createMemory'))}
        </button>
      </div>
    </form>
  )
}
