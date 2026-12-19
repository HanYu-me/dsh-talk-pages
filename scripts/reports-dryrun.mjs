#!/usr/bin/env node
/**
 * Read-only dry-run of the reports backfill logic against a real workspace.
 * Writes state file and cursors ONLY into --out; never writes inside the
 * workspace or ~/.dsh.
 *
 *   node scripts/reports-dryrun.mjs \
 *     --root "<workspace path>" \
 *     --sessions <comma separated card session ids or 'all-top-level'> \
 *     --out <tmpdir>
 */
import { mkdirSync, readdirSync, existsSync, readFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import path from 'node:path'
import { readFile } from 'node:fs/promises'
import { zstdDecompressSync } from 'node:zlib'
import { ReportsTracker } from '../lib/index.js'

function parseArgs(argv) {
  const args = {}
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]
    if (!token.startsWith('--')) continue
    const key = token.slice(2)
    const next = argv[i + 1]
    if (next === undefined || next.startsWith('--')) {
      args[key] = 'true'
    } else {
      args[key] = next
      i += 1
    }
  }
  return args
}

/** Read only the first zstd frame (session header line). */
function readSessionHeader(logPath) {
  try {
    const raw = readFileSync(logPath)
    const first = zstdDecompressSync(raw).toString('utf8').split('\n')[0]
    if (!first) return null
    const parsed = JSON.parse(first)
    return parsed?.type === 'session' ? parsed : null
  } catch {
    return null
  }
}

function normalizePath(p) {
  const resolved = path.resolve(p)
  const parsed = path.parse(resolved)
  return resolved === parsed.root ? resolved : resolved.replace(/[\\/]+$/, '')
}

function isInside(absPath, root) {
  const np = normalizePath(absPath)
  const nr = normalizePath(root)
  return np === nr || np.startsWith(nr + path.sep)
}

function canonical(id) {
  return id.startsWith('session-') ? id.slice(8) : id
}

function scanAllHeaders(dshHome) {
  const sessionsDir = path.join(dshHome, 'sessions')
  const headers = []
  if (!existsSync(sessionsDir)) return headers
  for (const cwdDir of readdirSync(sessionsDir)) {
    const fullCwd = path.join(sessionsDir, cwdDir)
    let children
    try {
      children = readdirSync(fullCwd)
    } catch {
      continue
    }
    for (const sid of children) {
      const logPath = path.join(fullCwd, sid, 'session.v4.jsonl.zstd')
      if (!existsSync(logPath)) continue
      const header = readSessionHeader(logPath)
      if (header && typeof header.id === 'string') {
        headers.push({
          header: {
            id: header.id,
            createdAt: typeof header.createdAt === 'number' ? header.createdAt : 0,
            ...(typeof header.cwd === 'string' ? { cwd: header.cwd } : {}),
            ...(typeof header.parentSession === 'string' ? { parentSession: header.parentSession } : {}),
          },
          live: false,
          persisted: true,
        })
      }
    }
  }
  return headers
}

const args = parseArgs(process.argv.slice(2))
const rootArg = args.root
const sessionsArg = args.sessions ?? 'all-top-level'
const outDir = path.resolve(args.out ?? path.join(tmpdir(), `reports-dryrun-${Date.now()}`))

if (!rootArg) {
  console.error('Usage: node scripts/reports-dryrun.mjs --root <path> --sessions <ids|all-top-level> --out <dir>')
  process.exit(1)
}

const root = normalizePath(rootArg)
const dshHome = process.env.DSH_HOME ?? path.join(homedir(), '.dsh')
// Safety guard: never write inside the workspace or ~/.dsh.
if (isInside(outDir, root) || isInside(outDir, dshHome)) {
  console.error(`Refusing to write --out inside workspace or DSH_HOME: ${outDir}`)
  process.exit(1)
}
mkdirSync(outDir, { recursive: true })

console.log(`Dry-run root: ${root}`)
console.log(`Reading session headers from: ${path.join(dshHome, 'sessions')}`)
const allRecords = scanAllHeaders(dshHome)
const byCanon = new Map(allRecords.map(r => [canonical(r.header.id), r]))

let cardSessionIds
if (sessionsArg === 'all-top-level') {
  cardSessionIds = allRecords
    .filter(r => !r.header.parentSession && typeof r.header.cwd === 'string' && isInside(r.header.cwd, root))
    .map(r => r.header.id)
} else {
  cardSessionIds = sessionsArg.split(',').map(s => s.trim()).filter(Boolean)
}

