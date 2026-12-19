/**
 * Behavioural tests for the reports host layer (lib/index.js).
 * Uses temp HOME / DSH_HOME, a temp workspace with fictional files, fake
 * zstd-compressed session logs, and a fake session/event emitter.
 *
 *   node test/reports-host.test.mjs   (after npm run build:host)
 */
import assert from 'node:assert/strict'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { zstdCompressSync } from 'node:zlib'

const BASE = mkdtempSync(path.join(tmpdir(), 'dsh-reports-test-'))
const HOME = path.join(BASE, 'home')
const DSH_HOME = path.join(HOME, '.dsh')
const WORKSPACE = path.join(BASE, 'workspace')
mkdirSync(path.join(DSH_HOME, 'sessions', 'ws-enc'), { recursive: true })
mkdirSync(path.join(DSH_HOME, 'storages'), { recursive: true })
mkdirSync(path.join(WORKSPACE, 'docs'), { recursive: true })
mkdirSync(path.join(WORKSPACE, 'daily'), { recursive: true })

// Register the temp workspace in workspace.json (same shape as DSH).
writeFileSync(path.join(DSH_HOME, 'storages', 'workspace.json'), JSON.stringify({
  unit: { name: 'workspace', version: 2 },
  global: { initialized: true },
  tables: {
    workspaces: {
      'ws-1': { path: WORKSPACE, title: 'test-ws', sessionIds: [] },
    },
  },
}))

process.env.HOME = HOME
process.env.DSH_HOME = DSH_HOME

const { apply, ReportsTracker, handleReportsRoute } = await import('../lib/index.js')

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

/** Write a multi-frame concatenated zstd session log (matching real DSH logs). */
function writeSessionLog(dirName, header, events) {
  const dir = path.join(DSH_HOME, 'sessions', 'ws-enc', dirName)
  mkdirSync(dir, { recursive: true })
  const frames = [zstdCompressSync(Buffer.from(JSON.stringify(header) + '\n', 'utf8'))]
  for (const ev of events) {
    frames.push(zstdCompressSync(Buffer.from(JSON.stringify(ev) + '\n', 'utf8')))
  }
  writeFileSync(path.join(dir, 'session.v4.jsonl.zstd'), Buffer.concat(frames))
}

// ---- fake cordis context & services ---------------------------------------
const tables = new Map()
function table(name) {
  if (!tables.has(name)) tables.set(name, new Map())
  const map = tables.get(name)
  return {
    get: key => map.get(key),
    entries: () => map.entries(),
    keys: () => map.keys(),
    get size() { return map.size },
    async put(key, value) {
      map.set(key, value)
      emit('domain/changed', { domain: 'talk_pages', table: name, key, operation: 'put', value })
    },
    async delete(key) {
      const ok = map.delete(key)
      if (ok) emit('domain/changed', { domain: 'talk_pages', table: name, key, operation: 'deleted' })
      return ok
    },
    async update(key, fn) {
      const next = fn(map.get(key))
      map.set(key, next)
      emit('domain/changed', { domain: 'talk_pages', table: name, key, operation: 'put', value: next })
      return next
    },
  }
}
let globalValue = { version: 1, activeBoard: 'inbox', cameraByBoard: {} }
const domain = {
  name: 'talk_pages',
  global: { get: () => globalValue, set: async value => { globalValue = value } },
  table,
  close: async () => {},
}

const sessionHeaders = [
  {
    header: {
      id: 'session-card-1',
      createdAt: 1000,
      cwd: WORKSPACE,
      title: 'Main analysis',
    },
    live: true,
    persisted: true,
  },
  {
    header: {
      id: 'sub-uuid-1',
      createdAt: 2000,
      cwd: WORKSPACE,
      parentSession: 'session-card-1',
      title: 'Subagent',
    },
    live: true,
    persisted: true,
  },
  {
    header: {
      id: 'session-card-2',
      createdAt: 3000,
      cwd: WORKSPACE,
      title: 'Second analysis',
    },
    live: true,
    persisted: true,
  },
]

const listeners = new Map()
const disposers = []
function emit(event, ...args) {
  for (const listener of listeners.get(event) ?? []) listener(...args)
}
const warnings = []
const services = {
  storageDomain: { open: async () => domain },
  webServer: { register: route => { services.route = route; return () => {} } },
  sessionQuery: {
    async listSessions() { return sessionHeaders },
    async readSurface() { return { capturedThroughSeq: 0, events: [] } },
    async searchSessions() { return { items: [] } },
    async searchEvents() { return { items: [] } },
    async filterEvents() { return [] },
    async readEvent() { return undefined },
  },
  workspaceRegistry: {
    async resolveByPath() { return { attachSession: async () => {} } },
  },
  logger: { info() {}, warn(msg) { warnings.push(msg) } },
  effect(callback) {
    const cleanup = callback()
    if (typeof cleanup === 'function') disposers.push(cleanup)
    return cleanup
  },
  on(event, listener) {
    if (!listeners.has(event)) listeners.set(event, [])
    listeners.get(event).push(listener)
    return () => {
      const list = listeners.get(event)
      if (!list) return
      const idx = list.indexOf(listener)
      if (idx >= 0) list.splice(idx, 1)
    }
  },
}

// Create fictional files before applying plugin.
const presentedPath = path.join(WORKSPACE, 'docs', 'alpha_report.html')
const writtenPath = path.join(WORKSPACE, 'docs', 'notes_20261201.md')
const bashPath = path.join(WORKSPACE, 'docs', 'chart_output.html')
const dailyPath = path.join(WORKSPACE, 'daily', 'review.md')
const subagentPath = path.join(WORKSPACE, 'docs', 'sub_report.md')
const movablePath = path.join(WORKSPACE, 'docs', 'to_move.md')

writeFileSync(presentedPath, '<html><body><h1>Alpha</h1><p>Initial body</p><script>console.log(1)</script></body></html>')
writeFileSync(writtenPath, '# Notes\n## Summary\nFirst draft\n## Details\nBody text\n')
writeFileSync(bashPath, '<html><body><h1>Chart</h1><p>Generated by script</p></body></html>')
writeFileSync(dailyPath, '# Daily\nToday review\n')
writeFileSync(subagentPath, '# Subagent\nFrom child session\n')
writeFileSync(movablePath, '# Movable\nUnique content for move detection 987654\n')

