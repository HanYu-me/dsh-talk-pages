/**
 * ReportsTracker: links workspace files to card conversations using four
 * signals (presented, write/edit, bash/run_command, folder watcher), persists
 * synced per-workspace state files, tracks per-session cursors locally, and
 * answers the /talk-pages/reports HTTP surface (docs/REPORTS.md).
 */
import { spawn } from 'node:child_process'
import { readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import type { SessionQueryService, SessionRecordLite } from '../dsh-host.ts'
import type { TalkMapStore } from '../store.ts'
import {
  buildWorkspaceFileIndex,
  computeFingerprint,
  diffChangedSections,
  findMoveCandidates,
  type WorkspaceFileIndex,
} from './fingerprint.ts'
import {
  canonicalSessionId,
  classifyKind,
  findWorkspaceRoot,
  fromStateKey,
  hasHiddenOrDraftSegment,
  isIgnoredPath,
  isInsideRoot,
  isPrimaryReportExt,
  isReportOrDataKind,
  matchExcludeRule,
  normalizeExcludeRule,
  normalizePath,
  toStateKey,
  versionFamilyKey,
} from './paths.ts'
import {
  commandMentionsBasename,
  extractCommandPaths,
  extractPresentedFiles,
  extractShellCommand,
  extractToolResultCallId,
  extractWriteCall,
} from './signals.ts'
import {
  createEmptyState,
  defaultCursorPath,
  defaultDshHome,
  defaultStateFilePath,
  loadCursors,
  loadStateFile,
  mergeStateFiles,
  saveCursorsAtomic,
  saveStateFileAtomic,
} from './state-file.ts'
import type {
  FileRecord,
  MarkStatus,
  NormalizedSessionEvent,
  OpenFileFn,
  OwnerHow,
  ReportEntry,
  ReportsCursorMap,
  ReportsResponse,
  ReportsStateFile,
  SessionHeaderLite,
  SessionReportCounts,
  TouchHow,
} from './types.ts'
import { WorkspaceWatcher } from './watcher.ts'
import { buildSessionLogIndex, readSessionLog } from './zstd.ts'

const MAX_TOUCHED_BY = 20
const SHELL_PRE_WINDOW_MS = 5_000
const SHELL_POST_WINDOW_MS = 30_000
const WATCHER_RECENT_CALL_MS = 30_000
const SCAN_CONCURRENCY = 4
const SCAN_EVENT_YIELD_EVERY = 100
const STATE_SAVE_DEBOUNCE_MS = 1_000
const CHANGE_NOTIFY_DEBOUNCE_MS = 150

function yieldEventLoop(): Promise<void> {
  return new Promise(resolve => setImmediate(resolve))
}
const RELEVANT_LIVE_EVENTS = new Set([
  'deliverables/presented',
  'tool/call',
  'tool/result',
  'working-directory/change',
])

function extractWorkingDirectory(event: NormalizedSessionEvent): string | null {
  if (event.type !== 'working-directory/change') return null
  const data = event.data
  if (data !== null && typeof data === 'object' && !Array.isArray(data)) {
    const cwd = (data as Record<string, unknown>).cwd
    if (typeof cwd === 'string' && cwd.trim() !== '') return normalizePath(cwd.trim())
  }
  return null
}

interface TrackedShellCall {
  callId: string
  rootSessionId: string
  workspaceRoot: string
  cwd: string
  command: string
  startedAt: number
  endedAt?: number
  liveStartedAt: number
  liveEndedAt?: number
  evaluated: boolean
}

interface WorkspaceBucket {
  root: string
  stateFilePath: string
  state: ReportsStateFile
  loaded: boolean
  scanning: boolean
  saveTimer?: ReturnType<typeof setTimeout>
  notifyTimer?: ReturnType<typeof setTimeout>
  watcher?: WorkspaceWatcher
}

export interface ReportsTrackerOptions {
  storeReady: Promise<TalkMapStore>
  sessionQuery?: SessionQueryService
  listWorkspacePaths?: () => Promise<string[]>
  dshHome?: string
  cursorPath?: string
  /** Redirect state files outside the workspace (used by read-only dry-run). */
  stateFilePathForRoot?: (root: string) => string
  /** Disable fs.watch (used by dry-run). */
  enableWatcher?: boolean
  watcherDebounceMs?: number
  saveDebounceMs?: number
  opener?: OpenFileFn
  /** Override session log reader (used by tests to count decompression reads). */
  readLog?: typeof readSessionLog
  onChange?: (root: string) => void
  log?: (message: string) => void
  warn?: (message: string) => void
}

function defaultOpenFile(targetPath: string, reveal: boolean): Promise<void> {
  return new Promise((resolve, reject) => {
    let cmd: string
    let args: string[]
    if (process.platform === 'darwin') {
      cmd = 'open'
      args = reveal ? ['-R', targetPath] : [targetPath]
    } else if (process.platform === 'win32') {
      cmd = 'explorer'
      args = reveal ? [`/select,${targetPath}`] : [targetPath]
    } else {
      cmd = 'xdg-open'
      args = [reveal ? path.dirname(targetPath) : targetPath]
    }
    try {
      const child = spawn(cmd, args, { detached: true, stdio: 'ignore' })
      child.once('error', reject)
      child.unref()
      resolve()
    } catch (error) {
      reject(error)
    }
  })
}

async function readRegisteredWorkspacePathsFromDisk(dshHome: string): Promise<string[]> {
  try {
    const raw = JSON.parse(await readFile(path.join(dshHome, 'storages', 'workspace.json'), 'utf8')) as {
      tables?: { workspaces?: Record<string, { path?: unknown }> }
    }
    const table = raw.tables?.workspaces ?? {}
    return Object.values(table)
      .map(entry => (typeof entry?.path === 'string' ? normalizePath(entry.path) : ''))
      .filter(p => p !== '')
  } catch {
    return []
  }
}

export class ReportsTracker {
  private readonly dshHome: string
  private readonly cursorPath: string
  private readonly enableWatcher: boolean
  private readonly watcherDebounceMs: number
  private readonly saveDebounceMs: number
  private readonly opener: OpenFileFn
  private readonly readLogFn: typeof readSessionLog

  private readonly buckets = new Map<string, WorkspaceBucket>()
  private readonly headersByCanonical = new Map<string, SessionHeaderLite>()
  private readonly currentCwdByCanonical = new Map<string, string>()
  private readonly sessionQueues = new Map<string, Promise<void>>()
  private readonly cardSessionsByCanonical = new Map<string, string>()
  private readonly openShellCalls = new Map<string, TrackedShellCall>()
  private readonly recentShellCalls: TrackedShellCall[] = []
  private readonly externalExcludeCache = new Map<string, { mtimeMs: number; rules: string[] }>()
  private sessionLogIndex: Map<string, string> | undefined
  private registeredRoots: string[] = []
  private cursors: ReportsCursorMap = {}
  private cursorsLoaded = false
  private cursorSaveTimer: ReturnType<typeof setTimeout> | undefined
  private initPromise: Promise<void> | undefined
  private disposed = false

  constructor(private readonly options: ReportsTrackerOptions) {
    this.dshHome = options.dshHome ?? defaultDshHome()
    this.cursorPath = options.cursorPath ?? defaultCursorPath(this.dshHome)
    this.enableWatcher = options.enableWatcher ?? true
    this.watcherDebounceMs = options.watcherDebounceMs ?? 1500
    this.saveDebounceMs = options.saveDebounceMs ?? STATE_SAVE_DEBOUNCE_MS
    this.opener = options.opener ?? defaultOpenFile
    this.readLogFn = options.readLog ?? readSessionLog
  }

  /** Initialize caches, load cursors, and trigger initial catch-up scan. */
  start(): Promise<void> {
    if (this.initPromise !== undefined) return this.initPromise
    this.initPromise = this.doStart().catch((error) => {
      this.options.warn?.(`[dsh-talk-pages] reports init failed: ${String(error)}`)
    })
    return this.initPromise
  }

  private async doStart(): Promise<void> {
    await this.ensureCursorsLoaded()
    await this.refreshIndex()
    const roots = this.getActiveRoots()
    for (const root of roots) {
      await this.ensureBucket(root)
    }
    if (this.disposed) return
    // Kick off catch-up scan in the background so startup never blocks.
    for (const root of roots) {
      void this.scanRoot(root, { fromStart: false })
    }
  }

  private async ensureCursorsLoaded(): Promise<void> {
    if (this.cursorsLoaded) return
    this.cursors = await loadCursors(this.cursorPath)
    this.cursorsLoaded = true
  }

  /** Refresh registered workspace roots, session headers, and card sessions. */
  async refreshIndex(): Promise<void> {
    const roots = new Set<string>()
    if (this.options.listWorkspacePaths !== undefined) {
      try {
        for (const p of await this.options.listWorkspacePaths()) {
          if (p !== '') roots.add(normalizePath(p))
        }
      } catch {
        // Optional service method may fail.
      }
    }
    for (const p of await readRegisteredWorkspacePathsFromDisk(this.dshHome)) {
      roots.add(p)
    }
    this.registeredRoots = [...roots]

    if (this.options.sessionQuery !== undefined) {
      try {
        const records = await this.options.sessionQuery.listSessions()
        for (const record of records) {
          this.recordHeader({
            id: record.header.id,
            ...(record.header.cwd !== undefined ? { cwd: record.header.cwd } : {}),
            ...(record.header.parentSession !== undefined ? { parentSession: record.header.parentSession } : {}),
            createdAt: record.header.createdAt,
          })
        }
      } catch {
        // Session query may be temporarily unavailable.
      }
    }

    try {
      const store = await this.options.storeReady
      this.cardSessionsByCanonical.clear()
      for (const [, card] of store.cards.entries()) {
        this.cardSessionsByCanonical.set(canonicalSessionId(card.sessionId), card.sessionId)
      }
    } catch {
      // Store may have failed to open.
    }
  }

  private recordHeader(header: SessionHeaderLite): void {
    const key = canonicalSessionId(header.id)
    const prev = this.headersByCanonical.get(key)
    this.headersByCanonical.set(key, {
      id: header.id,
      cwd: header.cwd ?? prev?.cwd,
      parentSession: header.parentSession ?? prev?.parentSession,
      createdAt: header.createdAt ?? prev?.createdAt,
    })
  }

  /** Find the nearest ancestor (including self) that is a card session. */
  resolveRootSessionId(sessionId: string): string | undefined {
    const visited = new Set<string>()
    let cur: string | undefined = canonicalSessionId(sessionId)
    while (cur !== undefined && cur !== '' && !visited.has(cur)) {
      visited.add(cur)
      const cardSessionId = this.cardSessionsByCanonical.get(cur)
      if (cardSessionId !== undefined) return cardSessionId
      const header = this.headersByCanonical.get(cur)
      if (header?.parentSession === undefined || header.parentSession === '') break
      cur = canonicalSessionId(header.parentSession)
    }
    return undefined
  }

  /** Resolve workspace root for a card session using longest-match against registered roots. */
  resolveWorkspaceRootForSession(sessionId: string): string | undefined {
    const header = this.headersByCanonical.get(canonicalSessionId(sessionId))
    const cwd = header?.cwd
    if (cwd === undefined || cwd === '') return undefined
    return findWorkspaceRoot(cwd, this.registeredRoots) ?? normalizePath(cwd)
  }

  /** All known workspace roots that are registered or hold card sessions. */
  getActiveRoots(): string[] {
    const roots = new Set<string>(this.registeredRoots.map(normalizePath))
    for (const cardSessionId of this.cardSessionsByCanonical.values()) {
      const root = this.resolveWorkspaceRootForSession(cardSessionId)
      if (root !== undefined) roots.add(root)
    }
    return [...roots]
  }

  /** Card session ids mapped to a given workspace root. */
  getCardSessionsForRoot(root: string): string[] {
    const normRoot = normalizePath(root)
    const out: string[] = []
    for (const cardSessionId of this.cardSessionsByCanonical.values()) {
      if (this.resolveWorkspaceRootForSession(cardSessionId) === normRoot) {
        out.push(cardSessionId)
      }
    }
    return out
  }

  private getAllowedRoot(rawRoot: string): string | null {
    const normRoot = normalizePath(rawRoot)
    if (this.buckets.has(normRoot)) return normRoot
    for (const root of this.getActiveRoots()) {
      if (root === normRoot) return normRoot
    }
    return null
  }

  private async ensureBucket(root: string): Promise<WorkspaceBucket> {
    const normRoot = normalizePath(root)
    let bucket = this.buckets.get(normRoot)
    if (bucket !== undefined) {
      if (!bucket.loaded) {
        bucket.state = await loadStateFile(bucket.stateFilePath)
        bucket.loaded = true
      }
      return bucket
    }
    const stateFilePath = this.options.stateFilePathForRoot?.(normRoot) ?? defaultStateFilePath(normRoot)
    const state = await loadStateFile(stateFilePath)
    bucket = {
      root: normRoot,
      stateFilePath,
      state,
      loaded: true,
      scanning: false,
    }
    this.buckets.set(normRoot, bucket)
    if (this.enableWatcher && !this.disposed) {
      const hasCardSessions = this.getCardSessionsForRoot(normRoot).length > 0
      if (hasCardSessions) this.startWatcher(bucket)
    }
    return bucket
  }

  private startWatcher(bucket: WorkspaceBucket): void {
    if (bucket.watcher !== undefined || this.disposed || !this.enableWatcher) return
    const watcher = new WorkspaceWatcher({
      root: bucket.root,
      debounceMs: this.watcherDebounceMs,
      onStateFileChange: () => { void this.reloadAndMergeBucket(bucket) },
      onFileChange: (absPath) => { void this.handleWatchedFile(bucket, absPath) },
      isKnownPath: (absPath) => {
        const { key } = toStateKey(absPath, bucket.root)
        return bucket.state.files[key] !== undefined
      },
      warn: this.options.warn,
    })
    watcher.start()
    bucket.watcher = watcher
  }

  private async reloadAndMergeBucket(bucket: WorkspaceBucket): Promise<void> {
    const incoming = await loadStateFile(bucket.stateFilePath)
    const { merged, changed } = mergeStateFiles(bucket.state, incoming)
    if (changed) {
      bucket.state = merged
      this.notifyChange(bucket)
    }
  }

  private scheduleSave(bucket: WorkspaceBucket): void {
    bucket.state.updatedAt = Math.max(bucket.state.updatedAt, Date.now())
    if (this.saveDebounceMs <= 0) {
      void saveStateFileAtomic(bucket.stateFilePath, bucket.state).catch((error) => {
        this.options.warn?.(`[dsh-talk-pages] failed to save reports state: ${String(error)}`)
      })
      return
    }
    if (bucket.saveTimer !== undefined) clearTimeout(bucket.saveTimer)
    bucket.saveTimer = setTimeout(() => {
      bucket.saveTimer = undefined
      void saveStateFileAtomic(bucket.stateFilePath, bucket.state).catch((error) => {
        this.options.warn?.(`[dsh-talk-pages] failed to save reports state: ${String(error)}`)
      })
    }, this.saveDebounceMs)
    bucket.saveTimer.unref?.()
  }

  /** Force pending state and cursor writes to disk immediately. */
  async flush(): Promise<void> {
    for (const bucket of this.buckets.values()) {
      if (bucket.saveTimer !== undefined) {
        clearTimeout(bucket.saveTimer)
        bucket.saveTimer = undefined
      }
      if (bucket.loaded) {
        await saveStateFileAtomic(bucket.stateFilePath, bucket.state)
      }
    }
    if (this.cursorSaveTimer !== undefined) {
      clearTimeout(this.cursorSaveTimer)
      this.cursorSaveTimer = undefined
    }
    if (this.cursorsLoaded) {
      await saveCursorsAtomic(this.cursorPath, this.cursors)
    }
  }

  private scheduleCursorSave(): void {
    if (this.cursorSaveTimer !== undefined) return
    this.cursorSaveTimer = setTimeout(() => {
      this.cursorSaveTimer = undefined
      void saveCursorsAtomic(this.cursorPath, this.cursors).catch((error) => {
        this.options.warn?.(`[dsh-talk-pages] failed to save report cursors: ${String(error)}`)
      })
    }, 1000)
    this.cursorSaveTimer.unref?.()
  }

  private notifyChange(bucket: WorkspaceBucket): void {
    if (this.options.onChange === undefined) return
    if (bucket.notifyTimer !== undefined) return
    bucket.notifyTimer = setTimeout(() => {
      bucket.notifyTimer = undefined
      if (!this.disposed) this.options.onChange?.(bucket.root)
    }, CHANGE_NOTIFY_DEBOUNCE_MS)
    bucket.notifyTimer.unref?.()
  }

  /** Called when a card is added/changed in `store.cards`. */
  async handleCardAdded(sessionId: string): Promise<void> {
    await this.ensureCursorsLoaded()
    await this.refreshIndex()
    const root = this.resolveWorkspaceRootForSession(sessionId)
    if (root === undefined) return
    const bucket = await this.ensureBucket(root)
    if (this.enableWatcher && !this.disposed) this.startWatcher(bucket)
    await this.scanSessionsForRoot(bucket, [sessionId], { fromStart: false })
  }

  /**
   * Handle a live `session/event` emission from the DSH host.
   * Returns synchronously (no I/O) for irrelevant event types, and serializes
   * processing per canonical session id so order and cursors stay monotonic.
   */
  handleLiveEvent(header: SessionHeaderLite, event: NormalizedSessionEvent): Promise<void> {
    if (this.disposed) return Promise.resolve()
    if (!RELEVANT_LIVE_EVENTS.has(event.type)) return Promise.resolve()

    const canonical = canonicalSessionId(header.id)
    const prev = this.sessionQueues.get(canonical) ?? Promise.resolve()
    const next = prev
      .then(() => this.processLiveEventSerial(header, event))
      .catch((error) => {
        this.options.warn?.(`[dsh-talk-pages] reports live event failed: ${String(error)}`)
      })
      .finally(() => {
        if (this.sessionQueues.get(canonical) === next) {
          this.sessionQueues.delete(canonical)
        }
      })
    this.sessionQueues.set(canonical, next)
    return next
  }

  private async processLiveEventSerial(header: SessionHeaderLite, event: NormalizedSessionEvent): Promise<void> {
    if (this.disposed) return
    await this.ensureCursorsLoaded()
    this.recordHeader(header)

    const canonical = canonicalSessionId(header.id)
    const lastSeq = this.cursors[canonical]?.seq ?? -1
    if (event.seq <= lastSeq) return

    const nextCwd = extractWorkingDirectory(event)
    if (nextCwd !== null) {
      this.currentCwdByCanonical.set(canonical, nextCwd)
      if (event.seq > (this.cursors[canonical]?.seq ?? -1)) {
        // Clear cached log size/mtime so catch-up checks the updated file.
        this.cursors[canonical] = { seq: event.seq }
        this.scheduleCursorSave()
      }
      return
    }

    const rootSessionId = this.resolveRootSessionId(header.id)
    if (rootSessionId === undefined) return
    const workspaceRoot = this.resolveWorkspaceRootForSession(rootSessionId)
    if (workspaceRoot === undefined) return

    const bucket = await this.ensureBucket(workspaceRoot)
    if (this.enableWatcher && !this.disposed) this.startWatcher(bucket)
    const sessionCwd = this.currentCwdByCanonical.get(canonical)
      ?? header.cwd
      ?? this.headersByCanonical.get(canonical)?.cwd
      ?? workspaceRoot

    const changed = await this.processEvent(bucket, rootSessionId, sessionCwd, event, true)
    if (event.seq > (this.cursors[canonical]?.seq ?? -1)) {
      this.cursors[canonical] = { seq: event.seq }
      this.scheduleCursorSave()
    }
    if (changed) {
      this.scheduleSave(bucket)
      this.notifyChange(bucket)
    }
  }

  private pushTouch(record: FileRecord, sessionId: string, at: number, how: TouchHow): void {
    const exists = record.touchedBy.some(
      t => t.sessionId === sessionId && t.at === at && t.how === how,
    )
    if (!exists) {
      record.touchedBy.unshift({ sessionId, at, how })
      record.touchedBy.sort((a, b) => b.at - a.at)
      if (record.touchedBy.length > MAX_TOUCHED_BY) {
        record.touchedBy.length = MAX_TOUCHED_BY
      }
    }
    if (at >= record.lastChangeBy.at) {
      record.lastChangeBy = { sessionId, at }
    }
  }

  private async upsertFileSignal(
    bucket: WorkspaceBucket,
    absPath: string,
    opts: {
      sessionId: string
      how: OwnerHow
      touchHow: TouchHow
      at: number
      description?: string
      candidate?: boolean
      overrideOwner?: boolean
      fingerprintNow?: boolean
      requireExists?: boolean
    },
  ): Promise<boolean> {
    const normPath = normalizePath(absPath)
    const { key } = toStateKey(normPath, bucket.root)
    const existing = bucket.state.files[key]
    const fp = (opts.fingerprintNow ?? true) ? await computeFingerprint(normPath) : null
    // Non-presented signals never create entries for files that do not exist.
    if (existing === undefined && opts.requireExists === true && fp === null) {
      return false
    }
    const now = Date.now()
    const eventTime = opts.at || now

    if (existing === undefined) {
      const record: FileRecord = {
        updatedAt: now,
        kind: classifyKind(normPath),
        owner: { sessionId: opts.sessionId, how: opts.how },
        touchedBy: [{ sessionId: opts.sessionId, at: eventTime, how: opts.touchHow }],
        lastChangeBy: { sessionId: opts.sessionId, at: eventTime },
        firstSeenAt: eventTime,
        fingerprint: fp?.fingerprint ?? '',
        sections: fp?.sections ?? {},
        ...(fp !== null ? { size: fp.size, modifiedAt: fp.mtimeMs } : {}),
        ...(opts.description !== undefined ? { description: opts.description } : {}),
        candidate: opts.candidate === true,
        missing: null,
        movedFrom: null,
      }
      bucket.state.files[key] = record
      return true
    }

    let changed = false
    if (opts.overrideOwner === true && existing.owner.how !== 'presented') {
      existing.owner = { sessionId: opts.sessionId, how: opts.how }
      changed = true
    } else if (opts.how === 'presented' && existing.owner.how !== 'presented') {
      existing.owner = { sessionId: opts.sessionId, how: 'presented' }
      changed = true
    }
    if (opts.candidate === false && existing.candidate === true) {
      existing.candidate = false
      changed = true
    }
    if (opts.description !== undefined && opts.description !== existing.description) {
      existing.description = opts.description
      changed = true
    }
    if (fp !== null) {
      if (fp.fingerprint !== existing.fingerprint) {
        existing.fingerprint = fp.fingerprint
        existing.sections = fp.sections
        changed = true
      }
      existing.size = fp.size
      existing.modifiedAt = fp.mtimeMs
      if (existing.missing != null) {
        existing.missing = null
        changed = true
      }
    }
    if (eventTime < existing.firstSeenAt) {
      existing.firstSeenAt = eventTime
      changed = true
    }
    const prevTouchCount = existing.touchedBy.length
    const prevLastAt = existing.lastChangeBy.at
    this.pushTouch(existing, opts.sessionId, eventTime, opts.touchHow)
    if (existing.touchedBy.length !== prevTouchCount || existing.lastChangeBy.at !== prevLastAt) {
      changed = true
    }
    if (changed) existing.updatedAt = now
    return changed
  }

  private async processEvent(
    bucket: WorkspaceBucket,
    rootSessionId: string,
    sessionCwd: string,
    event: NormalizedSessionEvent,
    isLive: boolean,
  ): Promise<boolean> {
    let changed = false

    // Signal 1: deliverables/presented (always tracked, even ignored paths / outside root).
    if (event.type === 'deliverables/presented') {
      const files = extractPresentedFiles(event)
      for (const file of files) {
        const absPath = normalizePath(path.resolve(sessionCwd, file.path))
        const didChange = await this.upsertFileSignal(bucket, absPath, {
          sessionId: rootSessionId,
          how: 'presented',
          touchHow: 'presented',
          at: event.time,
          ...(file.description !== undefined ? { description: file.description } : {}),
          candidate: false,
          overrideOwner: true,
        })
        if (didChange) changed = true
        // For live events (where refingerprintBucket won't run immediately), resolve
        // a nonexistent presented file right away so non-missing entries always exist.
        if (isLive) {
          const { key } = toStateKey(absPath, bucket.root)
          const rec = bucket.state.files[key]
          if (rec !== undefined && rec.fingerprint === '' && rec.missing == null) {
            if (await this.handleDisappearedFile(bucket, key, absPath, rec)) {
              changed = true
            }
          }
        }
      }
      return changed
    }

    // Signal 2: write / edit tool calls (native + agy_tool).
    const writeCall = extractWriteCall(event)
    if (writeCall !== null) {
      for (const rawPath of writeCall.paths) {
        const absPath = normalizePath(path.resolve(sessionCwd, rawPath))
        if (!isInsideRoot(absPath, bucket.root)) continue
        if (isIgnoredPath(absPath, bucket.root)) continue
        if (!isReportOrDataKind(absPath)) continue
        const didChange = await this.upsertFileSignal(bucket, absPath, {
          sessionId: rootSessionId,
          how: 'written',
          touchHow: writeCall.isEdit ? 'edited' : 'written',
          at: event.time,
          candidate: false,
          requireExists: true,
        })
        if (didChange) changed = true
      }
      return changed
    }

    // Signal 3a: shell command start.
    const shellCall = extractShellCommand(event)
    if (shellCall !== null) {
      const tracked: TrackedShellCall = {
        callId: shellCall.callId,
        rootSessionId,
        workspaceRoot: bucket.root,
        cwd: sessionCwd,
        command: shellCall.command,
        startedAt: event.time,
        liveStartedAt: isLive ? Date.now() : event.time,
        evaluated: false,
      }
      this.openShellCalls.set(shellCall.callId, tracked)
      return false
    }

    // Signal 3b: shell command result.
    const resultCallId = extractToolResultCallId(event)
    if (resultCallId !== null) {
      const call = this.openShellCalls.get(resultCallId)
      if (call !== undefined) {
        call.endedAt = event.time
        call.liveEndedAt = isLive ? Date.now() : event.time
        this.openShellCalls.delete(resultCallId)
        if (isLive) this.pushRecentShellCall(call)
        const didChange = await this.evaluateShellCall(bucket, call)
        if (didChange) changed = true
      }
      return changed
    }

    return false
  }

  private pushRecentShellCall(call: TrackedShellCall): void {
    this.recentShellCalls.push(call)
    const cutoff = Date.now() - WATCHER_RECENT_CALL_MS * 2
    while (this.recentShellCalls.length > 0 && (this.recentShellCalls[0]!.liveEndedAt ?? 0) < cutoff) {
      this.recentShellCalls.shift()
    }
  }

  private async evaluateShellCall(bucket: WorkspaceBucket, call: TrackedShellCall): Promise<boolean> {
    if (call.evaluated) return false
    call.evaluated = true
    const paths = extractCommandPaths(call.command, call.cwd)
    if (paths.length === 0) return false

    const windowStart = call.startedAt - SHELL_PRE_WINDOW_MS
    const windowEnd = (call.endedAt ?? call.startedAt) + SHELL_POST_WINDOW_MS
    let changed = false

    for (const absPath of paths) {
      if (!isInsideRoot(absPath, bucket.root)) continue
      if (isIgnoredPath(absPath, bucket.root)) continue
      if (!isReportOrDataKind(absPath)) continue
      let info: Awaited<ReturnType<typeof stat>>
      try {
        info = await stat(absPath)
      } catch {
        continue
      }
      if (!info.isFile()) continue
      const mtimeMs = Math.round(info.mtimeMs)
      if (mtimeMs < windowStart || mtimeMs > windowEnd) continue
      const didChange = await this.upsertFileSignal(bucket, absPath, {
        sessionId: call.rootSessionId,
        how: 'command',
        touchHow: 'command',
        at: call.endedAt ?? call.startedAt,
        candidate: false,
        requireExists: true,
      })
      if (didChange) changed = true
    }
    return changed
  }

  /** Signal 4: handle a debounced fs.watch event inside a workspace root. */
  private async handleWatchedFile(bucket: WorkspaceBucket, absPath: string): Promise<void> {
    if (this.disposed) return
    const normPath = normalizePath(absPath)
    const { key } = toStateKey(normPath, bucket.root)
    const existing = bucket.state.files[key]
    const fp = await computeFingerprint(normPath)
    const now = Date.now()

    if (fp === null) {
      if (existing === undefined) return
      const moved = await this.handleDisappearedFile(bucket, key, normPath, existing)
      if (moved) {
        this.scheduleSave(bucket)
        this.notifyChange(bucket)
      }
      return
    }

    const activeCalls = this.getActiveShellCalls(bucket.root, now)
    const activeByRoot = new Map<string, TrackedShellCall[]>()
    for (const call of activeCalls) {
      const list = activeByRoot.get(call.rootSessionId) ?? []
      list.push(call)
      activeByRoot.set(call.rootSessionId, list)
    }

    if (activeByRoot.size === 0) {
      // No open shell call: known file => external change; unknown file => ignore.
      if (existing === undefined) return
      // Skip duplicate watcher notifications fired with identical content & mtime
      // (e.g. macOS FSEvents echoing our own write/present right after the signal).
      if (fp.fingerprint === existing.fingerprint && fp.mtimeMs === existing.modifiedAt && existing.missing == null) {
        return
      }
      existing.fingerprint = fp.fingerprint
      existing.sections = fp.sections
      existing.size = fp.size
      existing.modifiedAt = fp.mtimeMs
      existing.lastChangeBy = { sessionId: null, at: now }
      if (existing.missing != null) existing.missing = null
      existing.updatedAt = now
      this.scheduleSave(bucket)
      this.notifyChange(bucket)
      return
    }

    let targetRootSessionId: string
    let isCandidate: boolean
    if (activeByRoot.size === 1) {
      const [onlyRoot, calls] = [...activeByRoot.entries()][0]!
      targetRootSessionId = onlyRoot
      const mentioned = calls.some(call => commandMentionsBasename(call.command, normPath))
      isCandidate = !mentioned
    } else {
      // Several roots active at once: credit most recently started call as candidate.
      const newest = [...activeCalls].sort((a, b) => b.liveStartedAt - a.liveStartedAt)[0]!
      targetRootSessionId = newest.rootSessionId
      isCandidate = true
    }

    const didChange = await this.upsertFileSignal(bucket, normPath, {
      sessionId: targetRootSessionId,
      how: 'command',
      touchHow: 'command',
      at: now,
      candidate: existing === undefined ? isCandidate : (existing.candidate === true && isCandidate),
      requireExists: true,
    })
    if (didChange) {
      this.scheduleSave(bucket)
      this.notifyChange(bucket)
    }
  }

  private getActiveShellCalls(workspaceRoot: string, now: number): TrackedShellCall[] {
    const out: TrackedShellCall[] = []
    for (const call of this.openShellCalls.values()) {
      if (call.workspaceRoot === workspaceRoot) out.push(call)
    }
    for (const call of this.recentShellCalls) {
      if (call.workspaceRoot !== workspaceRoot) continue
      if (call.liveEndedAt !== undefined && now - call.liveEndedAt < WATCHER_RECENT_CALL_MS) {
        out.push(call)
      }
    }
    return out
  }

  private async handleDisappearedFile(
    bucket: WorkspaceBucket,
    oldKey: string,
    oldAbsPath: string,
    record: FileRecord,
    fileIndex?: WorkspaceFileIndex,
  ): Promise<boolean> {
    const wasPresented = record.owner.how === 'presented'
      || record.touchedBy.some(t => t.how === 'presented')
    // Entries with a prior fingerprint, or presented entries whose file does not
    // exist when scanned, run move search (fingerprint+size when available, else
    // basename) and become missing if no unique match is found.
    if (record.fingerprint === '' && !wasPresented) return false
    const search = await findMoveCandidates(bucket.root, oldAbsPath, record.fingerprint, record.size, fileIndex)
    const now = Date.now()
    if (search.unique !== undefined) {
      const { key: newKey } = toStateKey(search.unique, bucket.root)
      const fp = await computeFingerprint(search.unique)
      const movedFrom = fromStateKey(oldKey, bucket.root).rel ?? oldAbsPath
      const existingTarget = bucket.state.files[newKey]
      if (existingTarget === undefined) {
        bucket.state.files[newKey] = {
          ...record,
          updatedAt: now,
          movedFrom,
          missing: null,
          ...(fp !== null ? {
            fingerprint: fp.fingerprint,
            sections: fp.sections,
            size: fp.size,
            modifiedAt: fp.mtimeMs,
          } : {}),
        }
      } else {
        existingTarget.movedFrom = movedFrom
        if (existingTarget.mark === undefined && record.mark !== undefined) {
          existingTarget.mark = record.mark
        }
        if ((existingTarget.note ?? '') === '' && (record.note ?? '') !== '') {
          existingTarget.note = record.note
        }
        if (existingTarget.pinnedAt == null && record.pinnedAt != null) {
          existingTarget.pinnedAt = record.pinnedAt
        }
        existingTarget.missing = null
        existingTarget.updatedAt = now
      }
      delete bucket.state.files[oldKey]
      return true
    }

    const prevMissing = record.missing
    const nextCandidates = search.candidates
    const sameMissing = prevMissing != null
      && prevMissing.candidates.length === nextCandidates.length
      && prevMissing.candidates.every((c, i) => c === nextCandidates[i])
    if (sameMissing) return false
    const presentedAt = record.touchedBy.find(t => t.how === 'presented')?.at
    const since = prevMissing?.since ?? (record.fingerprint === '' ? (presentedAt ?? record.firstSeenAt) : undefined) ?? now
    record.missing = { since, candidates: nextCandidates }
    record.updatedAt = now
    return true
  }

  /** Re-fingerprint every known file under a bucket (catches offline changes/moves). */
  async refingerprintBucket(bucket: WorkspaceBucket): Promise<boolean> {
    let changed = false
    let fileIndex: WorkspaceFileIndex | undefined
    const entries = Object.entries(bucket.state.files)
    for (const [key, record] of entries) {
      if (bucket.state.files[key] !== record) continue
      const { absPath } = fromStateKey(key, bucket.root)
      const fp = await computeFingerprint(absPath)
      if (fp === null) {
        if (fileIndex === undefined) fileIndex = await buildWorkspaceFileIndex(bucket.root)
        if (await this.handleDisappearedFile(bucket, key, absPath, record, fileIndex)) {
          changed = true
        }
        continue
      }
      if (fp.fingerprint !== record.fingerprint) {
        record.fingerprint = fp.fingerprint
        record.sections = fp.sections
        record.updatedAt = Date.now()
        changed = true
      }
      if (record.size !== fp.size || record.modifiedAt !== fp.mtimeMs) {
        record.size = fp.size
        record.modifiedAt = fp.mtimeMs
      }
      if (record.missing != null) {
        record.missing = null
        record.updatedAt = Date.now()
        changed = true
      }
    }
    return changed
  }

  /** Scan all card sessions (and their descendants) for a workspace root. */
  async scanRoot(root: string, opts: { fromStart: boolean; sessionId?: string }): Promise<void> {
    await this.ensureCursorsLoaded()
    await this.refreshIndex()
    const bucket = await this.ensureBucket(root)
    if (bucket.scanning) return
    bucket.scanning = true
    this.notifyChange(bucket)
    try {
      const cardIds = opts.sessionId !== undefined
        ? [opts.sessionId]
        : this.getCardSessionsForRoot(bucket.root)
      await this.scanSessionsInternal(bucket, cardIds, opts.fromStart)
      const refpChanged = await this.refingerprintBucket(bucket)
      if (refpChanged) this.scheduleSave(bucket)
    } finally {
      bucket.scanning = false
      this.notifyChange(bucket)
    }
  }

  /** Direct scan helper (used by dry-run and handleCardAdded). */
  async scanSessionsForRoot(
    bucket: WorkspaceBucket,
    cardSessionIds: readonly string[],
    opts: { fromStart: boolean },
  ): Promise<void> {
    if (bucket.scanning) return
    bucket.scanning = true
    this.notifyChange(bucket)
    try {
      await this.scanSessionsInternal(bucket, cardSessionIds, opts.fromStart)
      const refpChanged = await this.refingerprintBucket(bucket)
      if (refpChanged) this.scheduleSave(bucket)
    } finally {
      bucket.scanning = false
      this.notifyChange(bucket)
    }
  }

  private collectDescendants(rootCardIds: readonly string[]): { sessionId: string; rootSessionId: string }[] {
    const allowedCanon = new Set(rootCardIds.map(canonicalSessionId))
    const byCanon = new Map<string, { sessionId: string; rootSessionId: string }>()
    for (const id of rootCardIds) {
      byCanon.set(canonicalSessionId(id), { sessionId: id, rootSessionId: id })
    }
    for (const header of this.headersByCanonical.values()) {
      const root = this.resolveRootSessionId(header.id)
      if (root === undefined) continue
      const rootCanon = canonicalSessionId(root)
      if (!allowedCanon.has(rootCanon)) continue
      const canon = canonicalSessionId(header.id)
      if (!byCanon.has(canon)) {
        byCanon.set(canon, { sessionId: header.id, rootSessionId: root })
      }
    }
    return [...byCanon.values()]
  }

  private async getSessionLogIndex(forceRebuild = false): Promise<Map<string, string>> {
    if (forceRebuild || this.sessionLogIndex === undefined) {
      this.sessionLogIndex = await buildSessionLogIndex(this.dshHome)
    }
    return this.sessionLogIndex
  }

  private async scanSessionsInternal(
    bucket: WorkspaceBucket,
    rootCardIds: readonly string[],
    fromStart: boolean,
  ): Promise<void> {
    if (rootCardIds.length === 0) return
    const targets = this.collectDescendants(rootCardIds)
    let logIndex = await this.getSessionLogIndex(fromStart)
    let rebuiltInScan = fromStart
    let anyChanged = false
    let nextIdx = 0

    const worker = async (): Promise<void> => {
      while (nextIdx < targets.length && !this.disposed) {
        const target = targets[nextIdx++]!
        const canonical = canonicalSessionId(target.sessionId)
        const cursor = this.cursors[canonical]
        const afterSeq = fromStart ? -1 : (cursor?.seq ?? -1)

        let logPath = logIndex.get(canonical) ?? logIndex.get(target.sessionId) ?? null
        if (logPath === null && !rebuiltInScan) {
          rebuiltInScan = true
          logIndex = await this.getSessionLogIndex(true)
          logPath = logIndex.get(canonical) ?? logIndex.get(target.sessionId) ?? null
        }
        if (logPath === null) {
          await yieldEventLoop()
          continue
        }

        let logInfo: Awaited<ReturnType<typeof stat>>
        try {
          logInfo = await stat(logPath)
        } catch {
          await yieldEventLoop()
          continue
        }
        if (!logInfo.isFile()) {
          await yieldEventLoop()
          continue
        }
        const logSize = logInfo.size
        const logMtimeMs = Math.round(logInfo.mtimeMs)
        // Skip decompressing logs whose size and mtime match the stored cursor.
        if (
          !fromStart
          && cursor !== undefined
          && cursor.size === logSize
          && cursor.mtimeMs === logMtimeMs
        ) {
          await yieldEventLoop()
          continue
        }

        let readResult: Awaited<ReturnType<typeof readSessionLog>>
        try {
          readResult = await this.readLogFn(logPath, afterSeq)
        } catch (error) {
          this.options.warn?.(`[dsh-talk-pages] failed to read log ${logPath}: ${String(error)}`)
          await yieldEventLoop()
          continue
        }
        if (readResult.header !== null) this.recordHeader(readResult.header)
        let sessionCwd = (!fromStart ? this.currentCwdByCanonical.get(canonical) : undefined)
          ?? readResult.header?.cwd
          ?? this.headersByCanonical.get(canonical)?.cwd
          ?? bucket.root
        const localCalls = new Map<string, TrackedShellCall>()

        for (let i = 0; i < readResult.events.length; i += 1) {
          if (i > 0 && i % SCAN_EVENT_YIELD_EVERY === 0) await yieldEventLoop()
          const event = readResult.events[i]!
          const nextCwd = extractWorkingDirectory(event)
          if (nextCwd !== null) {
            sessionCwd = nextCwd
            this.currentCwdByCanonical.set(canonical, nextCwd)
            continue
          }
          // Handle bash call/result pairing locally per log so concurrent workers never collide.
          const shellCall = extractShellCommand(event)
          if (shellCall !== null) {
            localCalls.set(shellCall.callId, {
              callId: shellCall.callId,
              rootSessionId: target.rootSessionId,
              workspaceRoot: bucket.root,
              cwd: sessionCwd,
              command: shellCall.command,
              startedAt: event.time,
              liveStartedAt: event.time,
              evaluated: false,
            })
            continue
          }
          const resultId = extractToolResultCallId(event)
          if (resultId !== null) {
            const call = localCalls.get(resultId)
            if (call !== undefined) {
              call.endedAt = event.time
              localCalls.delete(resultId)
              if (await this.evaluateShellCall(bucket, call)) anyChanged = true
            }
            continue
          }
          if (await this.processEvent(bucket, target.rootSessionId, sessionCwd, event, false)) {
            anyChanged = true
          }
        }
        this.currentCwdByCanonical.set(canonical, sessionCwd)
        const nextSeq = Math.max(cursor?.seq ?? -1, readResult.maxSeq)
        this.cursors[canonical] = { seq: nextSeq, size: logSize, mtimeMs: logMtimeMs }
        await yieldEventLoop()
      }
    }

    const workers = Array.from({ length: Math.min(SCAN_CONCURRENCY, targets.length) }, () => worker())
    await Promise.all(workers)
    this.scheduleCursorSave()
    if (anyChanged) {
      this.scheduleSave(bucket)
      this.notifyChange(bucket)
    }
  }

  private async getExcludeRulesForRoot(root: string): Promise<string[]> {
    const normRoot = normalizePath(root)
    const openBucket = this.buckets.get(normRoot)
    if (openBucket !== undefined && openBucket.loaded && openBucket.watcher !== undefined) {
      return openBucket.state.excludeRules
    }
    const stateFilePath = this.options.stateFilePathForRoot?.(normRoot) ?? defaultStateFilePath(normRoot)
    let mtimeMs = -1
    try {
      const info = await stat(stateFilePath)
      mtimeMs = Math.round(info.mtimeMs)
    } catch {
      this.externalExcludeCache.delete(normRoot)
      return []
    }
    const cached = this.externalExcludeCache.get(normRoot)
    if (cached !== undefined && cached.mtimeMs === mtimeMs) return cached.rules
    const loaded = await loadStateFile(stateFilePath)
    this.externalExcludeCache.set(normRoot, { mtimeMs, rules: loaded.excludeRules })
    return loaded.excludeRules
  }

  private async resolveExcludedBy(
    bucket: WorkspaceBucket,
    absPath: string,
    rel: string | null,
    otherRoots: readonly string[],
  ): Promise<string | undefined> {
    const localMatch = matchExcludeRule(rel, bucket.state.excludeRules)
    if (localMatch !== undefined) return localMatch
    const containingRoot = findWorkspaceRoot(absPath, otherRoots)
    if (containingRoot === undefined || containingRoot === bucket.root) return undefined
    const otherRel = toStateKey(absPath, containingRoot).rel
    const otherRules = await this.getExcludeRulesForRoot(containingRoot)
    const otherMatch = matchExcludeRule(otherRel, otherRules)
    if (otherMatch !== undefined) {
      return `${otherMatch} (${path.basename(containingRoot)})`
    }
    return undefined
  }

  private async buildEntryAsync(
    bucket: WorkspaceBucket,
    key: string,
    record: FileRecord,
    activeRoots?: readonly string[],
  ): Promise<ReportEntry> {
    const { absPath, rel } = fromStateKey(key, bucket.root)
    const roots = activeRoots ?? this.getActiveRoots()
    const excludedBy = await this.resolveExcludedBy(bucket, absPath, rel, roots)
    const containingRoot = findWorkspaceRoot(absPath, roots)
      ?? (isInsideRoot(absPath, bucket.root) ? bucket.root : undefined)
    const hiddenOrDraft = hasHiddenOrDraftSegment(absPath, containingRoot)
    return this.formatEntry(absPath, rel, record, excludedBy, hiddenOrDraft)
  }

  private formatEntry(
    absPath: string,
    rel: string | null,
    record: FileRecord,
    excludedBy: string | undefined,
    hiddenOrDraft: boolean,
  ): ReportEntry {
    const mark = record.mark
    let status: ReportEntry['status'] = 'unread'
    let changedSections: string[] | undefined
    if (mark !== undefined) {
      if (mark.status === 'unread') {
        status = 'unread'
      } else if (
        record.fingerprint !== ''
        && mark.fingerprint !== ''
        && record.fingerprint !== mark.fingerprint
      ) {
        status = 'updated'
        changedSections = diffChangedSections(mark.sections, record.sections)
      } else {
        status = mark.status
      }
    }
    const isMissing = record.missing != null
    const isCandidate = record.candidate === true
    const wasPresented = record.owner.how === 'presented'
      || record.touchedBy.some(t => t.how === 'presented')
    const countsForUnread = record.kind === 'report'
      && (wasPresented || isPrimaryReportExt(absPath))
      && !hiddenOrDraft
      && excludedBy === undefined
      && !isMissing
      && !isCandidate

    const entry: ReportEntry = {
      path: absPath,
      rel,
      name: path.basename(absPath),
      kind: record.kind,
      owner: record.owner,
      touchedBy: record.touchedBy,
      lastChangeBy: record.lastChangeBy,
      ...(record.description !== undefined ? { description: record.description } : {}),
      firstSeenAt: record.firstSeenAt,
      modifiedAt: record.modifiedAt ?? record.lastChangeBy.at ?? record.firstSeenAt,
      status,
      ...(mark?.at !== undefined ? { markedAt: mark.at } : {}),
      ...(record.note !== undefined && record.note !== '' ? { note: record.note } : {}),
      ...(typeof record.pinnedAt === 'number' ? { pinnedAt: record.pinnedAt } : {}),
      ...(status === 'updated' ? { changedSections: changedSections ?? [] } : {}),
      ...(excludedBy !== undefined ? { excludedBy } : {}),
      countsForUnread,
      ...(isCandidate ? { candidate: true } : {}),
      ...(isMissing ? { missing: record.missing! } : {}),
      ...(typeof record.movedFrom === 'string' && record.movedFrom !== '' ? { movedFrom: record.movedFrom } : {}),
      family: versionFamilyKey(absPath),
    }
    return entry
  }

  /** Build the GET /talk-pages/reports?root=<root> response, or null if root unknown. */
  async getReports(rawRoot: string): Promise<ReportsResponse | null> {
    await this.ensureCursorsLoaded()
    await this.refreshIndex()
    const allowedRoot = this.getAllowedRoot(rawRoot)
    if (allowedRoot === null) return null
    const bucket = await this.ensureBucket(allowedRoot)
    const activeRoots = this.getActiveRoots()

    const files: ReportEntry[] = []
    const bySession: Record<string, SessionReportCounts> = {}
    for (const sessionId of this.getCardSessionsForRoot(allowedRoot)) {
      bySession[sessionId] = { total: 0, reports: 0, unread: 0, updated: 0, candidates: 0, pinned: 0 }
    }

    for (const [key, record] of Object.entries(bucket.state.files)) {
      const entry = await this.buildEntryAsync(bucket, key, record, activeRoots)
      files.push(entry)
      const ownerId = entry.owner.sessionId
      if (bySession[ownerId] === undefined) {
        bySession[ownerId] = { total: 0, reports: 0, unread: 0, updated: 0, candidates: 0, pinned: 0 }
      }
      const counts = bySession[ownerId]!
      counts.total += 1
      if (entry.kind === 'report') counts.reports += 1
      if (entry.candidate === true) counts.candidates += 1
      if (entry.pinnedAt !== undefined) counts.pinned += 1
      if (entry.countsForUnread && entry.status === 'unread') counts.unread += 1
      if (entry.countsForUnread && entry.status === 'updated') counts.updated += 1
    }

    files.sort((a, b) => b.modifiedAt - a.modifiedAt)
    return {
      root: bucket.root,
      stateFile: bucket.stateFilePath,
      scanning: bucket.scanning,
      excludeRules: [...bucket.state.excludeRules],
      files,
      bySession,
    }
  }

  private async findBucketByPath(absPath: string): Promise<{ bucket: WorkspaceBucket; key: string; record: FileRecord } | null> {
    const normPath = normalizePath(absPath)
    for (const root of this.getActiveRoots()) {
      const bucket = await this.ensureBucket(root)
      const { key } = toStateKey(normPath, bucket.root)
      const record = bucket.state.files[key]
      if (record !== undefined) return { bucket, key, record }
    }
    return null
  }

  private async findBucketContainingPath(absPath: string): Promise<WorkspaceBucket | null> {
    const root = findWorkspaceRoot(absPath, this.getActiveRoots())
    if (root === undefined) return null
    return this.ensureBucket(root)
  }

  async mark(absPath: string, status: MarkStatus): Promise<ReportEntry | null> {
    const found = await this.findBucketByPath(absPath)
    if (found === null) return null
    const { bucket, key, record } = found
    const fp = await computeFingerprint(normalizePath(absPath))
    if (fp !== null) {
      record.fingerprint = fp.fingerprint
      record.sections = fp.sections
      record.size = fp.size
      record.modifiedAt = fp.mtimeMs
    }
    const now = Date.now()
    record.mark = {
      status,
      at: now,
      fingerprint: record.fingerprint,
      sections: { ...record.sections },
    }
    record.updatedAt = now
    this.scheduleSave(bucket)
    this.notifyChange(bucket)
    return this.buildEntryAsync(bucket, key, record)
  }

  async markMany(absPaths: readonly string[], status: MarkStatus): Promise<number> {
    let count = 0
    for (const absPath of absPaths) {
      const entry = await this.mark(absPath, status)
      if (entry !== null) count += 1
    }
    return count
  }

  async setNote(absPath: string, note: string): Promise<ReportEntry | null> {
    const found = await this.findBucketByPath(absPath)
    if (found === null) return null
    const { bucket, key, record } = found
    record.note = note
    record.updatedAt = Date.now()
    this.scheduleSave(bucket)
    this.notifyChange(bucket)
    return this.buildEntryAsync(bucket, key, record)
  }

  /** Pin or unpin a file; pinned files are listed first and on the card. */
  async setPinned(absPath: string, pinned: boolean): Promise<ReportEntry | null> {
    const found = await this.findBucketByPath(absPath)
    if (found === null) return null
    const { bucket, key, record } = found
    record.pinnedAt = pinned ? Date.now() : null
    record.updatedAt = Date.now()
    this.scheduleSave(bucket)
    this.notifyChange(bucket)
    return this.buildEntryAsync(bucket, key, record)
  }

  async setExclude(rawRoot: string, rule: string, on: boolean): Promise<{ ok: true } | { error: string }> {
    const allowedRoot = this.getAllowedRoot(rawRoot)
    if (allowedRoot === null) return { error: `unknown workspace root: ${rawRoot}` }
    const bucket = await this.ensureBucket(allowedRoot)
    const clean = normalizeExcludeRule(rule)
    if (clean === '') return { error: 'empty exclude rule' }
    const next = new Set(bucket.state.excludeRules)
    if (on) next.add(clean)
    else next.delete(clean)
    bucket.state.excludeRules = [...next].sort()
    const now = Date.now()
    bucket.state.excludeUpdatedAt = now
    bucket.state.updatedAt = now
    this.scheduleSave(bucket)
    this.notifyChange(bucket)
    return { ok: true }
  }

  async assign(absPath: string, sessionId: string): Promise<{ entry?: ReportEntry; error?: string }> {
    await this.refreshIndex()
    const cardSession = this.cardSessionsByCanonical.get(canonicalSessionId(sessionId))
    if (cardSession === undefined) {
      return { error: `sessionId is not a card session: ${sessionId}` }
    }
    const normPath = normalizePath(absPath)
    const found = await this.findBucketByPath(normPath)
    const bucket = found?.bucket ?? await this.findBucketContainingPath(normPath)
      ?? (() => {
        const root = this.resolveWorkspaceRootForSession(cardSession)
        return root !== undefined ? this.ensureBucket(root) : null
      })()
    const resolvedBucket = await bucket
    if (resolvedBucket === null) return { error: `cannot determine workspace root for ${normPath}` }

    const { key } = toStateKey(normPath, resolvedBucket.root)
    const existing = resolvedBucket.state.files[key]
    const now = Date.now()
    if (existing !== undefined) {
      existing.owner = { sessionId: cardSession, how: 'assigned' }
      existing.candidate = false
      existing.updatedAt = now
      this.scheduleSave(resolvedBucket)
      this.notifyChange(resolvedBucket)
      return { entry: await this.buildEntryAsync(resolvedBucket, key, existing) }
    }

    const fp = await computeFingerprint(normPath)
    const record: FileRecord = {
      updatedAt: now,
      kind: classifyKind(normPath),
      owner: { sessionId: cardSession, how: 'assigned' },
      touchedBy: [{ sessionId: cardSession, at: now, how: 'presented' }],
      lastChangeBy: { sessionId: cardSession, at: now },
      firstSeenAt: now,
      fingerprint: fp?.fingerprint ?? '',
      sections: fp?.sections ?? {},
      ...(fp !== null ? { size: fp.size, modifiedAt: fp.mtimeMs } : {}),
      candidate: false,
      missing: null,
      movedFrom: null,
    }
    resolvedBucket.state.files[key] = record
    this.scheduleSave(resolvedBucket)
    this.notifyChange(resolvedBucket)
    return { entry: await this.buildEntryAsync(resolvedBucket, key, record) }
  }

  async dismiss(absPath: string): Promise<{ ok: true } | { error: string }> {
    const found = await this.findBucketByPath(absPath)
    if (found === null) return { error: `no entry for ${absPath}` }
    const { bucket, key, record } = found
    if (record.candidate !== true && record.missing == null) {
      return { error: 'only candidate or missing entries can be dismissed' }
    }
    delete bucket.state.files[key]
    bucket.state.updatedAt = Date.now()
    this.scheduleSave(bucket)
    this.notifyChange(bucket)
    return { ok: true }
  }

  async relink(absPath: string, newPath: string): Promise<{ entry?: ReportEntry; error?: string }> {
    const found = await this.findBucketByPath(absPath)
    if (found === null) return { error: `no entry for ${absPath}` }
    const { bucket, key: oldKey, record } = found
    const normNew = normalizePath(newPath)
    const fp = await computeFingerprint(normNew)
    if (fp === null) return { error: `newPath does not exist: ${normNew}` }
    const { key: newKey } = toStateKey(normNew, bucket.root)
    const movedFrom = fromStateKey(oldKey, bucket.root).rel ?? normalizePath(absPath)
    const now = Date.now()
    const updated: FileRecord = {
      ...record,
      updatedAt: now,
      kind: classifyKind(normNew),
      fingerprint: fp.fingerprint,
      sections: fp.sections,
      size: fp.size,
      modifiedAt: fp.mtimeMs,
      missing: null,
      movedFrom,
    }
    if (newKey !== oldKey) delete bucket.state.files[oldKey]
    bucket.state.files[newKey] = updated
    this.scheduleSave(bucket)
    this.notifyChange(bucket)
    return { entry: await this.buildEntryAsync(bucket, newKey, updated) }
  }

  async rescan(opts: { root?: string; sessionId?: string }): Promise<{ ok: true } | { error: string }> {
    await this.refreshIndex()
    if (opts.root !== undefined && opts.root !== '') {
      const allowed = this.getAllowedRoot(opts.root)
      if (allowed === null) return { error: `unknown workspace root: ${opts.root}` }
      await this.scanRoot(allowed, { fromStart: true, ...(opts.sessionId !== undefined ? { sessionId: opts.sessionId } : {}) })
      return { ok: true }
    }
    if (opts.sessionId !== undefined && opts.sessionId !== '') {
      const root = this.resolveWorkspaceRootForSession(opts.sessionId)
      if (root === undefined) return { error: `cannot determine workspace root for session: ${opts.sessionId}` }
      await this.scanRoot(root, { fromStart: true, sessionId: opts.sessionId })
      return { ok: true }
    }
    for (const root of this.getActiveRoots()) {
      await this.scanRoot(root, { fromStart: true })
    }
    return { ok: true }
  }

  async open(absPath: string, reveal = false): Promise<{ entry?: ReportEntry; error?: string; notFound?: boolean }> {
    const found = await this.findBucketByPath(absPath)
    if (found === null) return { error: `no entry for ${absPath}`, notFound: true }
    const { bucket, key, record } = found
    const target = fromStateKey(key, bucket.root).absPath
    await this.opener(target, reveal)
    const current = await this.buildEntryAsync(bucket, key, record)
    if (current.status === 'unread') {
      const marked = await this.mark(target, 'reading')
      return { entry: marked ?? current }
    }
    return { entry: current }
  }

  dispose(): void {
    this.disposed = true
    if (this.cursorSaveTimer !== undefined) {
      clearTimeout(this.cursorSaveTimer)
      this.cursorSaveTimer = undefined
    }
    for (const bucket of this.buckets.values()) {
      bucket.watcher?.dispose()
      if (bucket.saveTimer !== undefined) {
        clearTimeout(bucket.saveTimer)
        bucket.saveTimer = undefined
      }
      if (bucket.notifyTimer !== undefined) {
        clearTimeout(bucket.notifyTimer)
        bucket.notifyTimer = undefined
      }
    }
  }
}

/** Convenience helper to normalize DSH SessionRecordLite into SessionHeaderLite. */
export function headerFromRecord(record: SessionRecordLite): SessionHeaderLite {
  return {
    id: record.header.id,
    ...(record.header.cwd !== undefined ? { cwd: record.header.cwd } : {}),
    ...(record.header.parentSession !== undefined ? { parentSession: record.header.parentSession } : {}),
    createdAt: record.header.createdAt,
  }
}
