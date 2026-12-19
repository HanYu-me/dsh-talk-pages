/**
 * Path classification, ignore rules, root matching, exclude rules, and
 * version-family key computation (docs/REPORTS.md).
 */
import path from 'node:path'
import type { ReportKind } from './types.ts'

const REPORT_EXTS = new Set(['.html', '.htm', '.md', '.markdown', '.pdf', '.docx', '.pptx'])
const PRIMARY_REPORT_EXTS = new Set(['.html', '.htm', '.pdf', '.docx', '.pptx'])
const DATA_EXTS = new Set([
  '.csv', '.tsv', '.xlsx', '.xls', '.json',
  '.png', '.jpg', '.jpeg', '.gif', '.svg', '.webp',
  '.mp4', '.mov', '.txt',
])
const TOOL_EXTS = new Set(['.py', '.js', '.mjs', '.cjs', '.ts', '.sh', '.yml', '.yaml', '.toml', '.ipynb'])

export const STATE_DIR_NAME = '.talk-pages'
export const STATE_FILE_NAME = 'reports.json'

/** Classify a file path into report / data / tool / other by extension. */
export function classifyKind(filePath: string): ReportKind {
  const ext = path.extname(filePath).toLowerCase()
  if (REPORT_EXTS.has(ext)) return 'report'
  if (DATA_EXTS.has(ext)) return 'data'
  if (TOOL_EXTS.has(ext)) return 'tool'
  return 'other'
}

/** True for primary report extensions that count for unread even without explicit presentation. */
export function isPrimaryReportExt(filePath: string): boolean {
  return PRIMARY_REPORT_EXTS.has(path.extname(filePath).toLowerCase())
}

/** True for extensions tracked from write/edit/bash/watcher signals. */
export function isReportOrDataKind(filePath: string): boolean {
  const kind = classifyKind(filePath)
  return kind === 'report' || kind === 'data'
}

export function allTrackedExtensions(): Set<string> {
  return new Set([...REPORT_EXTS, ...DATA_EXTS])
}

/** Normalize a filesystem path without trailing separator (except root). */
export function normalizePath(p: string): string {
  const resolved = path.resolve(p)
  const parsed = path.parse(resolved)
  if (resolved === parsed.root) return resolved
  return resolved.replace(/[\\/]+$/, '')
}

/** Strip leading `session-` prefix so `session-<uuid>` and `<uuid>` compare equal. */
export function canonicalSessionId(id: string): string {
  return id.startsWith('session-') ? id.slice(8) : id
}

/** True when `absPath` is inside `root` (or equal to `root`). */
export function isInsideRoot(absPath: string, root: string): boolean {
  const normPath = normalizePath(absPath)
  const normRoot = normalizePath(root)
  if (normPath === normRoot) return true
  const prefix = normRoot.endsWith(path.sep) ? normRoot : normRoot + path.sep
  return normPath.startsWith(prefix)
}

/** Convert an absolute path to its state-file key (POSIX rel inside root, abs outside). */
export function toStateKey(absPath: string, root: string): { key: string; rel: string | null } {
  const normPath = normalizePath(absPath)
  const normRoot = normalizePath(root)
  if (!isInsideRoot(normPath, normRoot)) {
    return { key: normPath, rel: null }
  }
  const rel = path.relative(normRoot, normPath).split(path.sep).join('/')
  return { key: rel, rel }
}

/** Convert a state-file key back to an absolute path for this machine. */
export function fromStateKey(key: string, root: string): { absPath: string; rel: string | null } {
  if (path.isAbsolute(key)) {
    const norm = normalizePath(key)
    if (isInsideRoot(norm, root)) {
      const rel = path.relative(normalizePath(root), norm).split(path.sep).join('/')
      return { absPath: norm, rel }
    }
    return { absPath: norm, rel: null }
  }
  const absPath = normalizePath(path.resolve(root, key))
  const rel = key.split(/[\\/]/).join('/')
  return { absPath, rel }
}

/** Normalize an exclude rule to POSIX slashes. */
export function normalizeExcludeRule(rule: string): string {
  let clean = rule.trim().replace(/\\/g, '/')
  while (clean.startsWith('./')) clean = clean.slice(2)
  clean = clean.replace(/^\/+/, '')
  return clean
}