// Set bashPath mtime to fall inside the fake bash call window.
const bashCallStart = Date.now() - 20_000
const bashCallEnd = Date.now() - 18_000
utimesSync(bashPath, new Date(bashCallEnd - 500), new Date(bashCallEnd - 500))

// Write multi-frame zstd session logs for backfill & cursor catch-up.
writeSessionLog(
  'card-1',
  { type: 'session', version: 4, id: 'session-card-1', cwd: WORKSPACE, createdAt: 1000 },
  [
    {
      type: 'deliverables/presented',
      seq: 1,
      time: bashCallStart - 5000,
      data: { turn: 1, callId: 'c1', files: [{ path: presentedPath, description: 'Alpha report desc' }] },
    },
    {
      type: 'tool/call',
      seq: 2,
      time: bashCallStart - 2000,
      data: { turn: 1, step: 1, callId: 'c2', name: 'write', arguments: JSON.stringify({ file_path: writtenPath }) },
    },
    {
      type: 'tool/call',
      seq: 3,
      time: bashCallStart,
      data: { turn: 1, step: 2, callId: 'c3', name: 'bash', arguments: JSON.stringify({ command: `python3 gen.py --out "docs/chart_output.html"` }) },
    },
    {
      type: 'tool/result',
      seq: 4,
      time: bashCallEnd,
      data: { message: { toolCallId: 'c3' } },
    },
  ],
)

writeSessionLog(
  'sub-uuid-1',
  { type: 'session', version: 4, id: 'sub-uuid-1', cwd: WORKSPACE, parentSession: 'session-card-1', origin: 'subagent', createdAt: 2000 },
  [
    {
      type: 'tool/call',
      seq: 1,
      time: bashCallEnd + 1000,
      data: {
        turn: 1,
        step: 1,
        callId: 'sc1',
        name: 'agy_tool',
        arguments: JSON.stringify({ run: 1, step: 1, tool: 'write_file', input: { Path: subagentPath, Content: 'x' } }),
      },
    },
  ],
)

// Seed cards before apply() so initial catch-up sees them.
await table('cards').put('card-1', { boardId: 'inbox', sessionId: 'session-card-1', x: 0, y: 0, createdAt: 1 })
await table('cards').put('card-2', { boardId: 'inbox', sessionId: 'session-card-2', x: 100, y: 0, createdAt: 2 })

// Apply plugin (note: digest/spawn layers skip cleanly when llm/agents are missing).
apply({
  logger: services.logger,
  inject: (deps, callback) => {
    if (deps.every(d => d in services)) callback(services)
  },
})

// ---- HTTP helpers ---------------------------------------------------------
function makeReq(method, url, body, headers = {}) {
  const payload = body === undefined ? '' : JSON.stringify(body)
  return {
    method,
    url,
    headers: { host: '127.0.0.1:9', 'content-type': 'application/json', ...headers },
    async *[Symbol.asyncIterator]() {
      if (payload !== '') yield Buffer.from(payload, 'utf8')
    },
  }
}
function makeRes() {
  return {
    status: 0,
    headersSent: false,
    body: '',
    chunks: [],
    writeHead(status) { this.status = status; this.headersSent = true },
    write(chunk) { this.chunks.push(String(chunk)) },
    end(chunk) { if (chunk !== undefined) this.body += String(chunk) },
  }
}
async function call(method, url, body, headers) {
  const res = makeRes()
  await services.route.handler(makeReq(method, url, body, headers), res)
  let json = null
  try { json = JSON.parse(res.body) } catch { /* ignore */ }
  return { status: res.status, json }
}

let checks = 0
async function ok(name, fn) {
  await fn()
  checks += 1
  console.log(`  ok ${name}`)
}

console.log('reports-host')

