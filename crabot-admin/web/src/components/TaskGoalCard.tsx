import React from 'react'
import { useTranslation } from 'react-i18next'
import type { TaskGoal, TaskGoalStatus } from '../types'
import { formatNumber } from '../utils/format'

/**
 * 把 task.goal 渲染成只读卡片。
 *
 * 调用方负责：传 task.goal !== undefined 才渲染。
 *
 * spec: crabot-docs/superpowers/specs/2026-05-23-goal-mode-design.md §8.1
 */

const STATUS_COLOR: Record<TaskGoalStatus, string> = {
  active: '#3b82f6',
  complete: '#10b981',
  blocked: '#ef4444',
  budget_limited: '#f59e0b',
  cleared: '#6b7280',
}

export interface TaskGoalCardProps {
  goal: TaskGoal
}

const AUDIT_HISTORY_MAX = 5

export const TaskGoalCard: React.FC<TaskGoalCardProps> = ({ goal }) => {
  const { t } = useTranslation('common')
  const recentAudits = goal.audit_history.slice(-AUDIT_HISTORY_MAX).reverse()
  const totalAudits = goal.audit_history.length
  const hasBudget = goal.token_budget !== undefined

  return (
    <section
      style={{ marginTop: 16 }}
      data-testid="task-goal-card"
      aria-label={t('taskGoal.ariaLabel')}
    >
      <h4 style={{ marginBottom: 8, fontSize: 14, fontWeight: 600 }}>
        {t('taskGoal.heading')}
      </h4>
      <div
        style={{
          background: 'var(--bg-secondary, #fafafa)',
          padding: 12,
          borderRadius: 4,
          border: '1px solid var(--border)',
          fontSize: 13,
        }}
      >
        <div style={{ marginBottom: 10, whiteSpace: 'pre-wrap', lineHeight: 1.5 }}>
          {goal.objective}
        </div>

        <div style={{ fontSize: 12, color: 'var(--text-secondary, #666)', marginBottom: 10 }}>
          <span>{t('taskGoal.statusLabel')}</span>
          <strong style={{ color: STATUS_COLOR[goal.status] ?? '#6b7280' }}>
            {t(`taskGoal.status.${goal.status}`, { defaultValue: goal.status })}
          </strong>
          {hasBudget && (
            <span style={{ marginLeft: 12 }}>
              {t('taskGoal.tokenBudget', { used: formatNumber(goal.tokens_used), budget: formatNumber(goal.token_budget!) })}
            </span>
          )}
          {!hasBudget && goal.tokens_used > 0 && (
            <span style={{ marginLeft: 12 }}>
              {t('taskGoal.tokenUsed', { used: formatNumber(goal.tokens_used) })}
            </span>
          )}
        </div>

        <div style={{ marginBottom: 10 }}>
          <strong style={{ fontSize: 12 }}>
            {t('taskGoal.acceptanceCriteria', { count: goal.acceptance_criteria.length })}
          </strong>
          {goal.acceptance_criteria.length === 0 ? (
            <div style={{ marginTop: 4, fontSize: 12, color: 'var(--text-muted)' }}>
              {t('taskGoal.none')}
            </div>
          ) : (
            <ul style={{ fontSize: 12, paddingLeft: 20, margin: '4px 0 0 0' }}>
              {goal.acceptance_criteria.map((c) => (
                <li key={c.id} style={{ marginBottom: 4 }}>
                  <code style={{ fontSize: 11 }}>{c.id}</code>
                  <span style={{ color: 'var(--text-muted)' }}> ({c.kind}): </span>
                  <span style={{ whiteSpace: 'pre-wrap' }}>{c.spec}</span>
                  {c.rationale && (
                    <div style={{ color: 'var(--text-muted)', fontStyle: 'italic', marginTop: 2 }}>
                      — {c.rationale}
                    </div>
                  )}
                </li>
              ))}
            </ul>
          )}
        </div>

        {totalAudits > 0 && (
          <div style={{ marginBottom: 10 }}>
            <strong style={{ fontSize: 12 }}>
              {totalAudits > AUDIT_HISTORY_MAX
                ? t('taskGoal.auditHistoryTruncated', { total: totalAudits, max: AUDIT_HISTORY_MAX })
                : t('taskGoal.auditHistory', { total: totalAudits })}
            </strong>
            <ul style={{ fontSize: 12, paddingLeft: 20, margin: '4px 0 0 0' }}>
              {recentAudits.map((h, i) => (
                <li
                  key={`${h.at}-${i}`}
                  style={{ color: h.pass ? 'var(--success)' : 'var(--error)', marginBottom: 2 }}
                >
                  <span style={{ fontFamily: 'var(--font-mono)', fontSize: 11, color: 'var(--text-muted)' }}>
                    {h.at}
                  </span>
                  {': '}
                  {h.pass ? (
                    <span>{t('taskGoal.auditPass')}</span>
                  ) : (
                    <span>
                      {t('taskGoal.auditFail', { reason: h.failed_criteria.length > 0 ? h.failed_criteria.join(', ') : t('taskGoal.reasonUnspecified') })}
                    </span>
                  )}
                </li>
              ))}
            </ul>
          </div>
        )}

      </div>
    </section>
  )
}
