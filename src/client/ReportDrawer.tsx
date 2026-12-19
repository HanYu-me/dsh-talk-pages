/**
 * Right-side report drawer for a single card session (docs/REPORTS.md).
 * Shows the conversation title + digest summary, bulk "全部标为读完", categorized
 * file sections (报告 / 待确认 / 其他文件 / 找不到的文件), version-family folding,
 * inline note editing, relink UI for missing files, ask-in-session action, a
 * compact `更多` ContextMenu per row, and the root's exclude rule list.
 */
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type { Digest } from '../shared/model.ts'
import type { ReportEntry } from './reports-types.ts'
import { reportsStore, reportsUi } from './reports-store.ts'
import {
  askReportInSession,
  displayFolder,
  formatMonthDay,
  groupVersionFamilies,
  statusMeta,
  parentFolderRule,
  type FamilyGroup,
} from './report-actions.ts'
import { ContextMenu, type MenuItem, type MenuState } from './ContextMenu.tsx'
import { canvasActions } from './canvas-actions.ts'
import { digestIsEmpty } from './digest-text.ts'
import { activeLocale, subscribeLocale, t } from './i18n.ts'
import { mapUi, sessionTitle } from './map-state.ts'
import { MenuIcon } from './MenuIcons.tsx'
import styles from './talk-pages.module.css'

export interface ReportDrawerProps {
  sessionId: string
  title: string
  digest: Digest | undefined
  highlightPath: string | null
  cardSessionIds: ReadonlySet<string>
  onOpenSession: (sessionId: string) => void
  onClose: () => void
}

function attributionText(entry: ReportEntry): string {
  const date = formatMonthDay(entry.lastChangeBy.at || entry.modifiedAt)
  const byId = entry.lastChangeBy.sessionId
  if (byId === null) return `${date} ${t('report.externalChange')}`
  const name = sessionTitle(byId) ?? byId
  return t('report.changedBy', { date, name })
}

interface MoreMenuRequest {
  entry: ReportEntry
  anchorRect: DOMRect
  onOpenNote: () => void
}

/** Pin toggle at the end of a row's title line; pinning never changes the read state. */
function PinButton(props: {
  entry: ReportEntry
  root: string
  disabled: boolean
  onRun: (fn: () => Promise<void>) => Promise<void>
}): React.JSX.Element {
  const pinned = props.entry.pinnedAt !== undefined
  const label = pinned ? t('report.action.unpin') : t('report.action.pin')
  return (
    <button
      type="button"
      className={`${styles['reportPinBtn']}${pinned ? ` ${styles['reportPinBtnOn']}` : ''}`}
      title={label}
      aria-label={label}
      aria-pressed={pinned}
      disabled={props.disabled}
      data-talkmap-report-pin={pinned ? 'on' : 'off'}
      onClick={(event) => {
        event.stopPropagation()
        void props.onRun(() => reportsStore.pin(props.entry.path, !pinned, props.root))
      }}
    >
      <MenuIcon name="pin" />
    </button>
  )
}

