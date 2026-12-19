/**
 * External stores for reports on the map (docs/REPORTS.md):
 * - reportsStore: fetched ReportsResponse per workspace root, debounced SSE
 *   refetch (~300ms), shared by SessionCard badges, ReportDrawer, unread panel,
 *   and GlobalSearch.
 * - reportsUi: which conversation's report drawer is open (and optional
 *   highlighted file path), plus whether the unread or pinned panel is open.
 */
import { talkMapApi, type ApiError } from './api.ts'
import type {
  ReportEntry,
  ReportMarkStatus,
  ReportsResponse,
  ReportsSessionSummary,
} from './reports-types.ts'

export interface ReportsRootState {
  readonly root: string
  readonly loading: boolean
  readonly error?: string
  readonly data: ReportsResponse | null
  readonly fetchedAt: number
}

export interface ReportsSnapshot {
  readonly byRoot: Readonly<Record<string, ReportsRootState>>
  /** Combined per-session counts across all loaded roots. */
  readonly bySession: Readonly<Record<string, ReportsSessionSummary>>
  /** Maps sessionId -> the loaded workspace root owning its entries. */
  readonly rootBySession: Readonly<Record<string, string>>
  readonly version: number
}

type Listener = () => void

const INVALIDATE_DEBOUNCE_MS = 300

const listeners = new Set<Listener>()
const rootStates = new Map<string, ReportsRootState>()
const refetchTimers = new Map<string, ReturnType<typeof setTimeout>>()
const inFlight = new Map<string, number>()
let requestSeq = 0
let version = 0
let snapshot: ReportsSnapshot = { byRoot: {}, bySession: {}, rootBySession: {}, version: 0 }

function rebuildSnapshot(): void {
  const byRoot: Record<string, ReportsRootState> = {}
  const bySession: Record<string, ReportsSessionSummary> = {}
  const rootBySession: Record<string, string> = {}
  for (const [root, entry] of rootStates) {
    byRoot[root] = entry
    if (entry.data === null) continue
    for (const [sessionId, summary] of Object.entries(entry.data.bySession)) {
      const prev = bySession[sessionId]
      if (prev === undefined) {
        bySession[sessionId] = { ...summary }
        rootBySession[sessionId] = root
      } else {
        bySession[sessionId] = {
          total: prev.total + summary.total,
          reports: prev.reports + summary.reports,
          unread: prev.unread + summary.unread,
          updated: prev.updated + summary.updated,
          candidates: prev.candidates + summary.candidates,
          pinned: (prev.pinned ?? 0) + (summary.pinned ?? 0),
        }
      }
    }
    for (const file of entry.data.files) {
      if (rootBySession[file.owner.sessionId] === undefined) {
        rootBySession[file.owner.sessionId] = root
      }
    }
  }
  version += 1
  snapshot = { byRoot, bySession, rootBySession, version }
  for (const listener of listeners) listener()
}

function setRootState(root: string, next: ReportsRootState): void {
  rootStates.set(root, next)
  rebuildSnapshot()
}

async function fetchRoot(root: string): Promise<void> {
  if (root === '') return
  const seq = ++requestSeq
  inFlight.set(root, seq)
  const prev = rootStates.get(root)
  setRootState(root, {
    root,
    loading: true,
    ...(prev?.data !== undefined ? { data: prev.data } : { data: null }),
    fetchedAt: prev?.fetchedAt ?? 0,
  })
  try {
    const data = await talkMapApi.getReports(root)
    if (inFlight.get(root) !== seq) return
    setRootState(root, { root, loading: false, data, fetchedAt: Date.now() })
  } catch (error) {
    if (inFlight.get(root) !== seq) return
    const status = (error as ApiError)?.status
    // 404 is normal when a workspace root has no card sessions yet.
    if (status === 404) {
      setRootState(root, { root, loading: false, data: null, fetchedAt: Date.now() })
      return
    }
    setRootState(root, {
      root,
      loading: false,
      error: String(error),
      data: prev?.data ?? null,
      fetchedAt: prev?.fetchedAt ?? 0,
    })
  }
}

