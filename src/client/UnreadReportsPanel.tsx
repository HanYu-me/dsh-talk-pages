/**
 * The page-level report panels: "待读 N" (every `countsForUnread` file whose
 * status is `unread` or `updated`) and "置顶 N" (every pinned file, newest
 * pin first), grouped by box title (`card.boxId` → box title, else 未分组)
 * then by conversation. Clicking a conversation highlights its card; clicking
 * a file highlights its card and opens the report drawer at that file.
 */
import { useEffect, useMemo, useState, useSyncExternalStore } from 'react'
import type { Box, Card } from '../shared/model.ts'
import type { ReportEntry } from './reports-types.ts'
import { reportsStore, reportsUi } from './reports-store.ts'
import { formatMonthDay, statusMeta } from './report-actions.ts'
import { pageOfCard } from './pages.ts'
import { activeLocale, subscribeLocale, t } from './i18n.ts'
import { mapUi } from './map-state.ts'
import { MenuIcon } from './MenuIcons.tsx'
import styles from './talk-pages.module.css'

export interface UnreadReportsPanelProps {
  /** Which list the panel shows; defaults to the unread one. */
  mode?: 'unread' | 'pinned'
  cards: Readonly<Record<string, Card>>
  boxes: Readonly<Record<string, Box>> | undefined
  activePage: string
  sessionPage: ReadonlyMap<string, string>
  titleOfSession: (sessionId: string) => string
  onFocusCard: (cardId: string) => void
  onClose: () => void
}

interface ConvGroup {
  sessionId: string
  cardId: string | undefined
  title: string
  files: ReportEntry[]
}

interface BoxGroup {
  boxId: string
  title: string
  conversations: ConvGroup[]
  count: number
}

