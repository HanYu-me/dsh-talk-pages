/**
 * End-to-end Playwright check for the client half of reports on the map
 * (docs/REPORTS.md, v0.3.2 click semantics).
 *
 *   node scripts/build-client.mjs && node test/reports-ui.mjs
 *   node test/reports-ui.mjs --headed
 *
 * Uses REAL pointer clicks (page.mouse at element coordinates) instead of
 * synthetic element.click() so stacking / hit-testing issues cannot hide.
 */
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PORT = Number(process.env.REPORTS_UI_PORT ?? 8794)
const SHOTS = path.join(ROOT, 'test/shots')
const CHROME = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
].find(candidate => fs.existsSync(candidate))
const headed = process.argv.includes('--headed')

if (CHROME === undefined) {
  console.error('reports-ui: no Chrome found')
  process.exit(1)
}
fs.mkdirSync(SHOTS, { recursive: true })

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
}
const server = http.createServer((request, response) => {
  const url = new URL(request.url ?? '/', `http://127.0.0.1:${PORT}`)
  const rel = decodeURIComponent(url.pathname === '/' ? '/test/index.html' : url.pathname)
  const file = path.join(ROOT, rel)
  if (!file.startsWith(ROOT) || !fs.existsSync(file)) {
    response.writeHead(404).end('not found')
    return
  }
  response.writeHead(200, { 'content-type': TYPES[path.extname(file)] ?? 'application/octet-stream' })
  response.end(fs.readFileSync(file))
})
await new Promise(resolve => server.listen(PORT, '127.0.0.1', resolve))

const results = []
function check(name, passed, detail) {
  results.push({ name, passed, detail })
  console.log(`${passed ? 'PASS' : 'FAIL'}  ${name}${detail === undefined ? '' : `  — ${detail}`}`)
}

const browser = await chromium.launch({ executablePath: CHROME, headless: !headed })
const page = await browser.newPage({ viewport: { width: 1600, height: 1000 } })
const pageErrors = []
page.on('pageerror', error => pageErrors.push(String(error)))
page.on('console', (message) => {
  if (message.type() !== 'error') return
  if (message.text().includes('client bundle evaluated')) return
  pageErrors.push(message.text())
})

const wait = ms => page.waitForTimeout(ms)

/** Real pointer click at the center of a locator (or with offset). */
async function mouseClick(locator, dx = 0, dy = 0) {
  await locator.scrollIntoViewIfNeeded()
  await locator.waitFor({ state: 'visible', timeout: 10_000 })
  const box = await locator.boundingBox()
  if (box === null) throw new Error('element has no bounding box')
  await page.mouse.click(box.x + box.width / 2 + dx, box.y + box.height / 2 + dy)
}
async function mouseDblClick(locator, dx = 0, dy = 0) {
  await locator.scrollIntoViewIfNeeded()
  await locator.waitFor({ state: 'visible', timeout: 10_000 })
  const box = await locator.boundingBox()
  if (box === null) throw new Error('element has no bounding box')
  await page.mouse.dblclick(box.x + box.width / 2 + dx, box.y + box.height / 2 + dy)
}
/** Re-open the map panel after a conversation open closed it. */
async function reopenMap() {
  await page.evaluate(() => {
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'F', code: 'KeyF', altKey: true, bubbles: true }))
  })
  await wait(450)
}
const openSessionLogs = () => page.evaluate(() =>
  window.__harness.log.filter(e => e.kind.includes('openSession')).map(e => e.detail))

/** Switch light/dark mode in the harness. dsh-theme.css only ships dark aliases,
 * so inject matching light aliases on <body> when previewing light mode. */
