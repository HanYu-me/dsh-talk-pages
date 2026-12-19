/**
 * Shared client helpers for report actions, formatting, and grouping.
 */
import type { ReportEntry } from './reports-types.ts'
import { draftWatch } from './draft-watch.ts'
import { openSessionInUi } from './map-state.ts'
import { t } from './i18n.ts'

const CONVERSATION_PREFIX = 'dsh.conversation.'

function pad2(n: number): string {
  return String(n).padStart(2, '0')
}

/** `yyyy-mm-dd hh:mm` in local time for the "问这个对话" prompt. */
export function formatDateTime(ms: number): string {
  const d = new Date(ms)
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`
}

/** `mm-dd` short stamp for row metadata and attribution. */
export function formatMonthDay(ms: number): string {
  const d = new Date(ms)
  return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
}

/** Parent folder of a rel path (with trailing slash), or null for root/outside. */
export function parentFolderRule(rel: string | null): string | null {
  if (rel === null) return null
  const normalized = rel.replace(/\\/g, '/')
  const idx = normalized.lastIndexOf('/')
  if (idx <= 0) return null
  return normalized.slice(0, idx + 1)
}

/** Display directory portion of a report entry. */
export function displayFolder(entry: ReportEntry): string {
  if (entry.rel !== null) {
    const normalized = entry.rel.replace(/\\/g, '/')
    const idx = normalized.lastIndexOf('/')
    return idx < 0 ? './' : normalized.slice(0, idx + 1)
  }
  const normalized = entry.path.replace(/\\/g, '/')
  const idx = normalized.lastIndexOf('/')
  return idx < 0 ? entry.path : normalized.slice(0, idx + 1)
}

/** Target session for "问这个对话" per docs/REPORTS.md. */
export function askTargetSession(entry: ReportEntry, cardSessionIds: ReadonlySet<string>): string {
  const lastBy = entry.lastChangeBy.sessionId
  if (lastBy !== null && cardSessionIds.has(lastBy)) return lastBy
  return entry.owner.sessionId
}

/** Build the exact draft text specified in docs/REPORTS.md. */
export function buildAskReportText(entry: ReportEntry): string {
  const pathLabel = entry.rel ?? entry.path
  const base = t('report.askDraft', {
    name: entry.name,
    rel: pathLabel,
    time: formatDateTime(entry.modifiedAt),
  })
  const note = entry.note?.trim() ?? ''
  if (note === '') return base
  return `${base}\n${t('report.askNoteLine', { note })}`
}

/**
 * Append `text` to `localStorage['dsh.conversation.<sessionId>'].draft`,
 * keeping the existing draft shape (`string` or `{ text, references }`) and
 * preserving all sibling properties (e.g. `view`).
 */
export function writeConversationDraft(sessionId: string, text: string): void {
  if (typeof localStorage === 'undefined') return
  const key = `${CONVERSATION_PREFIX}${sessionId}`
  let stored: Record<string, unknown> = {}
  try {
    const raw = localStorage.getItem(key)
    if (raw !== null) {
      const parsed: unknown = JSON.parse(raw)
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
        stored = { ...(parsed as Record<string, unknown>) }
      }
    }
  } catch {
    stored = {}
  }

  const prevDraft = stored['draft']
  let nextDraft: unknown
  if (typeof prevDraft === 'string') {
    nextDraft = prevDraft.trim() === '' ? text : `${prevDraft}\n\n${text}`
  } else if (prevDraft !== null && typeof prevDraft === 'object' && !Array.isArray(prevDraft)) {
    const draftObj = prevDraft as Record<string, unknown>
    const prevText = typeof draftObj['text'] === 'string' ? draftObj['text'] : ''
    const nextText = prevText.trim() === '' ? text : `${prevText}\n\n${text}`
    nextDraft = { ...draftObj, text: nextText }
  } else {
    nextDraft = text
  }
  stored['draft'] = nextDraft
  localStorage.setItem(key, JSON.stringify(stored))
  draftWatch.refresh()
}

/** Execute "问这个对话": write draft, open session, copy clipboard, toast. */
export function askReportInSession(
  entry: ReportEntry,
  cardSessionIds: ReadonlySet<string>,
  onToast?: (message: string) => void,
): string {
  const target = askTargetSession(entry, cardSessionIds)
  const text = buildAskReportText(entry)
  writeConversationDraft(target, text)
  openSessionInUi(target)
  try {
    void navigator.clipboard?.writeText(text)?.catch(() => {})
  } catch { /* clipboard may be unavailable */ }
  onToast?.(t('report.toast.asked'))
  return target
}

/** Group entries into version families (newest first inside each group). */
/** i18n key and CSS-module class of a status chip. */
export function statusMeta(status: ReportEntry['status']): { labelKey: string; className: string } {
  switch (status) {
    case 'unread': return { labelKey: 'report.status.unread', className: 'reportStatusUnread' }
    case 'reading': return { labelKey: 'report.status.reading', className: 'reportStatusReading' }
    case 'read': return { labelKey: 'report.status.read', className: 'reportStatusRead' }
    case 'updated': return { labelKey: 'report.status.updated', className: 'reportStatusUpdated' }
  }
}

export interface FamilyGroup {
  key: string
  newest: ReportEntry
  older: ReportEntry[]
}

export function groupVersionFamilies(entries: readonly ReportEntry[]): FamilyGroup[] {
  const byFamily = new Map<string, ReportEntry[]>()
  const seenFamily = new Set<string>()
  const result: FamilyGroup[] = []

  const compareNewest = (a: ReportEntry, b: ReportEntry): number =>
    b.modifiedAt - a.modifiedAt || b.firstSeenAt - a.firstSeenAt

  for (const entry of entries) {
    if (entry.family === undefined || entry.family === '') {
      result.push({ key: `file:${entry.path}`, newest: entry, older: [] })
      continue
    }
    const list = byFamily.get(entry.family)
    if (list === undefined) {
      byFamily.set(entry.family, [entry])
      if (!seenFamily.has(entry.family)) {
        seenFamily.add(entry.family)
        result.push({ key: `family:${entry.family}`, newest: entry, older: [] })
      }
    } else {
      list.push(entry)
    }
  }

  return result.map((group) => {
    if (!group.key.startsWith('family:')) return group
    const familyKey = group.key.slice('family:'.length)
    const sorted = [...(byFamily.get(familyKey) ?? [])].sort(compareNewest)
    const [newest, ...older] = sorted
    return { key: group.key, newest: newest ?? group.newest, older }
  })
}
