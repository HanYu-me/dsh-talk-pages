/**
 * Atomic persistence and conflict-safe merging for:
 *   - synced state file `<workspace root>/.talk-pages/reports.json`
 *   - local cursor file `$DSH_HOME/talk-pages/report-cursors.json`
 */
import { randomBytes } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'
import { STATE_DIR_NAME, STATE_FILE_NAME, normalizePath } from './paths.ts'
import type { FileRecord, ReportsCursorMap, ReportsStateFile } from './types.ts'

export function defaultDshHome(env: NodeJS.ProcessEnv = process.env): string {
  return env['DSH_HOME'] ?? path.join(homedir(), '.dsh')
}

export function defaultCursorPath(dshHome: string = defaultDshHome()): string {
  return path.join(dshHome, 'talk-pages', 'report-cursors.json')
}

export function defaultStateFilePath(root: string): string {
  return path.join(normalizePath(root), STATE_DIR_NAME, STATE_FILE_NAME)
}

export function createEmptyState(): ReportsStateFile {
  return {
    version: 1,
    updatedAt: 0,
    excludeRules: [],
    excludeUpdatedAt: 0,
    files: {},
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function sanitizeState(raw: unknown): ReportsStateFile {
  if (!isPlainObject(raw)) return createEmptyState()
  const files: Record<string, FileRecord> = {}
  if (isPlainObject(raw.files)) {
    for (const [key, value] of Object.entries(raw.files)) {
      if (isPlainObject(value) && typeof value.kind === 'string' && isPlainObject(value.owner)) {
        files[key] = value as unknown as FileRecord
      }
    }
  }
  const excludeRules = Array.isArray(raw.excludeRules)
    ? raw.excludeRules.filter((item): item is string => typeof item === 'string')
    : []
  return {
    version: 1,
    updatedAt: typeof raw.updatedAt === 'number' ? raw.updatedAt : 0,
    excludeRules,
    excludeUpdatedAt: typeof raw.excludeUpdatedAt === 'number' ? raw.excludeUpdatedAt : 0,
    files,
  }
}

export async function loadStateFile(filePath: string): Promise<ReportsStateFile> {
  try {
    const raw = await readFile(filePath, 'utf8')
    return sanitizeState(JSON.parse(raw))
  } catch {
    return createEmptyState()
  }
}

/**
 * Merge an outside-edited state file into the local state:
 * - per file entry, the newer `updatedAt` wins
 * - `excludeRules` follow the newer `excludeUpdatedAt`
 */
export function mergeStateFiles(
  local: ReportsStateFile,
  incoming: ReportsStateFile,
): { merged: ReportsStateFile; changed: boolean } {
  let changed = false
  const mergedFiles: Record<string, FileRecord> = { ...local.files }

  for (const [key, inRec] of Object.entries(incoming.files)) {
    const curRec = mergedFiles[key]
    if (curRec === undefined || inRec.updatedAt > curRec.updatedAt) {
      mergedFiles[key] = inRec
      changed = true
    }
  }

  let excludeRules = local.excludeRules
  let excludeUpdatedAt = local.excludeUpdatedAt
  if (incoming.excludeUpdatedAt > local.excludeUpdatedAt) {
    excludeRules = [...incoming.excludeRules]
    excludeUpdatedAt = incoming.excludeUpdatedAt
    changed = true
  }

  const updatedAt = Math.max(local.updatedAt, incoming.updatedAt)
  return {
    merged: {
      version: 1,
      updatedAt,
      excludeRules,
      excludeUpdatedAt,
      files: mergedFiles,
    },
    changed,
  }
}

async function writeJsonAtomic(filePath: string, data: unknown): Promise<void> {
  const dir = path.dirname(filePath)
  await mkdir(dir, { recursive: true })
  const tmp = path.join(dir, `.${path.basename(filePath)}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`)
  await writeFile(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8')
  await rename(tmp, filePath)
}

export async function saveStateFileAtomic(filePath: string, state: ReportsStateFile): Promise<void> {
  await writeJsonAtomic(filePath, state)
}

export async function loadCursors(filePath: string): Promise<ReportsCursorMap> {
  try {
    const raw = JSON.parse(await readFile(filePath, 'utf8'))
    if (!isPlainObject(raw)) return {}
    const out: ReportsCursorMap = {}
    for (const [key, value] of Object.entries(raw)) {
      if (typeof value === 'number' && Number.isFinite(value)) {
        // Legacy plain-number cursor format.
        out[key] = { seq: value }
      } else if (isPlainObject(value) && typeof value.seq === 'number' && Number.isFinite(value.seq)) {
        out[key] = {
          seq: value.seq,
          ...(typeof value.size === 'number' && Number.isFinite(value.size) ? { size: value.size } : {}),
          ...(typeof value.mtimeMs === 'number' && Number.isFinite(value.mtimeMs) ? { mtimeMs: value.mtimeMs } : {}),
        }
      }
    }
    return out
  } catch {
    return {}
  }
}

export async function saveCursorsAtomic(filePath: string, cursors: ReportsCursorMap): Promise<void> {
  await writeJsonAtomic(filePath, cursors)
}