/** Find which loaded root holds a file path. */
function findRootForPath(filePath: string): string | undefined {
  for (const [root, state] of rootStates) {
    if (state.data?.files.some(file => file.path === filePath)) return root
  }
  return undefined
}

export const reportsStore = {
  getSnapshot(): ReportsSnapshot {
    return snapshot
  },
  subscribe(listener: Listener): () => void {
    listeners.add(listener)
    return () => { listeners.delete(listener) }
  },
  /** Fetch a root once if it has never been loaded. */
  ensureRoot(root: string): void {
    if (root === '') return
    const existing = rootStates.get(root)
    if (existing !== undefined && (existing.loading || existing.fetchedAt > 0)) return
    void fetchRoot(root)
  },
  ensureRoots(roots: readonly string[]): void {
    for (const root of roots) this.ensureRoot(root)
  },
  /** Force immediate refetch for a root. */
  refresh(root: string): Promise<void> {
    const pending = refetchTimers.get(root)
    if (pending !== undefined) {
      clearTimeout(pending)
      refetchTimers.delete(root)
    }
    return fetchRoot(root)
  },
  /** Debounced refetch (~300ms), called on SSE `reports` events. */
  invalidate(root: string): void {
    if (root === '') return
    // Only refetch roots that are loaded or requested (avoid hitting unknown roots).
    if (!rootStates.has(root)) return
    const prev = refetchTimers.get(root)
    if (prev !== undefined) clearTimeout(prev)
    refetchTimers.set(root, setTimeout(() => {
      refetchTimers.delete(root)
      void fetchRoot(root)
    }, INVALIDATE_DEBOUNCE_MS))
  },
  /** Every ReportEntry across all loaded roots, annotated with its owning root. */
  allEntries(): { root: string; entry: ReportEntry }[] {
    const out: { root: string; entry: ReportEntry }[] = []
    for (const [root, state] of rootStates) {
      if (state.data === null) continue
      for (const entry of state.data.files) out.push({ root, entry })
    }
    return out
  },
  /** Entries owned by one session across loaded roots. */
  entriesForSession(sessionId: string): { root: string; entries: ReportEntry[]; excludeRules: string[]; scanning: boolean } {
    const entries: ReportEntry[] = []
    const rules = new Set<string>()
    let scanning = false
    let root = snapshot.rootBySession[sessionId] ?? ''
    for (const [r, state] of rootStates) {
      if (state.data === null) continue
      const mine = state.data.files.filter(file => file.owner.sessionId === sessionId)
      if (mine.length > 0) {
        if (root === '') root = r
        entries.push(...mine)
        for (const rule of state.data.excludeRules) rules.add(rule)
        if (state.data.scanning) scanning = true
      }
    }
    if (root !== '' && rules.size === 0) {
      const data = rootStates.get(root)?.data
      if (data !== null && data !== undefined) {
        for (const rule of data.excludeRules) rules.add(rule)
        if (data.scanning) scanning = true
      }
    }
    return { root, entries, excludeRules: [...rules], scanning }
  },
  // ---- Mutations (refresh owning root after success) ---------------------
  async mark(filePath: string, status: ReportMarkStatus, rootHint?: string): Promise<void> {
    await talkMapApi.markReport(filePath, status)
    const root = rootHint ?? findRootForPath(filePath)
    if (root !== undefined && root !== '') await this.refresh(root)
  },
  async markMany(filePaths: readonly string[], status: ReportMarkStatus, rootHint?: string): Promise<void> {
    if (filePaths.length === 0) return
    await talkMapApi.markReports(filePaths, status)
    const roots = new Set<string>()
    if (rootHint !== undefined && rootHint !== '') roots.add(rootHint)
    for (const p of filePaths) {
      const r = findRootForPath(p)
      if (r !== undefined && r !== '') roots.add(r)
    }
    await Promise.all([...roots].map(r => this.refresh(r)))
  },
  async note(filePath: string, note: string, rootHint?: string): Promise<void> {
    await talkMapApi.noteReport(filePath, note)
    const root = rootHint ?? findRootForPath(filePath)
    if (root !== undefined && root !== '') await this.refresh(root)
  },
  async pin(filePath: string, pinned: boolean, rootHint?: string): Promise<void> {
    await talkMapApi.pinReport(filePath, pinned)
    const root = rootHint ?? findRootForPath(filePath)
    if (root !== undefined && root !== '') await this.refresh(root)
  },
  async exclude(root: string, rule: string, on: boolean): Promise<void> {
    await talkMapApi.excludeReport(root, rule, on)
    await this.refresh(root)
  },
  async assign(filePath: string, sessionId: string, rootHint?: string): Promise<void> {
    await talkMapApi.assignReport(filePath, sessionId)
    const root = rootHint ?? findRootForPath(filePath)
    if (root !== undefined && root !== '') await this.refresh(root)
  },
  async dismiss(filePath: string, rootHint?: string): Promise<void> {
    await talkMapApi.dismissReport(filePath)
    const root = rootHint ?? findRootForPath(filePath)
    if (root !== undefined && root !== '') await this.refresh(root)
  },
  async relink(filePath: string, newPath: string, rootHint?: string): Promise<void> {
    await talkMapApi.relinkReport(filePath, newPath)
    const root = rootHint ?? findRootForPath(filePath)
    if (root !== undefined && root !== '') await this.refresh(root)
  },
  async open(filePath: string, reveal?: boolean, rootHint?: string): Promise<void> {
    await talkMapApi.openReport(filePath, reveal)
    const root = rootHint ?? findRootForPath(filePath)
    if (root !== undefined && root !== '') await this.refresh(root)
  },
  async rescan(opts: { root?: string; sessionId?: string }): Promise<void> {
    await talkMapApi.rescanReports(opts)
    if (opts.root !== undefined && opts.root !== '') await this.refresh(opts.root)
    else {
      await Promise.all([...rootStates.keys()].map(root => this.refresh(root)))
    }
  },
}