/**
 * True when any path segment (directory or file name) starts with `.` or `_`,
 * checked relative to `containingRoot` when provided and containing `absPath`,
 * otherwise against the full absolute path.
 */
export function hasHiddenOrDraftSegment(absPath: string, containingRoot?: string): boolean {
  const normPath = normalizePath(absPath)
  let target = normPath
  if (containingRoot !== undefined && isInsideRoot(normPath, containingRoot)) {
    target = path.relative(normalizePath(containingRoot), normPath)
  }
  if (target === '') return false
  const segments = target.split(/[\\/]+/).filter(Boolean)
  for (const seg of segments) {
    if (seg.startsWith('.') || seg.startsWith('_')) return true
  }
  return false
}

/**
 * Ignored paths (never tracked from watcher, writes, or shell commands;
 * presented files are still tracked): any path segment (directory or file name)
 * starting with `.` or `_`, or equal to `node_modules` or `__pycache__`.
 */
export function isIgnoredPath(absPath: string, root?: string): boolean {
  if (hasHiddenOrDraftSegment(absPath, root)) return true
  const normPath = normalizePath(absPath)
  let target = normPath
  if (root !== undefined && isInsideRoot(normPath, root)) {
    target = path.relative(normalizePath(root), normPath)
  }
  if (target === '') return false
  const segments = target.split(/[\\/]+/).filter(Boolean)
  for (const seg of segments) {
    if (seg === 'node_modules' || seg === '__pycache__') return true
  }
  return false
}

/** True when `absPath` is inside `<root>/.talk-pages/`. */
export function isInsideStateDir(absPath: string, root: string): boolean {
  const stateDir = path.join(normalizePath(root), STATE_DIR_NAME)
  return isInsideRoot(absPath, stateDir)
}

/** True when `absPath` is `<root>/.talk-pages/reports.json` exactly. */
export function isStateFilePath(absPath: string, root: string): boolean {
  return normalizePath(absPath) === path.join(normalizePath(root), STATE_DIR_NAME, STATE_FILE_NAME)
}

/** Match a relative path against exclude rules (dir prefixes end with `/`, else exact). */
export function matchExcludeRule(rel: string | null, rules: readonly string[]): string | undefined {
  if (rel === null) return undefined
  for (const raw of rules) {
    const rule = normalizeExcludeRule(raw)
    if (rule === '') continue
    if (rule.endsWith('/')) {
      if (rel.startsWith(rule) || rel === rule.slice(0, -1)) return raw
    } else if (rel === rule) {
      return raw
    }
  }
  return undefined
}

/**
 * Find the registered workspace root containing `cwd` (longest prefix match).
 */
export function findWorkspaceRoot(cwd: string | undefined, registeredRoots: readonly string[]): string | undefined {
  if (cwd === undefined || cwd === '') return undefined
  const normCwd = normalizePath(cwd)
  let best: string | undefined
  for (const rawRoot of registeredRoots) {
    if (rawRoot === '') continue
    const root = normalizePath(rawRoot)
    if (isInsideRoot(normCwd, root)) {
      if (best === undefined || root.length > best.length) best = root
    }
  }
  return best
}

const VERSION_SUFFIX_PATTERNS: readonly RegExp[] = [
  /-\d{4}-\d{2}-\d{2}$/,
  /_\d{8}$/,
  /_v\d+(?:\.\d+)*$/i,
  /\s*\(\d+\)$/,
  /\s*（\d+）$/,
]

/**
 * Version family key: same folder + same stem after removing trailing
 * `_YYYYMMDD`, `-YYYY-MM-DD`, `_vN`, `(N)` / `（N）`.
 */
export function versionFamilyKey(absPath: string): string {
  const norm = normalizePath(absPath)
  const dir = path.dirname(norm)
  const ext = path.extname(norm).toLowerCase()
  let stem = path.basename(norm, path.extname(norm))
  let changed = true
  while (changed) {
    changed = false
    for (const pattern of VERSION_SUFFIX_PATTERNS) {
      const next = stem.replace(pattern, '')
      if (next !== stem && next.trim() !== '') {
        stem = next.trim()
        changed = true
      }
    }
  }
  return `${dir}${path.sep}${stem}${ext}`
}
