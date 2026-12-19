/**
 * Compact report count badge rendered on conversation cards (map & stack drawer).
 * Clicking opens the report drawer without triggering card navigation.
 */
import type { ReportsSessionSummary } from './reports-types.ts'
import { reportsUi } from './reports-store.ts'
import { t } from './i18n.ts'
import styles from './talk-pages.module.css'

export function ReportBadge(props: {
  sessionId: string
  summary: ReportsSessionSummary | undefined
}): React.JSX.Element | null {
  const { summary, sessionId } = props
  if (summary === undefined || summary.total <= 0) return null

  const label = summary.reports > 0
    ? t('report.badge.reports', { n: String(summary.reports) })
    : t('report.badge.files', { n: String(summary.total) })

  const hasAlert = summary.unread > 0 || summary.updated > 0
  return (
    <button
      type="button"
      className={`${styles['reportBadge']}${hasAlert ? ` ${styles['reportBadgeAlert']}` : ''} nodrag`}
      data-talkmap-report-badge={sessionId}
      title={t('report.badge.hint')}
      onPointerDown={(event) => { event.stopPropagation() }}
      onClick={(event) => {
        event.stopPropagation()
        event.preventDefault()
        reportsUi.openDrawer(sessionId)
      }}
    >
      <span className={styles['reportBadgeCount']}>{label}</span>
      {summary.unread > 0
        ? (
            <span className={styles['reportBadgeUnread']} data-talkmap-report-unread={summary.unread}>
              {' · '}
              {t('report.badge.unread', { m: String(summary.unread) })}
            </span>
          )
        : null}
      {summary.updated > 0
        ? (
            <span className={styles['reportBadgeUpdated']} data-talkmap-report-updated={summary.updated}>
              {' · '}
              {t('report.badge.updated', { k: String(summary.updated) })}
            </span>
          )
        : null}
      {(summary.pinned ?? 0) > 0
        ? (
            <span className={styles['reportBadgePinned']} data-talkmap-report-pinned={summary.pinned}>
              {' · '}
              {t('report.badge.pinned', { p: String(summary.pinned) })}
            </span>
          )
        : null}
    </button>
  )
}