const LIGHT_TOKENS = {
  '--dsw-alias-bg-base': '#ffffff',
  '--dsw-alias-bg-layer-1': '#f5f6f7',
  '--dsw-alias-bg-layer-2': '#ebeef2',
  '--dsw-alias-bg-layer-3': '#e1e5ee',
  '--dsw-alias-border-l1': 'rgba(15, 17, 21, 0.08)',
  '--dsw-alias-border-l2': 'rgba(15, 17, 21, 0.14)',
  '--dsw-alias-border-l3': 'rgba(15, 17, 21, 0.22)',
  '--dsw-alias-interactive-bg-hover': 'rgba(15, 17, 21, 0.06)',
  '--dsw-alias-interactive-bg-active': 'rgba(15, 17, 21, 0.11)',
  '--dsw-alias-label-primary': '#151517',
  '--dsw-alias-label-secondary': '#545557',
  '--dsw-alias-label-tertiary': '#7f8287',
}
async function setTheme(dark) {
  await page.evaluate(({ isDark, tokens }) => {
    window.__harness.setDark(isDark)
    if (isDark) {
      for (const k of Object.keys(tokens)) document.body.style.removeProperty(k)
      document.body.style.background = ''
      document.body.style.color = ''
    } else {
      for (const [k, v] of Object.entries(tokens)) document.body.style.setProperty(k, v)
      document.body.style.background = '#ffffff'
      document.body.style.color = '#151517'
    }
  }, { isDark: dark, tokens: LIGHT_TOKENS })
  await wait(250)
}