console.log(`Total session headers scanned: ${allRecords.length}`)
console.log(`Selected card sessions: ${cardSessionIds.length}`)

// Build an in-memory fake store containing only the selected card sessions.
const cards = new Map()
for (const sid of cardSessionIds) {
  const rec = byCanon.get(canonical(sid))
  const id = rec?.header.id ?? sid
  cards.set(`card-${id}`, { boardId: 'dryrun', sessionId: id, x: 0, y: 0, createdAt: 0 })
}
const store = {
  cards: {
    get: key => cards.get(key),
    entries: () => cards.entries(),
    keys: () => cards.keys(),
    get size() { return cards.size },
    async put() {},
    async delete() { return false },
    async update() { throw new Error('read-only') },
  },
  edges: { entries: () => [][Symbol.iterator]() },
  digests: { entries: () => [][Symbol.iterator]() },
  boards: { entries: () => [][Symbol.iterator]() },
  global: () => ({ version: 1, activeBoard: 'dryrun', cameraByBoard: {} }),
  async setGlobal() {},
}

const statePath = path.join(outDir, 'reports.json')
const cursorPath = path.join(outDir, 'report-cursors.json')
const tracker = new ReportsTracker({
  storeReady: Promise.resolve(store),
  sessionQuery: {
    async listSessions() { return allRecords },
    async readSurface() { throw new Error('unused') },
    async searchSessions() { return { items: [] } },
    async searchEvents() { return { items: [] } },
    async filterEvents() { return [] },
    async readEvent() { return undefined },
  },
  listWorkspacePaths: async () => [root],
  dshHome,
  cursorPath,
  stateFilePathForRoot: () => statePath,
  enableWatcher: false,
  saveDebounceMs: 0,
  warn: msg => console.warn(msg),
})

const fromStart = args['from-start'] === 'true'
const start = Date.now()
await tracker.scanRoot(root, { fromStart })
await tracker.flush()
const elapsedMs = Date.now() - start

const res = await tracker.getReports(root)
tracker.dispose()

if (!res) {
  console.error('No reports response returned for root')
  process.exit(1)
}

const byKind = {}
const byHow = { presented: 0, written: 0, command: 0, candidate: 0, assigned: 0 }
const unreadByTopFolder = {}
let unreadTotal = 0
let missing = 0
let relinked = 0
const nonMissingAbsent = []

const saved = JSON.parse(await readFile(statePath, 'utf8'))

for (const entry of res.files) {
  byKind[entry.kind] = (byKind[entry.kind] ?? 0) + 1
  if (entry.candidate) {
    byHow.candidate += 1
  } else {
    byHow[entry.owner.how] = (byHow[entry.owner.how] ?? 0) + 1
  }
  if (entry.missing) {
    missing += 1
  } else if (!existsSync(entry.path)) {
    const key = entry.rel ?? entry.path
    const rec = saved.files[key]
    nonMissingAbsent.push({
      path: entry.path,
      rel: entry.rel,
      how: entry.owner.how,
      hasFingerprint: Boolean(rec?.fingerprint),
    })
  }
  if (entry.movedFrom) relinked += 1
  if (entry.countsForUnread) {
    unreadTotal += 1
    let folder = '(outside)'
    if (entry.rel !== null) {
      const slash = entry.rel.indexOf('/')
      folder = slash >= 0 ? entry.rel.slice(0, slash) : '(root)'
    }
    unreadByTopFolder[folder] = (unreadByTopFolder[folder] ?? 0) + 1
  }
}

console.log('')
console.log(`=== Dry-run summary (${elapsedMs} ms) ===`)
console.log(`Total entries: ${res.files.length}`)
console.log(`By kind: ${JSON.stringify(byKind)}`)
console.log(`By how:  ${JSON.stringify(byHow)}`)
console.log(`countsForUnread total: ${unreadTotal}`)
console.log(`countsForUnread by top-level folder: ${JSON.stringify(unreadByTopFolder)}`)
console.log(`Missing: ${missing}`)
console.log(`Relinked: ${relinked}`)
console.log(`Non-missing entries pointing at nonexistent files: ${nonMissingAbsent.length}`)
if (nonMissingAbsent.length > 0) {
  console.log(`Sample non-missing absent (up to 10): ${JSON.stringify(nonMissingAbsent.slice(0, 10), null, 2)}`)
}
console.log(`State written to: ${statePath}`)
console.log(`Cursors written to: ${cursorPath}`)
console.log(`Verified state file keys: ${Object.keys(saved.files).length}`)