// ---- UI state (drawer & unread panel) -----------------------------------

export type UnreadScope = 'page' | 'all'

export interface ReportsUiState {
  readonly drawerSessionId: string | null
  readonly highlightPath: string | null
  readonly unreadOpen: boolean
  readonly pinnedOpen: boolean
  /** Shared by the unread and pinned panels (and their button counts). */
  readonly unreadScope: UnreadScope
}

let uiState: ReportsUiState = {
  drawerSessionId: null,
  highlightPath: null,
  unreadOpen: false,
  pinnedOpen: false,
  unreadScope: 'page',
}
const uiListeners = new Set<Listener>()

function setUiState(patch: Partial<ReportsUiState>): void {
  uiState = { ...uiState, ...patch }
  for (const listener of uiListeners) listener()
}

export const reportsUi = {
  getSnapshot(): ReportsUiState {
    return uiState
  },
  subscribe(listener: Listener): () => void {
    uiListeners.add(listener)
    return () => { uiListeners.delete(listener) }
  },
  openDrawer(sessionId: string, highlightPath?: string): void {
    setUiState({
      drawerSessionId: sessionId,
      highlightPath: highlightPath ?? null,
      unreadOpen: false,
      pinnedOpen: false,
    })
  },
  closeDrawer(): void {
    if (uiState.drawerSessionId === null && uiState.highlightPath === null) return
    setUiState({ drawerSessionId: null, highlightPath: null })
  },
  clearHighlight(): void {
    if (uiState.highlightPath === null) return
    setUiState({ highlightPath: null })
  },
  setUnreadOpen(open: boolean): void {
    if (uiState.unreadOpen === open) return
    setUiState({ unreadOpen: open, ...(open ? { pinnedOpen: false, drawerSessionId: null, highlightPath: null } : {}) })
  },
  setPinnedOpen(open: boolean): void {
    if (uiState.pinnedOpen === open) return
    setUiState({ pinnedOpen: open, ...(open ? { unreadOpen: false, drawerSessionId: null, highlightPath: null } : {}) })
  },
  togglePinned(): void {
    this.setPinnedOpen(!uiState.pinnedOpen)
  },
  setUnreadScope(scope: UnreadScope): void {
    if (uiState.unreadScope === scope) return
    setUiState({ unreadScope: scope })
  },
  toggleUnread(): void {
    this.setUnreadOpen(!uiState.unreadOpen)
  },
}
