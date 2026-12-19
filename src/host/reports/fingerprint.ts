/**
 * Content fingerprinting, heading/section extraction, changed-section diffing,
 * and move/rename candidate search (docs/REPORTS.md).
 */
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { readdir, readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import { isIgnoredPath, isInsideStateDir, normalizePath } from './paths.ts'

const MAX_BINARY_HASH_BYTES = 20 * 1024 * 1024
const SHORT_HASH_LEN = 12

export interface FingerprintResult {
  fingerprint: string
  sections: Record<string, string>
  mtimeMs: number
  size: number
}

function sha1(input: string | Buffer): string {
  return createHash('sha1').update(input).digest('hex')
}

function shortSha1(input: string): string {
  return sha1(input).slice(0, SHORT_HASH_LEN)
}

function decodeEntities(text: string): string {
  return text
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#x27;/gi, "'")
}

function collapseWs(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

function stripNonVisibleHtml(html: string): string {
  return html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
}

function htmlToPlainText(fragment: string): string {
  return collapseWs(decodeEntities(fragment.replace(/<[^>]+>/g, ' ')))
}

/**
 * Normalize HTML text (dropping scripts, styles, comments, and tags) and
 * extract h1–h3 section hashes.
 */
export function extractHtmlContent(html: string): { text: string; sections: Record<string, string> } {
  const cleaned = stripNonVisibleHtml(html)
  const text = htmlToPlainText(cleaned)
  const sections: Record<string, string> = {}

  const headingRe = /<h([1-3])\b[^>]*>([\s\S]*?)<\/h\1>/gi
  const matches: { heading: string; start: number; bodyStart: number }[] = []
  let match: RegExpExecArray | null
  while ((match = headingRe.exec(cleaned)) !== null) {
    const heading = htmlToPlainText(match[2] ?? '')
    if (heading === '') continue
    matches.push({ heading, start: match.index, bodyStart: match.index + match[0].length })
  }
  for (let i = 0; i < matches.length; i += 1) {
    const current = matches[i]!
    const nextStart = i + 1 < matches.length ? matches[i + 1]!.start : cleaned.length
    const body = htmlToPlainText(cleaned.slice(current.bodyStart, nextStart))
    sections[current.heading] = shortSha1(body)
  }
  return { text, sections }
}

/**
 * Normalize markdown/text by collapsing whitespace and extract #–### section hashes.
 */
export function extractMarkdownContent(raw: string, withSections: boolean): { text: string; sections: Record<string, string> } {
  const text = collapseWs(raw)
  const sections: Record<string, string> = {}
  if (!withSections) return { text, sections }

  const lines = raw.split(/\r?\n/)
  let currentHeading: string | null = null
  let currentLines: string[] = []
  const flush = (): void => {
    if (currentHeading === null) return
    sections[currentHeading] = shortSha1(collapseWs(currentLines.join(' ')))
  }
  for (const line of lines) {
    const headingMatch = /^\s*#{1,3}\s+(.+?)\s*#*\s*$/.exec(line)
    if (headingMatch !== null) {
      flush()
      currentHeading = headingMatch[1]!.trim()
      currentLines = []
    } else if (currentHeading !== null) {
      currentLines.push(line)
    }
  }
  flush()
  return { text, sections }
}

async function hashFileBytes(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha1')
    const stream = createReadStream(filePath)
    stream.on('data', chunk => hash.update(chunk))
    stream.on('error', reject)
    stream.on('end', () => resolve(hash.digest('hex')))
  })
}

/** Compute content fingerprint and sections for a file on disk, or null if absent. */
export async function computeFingerprint(filePath: string): Promise<FingerprintResult | null> {
  let info: Awaited<ReturnType<typeof stat>>
  try {
    info = await stat(filePath)
  } catch {
    return null
  }
  if (!info.isFile()) return null

  const ext = path.extname(filePath).toLowerCase()
  const mtimeMs = Math.round(info.mtimeMs)
  const size = info.size

  if (ext === '.html' || ext === '.htm') {
    const raw = await readFile(filePath, 'utf8')
    const { text, sections } = extractHtmlContent(raw)
    return { fingerprint: sha1(text), sections, mtimeMs, size }
  }
  if (ext === '.md' || ext === '.markdown') {
    const raw = await readFile(filePath, 'utf8')
    const { text, sections } = extractMarkdownContent(raw, true)
    return { fingerprint: sha1(text), sections, mtimeMs, size }
  }
  if (ext === '.txt') {
    const raw = await readFile(filePath, 'utf8')
    const { text, sections } = extractMarkdownContent(raw, false)
    return { fingerprint: sha1(text), sections, mtimeMs, size }
  }

  if (size <= MAX_BINARY_HASH_BYTES) {
    const fingerprint = await hashFileBytes(filePath)
    return { fingerprint, sections: {}, mtimeMs, size }
  }
  return { fingerprint: `${size}:${mtimeMs}`, sections: {}, mtimeMs, size }
}

