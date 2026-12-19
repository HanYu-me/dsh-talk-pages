/**
 * Types for the reports tracker (contract: docs/REPORTS.md).
 */

export type ReportKind = 'report' | 'data' | 'tool' | 'other'
export type OwnerHow = 'presented' | 'written' | 'command' | 'assigned'
export type TouchHow = 'presented' | 'written' | 'command' | 'edited'
export type ReportStatus = 'unread' | 'reading' | 'read' | 'updated'
export type MarkStatus = 'unread' | 'reading' | 'read'

export interface FileOwner {
  sessionId: string
  how: OwnerHow
}

export interface FileTouch {
  sessionId: string
  at: number
  how: TouchHow
}

export interface FileLastChange {
  sessionId: string | null
  at: number
}

export interface FileMark {
  status: MarkStatus
  at: number
  fingerprint: string
  sections: Record<string, string>
}

export interface FileMissing {
  since: number
  candidates: string[]
}

/** Per-file record stored in `<workspace root>/.talk-pages/reports.json`. */
export interface FileRecord {
  updatedAt: number
  kind: ReportKind
  owner: FileOwner
  touchedBy: FileTouch[]
  lastChangeBy: FileLastChange
  description?: string
  firstSeenAt: number
  fingerprint: string
  sections: Record<string, string>
  /** Cached file size (bytes) for fast move/rename pre-filtering. */
  size?: number
  /** Cached file mtime (ms) used when a file is currently missing. */
  modifiedAt?: number
  mark?: FileMark
  note?: string
  /** When the user pinned this file (null/absent = not pinned). */
  pinnedAt?: number | null
  candidate?: boolean
  missing?: FileMissing | null
  movedFrom?: string | null
}

/** Synced state file shape (`<workspace root>/.talk-pages/reports.json`). */
export interface ReportsStateFile {
  version: 1
  updatedAt: number
  excludeRules: string[]
  excludeUpdatedAt: number
  files: Record<string, FileRecord>
}

/** Public entry returned by GET /talk-pages/reports. */
export interface ReportEntry {
  path: string
  rel: string | null
  name: string
  kind: ReportKind
  owner: FileOwner
  touchedBy: FileTouch[]
  lastChangeBy: FileLastChange
  description?: string
  firstSeenAt: number
  modifiedAt: number
  status: ReportStatus
  markedAt?: number
  note?: string
  pinnedAt?: number
  changedSections?: string[]
  excludedBy?: string
  countsForUnread: boolean
  candidate?: boolean
  missing?: FileMissing
  movedFrom?: string
  family?: string
}

export interface SessionReportCounts {
  total: number
  reports: number
  unread: number
  updated: number
  candidates: number
  pinned: number
}

export interface ReportsResponse {
  root: string
  stateFile: string
  scanning: boolean
  excludeRules: string[]
  files: ReportEntry[]
  bySession: Record<string, SessionReportCounts>
}

export interface NormalizedSessionEvent {
  type: string
  seq: number
  time: number
  data?: unknown
}

export interface SessionHeaderLite {
  id: string
  cwd?: string
  parentSession?: string
  createdAt?: number
}

export interface ReportsCursorEntry {
  seq: number
  size?: number
  mtimeMs?: number
}

export interface ReportsCursorMap {
  [sessionId: string]: ReportsCursorEntry
}

export type OpenFileFn = (targetPath: string, reveal: boolean) => Promise<void>