export function UnreadReportsPanel(props: UnreadReportsPanelProps): React.JSX.Element {
  useSyncExternalStore(subscribeLocale, activeLocale, activeLocale)
  const snapshot = useSyncExternalStore(reportsStore.subscribe, reportsStore.getSnapshot)
  const uiState = useSyncExternalStore(reportsUi.subscribe, reportsUi.getSnapshot)
  const [busyConv, setBusyConv] = useState<string | null>(null)
  const [busyPath, setBusyPath] = useState<string | null>(null)
  const scope = uiState.unreadScope
  const pinnedMode = props.mode === 'pinned'

  useEffect(() => {
    const release = mapUi.claimEscape(pinnedMode ? 'reports-pinned' : 'reports-unread')
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      event.stopPropagation()
      props.onClose()
    }
    window.addEventListener('keydown', onKeyDown, { capture: true })
    return () => {
      window.removeEventListener('keydown', onKeyDown, { capture: true })
      release()
    }
  }, [props.onClose, pinnedMode])

  const groups = useMemo<BoxGroup[]>(() => {
    const cardBySession = new Map<string, { cardId: string; card: Card }>()
    for (const [cardId, card] of Object.entries(props.cards)) {
      if (!cardBySession.has(card.sessionId)) cardBySession.set(card.sessionId, { cardId, card })
    }

    const boxMap = new Map<string, { title: string; convs: Map<string, ConvGroup> }>()
    for (const { entry } of reportsStore.allEntries()) {
      if (pinnedMode) {
        if (entry.pinnedAt === undefined) continue
      } else {
        if (!entry.countsForUnread) continue
        if (entry.status !== 'unread' && entry.status !== 'updated') continue
      }
      const match = cardBySession.get(entry.owner.sessionId)
      if (scope === 'page') {
        if (match === undefined) continue
        if (pageOfCard(match.card, props.boxes, props.sessionPage) !== props.activePage) continue
      }
      const boxId = match?.card.boxId !== undefined && props.boxes?.[match.card.boxId] !== undefined
        ? match.card.boxId
        : '__ungrouped__'
      const boxTitle = boxId === '__ungrouped__'
        ? t('frame.ungrouped')
        : props.boxes![boxId]!.title

      let boxEntry = boxMap.get(boxId)
      if (boxEntry === undefined) {
        boxEntry = { title: boxTitle, convs: new Map() }
        boxMap.set(boxId, boxEntry)
      }
      let conv = boxEntry.convs.get(entry.owner.sessionId)
      if (conv === undefined) {
        conv = {
          sessionId: entry.owner.sessionId,
          cardId: match?.cardId,
          title: props.titleOfSession(entry.owner.sessionId),
          files: [],
        }
        boxEntry.convs.set(entry.owner.sessionId, conv)
      }
      conv.files.push(entry)
    }

    const result: BoxGroup[] = []
    for (const [boxId, data] of boxMap) {
      const conversations = [...data.convs.values()].map(c => ({
        ...c,
        files: [...c.files].sort(pinnedMode
          ? (a, b) => (b.pinnedAt ?? 0) - (a.pinnedAt ?? 0)
          : (a, b) => b.modifiedAt - a.modifiedAt),
      }))
      const count = conversations.reduce((sum, c) => sum + c.files.length, 0)
      result.push({ boxId, title: data.title, conversations, count })
    }
    // Keep ungrouped last.
    result.sort((a, b) => {
      if (a.boxId === '__ungrouped__' && b.boxId !== '__ungrouped__') return 1
      if (b.boxId === '__ungrouped__' && a.boxId !== '__ungrouped__') return -1
      return a.title.localeCompare(b.title)
    })
    return result
  }, [snapshot.version, props.cards, props.boxes, props.titleOfSession, scope, props.activePage, props.sessionPage, pinnedMode])

  const total = groups.reduce((sum, g) => sum + g.count, 0)
  const panelTitle = pinnedMode ? t('report.pinnedPanelTitle') : t('report.unreadPanelTitle')

  return (
    <aside
      className={styles['reportUnreadPanel']}
      role="dialog"
      aria-label={panelTitle}
      {...(pinnedMode ? { 'data-talkmap-pinned-panel': '' } : { 'data-talkmap-unread-panel': '' })}
      data-talkmap-unread-scope-active={scope}
      onClick={(event) => { event.stopPropagation() }}
      onPointerDown={(event) => { event.stopPropagation() }}
    >
      <div className={styles['reportDrawerHead']}>
        <div className={styles['reportDrawerHeadTop']}>
          <div className={styles['reportDrawerTitleWrap']}>
            <div className={styles['reportDrawerTitle']}>{panelTitle}</div>
            <div className={styles['reportDrawerSub']}>
              {pinnedMode ? t('report.pinnedTotal', { n: String(total) }) : t('report.unreadTotal', { n: String(total) })}
            </div>
          </div>
          <button
            type="button"
            className={styles['drawerClose']}
            title={t('stack.close')}
            aria-label={t('stack.close')}
            {...(pinnedMode ? { 'data-talkmap-pinned-panel-close': '' } : { 'data-talkmap-unread-panel-close': '' })}
            onClick={props.onClose}
          >
            ×
          </button>
        </div>
        <div className={styles['reportScopeToggle']} role="group" aria-label={panelTitle}>
          <button
            type="button"
            className={`${styles['reportScopeBtn']}${scope === 'page' ? ` ${styles['reportScopeBtnOn']}` : ''}`}
            aria-pressed={scope === 'page'}
            data-talkmap-unread-scope="page"
            onClick={() => { reportsUi.setUnreadScope('page') }}
          >
            {t('report.scope.page')}
          </button>
          <button
            type="button"
            className={`${styles['reportScopeBtn']}${scope === 'all' ? ` ${styles['reportScopeBtnOn']}` : ''}`}
            aria-pressed={scope === 'all'}
            data-talkmap-unread-scope="all"
            onClick={() => { reportsUi.setUnreadScope('all') }}
          >
            {t('report.scope.all')}
          </button>
        </div>
      </div>
      <div className={styles['reportDrawerBody']}>
        {groups.length === 0
          ? <div className={styles['reportEmpty']}>{pinnedMode ? t('report.empty.pinned') : t('report.empty.unread')}</div>
          : groups.map(box => (
              <section
                key={box.boxId}
                className={styles['reportSection']}
                data-talkmap-unread-box={box.boxId}
              >
                <div className={styles['reportSectionHead']}>
                  <span>{box.title}</span>
                  <span className={styles['reportSectionCount']}>{box.count}</span>
                </div>
                {box.conversations.map(conv => (
                  <div
                    key={conv.sessionId}
                    className={styles['reportUnreadConv']}
                    data-talkmap-unread-conv={conv.sessionId}
                  >
                    <div className={styles['reportUnreadConvHead']}>
                      <button
                        type="button"
                        className={styles['reportUnreadConvTitle']}
                        data-talkmap-unread-conv-btn={conv.sessionId}
                        onClick={() => {
                          if (conv.cardId !== undefined) props.onFocusCard(conv.cardId)
                        }}
                      >
                        <span className={styles['reportUnreadConvName']}>{conv.title}</span>
                        <span className={styles['reportSectionCount']}>{conv.files.length}</span>
                      </button>
                      {pinnedMode ? null : (
                      <button
                        type="button"
                        className={styles['reportMiniBtn']}
                        disabled={busyConv === conv.sessionId}
                        data-talkmap-unread-conv-mark-read={conv.sessionId}
                        onClick={(event) => {
                          event.stopPropagation()
                          setBusyConv(conv.sessionId)
                          void reportsStore.markMany(conv.files.map(f => f.path), 'read')
                            .finally(() => { setBusyConv(null) })
                        }}
                      >
                        {t('report.action.convAllRead')}
                      </button>
                      )}
                    </div>
                    <div className={styles['reportUnreadFileList']}>
                      {conv.files.map(file => pinnedMode
                        ? (
                            <div key={file.path} className={styles['reportPinnedRow']} data-talkmap-pinned-file={file.path}>
                              <button
                                type="button"
                                className={styles['reportUnreadFileRow']}
                                onClick={() => {
                                  if (conv.cardId !== undefined) props.onFocusCard(conv.cardId)
                                  reportsUi.openDrawer(conv.sessionId, file.path)
                                }}
                              >
                                <span className={styles['reportUnreadFileName']}>{file.name}</span>
                                {file.missing !== undefined
                                  ? <span className={`${styles['reportTagChip']} ${styles['reportTagMissing']}`}>{t('report.tag.missing')}</span>
                                  : (
                                      <span className={`${styles['reportStatusChip']} ${styles[statusMeta(file.status).className]}`}>
                                        {t(statusMeta(file.status).labelKey)}
                                      </span>
                                    )}
                                <span className={styles['reportUnreadFileDate']}>{formatMonthDay(file.modifiedAt)}</span>
                              </button>
                              <button
                                type="button"
                                className={`${styles['reportPinBtn']} ${styles['reportPinBtnOn']}`}
                                title={t('report.action.unpin')}
                                aria-label={t('report.action.unpin')}
                                disabled={busyPath === file.path}
                                data-talkmap-pinned-unpin={file.path}
                                onClick={(event) => {
                                  event.stopPropagation()
                                  setBusyPath(file.path)
                                  void reportsStore.pin(file.path, false).finally(() => { setBusyPath(null) })
                                }}
                              >
                                <MenuIcon name="pin" />
                              </button>
                            </div>
                          )
                        : (
                        <button
                          key={file.path}
                          type="button"
                          className={styles['reportUnreadFileRow']}
                          data-talkmap-unread-file={file.path}
                          onClick={() => {
                            if (conv.cardId !== undefined) props.onFocusCard(conv.cardId)
                            reportsUi.openDrawer(conv.sessionId, file.path)
                          }}
                        >
                          <span className={styles['reportUnreadFileName']}>{file.name}</span>
                          <span className={`${styles['reportStatusChip']} ${file.status === 'updated' ? styles['reportStatusUpdated'] : styles['reportStatusUnread']}`}>
                            {file.status === 'updated' ? t('report.status.updated') : t('report.status.unread')}
                          </span>
                          <span className={styles['reportUnreadFileDate']}>{formatMonthDay(file.modifiedAt)}</span>
                        </button>
                          ))}
                    </div>
                  </div>
                ))}
              </section>
            ))}
      </div>
    </aside>
  )
}