/** Headings that are new or whose hash changed compared to the marked snapshot. */
export function diffChangedSections(
  prev: Record<string, string> | undefined,
  next: Record<string, string>,
): string[] {
  const base = prev ?? {}
  const changed: string[] = []
  for (const [heading, hash] of Object.entries(next)) {
    if (base[heading] !== hash) changed.push(heading)
  }
  return changed
}

/** Pre-built per-extension file index for fast move/relink scans. */
export interface WorkspaceFileIndex {
  byExt: Map<string, string[]>
  sizedByExt: Map<string, { absPath: string; size: number }[]>
}

/** Walk a workspace root ONCE and group non-ignored file paths by lowercase extension. */
export async function buildWorkspaceFileIndex(root: string): Promise<WorkspaceFileIndex> {
  const normRoot = normalizePath(root)
  const byExt = new Map<string, string[]>()
  const queue: string[] = [normRoot]
  while (queue.length > 0) {
    const dir = queue.pop()!
    let entries: Awaited<ReturnType<typeof readdir>>
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name)
      if (isInsideStateDir(full, normRoot) || isIgnoredPath(full, normRoot)) continue
      if (entry.isDirectory()) {
        queue.push(full)
      } else if (entry.isFile()) {
        const ext = path.extname(entry.name).toLowerCase()
        let list = byExt.get(ext)
        if (list === undefined) {
          list = []
          byExt.set(ext, list)
        }
        list.push(full)
      }
    }
  }
  return { byExt, sizedByExt: new Map() }
}

/** Lazily stat files of one extension, caching results inside `index`. */
async function getFilesWithExt(
  root: string,
  ext: string,
  index?: WorkspaceFileIndex,
  needSizes = true,
): Promise<{ absPath: string; size?: number }[]> {
  if (index === undefined) {
    const fresh = await buildWorkspaceFileIndex(root)
    return getFilesWithExt(root, ext, fresh, needSizes)
  }
  if (!needSizes) {
    return (index.byExt.get(ext) ?? []).map(absPath => ({ absPath }))
  }
  const cached = index.sizedByExt.get(ext)
  if (cached !== undefined) return cached
  const paths = index.byExt.get(ext) ?? []
  const out: { absPath: string; size: number }[] = []
  for (const absPath of paths) {
    try {
      const info = await stat(absPath)
      if (info.isFile()) out.push({ absPath, size: info.size })
    } catch {
      // File disappeared mid-walk.
    }
  }
  index.sizedByExt.set(ext, out)
  return out
}

export interface MoveSearchResult {
  unique?: string
  candidates: string[]
}

/**
 * When a known file disappears, look under `root` for:
 *   1. Same fingerprint among files of the same extension (pre-filtered by size when known).
 *   2. Same basename.
 * Exactly one match relinks; otherwise returns up to 5 candidate paths.
 */
export async function findMoveCandidates(
  root: string,
  missingAbsPath: string,
  fingerprint: string,
  knownSize?: number,
  index?: WorkspaceFileIndex,
): Promise<MoveSearchResult> {
  const ext = path.extname(missingAbsPath).toLowerCase()
  const base = path.basename(missingAbsPath)
  const normMissing = normalizePath(missingAbsPath)
  const canFpSearch = fingerprint !== '' && knownSize !== undefined
  const files = (await getFilesWithExt(root, ext, index, canFpSearch))
    .filter(item => item.absPath !== normMissing)

  const fpMatches: string[] = []
  if (canFpSearch) {
    const sizeFiltered = files.filter(item => item.size === knownSize)
    for (const candidate of sizeFiltered) {
      try {
        const result = await computeFingerprint(candidate.absPath)
        if (result !== null && result.fingerprint === fingerprint) {
          fpMatches.push(candidate.absPath)
        }
      } catch {
        // Skip unreadable candidate.
      }
    }
  }
  if (fpMatches.length === 1) {
    return { unique: fpMatches[0]!, candidates: [fpMatches[0]!] }
  }

  const nameMatches = files
    .filter(item => path.basename(item.absPath) === base)
    .map(item => item.absPath)
  if (fpMatches.length === 0 && nameMatches.length === 1) {
    return { unique: nameMatches[0]!, candidates: [nameMatches[0]!] }
  }

  const seen = new Set<string>()
  const combined: string[] = []
  for (const p of [...fpMatches, ...nameMatches]) {
    if (seen.has(p)) continue
    seen.add(p)
    combined.push(p)
    if (combined.length >= 5) break
  }
  return { candidates: combined }
}