function ReportRow(props: {
  entry: ReportEntry
  root: string
  sessionId: string
  highlighted: boolean
  cardSessionIds: ReadonlySet<string>
  isOlder?: boolean
  onBusyError: (message: string) => void
  onOpenMore: (req: MoreMenuRequest) => void
}): React.JSX.Element {
  const { entry, root, sessionId, highlighted, cardSessionIds, isOlder } = props
  const rowRef = useRef<HTMLDivElement | null>(null)
  const [busy, setBusy] = useState(false)
  const [editingNote, setEditingNote] = useState(false)
  const [noteDraft, setNoteDraft] = useState(entry.note ?? '')
  const [relinkOpen, setRelinkOpen] = useState(false)
  const [relinkDraft, setRelinkDraft] = useState(entry.missing?.candidates[0] ?? '')

  useEffect(() => {
    setNoteDraft(entry.note ?? '')
  }, [entry.note])

  useEffect(() => {
    if (highlighted && rowRef.current !== null) {
      rowRef.current.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
    }
  }, [highlighted])

  const run = async (fn: () => Promise<void>): Promise<void> => {
    if (busy) return
    setBusy(true)
    try {
      await fn()
    } catch (error) {
      props.onBusyError(String(error))
    } finally {
      setBusy(false)
    }
  }

  const folder = displayFolder(entry)
  const status = statusMeta(entry.status)
  const isCandidate = entry.candidate === true
  const isMissing = entry.missing !== undefined
  const isRead = entry.status === 'read'

  const openMoreMenu = (event: React.MouseEvent<HTMLButtonElement>): void => {
    event.stopPropagation()
    const anchorRect = event.currentTarget.getBoundingClientRect()
    props.onOpenMore({
      entry,
      anchorRect,
      onOpenNote: () => { setEditingNote(true) },
    })
  }

  return (
    <div
      ref={rowRef}
      className={`${styles['reportRow']}${highlighted ? ` ${styles['reportRowHighlight']}` : ''}${isOlder === true ? ` ${styles['reportRowOlder']}` : ''}`}
      data-talkmap-report-row={entry.path}
      data-talkmap-report-status={entry.status}
      {...(highlighted ? { 'data-talkmap-report-highlighted': '1' } : {})}
    >
      <div className={styles['reportRowHead']}>
        <span className={styles['reportRowName']} title={entry.path}>{entry.name}</span>
        <span className={`${styles['reportStatusChip']} ${styles[status.className]}`}>
          {t(status.labelKey)}
        </span>
        {entry.excludedBy !== undefined
          ? (
              <span className={styles['reportTagChip']} title={entry.excludedBy}>
                {t('report.tag.excluded')}
              </span>
            )
          : null}
        {entry.rel === null
          ? <span className={styles['reportTagChip']}>{t('report.tag.outside')}</span>
          : null}
        {isCandidate
          ? <span className={styles['reportTagChip']}>{t('report.tag.candidate')}</span>
          : null}
        {isMissing
          ? <span className={`${styles['reportTagChip']} ${styles['reportTagMissing']}`}>{t('report.tag.missing')}</span>
          : null}
        <PinButton entry={entry} root={root} disabled={busy} onRun={run} />
      </div>

      <div className={styles['reportRowMeta']}>
        <span className={styles['reportRowFolder']} title={entry.rel ?? entry.path}>
          {entry.rel === null ? `${t('report.outsidePrefix')}${folder}` : folder}
        </span>
        <span className={styles['reportRowSep']}>·</span>
        <span>{t('report.firstSeen', { date: formatMonthDay(entry.firstSeenAt) })}</span>
        <span className={styles['reportRowSep']}>·</span>
        <span>{t('report.modified', { date: formatMonthDay(entry.modifiedAt) })}</span>
        <span className={styles['reportRowSep']}>·</span>
        <span>{attributionText(entry)}</span>
      </div>

      {entry.description !== undefined && entry.description !== ''
        ? <div className={styles['reportRowDesc']}>{entry.description}</div>
        : null}

      {entry.movedFrom !== undefined && entry.movedFrom !== ''
        ? <div className={styles['reportRowMoved']}>{t('report.movedFrom', { from: entry.movedFrom })}</div>
        : null}

      {entry.status === 'updated' && entry.changedSections !== undefined && entry.changedSections.length > 0
        ? (
            <div className={styles['reportChangedSections']} data-talkmap-report-changed="">
              <span className={styles['reportChangedLabel']}>{t('report.changedSections')}</span>
              {entry.changedSections.map(section => (
                <span key={section} className={styles['reportSectionChip']}>{section}</span>
              ))}
            </div>
          )
        : null}

      {editingNote
        ? (
            <div className={styles['reportNoteEditor']}>
              <input
                className={styles['reportNoteInput']}
                value={noteDraft}
                autoFocus
                placeholder={t('report.notePlaceholder')}
                data-talkmap-report-note-input=""
                onChange={(event) => { setNoteDraft(event.target.value) }}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') {
                    event.preventDefault()
                    void run(async () => {
                      await reportsStore.note(entry.path, noteDraft.trim(), root)
                      setEditingNote(false)
                    })
                  } else if (event.key === 'Escape') {
                    event.stopPropagation()
                    setNoteDraft(entry.note ?? '')
                    setEditingNote(false)
                  }
                }}
              />
              <button
                type="button"
                className={styles['reportMiniBtnPrimary']}
                disabled={busy}
                onClick={() => {
                  void run(async () => {
                    await reportsStore.note(entry.path, noteDraft.trim(), root)
                    setEditingNote(false)
                  })
                }}
              >
                {t('report.save')}
              </button>
              <button
                type="button"
                className={styles['reportMiniBtn']}
                onClick={() => {
                  setNoteDraft(entry.note ?? '')
                  setEditingNote(false)
                }}
              >
                {t('confirm.cancel')}
              </button>
            </div>
          )
        : entry.note !== undefined && entry.note !== ''
          ? (
              <div className={styles['reportNoteBox']} data-talkmap-report-note="">
                <span className={styles['reportNoteLabel']}>{t('report.noteLabel')}</span>
                <span>{entry.note}</span>
              </div>
            )
          : null}

      {relinkOpen && isMissing
        ? (
            <div className={styles['reportRelinkBox']}>
              {entry.missing!.candidates.length > 0
                ? (
                    <div className={styles['reportRelinkCandidates']}>
                      {entry.missing!.candidates.map(candidate => (
                        <button
                          key={candidate}
                          type="button"
                          className={styles['reportRelinkCandidate']}
                          onClick={() => { setRelinkDraft(candidate) }}
                        >
                          {candidate}
                        </button>
                      ))}
                    </div>
                  )
                : null}
              <div className={styles['reportNoteEditor']}>
                <input
                  className={styles['reportNoteInput']}
                  value={relinkDraft}
                  placeholder={t('report.relinkPlaceholder')}
                  data-talkmap-report-relink-input=""
                  onChange={(event) => { setRelinkDraft(event.target.value) }}
                />
                <button
                  type="button"
                  className={styles['reportMiniBtnPrimary']}
                  disabled={busy || relinkDraft.trim() === ''}
                  onClick={() => {
                    void run(async () => {
                      await reportsStore.relink(entry.path, relinkDraft.trim(), root)
                      setRelinkOpen(false)
                    })
                  }}
                >
                  {t('report.relinkConfirm')}
                </button>
                <button
                  type="button"
                  className={styles['reportMiniBtn']}
                  onClick={() => { setRelinkOpen(false) }}
                >
                  {t('confirm.cancel')}
                </button>
              </div>
            </div>
          )
        : null}

      <div className={styles['reportActions']}>
        {isMissing
          ? (
              <>
                <button
                  type="button"
                  className={styles['reportActionBtnPrimary']}
                  disabled={busy}
                  data-talkmap-report-action="relink"
                  onClick={() => { setRelinkOpen(prev => !prev) }}
                >
                  {t('report.action.relink')}
                </button>
                <button
                  type="button"
                  className={styles['reportActionBtn']}
                  disabled={busy}
                  data-talkmap-report-action="ask"
                  onClick={() => {
                    askReportInSession(entry, cardSessionIds, (msg) => { canvasActions.toast(msg) })
                  }}
                >
                  {t('report.action.ask')}
                </button>
                <button
                  type="button"
                  className={styles['reportActionBtn']}
                  disabled={busy}
                  data-talkmap-report-action="more"
                  onClick={openMoreMenu}
                >
                  {t('report.action.more')} ▾
                </button>
              </>
            )
          : isCandidate
            ? (
                <>
                  <button
                    type="button"
                    className={styles['reportActionBtn']}
                    disabled={busy}
                    data-talkmap-report-action="open"
                    onClick={() => { void run(() => reportsStore.open(entry.path, false, root)) }}
                  >
                    {t('report.action.open')}
                  </button>
                  <button
                    type="button"
                    className={styles['reportActionBtnPrimary']}
                    disabled={busy}
                    data-talkmap-report-action="assign"
                    onClick={() => { void run(() => reportsStore.assign(entry.path, sessionId, root)) }}
                  >
                    {t('report.action.confirmOwner')}
                  </button>
                  <button
                    type="button"
                    className={styles['reportActionBtn']}
                    disabled={busy}
                    data-talkmap-report-action="dismiss"
                    onClick={() => { void run(() => reportsStore.dismiss(entry.path, root)) }}
                  >
                    {t('report.action.dismiss')}
                  </button>
                  <button
                    type="button"
                    className={styles['reportActionBtn']}
                    disabled={busy}
                    data-talkmap-report-action="more"
                    onClick={openMoreMenu}
                  >
                    {t('report.action.more')} ▾
                  </button>
                </>
              )
            : (
                <>
                  <button
                    type="button"
                    className={styles['reportActionBtn']}
                    disabled={busy}
                    data-talkmap-report-action="open"
                    onClick={() => { void run(() => reportsStore.open(entry.path, false, root)) }}
                  >
                    {t('report.action.open')}
                  </button>
                  {isRead
                    ? (
                        <button
                          type="button"
                          className={styles['reportActionBtn']}
                          disabled={busy}
                          data-talkmap-report-action="mark-unread"
                          onClick={() => { void run(() => reportsStore.mark(entry.path, 'unread', root)) }}
                        >
                          {t('report.action.markUnread')}
                        </button>
                      )
                    : (
                        <button
                          type="button"
                          className={styles['reportActionBtn']}
                          disabled={busy}
                          data-talkmap-report-action="mark-read"
                          onClick={() => { void run(() => reportsStore.mark(entry.path, 'read', root)) }}
                        >
                          {t('report.action.markRead')}
                        </button>
                      )}
                  <button
                    type="button"
                    className={styles['reportActionBtn']}
                    disabled={busy}
                    data-talkmap-report-action="ask"
                    onClick={() => {
                      askReportInSession(entry, cardSessionIds, (msg) => { canvasActions.toast(msg) })
                    }}
                  >
                    {t('report.action.ask')}
                  </button>
                  <button
                    type="button"
                    className={styles['reportActionBtn']}
                    disabled={busy}
                    data-talkmap-report-action="more"
                    onClick={openMoreMenu}
                  >
                    {t('report.action.more')} ▾
                  </button>
                </>
              )}
      </div>
    </div>
  )
}