try {
  // Give initial background scan time to finish.
  await sleep(400)

  await ok('GET /talk-pages/reports returns contract shape and backfill signals 1–3 + subagent', async () => {
    const { status, json } = await call('GET', `/talk-pages/reports?root=${encodeURIComponent(WORKSPACE)}`)
    assert.equal(status, 200)
    assert.equal(json.root, WORKSPACE)
    assert.equal(typeof json.stateFile, 'string')
    assert.equal(typeof json.scanning, 'boolean')
    assert.ok(Array.isArray(json.excludeRules))
    assert.ok(Array.isArray(json.files))
    assert.equal(typeof json.bySession, 'object')

    const byPath = new Map(json.files.map(f => [f.path, f]))

    // Signal 1: presented
    const alpha = byPath.get(presentedPath)
    assert.ok(alpha, 'presented file must be tracked')
    assert.equal(alpha.owner.sessionId, 'session-card-1')
    assert.equal(alpha.owner.how, 'presented')
    assert.equal(alpha.description, 'Alpha report desc')
    assert.equal(alpha.rel, 'docs/alpha_report.html')
    assert.equal(alpha.kind, 'report')
    assert.equal(alpha.status, 'unread')
    assert.equal(alpha.countsForUnread, true)

    // Signal 2: write tool
    const notes = byPath.get(writtenPath)
    assert.ok(notes, 'write tool file must be tracked')
    assert.equal(notes.owner.sessionId, 'session-card-1')
    assert.equal(notes.owner.how, 'written')
    assert.equal(notes.family, path.join(WORKSPACE, 'docs', 'notes.md'))

    // Signal 3: bash command naming a file inside its window
    const chart = byPath.get(bashPath)
    assert.ok(chart, 'bash command file must be credited')
    assert.equal(chart.owner.sessionId, 'session-card-1')
    assert.equal(chart.owner.how, 'command')

    // Subagent write_file credited to card session ancestor
    const sub = byPath.get(subagentPath)
    assert.ok(sub, 'subagent file must be tracked')
    assert.equal(sub.owner.sessionId, 'session-card-1', 'subagent event must be credited to nearest card session ancestor')
    assert.equal(sub.owner.how, 'written')

    // bySession counts: written/subagent .md files are listed (reports=4),
    // but countsForUnread only counts presented OR .html/.htm/.pdf/.docx/.pptx (2: alpha_report.html + chart_output.html).
    assert.equal(json.bySession['session-card-1'].reports, 4)
    assert.equal(json.bySession['session-card-1'].unread, 2)
    assert.equal(notes.countsForUnread, false, 'non-presented .md must not count for unread')
    assert.equal(sub.countsForUnread, false, 'non-presented subagent .md must not count for unread')
    assert.equal(chart.countsForUnread, true, '.html must count for unread even without presented')
  })

  await ok('GET /talk-pages/reports returns 404 for unknown root', async () => {
    const { status } = await call('GET', `/talk-pages/reports?root=${encodeURIComponent('/does/not/exist')}`)
    assert.equal(status, 404)
  })

  await ok('POST without same origin is refused with 403', async () => {
    const { status, json } = await call(
      'POST',
      '/talk-pages/reports/mark',
      { path: presentedPath, status: 'read' },
      { origin: 'https://evil.example' },
    )
    assert.equal(status, 403)
    assert.match(json.error, /cross-origin/)
  })

  await ok('mark read then content change → status updated with changedSections', async () => {
    const marked = await call('POST', '/talk-pages/reports/mark', { path: writtenPath, status: 'read' })
    assert.equal(marked.status, 200)
    assert.equal(marked.json.entry.status, 'read')

    writeFileSync(writtenPath, '# Notes\n## Summary\nRevised summary text\n## Details\nBody text\n## New Section\nAdded\n')
    await call('POST', '/talk-pages/reports/rescan', { root: WORKSPACE })
    const { json } = await call('GET', `/talk-pages/reports?root=${encodeURIComponent(WORKSPACE)}`)
    const entry = json.files.find(f => f.path === writtenPath)
    assert.equal(entry.status, 'updated')
    assert.ok(entry.changedSections.includes('Summary'), `expected Summary in ${JSON.stringify(entry.changedSections)}`)
    assert.ok(entry.changedSections.includes('New Section'), `expected New Section in ${JSON.stringify(entry.changedSections)}`)
    assert.ok(!entry.changedSections.includes('Details'), 'unchanged section must not be listed')
  })

  await ok('script-only HTML change does NOT mark report updated', async () => {
    const marked = await call('POST', '/talk-pages/reports/mark', { path: presentedPath, status: 'read' })
    assert.equal(marked.status, 200)
    assert.equal(marked.json.entry.status, 'read')

    writeFileSync(presentedPath, '<html><body><h1>Alpha</h1><p>Initial body</p><script>console.log("kline popup injected", 999)</script><style>.x{color:red}</style><!-- comment --></body></html>')
    await call('POST', '/talk-pages/reports/rescan', { root: WORKSPACE })
    const { json } = await call('GET', `/talk-pages/reports?root=${encodeURIComponent(WORKSPACE)}`)
    const entry = json.files.find(f => f.path === presentedPath)
    assert.equal(entry.status, 'read', 'script/style/comment-only HTML edit must not turn read into updated')
  })

  await ok('pin sets pinnedAt and the per-session count; unpin clears it; state file keeps it', async () => {
    const pinned = await call('POST', '/talk-pages/reports/pin', { path: presentedPath, pinned: true })
    assert.equal(pinned.status, 200)
    assert.equal(typeof pinned.json.entry.pinnedAt, 'number')
    assert.equal(pinned.json.entry.status, 'read', 'pinning does not touch the read state')
    const { json } = await call('GET', `/talk-pages/reports?root=${encodeURIComponent(WORKSPACE)}`)
    const entry = json.files.find(f => f.path === presentedPath)
    assert.equal(entry.pinnedAt, pinned.json.entry.pinnedAt)
    assert.equal(json.bySession[entry.owner.sessionId].pinned, 1)
    await sleep(1300)
    const saved = JSON.parse(readFileSync(path.join(WORKSPACE, '.talk-pages', 'reports.json'), 'utf8'))
    assert.equal(typeof saved.files[path.relative(WORKSPACE, presentedPath)].pinnedAt, 'number')

    const unpinned = await call('POST', '/talk-pages/reports/pin', { path: presentedPath, pinned: false })
    assert.equal(unpinned.status, 200)
    assert.equal(unpinned.json.entry.pinnedAt, undefined)
    const after = await call('GET', `/talk-pages/reports?root=${encodeURIComponent(WORKSPACE)}`)
    assert.equal(after.json.bySession[entry.owner.sessionId].pinned, 0)

    const missing = await call('POST', '/talk-pages/reports/pin', { path: path.join(WORKSPACE, 'nope.html'), pinned: true })
    assert.equal(missing.status, 404)
  })

  await ok('exclude rule sets excludedBy and countsForUnread false', async () => {
    emit('session/event',
      { header: { id: 'session-card-1', cwd: WORKSPACE } },
      { type: 'tool/call', seq: 10, time: Date.now(), data: { callId: 'w-daily', name: 'write', arguments: JSON.stringify({ file_path: dailyPath }) } },
    )
    await sleep(80)
    const ex = await call('POST', '/talk-pages/reports/exclude', { root: WORKSPACE, rule: 'daily/', on: true })
    assert.equal(ex.status, 200)
    const { json } = await call('GET', `/talk-pages/reports?root=${encodeURIComponent(WORKSPACE)}`)
    const entry = json.files.find(f => f.path === dailyPath)
    assert.ok(entry)
    assert.equal(entry.excludedBy, 'daily/')
    assert.equal(entry.countsForUnread, false)
  })

  await ok('file moved → relinked with movedFrom', async () => {
    emit('session/event',
      { header: { id: 'session-card-1', cwd: WORKSPACE } },
      { type: 'tool/call', seq: 11, time: Date.now(), data: { callId: 'w-move', name: 'write', arguments: JSON.stringify({ file_path: movablePath }) } },
    )
    await sleep(80)
    const movedTarget = path.join(WORKSPACE, 'docs', 'moved_here.md')
    renameSync(movablePath, movedTarget)
    await call('POST', '/talk-pages/reports/rescan', { root: WORKSPACE })
    const { json } = await call('GET', `/talk-pages/reports?root=${encodeURIComponent(WORKSPACE)}`)
    const movedEntry = json.files.find(f => f.path === movedTarget)
    assert.ok(movedEntry, 'moved file must be relinked at new path')
    assert.equal(movedEntry.movedFrom, 'docs/to_move.md')
    assert.equal(movedEntry.missing, undefined)
  })

  await ok('cursor catch-up does not double count touchedBy', async () => {
    const before = await call('GET', `/talk-pages/reports?root=${encodeURIComponent(WORKSPACE)}`)
    const alphaBefore = before.json.files.find(f => f.path === presentedPath)
    const countBefore = alphaBefore.touchedBy.length

    // Emit the same seq=1 event again; cursor must ignore it.
    emit('session/event',
      { header: { id: 'session-card-1', cwd: WORKSPACE } },
      { type: 'deliverables/presented', seq: 1, time: Date.now(), data: { turn: 1, callId: 'c1', files: [{ path: presentedPath, description: 'duplicate' }] } },
    )
    await sleep(80)
    const after = await call('GET', `/talk-pages/reports?root=${encodeURIComponent(WORKSPACE)}`)
    const alphaAfter = after.json.files.find(f => f.path === presentedPath)
    assert.equal(alphaAfter.touchedBy.length, countBefore)
    assert.equal(alphaAfter.description, 'Alpha report desc')
  })

  await ok('/open refuses paths without an entry', async () => {
    const { status, json } = await call('POST', '/talk-pages/reports/open', { path: path.join(WORKSPACE, 'untracked.md') })
    assert.equal(status, 404)
    assert.match(json.error, /no entry/)
  })

  // Dedicated tracker tests with short debounce and injectable opener for watcher + state merge + open.
  await ok('watcher credits during one open shell call and marks external with no call', async () => {
    const ws2 = path.join(BASE, 'ws-watch')
    mkdirSync(ws2, { recursive: true })
    const watchedCards = new Map([['c1', { boardId: 'b', sessionId: 'session-w1', x: 0, y: 0, createdAt: 1 }]])
    const ws2Store = {
      cards: {
        get: k => watchedCards.get(k),
        entries: () => watchedCards.entries(),
        keys: () => watchedCards.keys(),
        get size() { return watchedCards.size },
        async put() {},
        async delete() { return false },
        async update() { throw new Error('unused') },
      },
    }
    const openedCalls = []
    const tracker = new ReportsTracker({
      storeReady: Promise.resolve(ws2Store),
      sessionQuery: {
        async listSessions() {
          return [{ header: { id: 'session-w1', createdAt: 1, cwd: ws2 }, live: true, persisted: true }]
        },
        async readSurface() { return { capturedThroughSeq: 0, events: [] } },
        async searchSessions() { return { items: [] } },
        async searchEvents() { return { items: [] } },
        async filterEvents() { return [] },
        async readEvent() { return undefined },
      },
      listWorkspacePaths: async () => [ws2],
      dshHome: DSH_HOME,
      cursorPath: path.join(BASE, 'watch-cursors.json'),
      watcherDebounceMs: 120,
      saveDebounceMs: 20,
      opener: async (targetPath, reveal) => { openedCalls.push({ targetPath, reveal }) },
    })
    try {
      await tracker.start()
      // Open a bash call naming "watched_gen.html"
      const now = Date.now()
      await tracker.handleLiveEvent(
        { id: 'session-w1', cwd: ws2 },
        {
          type: 'tool/call',
          seq: 1,
          time: now,
          data: { callId: 'wb1', name: 'bash', arguments: JSON.stringify({ command: 'echo hi > watched_gen.html' }) },
        },
      )
      const genFile = path.join(ws2, 'watched_gen.html')
      writeFileSync(genFile, '<html><body><h1>Gen</h1></body></html>')
      await sleep(450)
      const afterOpen = await tracker.getReports(ws2)
      const genEntry = afterOpen.files.find(f => f.path === genFile)
      assert.ok(genEntry, 'watcher must credit file created during open shell call')
      assert.equal(genEntry.owner.sessionId, 'session-w1')
      assert.equal(Boolean(genEntry.candidate), false)

      // Test injected opener transitions unread -> reading via handleReportsRoute.
      const openRes = makeRes()
      await handleReportsRoute(
        'POST /talk-pages/reports/open',
        new URL('http://127.0.0.1:9/talk-pages/reports/open'),
        openRes,
        async () => ({ path: genFile, reveal: true }),
        tracker,
      )
      assert.equal(openRes.status, 200)
      const openJson = JSON.parse(openRes.body)
      assert.equal(openJson.ok, true)
      assert.equal(openJson.entry.status, 'reading')
      assert.deepEqual(openedCalls, [{ targetPath: genFile, reveal: true }])

      // Close shell call, flush state (with reading mark), and start a fresh tracker with no open call.
      await tracker.flush()
      tracker.dispose()
      const tracker2 = new ReportsTracker({
        storeReady: Promise.resolve(ws2Store),
        sessionQuery: {
          async listSessions() {
            return [{ header: { id: 'session-w1', createdAt: 1, cwd: ws2 }, live: true, persisted: true }]
          },
          async readSurface() { return { capturedThroughSeq: 0, events: [] } },
          async searchSessions() { return { items: [] } },
          async searchEvents() { return { items: [] } },
          async filterEvents() { return [] },
          async readEvent() { return undefined },
        },
        listWorkspacePaths: async () => [ws2],
        dshHome: DSH_HOME,
        cursorPath: path.join(BASE, 'watch-cursors-2.json'),
        watcherDebounceMs: 120,
        saveDebounceMs: 20,
      })
      try {
        await tracker2.start()
        await sleep(150)
        // Modify known file with NO open shell call → external change (sessionId: null).
        writeFileSync(genFile, '<html><body><h1>Gen</h1><p>External edit</p></body></html>')
        await sleep(450)
        const afterExt = await tracker2.getReports(ws2)
        const extEntry = afterExt.files.find(f => f.path === genFile)
        assert.ok(extEntry)
        assert.equal(extEntry.lastChangeBy.sessionId, null, 'change with no open call must be marked external')
        assert.equal(extEntry.status, 'updated')

        // Also test state file relative paths & outside-edit merge by updatedAt.
        const statePath = path.join(ws2, '.talk-pages', 'reports.json')
        await tracker2.flush()
        const disk = JSON.parse(readFileSync(statePath, 'utf8'))
        assert.ok(disk.files['watched_gen.html'], 'state file must store relative paths')
        assert.equal(disk.files[genFile], undefined)

        // Write a newer outside edit (e.g., synced from another machine via OneDrive).
        const future = Date.now() + 60_000
        disk.files['watched_gen.html'].note = 'note from another machine'
        disk.files['watched_gen.html'].updatedAt = future
        disk.excludeRules = ['synced_dir/']
        disk.excludeUpdatedAt = future
        disk.updatedAt = future
        writeFileSync(statePath, JSON.stringify(disk, null, 2))
        await sleep(600)
        const merged = await tracker2.getReports(ws2)
        assert.equal(merged.files.find(f => f.path === genFile).note, 'note from another machine')
        assert.deepEqual(merged.excludeRules, ['synced_dir/'])
      } finally {
        tracker2.dispose()
      }
    } finally {
      tracker.dispose()
    }
  })

  await ok('SSE /talk-pages/events emits event: reports frame', async () => {
    const sseRes = makeRes()
    let onClose
    const req = {
      method: 'GET',
      url: '/talk-pages/events',
      headers: { host: '127.0.0.1:9' },
      on(ev, cb) { if (ev === 'close') onClose = cb },
    }
    await services.route.handler(req, sseRes)
    await call('POST', '/talk-pages/reports/note', { path: presentedPath, note: 'hello sse' })
    await sleep(250)
    const frames = sseRes.chunks.join('')
    assert.match(frames, /event: reports/)
    assert.ok(frames.includes(JSON.stringify({ root: WORKSPACE })), `missing root in SSE frames: ${frames}`)
    onClose?.()
  })

  await ok('bulk POST /talk-pages/reports/mark updates multiple paths and returns count', async () => {
    const res = await call('POST', '/talk-pages/reports/mark', {
      paths: [presentedPath, bashPath, path.join(WORKSPACE, 'no-such.md')],
      status: 'read',
    })
    assert.equal(res.status, 200)
    assert.deepEqual(res.json, { ok: true, count: 2 })
    const { json } = await call('GET', `/talk-pages/reports?root=${encodeURIComponent(WORKSPACE)}`)
    assert.equal(json.files.find(f => f.path === presentedPath).status, 'read')
    assert.equal(json.files.find(f => f.path === bashPath).status, 'read')
  })

  await ok('working-directory/change resolves relative paths; _* and outside non-presented ignored; nonexistent non-presented dropped; presented always kept', async () => {
    const subDir = path.join(WORKSPACE, 'sub_project')
    const draftDir = path.join(WORKSPACE, '_drafts')
    const outsideDir = path.join(BASE, 'outside')
    mkdirSync(subDir, { recursive: true })
    mkdirSync(draftDir, { recursive: true })
    mkdirSync(outsideDir, { recursive: true })

    const relHtml = path.join(subDir, 'nested_report.html')
    const relMd = path.join(subDir, 'nested_note.md')
    const underscoreFile = path.join(WORKSPACE, 'docs', '_template_v1.html')
    const underscoreDirFile = path.join(draftDir, 'draft.html')
    const outsideWritten = path.join(outsideDir, 'ext_write.html')
    const outsidePresented = path.join(outsideDir, 'ext_presented.md')
    const neverExistedWritten = path.join(WORKSPACE, 'docs', 'ghost_file.html')

    writeFileSync(relHtml, '<html><body><h1>Nested</h1></body></html>')
    writeFileSync(relMd, '# Nested Note\n')
    writeFileSync(underscoreFile, '<html><body>template</body></html>')
    writeFileSync(underscoreDirFile, '<html><body>draft</body></html>')
    writeFileSync(outsideWritten, '<html><body>outside write</body></html>')
    writeFileSync(outsidePresented, '# Outside Presented\n')

    // Emit working-directory/change followed by relative & ignored events without awaiting between them
    // to also verify per-session serialization and order preservation.
    emit('session/event',
      { header: { id: 'session-card-2', cwd: WORKSPACE } },
      { type: 'working-directory/change', seq: 1, time: Date.now(), data: { cwd: subDir } },
    )
    // Irrelevant event types must return early without error or I/O.
    emit('session/event',
      { header: { id: 'session-card-2', cwd: WORKSPACE } },
      { type: 'assistant/delta', seq: 2, time: Date.now(), data: { text: 'noise' } },
    )
    emit('session/event',
      { header: { id: 'session-card-2', cwd: WORKSPACE } },
      { type: 'tool/call', seq: 3, time: Date.now(), data: { callId: 'n1', name: 'write', arguments: JSON.stringify({ file_path: 'nested_report.html' }) } },
    )
    emit('session/event',
      { header: { id: 'session-card-2', cwd: WORKSPACE } },
      { type: 'tool/call', seq: 4, time: Date.now(), data: { callId: 'n2', name: 'write', arguments: JSON.stringify({ file_path: 'nested_note.md' }) } },
    )
    emit('session/event',
      { header: { id: 'session-card-2', cwd: WORKSPACE } },
      { type: 'tool/call', seq: 5, time: Date.now(), data: { callId: 'n3', name: 'write', arguments: JSON.stringify({ file_path: underscoreFile }) } },
    )
    emit('session/event',
      { header: { id: 'session-card-2', cwd: WORKSPACE } },
      { type: 'tool/call', seq: 6, time: Date.now(), data: { callId: 'n4', name: 'write', arguments: JSON.stringify({ file_path: underscoreDirFile }) } },
    )
    emit('session/event',
      { header: { id: 'session-card-2', cwd: WORKSPACE } },
      { type: 'tool/call', seq: 7, time: Date.now(), data: { callId: 'n5', name: 'write', arguments: JSON.stringify({ file_path: outsideWritten }) } },
    )
    emit('session/event',
      { header: { id: 'session-card-2', cwd: WORKSPACE } },
      { type: 'tool/call', seq: 8, time: Date.now(), data: { callId: 'n6', name: 'write', arguments: JSON.stringify({ file_path: neverExistedWritten }) } },
    )
    emit('session/event',
      { header: { id: 'session-card-2', cwd: WORKSPACE } },
      { type: 'deliverables/presented', seq: 9, time: Date.now(), data: { turn: 1, callId: 'p1', files: [{ path: outsidePresented, description: 'outside presented' }] } },
    )
    await sleep(250)

    const { json } = await call('GET', `/talk-pages/reports?root=${encodeURIComponent(WORKSPACE)}`)
    const byPath = new Map(json.files.map(f => [f.path, f]))

    assert.ok(byPath.has(relHtml), 'relative path must resolve against working-directory/change cwd')
    assert.equal(byPath.get(relHtml).countsForUnread, true)
    assert.ok(byPath.has(relMd), 'relative .md must be listed')
    assert.equal(byPath.get(relMd).countsForUnread, false, 'non-presented .md must not count for unread')
    assert.ok(!byPath.has(underscoreFile), 'filename starting with _ must be ignored for non-presented write')
    assert.ok(!byPath.has(underscoreDirFile), 'directory starting with _ must be ignored for non-presented write')
    assert.ok(!byPath.has(outsideWritten), 'outside workspace write must be dropped')
    assert.ok(!byPath.has(neverExistedWritten), 'non-presented nonexistent file must never be added')
    assert.ok(byPath.has(outsidePresented), 'presented file outside workspace must stay tracked')
    assert.equal(byPath.get(outsidePresented).rel, null)
    assert.equal(byPath.get(outsidePresented).countsForUnread, true, 'presented .md must count for unread')

    // Re-emitting an earlier seq must not roll back or double-count.
    const countBefore = byPath.get(relHtml).touchedBy.length
    emit('session/event',
      { header: { id: 'session-card-2', cwd: WORKSPACE } },
      { type: 'tool/call', seq: 3, time: Date.now() + 5000, data: { callId: 'n1b', name: 'write', arguments: JSON.stringify({ file_path: 'nested_report.html' }) } },
    )
    await sleep(100)
    const after = await call('GET', `/talk-pages/reports?root=${encodeURIComponent(WORKSPACE)}`)
    assert.equal(after.json.files.find(f => f.path === relHtml).touchedBy.length, countBefore)
  })

  await ok('nonexistent presented file relinks by unique basename or becomes missing (since=presented time, countsForUnread=false) and can be dismissed', async () => {
    const presentedTime = Date.now() - 12_345
    // Case A: unique basename match exists under root -> relink with movedFrom
    const relinkTarget = path.join(WORKSPACE, 'docs', 'relinked_by_name.md')
    writeFileSync(relinkTarget, '# Relinked target\n')
    const ghostMatching = path.join(WORKSPACE, 'old_folder', 'relinked_by_name.md')
    emit('session/event',
      { header: { id: 'session-card-2', cwd: WORKSPACE } },
      { type: 'deliverables/presented', seq: 20, time: presentedTime, data: { turn: 2, callId: 'p2', files: [{ path: ghostMatching }] } },
    )

    // Case B: no match -> missing with since=presentedTime, countsForUnread=false, dismissible
    const ghostPresented = path.join(BASE, 'outside', 'presented_never_existed.md')
    emit('session/event',
      { header: { id: 'session-card-2', cwd: WORKSPACE } },
      { type: 'deliverables/presented', seq: 21, time: presentedTime, data: { turn: 2, callId: 'p3', files: [{ path: ghostPresented }] } },
    )
    await sleep(150)

    const { json } = await call('GET', `/talk-pages/reports?root=${encodeURIComponent(WORKSPACE)}`)
    const relinked = json.files.find(f => f.path === relinkTarget)
    assert.ok(relinked, 'nonexistent presented file with unique basename match must relink')
    assert.equal(relinked.movedFrom, 'old_folder/relinked_by_name.md')
    assert.equal(relinked.missing, undefined)

    const missingEntry = json.files.find(f => f.path === ghostPresented)
    assert.ok(missingEntry, 'nonexistent presented file stays listed as missing')
    assert.ok(missingEntry.missing, 'nonexistent presented file must be marked missing')
    assert.equal(missingEntry.missing.since, presentedTime)
    assert.equal(missingEntry.countsForUnread, false, 'missing entry must never count for unread')

    // Dismiss removes the missing entry; dismissing a healthy non-candidate entry is refused.
    const refused = await call('POST', '/talk-pages/reports/dismiss', { path: relinkTarget })
    assert.equal(refused.status, 400)
    const dismissed = await call('POST', '/talk-pages/reports/dismiss', { path: ghostPresented })
    assert.equal(dismissed.status, 200)
    assert.deepEqual(dismissed.json, { ok: true })
    const after = await call('GET', `/talk-pages/reports?root=${encodeURIComponent(WORKSPACE)}`)
    assert.ok(!after.json.files.some(f => f.path === ghostPresented), 'dismissed missing entry must be removed')
  })

  await ok('handleLiveEvent returns synchronously without I/O for irrelevant event types', async () => {
    const tracker = new ReportsTracker({
      storeReady: Promise.resolve({
        cards: { get() {}, entries: () => [][Symbol.iterator](), keys: () => [][Symbol.iterator](), size: 0 },
      }),
      enableWatcher: false,
      dshHome: DSH_HOME,
      cursorPath: path.join(BASE, 'should-not-exist-cursors.json'),
    })
    await tracker.handleLiveEvent(
      { id: 'session-x', cwd: WORKSPACE },
      { type: 'assistant/delta', seq: 1, time: Date.now(), data: {} },
    )
    // Because it returned early before ensureCursorsLoaded, nothing was created.
    let exists = true
    try { readFileSync(path.join(BASE, 'should-not-exist-cursors.json')) } catch { exists = false }
    assert.equal(exists, false)
    tracker.dispose()
  })

  await ok('cursor size/mtime skips unchanged logs, re-reads changed logs, and loads legacy plain-number cursors', async () => {
    const ws3 = path.join(BASE, 'ws-cursor')
    const dsh3 = path.join(BASE, 'dsh-cursor')
    mkdirSync(path.join(dsh3, 'sessions', 'enc'), { recursive: true })
    mkdirSync(ws3, { recursive: true })

    const fileA = path.join(ws3, 'first.html')
    const fileB = path.join(ws3, 'second.html')
    writeFileSync(fileA, '<html><body>first</body></html>')
    writeFileSync(fileB, '<html><body>second</body></html>')

    const logDir = path.join(dsh3, 'sessions', 'enc', 'cur-1')
    mkdirSync(logDir, { recursive: true })
    const logPath = path.join(logDir, 'session.v4.jsonl.zstd')
    const writeCurLog = (events) => {
      const header = { type: 'session', version: 4, id: 'session-cur-1', cwd: ws3, createdAt: 1 }
      const frames = [zstdCompressSync(Buffer.from(JSON.stringify(header) + '\n', 'utf8'))]
      for (const ev of events) {
        frames.push(zstdCompressSync(Buffer.from(JSON.stringify(ev) + '\n', 'utf8')))
      }
      writeFileSync(logPath, Buffer.concat(frames))
    }

    const ev1 = { type: 'tool/call', seq: 1, time: Date.now(), data: { callId: 'w1', name: 'write', arguments: JSON.stringify({ file_path: fileA }) } }
    const ev2 = { type: 'tool/call', seq: 2, time: Date.now() + 10, data: { callId: 'w2', name: 'write', arguments: JSON.stringify({ file_path: fileB }) } }
    writeCurLog([ev1])

    const cursorFile = path.join(BASE, 'cur-test-cursors.json')
    const readEvents = []
    const makeStore = () => {
      const cards = new Map([['c1', { boardId: 'b', sessionId: 'session-cur-1', x: 0, y: 0, createdAt: 1 }]])
      return {
        cards: {
          get: k => cards.get(k),
          entries: () => cards.entries(),
          keys: () => cards.keys(),
          get size() { return cards.size },
        },
      }
    }
    const fakeReadLog = async (_p, afterSeq) => {
      readEvents.push(afterSeq)
      const { statSync } = await import('node:fs')
      void statSync
      const { zstdDecompressSync } = await import('node:zlib')
      // Multi-frame read helper matching the test log writer.
      const raw = readFileSync(logPath)
      const magic = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
      const offsets = []
      let pos = 0
      while ((pos = raw.indexOf(magic, pos)) !== -1) { offsets.push(pos); pos += 4 }
      const text = offsets.map((off, i) => zstdDecompressSync(raw.subarray(off, offsets[i + 1] ?? raw.length)).toString('utf8')).join('')
      let header = null
      const events = []
      let maxSeq = afterSeq
      for (const line of text.split('\n').filter(Boolean)) {
        const parsed = JSON.parse(line)
        if (parsed.type === 'session') header = parsed
        else {
          if (parsed.seq > maxSeq) maxSeq = parsed.seq
          if (parsed.seq > afterSeq) events.push(parsed)
        }
      }
      return { header, events, maxSeq }
    }

    const tracker = new ReportsTracker({
      storeReady: Promise.resolve(makeStore()),
      sessionQuery: {
        async listSessions() {
          return [{ header: { id: 'session-cur-1', createdAt: 1, cwd: ws3 }, live: true, persisted: true }]
        },
      },
      listWorkspacePaths: async () => [ws3],
      dshHome: dsh3,
      cursorPath: cursorFile,
      enableWatcher: false,
      saveDebounceMs: 0,
      readLog: fakeReadLog,
    })

    // 1st catch-up reads log and writes { seq, size, mtimeMs }.
    await tracker.scanRoot(ws3, { fromStart: false })
    await tracker.flush()
    assert.equal(readEvents.length, 1)
    assert.equal(readEvents[0], -1)
    const savedCursors = JSON.parse(readFileSync(cursorFile, 'utf8'))
    assert.equal(savedCursors['cur-1'].seq, 1)
    assert.equal(typeof savedCursors['cur-1'].size, 'number')
    assert.equal(typeof savedCursors['cur-1'].mtimeMs, 'number')

    // 2nd catch-up skips unchanged log completely (no readLog call).
    await tracker.scanRoot(ws3, { fromStart: false })
    assert.equal(readEvents.length, 1, 'unchanged log must not be re-read on second catch-up')

    // Appending seq=2 changes size/mtime -> 3rd catch-up re-reads from afterSeq=1 only.
    writeCurLog([ev1, ev2])
    await tracker.scanRoot(ws3, { fromStart: false })
    await tracker.flush()
    assert.equal(readEvents.length, 2, 'changed log must be re-read')
    assert.equal(readEvents[1], 1, 'only events after stored seq must be requested')
    const afterChange = await tracker.getReports(ws3)
    const eA = afterChange.files.find(f => f.path === fileA)
    const eB = afterChange.files.find(f => f.path === fileB)
    assert.ok(eA && eB)
    assert.equal(eA.touchedBy.length, 1, 'seq=1 must not be double-counted')
    assert.equal(eB.touchedBy.length, 1)
    tracker.dispose()

    // Legacy plain-number cursor format still loads cleanly and skips seq <= 1.
    const legacyCursorFile = path.join(BASE, 'legacy-cursors.json')
    writeFileSync(legacyCursorFile, JSON.stringify({ 'cur-1': 1 }))
    const legacyReads = []
    const trackerLegacy = new ReportsTracker({
      storeReady: Promise.resolve(makeStore()),
      sessionQuery: {
        async listSessions() {
          return [{ header: { id: 'session-cur-1', createdAt: 1, cwd: ws3 }, live: true, persisted: true }]
        },
      },
      listWorkspacePaths: async () => [ws3],
      dshHome: dsh3,
      cursorPath: legacyCursorFile,
      stateFilePathForRoot: () => path.join(BASE, 'legacy-state.json'),
      enableWatcher: false,
      saveDebounceMs: 0,
      readLog: async (p, afterSeq) => {
        legacyReads.push(afterSeq)
        return fakeReadLog(p, afterSeq)
      },
    })
    await trackerLegacy.scanRoot(ws3, { fromStart: false })
    await trackerLegacy.flush()
    assert.deepEqual(legacyReads, [1], 'legacy plain-number cursor must load and skip seq <= 1')
    const legacyRes = await trackerLegacy.getReports(ws3)
    assert.ok(!legacyRes.files.some(f => f.path === fileA), 'seq=1 from before legacy cursor must be skipped')
    assert.ok(legacyRes.files.some(f => f.path === fileB), 'seq=2 after legacy cursor must be processed')
    trackerLegacy.dispose()
  })

  await ok('cross-root exclude rules apply read-only from containing root and _/. segments never count for unread even when presented', async () => {
    const rootA = path.join(BASE, 'root-main')
    const rootB = path.join(BASE, 'root-sched')
    mkdirSync(path.join(rootA, 'daily', 'reviews'), { recursive: true })
    mkdirSync(path.join(rootA, '_process', 'sub'), { recursive: true })
    mkdirSync(path.join(rootA, '.hidden'), { recursive: true })
    mkdirSync(path.join(rootA, '.talk-pages'), { recursive: true })
    mkdirSync(rootB, { recursive: true })

    // Pre-write rootA's exclude rule on disk (rootA's bucket is NOT opened in tracker).
    writeFileSync(path.join(rootA, '.talk-pages', 'reports.json'), JSON.stringify({
      version: 1,
      updatedAt: Date.now(),
      excludeRules: ['daily/reviews/'],
      excludeUpdatedAt: Date.now(),
      files: {},
    }))

    const crossFile = path.join(rootA, 'daily', 'reviews', '2026-12-18.html')
    const draftDirPresented = path.join(rootA, '_process', 'sub', 'audit.md')
    const draftFilePresented = path.join(rootA, '_draft_report.html')
    const hiddenDirPresented = path.join(rootA, '.hidden', 'note.md')
    const normalFile = path.join(rootA, 'final_report.html')
    writeFileSync(crossFile, '<html><body>daily review</body></html>')
    writeFileSync(draftDirPresented, '# Audit\n')
    writeFileSync(draftFilePresented, '<html><body>draft</body></html>')
    writeFileSync(hiddenDirPresented, '# Hidden\n')
    writeFileSync(normalFile, '<html><body>final</body></html>')

    const cards = new Map([['cb', { boardId: 'b', sessionId: 'session-b1', x: 0, y: 0, createdAt: 1 }]])
    const tracker = new ReportsTracker({
      storeReady: Promise.resolve({
        cards: {
          get: k => cards.get(k),
          entries: () => cards.entries(),
          keys: () => cards.keys(),
          get size() { return cards.size },
        },
      }),
      sessionQuery: {
        async listSessions() {
          return [{ header: { id: 'session-b1', createdAt: 1, cwd: rootB }, live: true, persisted: true }]
        },
      },
      listWorkspacePaths: async () => [rootA, rootB],
      dshHome: path.join(BASE, 'dsh-xroot'),
      cursorPath: path.join(BASE, 'xroot-cursors.json'),
      enableWatcher: false,
      saveDebounceMs: 0,
    })

    await tracker.start()

    // Present all files from a session belonging to rootB (while files sit in rootA).
    await tracker.handleLiveEvent(
      { id: 'session-b1', cwd: rootB },
      {
        type: 'deliverables/presented',
        seq: 1,
        time: Date.now(),
        data: {
          turn: 1,
          callId: 'xp1',
          files: [
            { path: crossFile, description: 'daily review' },
            { path: draftDirPresented, description: 'process audit' },
            { path: draftFilePresented, description: 'draft html' },
            { path: hiddenDirPresented, description: 'hidden md' },
            { path: normalFile, description: 'final report' },
          ],
        },
      },
    )

    const res = await tracker.getReports(rootB)
    const byPath = new Map(res.files.map(f => [f.path, f]))

    // Cross-root exclude rule applied read-only from rootA.
    const crossEntry = byPath.get(crossFile)
    assert.ok(crossEntry, 'cross-root presented file must be listed')
    assert.ok(crossEntry.excludedBy?.includes('daily/reviews/'), `expected rule in excludedBy, got ${crossEntry.excludedBy}`)
    assert.ok(crossEntry.excludedBy?.includes('root-main'), `expected root name in excludedBy, got ${crossEntry.excludedBy}`)
    assert.equal(crossEntry.countsForUnread, false)

    // _ and . segments (relative to containing rootA) never count for unread even when presented.
    assert.ok(byPath.has(draftDirPresented), 'presented _dir file must stay listed')
    assert.equal(byPath.get(draftDirPresented).countsForUnread, false)
    assert.ok(byPath.has(draftFilePresented), 'presented _file must stay listed')
    assert.equal(byPath.get(draftFilePresented).countsForUnread, false)
    assert.ok(byPath.has(hiddenDirPresented), 'presented .dir file must stay listed')
    assert.equal(byPath.get(hiddenDirPresented).countsForUnread, false)

    // Control: normal presented file in rootA still counts for unread.
    assert.equal(byPath.get(normalFile).excludedBy, undefined)
    assert.equal(byPath.get(normalFile).countsForUnread, true)

    // Updating rootA's exclude rule on disk invalidates cache via mtimeMs.
    const normalHtml2 = path.join(rootA, 'daily', 'other.html')
    writeFileSync(normalHtml2, '<html><body>other</body></html>')
    await tracker.handleLiveEvent(
      { id: 'session-b1', cwd: rootB },
      { type: 'deliverables/presented', seq: 2, time: Date.now(), data: { turn: 1, callId: 'xp2', files: [{ path: normalHtml2 }] } },
    )
    const beforeRule = await tracker.getReports(rootB)
    assert.equal(beforeRule.files.find(f => f.path === normalHtml2).countsForUnread, true)

    await sleep(20)
    writeFileSync(path.join(rootA, '.talk-pages', 'reports.json'), JSON.stringify({
      version: 1,
      updatedAt: Date.now() + 1000,
      excludeRules: ['daily/reviews/', 'daily/other.html'],
      excludeUpdatedAt: Date.now() + 1000,
      files: {},
    }))
    const afterRule = await tracker.getReports(rootB)
    const updatedOther = afterRule.files.find(f => f.path === normalHtml2)
    assert.equal(updatedOther.countsForUnread, false)
    assert.ok(updatedOther.excludedBy?.includes('daily/other.html'))

    // File outside ALL registered roots with a leading _ or . segment also never counts for unread.
    const outsideRootHidden = path.join(BASE, '_scratch', 'outside.html')
    mkdirSync(path.dirname(outsideRootHidden), { recursive: true })
    writeFileSync(outsideRootHidden, '<html><body>scratch</body></html>')
    await tracker.handleLiveEvent(
      { id: 'session-b1', cwd: rootB },
      { type: 'deliverables/presented', seq: 3, time: Date.now(), data: { turn: 1, callId: 'xp3', files: [{ path: outsideRootHidden }] } },
    )
    const afterOutside = await tracker.getReports(rootB)
    assert.ok(afterOutside.files.some(f => f.path === outsideRootHidden))
    assert.equal(afterOutside.files.find(f => f.path === outsideRootHidden).countsForUnread, false)

    tracker.dispose()
  })
} finally {
  for (const dispose of disposers) dispose()
  rmSync(BASE, { recursive: true, force: true })
}

console.log(`reports-host: ${checks} checks passed`)
