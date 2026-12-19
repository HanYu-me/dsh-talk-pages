/**
 * Types for the reports HTTP contract (docs/REPORTS.md).
 * Kept in src/client/ so the host half owns src/host/ and src/index.ts.
 */

export type ReportKind = 'report' | 'data' | 'tool' | 'other'
export type ReportStatus = 'unread' | 'reading' | 'read' | 'updated'
export type ReportMarkStatus = 'unread' | 'reading' | 'read'
export type ReportOwnerHow = 'presented' | 'written' | 'command' | 'assigned'
export type ReportTouchHow = 'presented' | 'written' | 'command' | 'edited'

export interface ReportsSessionSummary {
  total: number
  reports: number
  unread: number
  updated: number
  candidates: number
  /** Absent on a host older than 0.3.3. */
  pinned?: number
}

export interface ReportEntry {
  path: string
  rel: string | null
  name: string
  kind: ReportKind
  owner: { sessionId: string; how: ReportOwnerHow }
  touchedBy: { sessionId: string; at: number; how: ReportTouchHow }[]
  lastChangeBy: { sessionId: string | null; at: number }
  description?: string
  firstSeenAt: number
  modifiedAt: number
  status: ReportStatus
  markedAt?: number
  note?: string
  /** Set while the user has the file pinned. */
  pinnedAt?: number
  changedSections?: string[]
  excludedBy?: string
  countsForUnread: boolean
  candidate?: boolean
  missing?: { since: number; candidates: string[] }
  movedFrom?: string
  family?: string
}

export interface ReportsResponse {
  root: string
  stateFile: string
  scanning: boolean
  excludeRules: string[]
  files: ReportEntry[]
  bySession: Record<string, ReportsSessionSummary>
}

export interface ReportMutationResult {
  ok: true
  entry?: ReportEntry
  count?: number
}