try {
  await page.goto(`http://127.0.0.1:${PORT}/test/index.html?reports=1`, { waitUntil: 'networkidle' })
  await wait(800)

  // 1. Badges & default 待读 scope (只看本页 = ws-daily: s1(2) + s2(1) + s3(1) = 4).
  const s1Badge = await page.locator('[data-talkmap-report-badge="s1"]').innerText()
  const s2Badge = await page.locator('[data-talkmap-report-badge="s2"]').innerText()
  const s5BadgeCount = await page.locator('[data-talkmap-report-badge="s5"]').count()
  const initialUnreadPage = await page.locator('[data-talkmap-unread-btn]').getAttribute('data-talkmap-unread-count')
  check('s1 badge shows counts', s1Badge.includes('报告 9') && s1Badge.includes('未读 1') && s1Badge.includes('有更新 1'), s1Badge.replace(/\n/g, ' '))
  check('s2 badge shows counts', s2Badge.includes('报告 1') && s2Badge.includes('未读 1'), s2Badge.replace(/\n/g, ' '))
  check('card with no files hides badge', s5BadgeCount === 0, `count=${s5BadgeCount}`)
  check('page 待读 N defaults to current page (只看本页 = 4)', initialUnreadPage === '4', `got=${initialUnreadPage}`)

  // 2. Real SINGLE LEFT CLICK on card s1 body (above badge!) opens ReportDrawer and highlights card without opening session.
  const logsBeforeSingle = await openSessionLogs()
  await mouseClick(page.locator('[data-talkmap-session="s1"]'), 0, -25)
  await wait(350)
  const drawerVisible = await page.locator('[data-talkmap-report-drawer="s1"]').isVisible()
  const s1CardHighlighted = await page.locator('[data-talkmap-session="s1"][data-talkmap-highlighted="1"]').count()
  const logsAfterSingle = await openSessionLogs()
  check('single click on card body opens ReportDrawer', drawerVisible)
  check('single click highlights card and does NOT open session',
    s1CardHighlighted === 1 && logsAfterSingle.length === logsBeforeSingle.length,
    `hl=${s1CardHighlighted}, opens=${logsAfterSingle.length}`)

  // Save screenshot specifically showing drawer opened by single card click!
  await page.screenshot({ path: path.join(SHOTS, 'reports-card-click-drawer.png') })
  await page.screenshot({ path: path.join(SHOTS, 'reports-drawer-dark.png') })

  const digestText = await page.locator('[data-talkmap-report-digest]').innerText()
  const hasReportsSec = await page.locator('[data-talkmap-report-section="reports"]').isVisible()
  const hasCandidatesSec = await page.locator('[data-talkmap-report-section="candidates"]').isVisible()
  const hasMissingSec = await page.locator('[data-talkmap-report-section="missing"]').isVisible()
  const hasExcludesSec = await page.locator('[data-talkmap-report-section="excludes"]').isVisible()
  const otherToggle = page.locator('[data-talkmap-report-other-toggle]')
  const otherInitiallyCollapsed = (await otherToggle.getAttribute('aria-expanded')) === 'false'
  const changedText = await page.locator('[data-talkmap-report-changed]').innerText()
  const hasOutsideTag = await page.locator('[data-talkmap-report-row="D:/ExternalArchive/参考白皮书_示例.pdf"]').innerText()
  const familyToggle = page.locator('[data-talkmap-family-toggle="family:20_工作台/报告/光伏周报"]')
  const familyOlderBefore = await page.locator('[data-talkmap-report-row$="光伏周报_20261211.md"]').count()
  const unpresentedInReports = await page.locator('[data-talkmap-report-section="reports"] [data-talkmap-report-row$="未呈现过程笔记.md"]').count()
  const markAllBtnVisible = await page.locator('[data-talkmap-report-mark-all-read]').isVisible()
  const enterBtnVisible = await page.locator('[data-talkmap-report-enter]').isVisible()

  check('drawer header shows 进入对话 → and 全部标为读完', enterBtnVisible && markAllBtnVisible)
  check('drawer shows digest summary', digestText.includes('硅料'), digestText.slice(0, 60))
  check('drawer shows all sections', hasReportsSec && hasCandidatesSec && hasMissingSec && hasExcludesSec)
  check('其他文件 starts collapsed', otherInitiallyCollapsed)
  check('unpresented .md (countsForUnread:false) not in 报告', unpresentedInReports === 0)
  check('updated file shows changedSections', changedText.includes('三、上游硅料供需') && changedText.includes('五、盈利预测与敏感性'), changedText)
  check('outside file (rel null) marked 目录外', hasOutsideTag.includes('目录外') && hasOutsideTag.includes('外部改动'))
  check('version family folds older versions', (await familyToggle.isVisible()) && familyOlderBefore === 0)

  // Decluttered row actions + 更多 menu + Escape isolation
  const topicRow = page.locator('[data-talkmap-report-row$="光伏产业链专题.html"]')
  const topicActions = await topicRow.locator('[data-talkmap-report-action]').evaluateAll(els => els.map(e => e.getAttribute('data-talkmap-report-action')))
  check('normal row keeps only open, mark-read, ask, more visible',
    JSON.stringify(topicActions) === JSON.stringify(['open', 'mark-read', 'ask', 'more']),
    JSON.stringify(topicActions))

  const candActions = await page.locator('[data-talkmap-report-section="candidates"] [data-talkmap-report-action]').evaluateAll(els => els.map(e => e.getAttribute('data-talkmap-report-action')))
  check('candidate row keeps assign and dismiss visible',
    candActions.includes('assign') && candActions.includes('dismiss'),
    JSON.stringify(candActions))

  const missActions = await page.locator('[data-talkmap-report-section="missing"] [data-talkmap-report-action]').evaluateAll(els => els.map(e => e.getAttribute('data-talkmap-report-action')))
  check('missing row keeps relink visible',
    missActions.includes('relink'),
    JSON.stringify(missActions))

  await mouseClick(topicRow.locator('[data-talkmap-report-action="more"]'))
  await wait(150)
  const menuText = await page.locator('[data-talkmap-report-drawer] [role="menu"]').innerText()
  check('更多 menu contains Finder, note and exclude options',
    menuText.includes('在 Finder 中显示') && menuText.includes('记一句') && menuText.includes('排除此文件') && menuText.includes('排除此文件夹'),
    menuText.replace(/\n/g, ' | '))
  await page.keyboard.press('Escape')
  await wait(120)
  check('Escape closes 更多 menu without closing drawer',
    (await page.locator('[data-talkmap-report-drawer] [role="menu"]').count()) === 0
      && await page.locator('[data-talkmap-report-drawer="s1"]').isVisible())

  // Light mode drawer screenshot
  await page.evaluate(() => {
    const body = document.querySelector('[data-talkmap-report-drawer] [class*="reportDrawerBody"]')
    if (body) body.scrollTop = 0
  })
  await setTheme(false)
  await page.screenshot({ path: path.join(SHOTS, 'reports-drawer-light.png') })
  await setTheme(true)

  // Expand family & 其他文件
  await mouseClick(familyToggle)
  await wait(150)
  check('expanding version family reveals older files',
    (await page.locator('[data-talkmap-report-row$="光伏周报_20261211.md"]').count()) === 1)
  await mouseClick(otherToggle)
  await wait(150)
  check('其他文件 shows data, tool, excluded and unpresented .md files',
    await page.locator('[data-talkmap-report-row$="硅料报价示例.xlsx"]').isVisible()
      && await page.locator('[data-talkmap-report-row$="build_pv_chart.py"]').isVisible()
      && await page.locator('[data-talkmap-report-row$="2026-12-18复盘.md"]').isVisible()
      && await page.locator('[data-talkmap-report-row$="未呈现过程笔记.md"]').isVisible())

  // 3. Mark read updates status, flips button to 标为未读, lowers badge & 待读 count.
  const pvReportRow = page.locator('[data-talkmap-report-row$="光伏周报_20261218.md"]')
  await mouseClick(pvReportRow.locator('[data-talkmap-report-action="mark-read"]'))
  await wait(450)
  const s1BadgeAfterRead = await page.locator('[data-talkmap-report-badge="s1"]').innerText()
  const unreadAfterRead = await page.locator('[data-talkmap-unread-btn]').getAttribute('data-talkmap-unread-count')
  check('mark read updates row status and switches action to 标为未读',
    (await pvReportRow.getAttribute('data-talkmap-report-status')) === 'read'
      && await pvReportRow.locator('[data-talkmap-report-action="mark-unread"]').isVisible())
  check('mark read lowers badge unread count', !s1BadgeAfterRead.includes('未读'), s1BadgeAfterRead.replace(/\n/g, ' '))
  check('mark read lowers page 待读 N button', unreadAfterRead === '3', `got=${unreadAfterRead}`)

  // 4. 问这个对话 writes expected localStorage draft (string/object/append) and opens session.
  await page.evaluate(() => { localStorage.removeItem('dsh.conversation.s2') })
  await mouseClick(topicRow.locator('[data-talkmap-report-action="ask"]'))
  await wait(200)
  const draftA = await page.evaluate(() => JSON.parse(localStorage.getItem('dsh.conversation.s2') ?? 'null'))
  check('问这个对话 writes string draft when empty',
    typeof draftA?.draft === 'string'
      && draftA.draft.includes('关于报告《光伏产业链专题.html》（20_工作台/报告/光伏产业链专题.html，')
      && draftA.draft.includes('我的疑问：第三章估值假设偏保守吗？'))
  check('问这个对话 opens target card session (s2)', (await openSessionLogs()).includes('s2'))

  await page.evaluate(() => {
    localStorage.setItem('dsh.conversation.s2', JSON.stringify({ draft: '原有草稿一行', view: { scroll: 42 } }))
  })
  await mouseClick(topicRow.locator('[data-talkmap-report-action="ask"]'))
  await wait(200)
  const draftB = await page.evaluate(() => JSON.parse(localStorage.getItem('dsh.conversation.s2') ?? 'null'))
  check('问这个对话 appends to existing string draft',
    typeof draftB?.draft === 'string'
      && draftB.draft.startsWith('原有草稿一行\n\n关于报告《光伏产业链专题.html》')
      && draftB.view?.scroll === 42)

  await page.evaluate(() => {
    localStorage.setItem('dsh.conversation.s2', JSON.stringify({
      draft: { text: '带引用草稿', references: [{ id: 'ref-1' }] },
      view: { scroll: 7 },
    }))
  })
  await mouseClick(topicRow.locator('[data-talkmap-report-action="ask"]'))
  await wait(200)
  const draftC = await page.evaluate(() => JSON.parse(localStorage.getItem('dsh.conversation.s2') ?? 'null'))
  check('问这个对话 appends to object draft preserving references',
    typeof draftC?.draft === 'object'
      && draftC.draft.text.startsWith('带引用草稿\n\n关于报告《光伏产业链专题.html》')
      && draftC.draft.references?.[0]?.id === 'ref-1'
      && draftC.view?.scroll === 7)

  // 5. 进入对话 → button in ReportDrawer header opens session and closes map/drawer.
  await mouseClick(page.locator('[data-talkmap-report-enter]'))
  await wait(350)
  const logsAfterEnter = await openSessionLogs()
  const panelAfterEnter = await page.evaluate(() => window.__harness.panelState().selectedPanel)
  check('进入对话 → opens session s1 and closes map/drawer',
    logsAfterEnter.includes('s1') && panelAfterEnter === null && (await page.locator('[data-talkmap-report-drawer]').count()) === 0,
    `panel=${panelAfterEnter}, logs=${JSON.stringify(logsAfterEnter)}`)
  await reopenMap()

  // 6. Card with NO files (s5? check if s5 is on screen — use s2/s4/s5 or ws-plan's s26).
  await mouseClick(page.locator('[data-talkmap-page-tab="ws-plan"]'))
  await wait(450)
  await mouseClick(page.locator('[data-talkmap-session="s26"]'), 0, -10)
  await wait(300)
  const emptyDrawerVisible = await page.locator('[data-talkmap-report-drawer="s26"]').isVisible()
  const emptyDrawerText = await page.locator('[data-talkmap-report-empty]').innerText()
  check('single click on card with no files opens drawer with empty state',
    emptyDrawerVisible && emptyDrawerText.includes('这个对话还没有产出文件'),
    emptyDrawerText)
  await mouseClick(page.locator('[data-talkmap-report-drawer-close]'))
  await wait(150)

  // Back to ws-daily for double-click check on card s2!
  await mouseClick(page.locator('[data-talkmap-page-tab="ws-daily"]'))
  await wait(450)
  const logsBeforeDbl = await openSessionLogs()
  await mouseDblClick(page.locator('[data-talkmap-session="s2"]'), 0, -25)
  await wait(350)
  const logsAfterDbl = await openSessionLogs()
  const drawerAfterDbl = await page.locator('[data-talkmap-report-drawer]').count()
  const panelAfterDbl = await page.evaluate(() => window.__harness.panelState().selectedPanel)
  check('double click on card enters conversation and leaves no drawer stuck open',
    logsAfterDbl.length > logsBeforeDbl.length && logsAfterDbl.at(-1) === 's2' && drawerAfterDbl === 0 && panelAfterDbl === null,
    `last=${logsAfterDbl.at(-1)}, drawer=${drawerAfterDbl}, panel=${panelAfterDbl}`)
  await reopenMap()

  // 7. 待读 panel scope toggle (只看本页 vs 全部工作区) + 都读完了 button.
  await mouseClick(page.locator('[data-talkmap-unread-btn]'))
  await wait(300)
  const pageScopeText = await page.locator('[data-talkmap-unread-panel]').innerText()
  const pageScopeCount = await page.locator('[data-talkmap-unread-btn]').getAttribute('data-talkmap-unread-count')
  check('待读 panel defaults to 只看本页 (only 行业研究, count=3)',
    pageScopeCount === '3' && pageScopeText.includes('行业研究') && !pageScopeText.includes('宏观与策略'),
    `count=${pageScopeCount}`)

  await mouseClick(page.locator('[data-talkmap-unread-scope="all"]'))
  await wait(250)
  const allScopeText = await page.locator('[data-talkmap-unread-panel]').innerText()
  const allScopeCount = await page.locator('[data-talkmap-unread-btn]').getAttribute('data-talkmap-unread-count')
  check('switching 待读 scope to 全部工作区 shows all workspaces (count=18)',
    allScopeCount === '18' && allScopeText.includes('行业研究') && allScopeText.includes('宏观与策略'),
    `count=${allScopeCount}`)

  await page.screenshot({ path: path.join(SHOTS, 'reports-unread-dark.png') })
  await setTheme(false)
  await page.screenshot({ path: path.join(SHOTS, 'reports-unread-light.png') })
  await setTheme(true)

  // Click conversation s2 in 待读 panel -> highlights card s2
  await mouseClick(page.locator('[data-talkmap-unread-conv-btn="s2"]'))
  await wait(300)
  check('clicking conversation in 待读 panel highlights its card',
    (await page.locator('[data-talkmap-session="s2"][data-talkmap-highlighted="1"]').count()) === 1)

  // 都读完了 on s2
  await mouseClick(page.locator('[data-talkmap-unread-conv-mark-read="s2"]'))
  await wait(450)
  const allAfterConvBulk = await page.locator('[data-talkmap-unread-btn]').getAttribute('data-talkmap-unread-count')
  check('都读完了 button marks conversation read',
    allAfterConvBulk === '17' && (await page.locator('[data-talkmap-unread-conv="s2"]').count()) === 0,
    `unread=${allAfterConvBulk}`)

  // Switch back to 只看本页 -> count is 2 (s1 updated + s3 unread)
  await mouseClick(page.locator('[data-talkmap-unread-scope="page"]'))
  await wait(200)
  check('只看本页 updates button count after 都读完了 (count=2)',
    (await page.locator('[data-talkmap-unread-btn]').getAttribute('data-talkmap-unread-count')) === '2')
  await mouseClick(page.locator('[data-talkmap-unread-panel-close]'))
  await wait(150)

  // 8. StackDrawer cards: single click opens ReportDrawer ABOVE StackDrawer; double click opens session!
  await mouseClick(page.locator('.react-flow__node[data-id="stack-ws-daily"]'))
  await wait(300)
  const s3StackCard = page.locator('[data-stack-card][data-talkmap-session="s3"]')
  const s3Badge = await page.locator('[data-talkmap-report-badge="s3"]').innerText()
  check('s3 badge renders inside stack drawer', s3Badge.includes('报告 1') && s3Badge.includes('未读 1'), s3Badge.replace(/\n/g, ' '))
  await mouseClick(s3StackCard, 0, -25)
  await wait(300)
  const stackingCheck = await page.evaluate(() => {
    const rd = document.querySelector('[data-talkmap-report-drawer="s3"]')
    const sd = document.querySelector('[class*="drawerBackdrop"]')
    if (!rd || !sd) return { ok: false, reason: 'missing' }
    const rdZ = Number(getComputedStyle(rd).zIndex) || 0
    const sdZ = Number(getComputedStyle(sd).zIndex) || 0
    const r = rd.getBoundingClientRect()
    const topEl = document.elementFromPoint(r.left + r.width / 2, r.top + 80)
    const onTop = topEl !== null && rd.contains(topEl)
    return { ok: rdZ > sdZ && onTop, rdZ, sdZ, onTop }
  })
  check('ReportDrawer renders ABOVE StackDrawer (z-index & elementFromPoint)',
    stackingCheck.ok, JSON.stringify(stackingCheck))
  await page.screenshot({ path: path.join(SHOTS, 'reports-above-stack-drawer.png') })

  // Exclude s3's folder via 更多 menu while drawer is open over StackDrawer
  const s3Row = page.locator('[data-talkmap-report-row$="储能电芯报价跟踪.md"]')
  await mouseClick(s3Row.locator('[data-talkmap-report-action="more"]'))
  await wait(150)
  await mouseClick(page.locator('[data-talkmap-report-drawer] [role="menuitem"]', { hasText: '排除此文件夹' }))
  await wait(450)
  const unreadAfterExclude = await page.locator('[data-talkmap-unread-btn]').getAttribute('data-talkmap-unread-count')
  check('excluding a folder via 更多 menu removes its files from unread',
    unreadAfterExclude === '1' && await page.locator('[data-talkmap-exclude-rule="20_工作台/储能周报/"]').isVisible(),
    `unread=${unreadAfterExclude}`)
  await mouseClick(page.locator('[data-talkmap-exclude-remove="20_工作台/储能周报/"]'))
  await wait(450)
  check('removing exclude rule restores unread count',
    (await page.locator('[data-talkmap-unread-btn]').getAttribute('data-talkmap-unread-count')) === '2')

  // Close report drawer and double-click s3 inside StackDrawer to open conversation!
  await mouseClick(page.locator('[data-talkmap-report-drawer-close]'))
  await wait(150)
  await mouseDblClick(s3StackCard, 0, -25)
  await wait(350)
  const logsAfterStackDbl = await openSessionLogs()
  check('double click on StackDrawer card enters conversation',
    logsAfterStackDbl.at(-1) === 's3', JSON.stringify(logsAfterStackDbl))
  await reopenMap()

  // Close persisted stack drawer before moving to s7
  if (await page.locator('[class*="drawerBackdrop"]').count() > 0) {
    await page.keyboard.press('Escape')
    await wait(150)
  }

  // 9. 30+ file conversation (s7 on 宏观与策略 tab): screenshot + 全部标为读完 bulk mark!
  await mouseClick(page.locator('[data-talkmap-page-tab="ws-medkit"]'))
  await wait(450)
  const s7PageCount = await page.locator('[data-talkmap-unread-btn]').getAttribute('data-talkmap-unread-count')
  check('switching page updates 只看本页 待读 N count (ws-medkit = 15)', s7PageCount === '15', `got=${s7PageCount}`)
  await mouseClick(page.locator('[data-talkmap-session="s7"]'), 0, -25)
  await wait(350)
  const s7ReportsRows = await page.locator('[data-talkmap-report-section="reports"] [data-talkmap-report-row]').count()
  const s7OtherToggleText = await page.locator('[data-talkmap-report-other-toggle]').innerText()
  check('s7 drawer splits 18 counting reports vs 12 non-counting files in 其他文件',
    s7ReportsRows === 18 && s7OtherToggleText.includes('12'),
    `reports=${s7ReportsRows}, other=${s7OtherToggleText}`)
  await page.screenshot({ path: path.join(SHOTS, 'reports-drawer-30plus-dark.png') })
  await setTheme(false)
  await page.screenshot({ path: path.join(SHOTS, 'reports-drawer-30plus-light.png') })
  await setTheme(true)

  await mouseClick(page.locator('[data-talkmap-report-mark-all-read]'))
  await wait(500)
  const unreadAfterBulkS7 = await page.locator('[data-talkmap-unread-btn]').getAttribute('data-talkmap-unread-count')
  const bulkPost = await page.evaluate(() =>
    window.__harness.posts.find(p => p.path.includes('/talk-pages/reports/mark') && Array.isArray(p.body?.paths) && p.body.paths.length === 14))
  check('全部标为读完 sends bulk paths[] and lowers page 待读 N from 15 to 1',
    unreadAfterBulkS7 === '1' && bulkPost !== undefined,
    `unread=${unreadAfterBulkS7}, bulkCount=${bulkPost?.body?.paths?.length}`)

  // 10. Global search finds a report by name, switches page, unfolds family and highlights.
  await mouseClick(page.locator('[data-talkmap-report-drawer-close]'))
  await wait(150)
  await page.locator('[data-talkmap-global-search]').fill('光伏周报_20261211')
  await mouseClick(page.locator('[data-talkmap-global-search-run]'))
  await wait(300)
  check('global search shows report hit in 报告 section',
    await page.locator('[data-talkmap-report-search-section]').isVisible()
      && await page.locator('[data-talkmap-report-search-hit$="光伏周报_20261211.md"]').isVisible())

  await mouseClick(page.locator('[data-talkmap-report-search-hit$="光伏周报_20261211.md"]'))
  await wait(500)
  check('clicking search report hit switches page, opens drawer at file and unfolds family',
    await page.locator('[data-talkmap-report-drawer="s1"]').isVisible()
      && (await page.locator('[data-talkmap-report-row$="光伏周报_20261211.md"][data-talkmap-report-highlighted="1"]').count()) === 1
      && (await page.locator('[data-talkmap-session="s1"][data-talkmap-highlighted="1"]').count()) === 1)

  // 11. SSE `reports` event triggers debounced refetch and refreshes UI.
  await page.evaluate(() => {
    window.__harness.touchReport('D:/DemoResearch/industry/20_工作台/报告/光伏周报_20261218.md', { status: 'unread' })
  })
  await wait(650)
  check('SSE reports event refreshes unread count (ws-daily = 3)',
    (await page.locator('[data-talkmap-unread-btn]').getAttribute('data-talkmap-unread-count')) === '3')

  // 12. Pin: the pin toggle in a drawer row moves the file to the 置顶 section, shows on the
  // card badge and the toolbar, lists it in the pinned panel, and unpins there.
  const pinTarget = '[data-talkmap-report-row$="光伏产业链专题.html"]'
  if (!(await page.locator('[data-talkmap-report-drawer="s1"]').isVisible())) {
    await mouseClick(page.locator('[data-talkmap-session="s1"]'), 0, -20)
    await wait(400)
  }
  const pinnedBefore = await page.locator('[data-talkmap-pinned-btn]').getAttribute('data-talkmap-pinned-count')
  await mouseClick(page.locator(`${pinTarget} [data-talkmap-report-pin]`))
  await wait(500)
  const pinPost = await page.evaluate(() =>
    window.__harness.posts.find(p => p.path.includes('/talk-pages/reports/pin') && p.body?.pinned === true))
  const inPinnedSection = await page.locator(`[data-talkmap-report-section="pinned"] ${pinTarget}`).count()
  const inReportsSection = await page.locator(`[data-talkmap-report-section="reports"] ${pinTarget}`).count()
  check('pin toggle in a drawer row pins the file into a 置顶 section at the top (not repeated below)',
    pinPost !== undefined && inPinnedSection === 1 && inReportsSection === 0
      && (await page.locator(`${pinTarget} [data-talkmap-report-pin="on"]`).count()) === 1,
    `post=${pinPost !== undefined}, pinnedSection=${inPinnedSection}, reportsSection=${inReportsSection}`)
  check('card badge and toolbar show the pinned count',
    (await page.locator('[data-talkmap-report-badge="s1"] [data-talkmap-report-pinned="1"]').count()) === 1
      && pinnedBefore === '0'
      && (await page.locator('[data-talkmap-pinned-btn]').getAttribute('data-talkmap-pinned-count')) === '1',
    `before=${pinnedBefore}`)
  await setTheme(true)
  await page.screenshot({ path: path.join(SHOTS, 'reports-pinned-drawer-dark.png') })
  await setTheme(false)
  await page.screenshot({ path: path.join(SHOTS, 'reports-pinned-drawer-light.png') })

  await mouseClick(page.locator('[data-talkmap-pinned-btn]'))
  await wait(300)
  check('置顶 N button opens the pinned panel (and closes the drawer)',
    await page.locator('[data-talkmap-pinned-panel]').isVisible()
      && (await page.locator('[data-talkmap-pinned-file$="光伏产业链专题.html"]').count()) === 1
      && (await page.locator('[data-talkmap-report-drawer]').count()) === 0)
  await page.screenshot({ path: path.join(SHOTS, 'reports-pinned-panel-light.png') })

  await mouseClick(page.locator('[data-talkmap-pinned-file$="光伏产业链专题.html"] button').first())
  await wait(400)
  check('clicking a pinned file opens the drawer at it',
    await page.locator('[data-talkmap-report-drawer="s1"]').isVisible()
      && (await page.locator(`${pinTarget}[data-talkmap-report-highlighted="1"]`).count()) === 1)

  await mouseClick(page.locator('[data-talkmap-pinned-btn]'))
  await wait(300)
  await mouseClick(page.locator('[data-talkmap-pinned-unpin$="光伏产业链专题.html"]'))
  await wait(500)
  check('unpin in the panel clears it everywhere',
    (await page.locator('[data-talkmap-pinned-btn]').getAttribute('data-talkmap-pinned-count')) === '0'
      && (await page.locator('[data-talkmap-pinned-file]').count()) === 0
      && (await page.locator('[data-talkmap-report-badge="s1"] [data-talkmap-report-pinned]').count()) === 0)
  await page.keyboard.press('Escape')
  await wait(200)
  check('Escape closes the pinned panel', (await page.locator('[data-talkmap-pinned-panel]').count()) === 0)

  check('no console/page errors', pageErrors.length === 0, pageErrors.join(' | '))
} finally {
  await browser.close()
  server.close()
}

const failed = results.filter(r => !r.passed).length
console.log(`\nreports-ui: ${results.length - failed}/${results.length} passed`)
if (failed > 0) process.exit(1)