function FamilyList(props: {
  groups: readonly FamilyGroup[]
  root: string
  sessionId: string
  highlightPath: string | null
  cardSessionIds: ReadonlySet<string>
  onBusyError: (message: string) => void
  onOpenMore: (req: MoreMenuRequest) => void
}): React.JSX.Element {
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => {
    const init = new Set<string>()
    for (const g of props.groups) {
      if (props.highlightPath !== null && g.older.some(e => e.path === props.highlightPath)) {
        init.add(g.key)
      }
    }
    return init
  })

  useEffect(() => {
    if (props.highlightPath === null) return
    const target = props.groups.find(g => g.older.some(e => e.path === props.highlightPath))
    if (target !== undefined && !expanded.has(target.key)) {
      setExpanded(prev => new Set(prev).add(target.key))
    }
  }, [props.highlightPath, props.groups])

  const toggle = (key: string): void => {
    setExpanded((prev) => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }

  return (
    <div className={styles['reportList']}>
      {props.groups.map((group) => {
        const open = expanded.has(group.key)
        return (
          <div key={group.key} className={styles['reportFamily']}>
            <ReportRow
              entry={group.newest}
              root={props.root}
              sessionId={props.sessionId}
              highlighted={props.highlightPath === group.newest.path}
              cardSessionIds={props.cardSessionIds}
              onBusyError={props.onBusyError}
              onOpenMore={props.onOpenMore}
            />
            {group.older.length > 0
              ? (
                  <div className={styles['reportFamilyOlderWrap']}>
                    <button
                      type="button"
                      className={styles['reportFamilyToggle']}
                      data-talkmap-family-toggle={group.key}
                      onClick={() => { toggle(group.key) }}
                    >
                      {open
                        ? t('report.family.collapse')
                        : t('report.family.expand', { n: String(group.older.length) })}
                    </button>
                    {open
                      ? group.older.map(older => (
                          <ReportRow
                            key={older.path}
                            entry={older}
                            root={props.root}
                            sessionId={props.sessionId}
                            highlighted={props.highlightPath === older.path}
                            cardSessionIds={props.cardSessionIds}
                            isOlder
                            onBusyError={props.onBusyError}
                            onOpenMore={props.onOpenMore}
                          />
                        ))
                      : null}
                  </div>
                )
              : null}
          </div>
        )
      })}
    </div>
  )
}

export function ReportDrawer(props: ReportDrawerProps): React.JSX.Element {
  useSyncExternalStore(subscribeLocale, activeLocale, activeLocale)
  useSyncExternalStore(reportsStore.subscribe, reportsStore.getSnapshot)
  const drawerRef = useRef<HTMLElement | null>(null)
  const [otherOpen, setOtherOpen] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [rescanning, setRescanning] = useState(false)
  const [markingAll, setMarkingAll] = useState(false)
  const [rowMenu, setRowMenu] = useState<{ state: MenuState; key: string } | null>(null)

  const escStateRef = useRef({ rowMenu, onClose: props.onClose })
  escStateRef.current = { rowMenu, onClose: props.onClose }

  useEffect(() => {
    const release = mapUi.claimEscape('reports-drawer')
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      event.stopPropagation()
      event.stopImmediatePropagation()
      if (escStateRef.current.rowMenu !== null) {
        setRowMenu(null)
        return
      }
      escStateRef.current.onClose()
    }
    window.addEventListener('keydown', onKeyDown, { capture: true })
    return () => {
      window.removeEventListener('keydown', onKeyDown, { capture: true })
      release()
    }
  }, [])

  const { root, entries, excludeRules, scanning } = useMemo(
    () => reportsStore.entriesForSession(props.sessionId),
    [props.sessionId, reportsStore.getSnapshot().version],
  )

  const categorized = useMemo(() => {
    const pinned: ReportEntry[] = []
    const reports: ReportEntry[] = []
    const candidates: ReportEntry[] = []
    const others: ReportEntry[] = []
    const missing: ReportEntry[] = []
    for (const entry of entries) {
      if (entry.pinnedAt !== undefined) pinned.push(entry)
      else if (entry.missing !== undefined) missing.push(entry)
      else if (entry.candidate === true) candidates.push(entry)
      else if (!entry.countsForUnread) others.push(entry)
      else reports.push(entry)
    }
    return {
      // Each pinned file stands on its own (newest pin first), no family folding.
      pinned: [...pinned]
        .sort((a, b) => (b.pinnedAt ?? 0) - (a.pinnedAt ?? 0))
        .map(entry => ({ key: entry.path, newest: entry, older: [] })),
      reports: groupVersionFamilies(reports),
      candidates: groupVersionFamilies(candidates),
      others: groupVersionFamilies(others),
      missing: groupVersionFamilies(missing),
      otherCount: others.length,
    }
  }, [entries])

  const unreadPaths = useMemo(
    () => entries
      .filter(entry => entry.countsForUnread && (entry.status === 'unread' || entry.status === 'updated'))
      .map(entry => entry.path),
    [entries],
  )

  const openMore = (req: MoreMenuRequest): void => {
    const { entry, anchorRect, onOpenNote } = req
    const drawerRect = drawerRef.current?.getBoundingClientRect()
    const menuWidth = 190
    const left = drawerRect === undefined
      ? 12
      : Math.max(8, Math.min(anchorRect.left - drawerRect.left, drawerRect.width - menuWidth - 8))
    const rawTop = drawerRect === undefined ? 60 : anchorRect.bottom - drawerRect.top + 4
    const maxTop = drawerRect === undefined ? 600 : Math.max(12, drawerRect.height - 220)
    const top = Math.min(rawTop, maxTop)

    const items: MenuItem[] = []
    const close = (): void => { setRowMenu(null) }
    if (entry.missing === undefined) {
      items.push({
        key: 'reveal',
        icon: 'open',
        label: t('report.action.reveal'),
        onPick: () => {
          close()
          void reportsStore.open(entry.path, true, root).catch((err) => { setError(String(err)) })
        },
      })
    }
    items.push({
      key: 'note',
      icon: 'rename',
      label: t('report.action.note'),
      onPick: () => {
        close()
        onOpenNote()
      },
    })
    if (entry.excludedBy !== undefined && root !== '') {
      const rule = entry.excludedBy
      items.push({
        key: 'unexclude',
        icon: 'unread',
        label: t('report.action.unexclude'),
        onPick: () => {
          close()
          void reportsStore.exclude(root, rule, false).catch((err) => { setError(String(err)) })
        },
      })
    } else if (entry.rel !== null && root !== '' && entry.missing === undefined && entry.candidate !== true) {
      const fileRule = entry.rel
      const folderRule = parentFolderRule(entry.rel)
      items.push({
        key: 'exclude-file',
        label: `${t('report.action.exclude')}：${t('report.action.excludeFile')}`,
        onPick: () => {
          close()
          void reportsStore.exclude(root, fileRule, true).catch((err) => { setError(String(err)) })
        },
      })
      if (folderRule !== null) {
        items.push({
          key: 'exclude-folder',
          label: `${t('report.action.exclude')}：${t('report.action.excludeFolder')}`,
          onPick: () => {
            close()
            void reportsStore.exclude(root, folderRule, true).catch((err) => { setError(String(err)) })
          },
        })
      }
    }

    setRowMenu({
      key: `${entry.path}:${Date.now()}`,
      state: { left, top, items },
    })
  }

  // Auto-open "其他文件" when jumping to a file that sits inside it.
  useEffect(() => {
    if (props.highlightPath === null) return
    const inOthers = categorized.others.some(
      g => g.newest.path === props.highlightPath || g.older.some(o => o.path === props.highlightPath),
    )
    if (inOthers) setOtherOpen(true)
  }, [props.highlightPath, categorized.others])

  const hasDigest = props.digest !== undefined && !digestIsEmpty(props.digest)

  return (
    <aside
      ref={drawerRef}
      className={styles['reportDrawer']}
      role="dialog"
      aria-label={t('report.drawerTitle')}
      data-talkmap-report-drawer={props.sessionId}
      onClick={(event) => {
        event.stopPropagation()
        if (rowMenu !== null) setRowMenu(null)
      }}
      onPointerDown={(event) => { event.stopPropagation() }}
    >
      <div className={styles['reportDrawerHead']}>
        <div className={styles['reportDrawerHeadTop']}>
          <div className={styles['reportDrawerTitleWrap']}>
            <div className={styles['reportDrawerTitle']} title={props.title}>{props.title}</div>
            <div className={styles['reportDrawerSub']}>
              {t('report.drawerTitle')}
              {scanning ? ` · ${t('report.scanning')}` : ''}
            </div>
          </div>
          <button
            type="button"
            className={styles['drawerClose']}
            title={t('stack.close')}
            aria-label={t('stack.close')}
            data-talkmap-report-drawer-close=""
            onClick={() => {
              reportsUi.clearHighlight()
              props.onClose()
            }}
          >
            ×
          </button>
        </div>
        <div className={styles['reportDrawerHeadActions']}>
          <button
            type="button"
            className={styles['reportActionBtnPrimary']}
            data-talkmap-report-enter=""
            onClick={() => {
              reportsUi.closeDrawer()
              props.onOpenSession(props.sessionId)
            }}
          >
            {t('report.action.enterSession')}
          </button>
          {unreadPaths.length > 0
            ? (
                <button
                  type="button"
                  className={styles['reportActionBtn']}
                  disabled={markingAll}
                  data-talkmap-report-mark-all-read=""
                  onClick={() => {
                    setMarkingAll(true)
                    void reportsStore.markMany(unreadPaths, 'read', root)
                      .catch((err) => { setError(String(err)) })
                      .finally(() => { setMarkingAll(false) })
                  }}
                >
                  {t('report.action.markAllRead')}
                </button>
              )
            : null}
          <button
            type="button"
            className={styles['reportActionBtn']}
            disabled={rescanning || root === ''}
            title={t('report.rescan')}
            data-talkmap-report-rescan=""
            onClick={() => {
              if (root === '') return
              setRescanning(true)
              void reportsStore.rescan({ root, sessionId: props.sessionId })
                .catch((err) => { setError(String(err)) })
                .finally(() => { setRescanning(false) })
            }}
          >
            {t('report.rescan')}
          </button>
        </div>
      </div>

      <div
        className={styles['reportDrawerBody']}
        onScroll={() => { if (rowMenu !== null) setRowMenu(null) }}
      >
        {hasDigest && props.digest !== undefined && props.digest.summary !== ''
          ? (
              <div className={styles['reportDigestBox']} data-talkmap-report-digest="">
                <div className={styles['reportDigestLabel']}>{t('report.digestLabel')}</div>
                <div className={styles['reportDigestText']}>{props.digest.summary}</div>
              </div>
            )
          : null}

        {error !== null
          ? (
              <div className={styles['reportError']}>
                <span>{error}</span>
                <button type="button" className={styles['reportMiniBtn']} onClick={() => { setError(null) }}>×</button>
              </div>
            )
          : null}

        {categorized.pinned.length > 0
          ? (
              <section className={styles['reportSection']} data-talkmap-report-section="pinned">
                <div className={styles['reportSectionHead']}>
                  <span>{t('report.section.pinned')}</span>
                  <span className={styles['reportSectionCount']}>{categorized.pinned.length}</span>
                </div>
                <FamilyList
                  groups={categorized.pinned}
                  root={root}
                  sessionId={props.sessionId}
                  highlightPath={props.highlightPath}
                  cardSessionIds={props.cardSessionIds}
                  onBusyError={setError}
                  onOpenMore={openMore}
                />
              </section>
            )
          : null}

        <section className={styles['reportSection']} data-talkmap-report-section="reports">
          <div className={styles['reportSectionHead']}>
            <span>{t('report.section.reports')}</span>
            <span className={styles['reportSectionCount']}>{categorized.reports.length}</span>
          </div>
          {categorized.reports.length === 0
            ? (
                <div className={styles['reportEmpty']} data-talkmap-report-empty="">
                  {entries.length === 0 ? t('report.empty.none') : t('report.empty.reports')}
                </div>
              )
            : (
                <FamilyList
                  groups={categorized.reports}
                  root={root}
                  sessionId={props.sessionId}
                  highlightPath={props.highlightPath}
                  cardSessionIds={props.cardSessionIds}
                  onBusyError={setError}
                  onOpenMore={openMore}
                />
              )}
        </section>

        {categorized.candidates.length > 0
          ? (
              <section className={styles['reportSection']} data-talkmap-report-section="candidates">
                <div className={styles['reportSectionHead']}>
                  <span>{t('report.section.candidates')}</span>
                  <span className={styles['reportSectionCount']}>{categorized.candidates.length}</span>
                </div>
                <FamilyList
                  groups={categorized.candidates}
                  root={root}
                  sessionId={props.sessionId}
                  highlightPath={props.highlightPath}
                  cardSessionIds={props.cardSessionIds}
                  onBusyError={setError}
                  onOpenMore={openMore}
                />
              </section>
            )
          : null}

        {categorized.otherCount > 0
          ? (
              <section className={styles['reportSection']} data-talkmap-report-section="other">
                <button
                  type="button"
                  className={styles['reportSectionToggle']}
                  aria-expanded={otherOpen}
                  data-talkmap-report-other-toggle=""
                  onClick={() => { setOtherOpen(prev => !prev) }}
                >
                  <span>{otherOpen ? '▾ ' : '▸ '}{t('report.section.other')}</span>
                  <span className={styles['reportSectionCount']}>{categorized.otherCount}</span>
                </button>
                {otherOpen
                  ? (
                      <FamilyList
                        groups={categorized.others}
                        root={root}
                        sessionId={props.sessionId}
                        highlightPath={props.highlightPath}
                        cardSessionIds={props.cardSessionIds}
                        onBusyError={setError}
                        onOpenMore={openMore}
                      />
                    )
                  : null}
              </section>
            )
          : null}

        {categorized.missing.length > 0
          ? (
              <section className={styles['reportSection']} data-talkmap-report-section="missing">
                <div className={styles['reportSectionHead']}>
                  <span>{t('report.section.missing')}</span>
                  <span className={styles['reportSectionCount']}>{categorized.missing.length}</span>
                </div>
                <FamilyList
                  groups={categorized.missing}
                  root={root}
                  sessionId={props.sessionId}
                  highlightPath={props.highlightPath}
                  cardSessionIds={props.cardSessionIds}
                  onBusyError={setError}
                  onOpenMore={openMore}
                />
              </section>
            )
          : null}

        <section className={styles['reportSection']} data-talkmap-report-section="excludes">
          <div className={styles['reportSectionHead']}>
            <span>{t('report.section.excludes')}</span>
            <span className={styles['reportSectionCount']}>{excludeRules.length}</span>
          </div>
          {excludeRules.length === 0
            ? <div className={styles['reportEmpty']}>{t('report.empty.excludes')}</div>
            : (
                <div className={styles['reportExcludeRules']}>
                  {excludeRules.map(rule => (
                    <div key={rule} className={styles['reportExcludeRuleRow']} data-talkmap-exclude-rule={rule}>
                      <span className={styles['reportExcludeRuleText']} title={rule}>{rule}</span>
                      <button
                        type="button"
                        className={styles['reportMiniBtn']}
                        disabled={root === ''}
                        data-talkmap-exclude-remove={rule}
                        onClick={() => {
                          if (root === '') return
                          void reportsStore.exclude(root, rule, false).catch((err) => { setError(String(err)) })
                        }}
                      >
                        {t('report.exclude.remove')}
                      </button>
                    </div>
                  ))}
                </div>
              )}
        </section>
      </div>

      {rowMenu !== null
        ? (
            <ContextMenu
              key={rowMenu.key}
              menu={rowMenu.state}
              onClose={() => { setRowMenu(null) }}
            />
          )
        : null}
    </aside>
  )
}
