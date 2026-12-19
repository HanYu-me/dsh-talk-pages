/**
 * End-to-end Playwright check for the client half of reports on the map
 * (docs/REPORTS.md).
 *
 *   node scripts/build-client.mjs && node test/reports-ui.mjs
 *   node test/reports-ui.mjs --headed
 *
 * Saves screenshots to test/shots/reports-*.png (light and dark for the drawer,
 * unread panel, and 30+ file drawer).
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

  // 1. Badges show the right counts on fictional fixture data.
  // rootA: s1(1 unread + 1 updated; 9 kind=report incl. unpresented md), s2(1 unread), s3(1 unread)
  // rootB: s6(1 unread), s7(12 unread + 2 updated = 14 counting, 32 files total)
  // Total unread+updated counting = 2 + 1 + 1 + 1 + 14 = 19.
  const s1Badge = await page.locator('[data-talkmap-report-badge="s1"]').innerText()
  const s2Badge = await page.locator('[data-talkmap-report-badge="s2"]').innerText()
  const s5BadgeCount = await page.locator('[data-talkmap-report-badge="s5"]').count()
  const initialUnreadBtn = await page.locator('[data-talkmap-unread-btn]').getAttribute('data-talkmap-unread-count')
  check('s1 badge shows counts', s1Badge.includes('报告 9') && s1Badge.includes('未读 1') && s1Badge.includes('有更新 1'), s1Badge)
  check('s2 badge shows counts', s2Badge.includes('报告 1') && s2Badge.includes('未读 1'), s2Badge)
  check('card with no files hides badge', s5BadgeCount === 0, `count=${s5BadgeCount}`)
  check('page 待读 N button shows 19', initialUnreadBtn === '19', `got=${initialUnreadBtn}`)

  // 2. Clicking s1 badge opens the drawer with sections, digest, updated changedSections, folded family.
  await page.locator('[data-talkmap-report-badge="s1"]').click()
  await wait(350)
  const drawerVisible = await page.locator('[data-talkmap-report-drawer="s1"]').isVisible()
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

  check('clicking badge opens drawer', drawerVisible)
  check('drawer header shows 全部标为读完', markAllBtnVisible)
  check('drawer shows digest summary', digestText.includes('硅料'), digestText.slice(0, 60))
  check('drawer shows all sections', hasReportsSec && hasCandidatesSec && hasMissingSec && hasExcludesSec)
  check('其他文件 starts collapsed', otherInitiallyCollapsed)
  check('unpresented .md (countsForUnread:false) not in 报告', unpresentedInReports === 0)
  check('updated file shows changedSections', changedText.includes('三、上游硅料供需') && changedText.includes('五、盈利预测与敏感性'), changedText)
  check('outside file (rel null) marked 目录外', hasOutsideTag.includes('目录外') && hasOutsideTag.includes('外部改动'))
  check('version family folds older versions', (await familyToggle.isVisible()) && familyOlderBefore === 0)

  // Check decluttered row actions: normal row shows only 打开 / 标为读完 / 问这个对话 / 更多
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

  // Clicking 更多 opens ContextMenu with reveal, note, exclude options; Esc closes ONLY menu.
  await topicRow.locator('[data-talkmap-report-action="more"]').click()
  await wait(150)
  const menuText = await page.locator('[data-talkmap-report-drawer] [role="menu"]').innerText()
  check('更多 menu contains Finder, note and exclude options',
    menuText.includes('在 Finder 中显示') && menuText.includes('记一句') && menuText.includes('排除此文件') && menuText.includes('排除此文件夹'),
    menuText.replace(/\n/g, ' | '))
  await page.keyboard.press('Escape')
  await wait(120)
  const menuGone = (await page.locator('[data-talkmap-report-drawer] [role="menu"]').count()) === 0
  const drawerStillOpen = await page.locator('[data-talkmap-report-drawer="s1"]').isVisible()
  check('Escape closes 更多 menu without closing drawer', menuGone && drawerStillOpen)

  // Save dark mode drawer screenshot (clean decluttered view)
  await page.screenshot({ path: path.join(SHOTS, 'reports-drawer-dark.png') })

  // Light mode drawer screenshot
  await page.evaluate(() => {
    const body = document.querySelector('[data-talkmap-report-drawer] [class*="reportDrawerBody"]')
    if (body) body.scrollTop = 0
  })
  await setTheme(false)
  await page.screenshot({ path: path.join(SHOTS, 'reports-drawer-light.png') })
  await setTheme(true)

  // Expand family & 其他文件 check (including unpresented .md file!)
  await familyToggle.click()
  await wait(150)
  const familyOlderAfter = await page.locator('[data-talkmap-report-row$="光伏周报_20261211.md"]').count()
  check('expanding version family reveals older files', familyOlderAfter === 1)
  await otherToggle.click()
  await wait(150)
  const hasDataFile = await page.locator('[data-talkmap-report-row$="硅料报价示例.xlsx"]').isVisible()
  const hasToolFile = await page.locator('[data-talkmap-report-row$="build_pv_chart.py"]').isVisible()
  const hasExcludedFile = await page.locator('[data-talkmap-report-row$="2026-12-18复盘.md"]').isVisible()
  const hasUnpresentedFile = await page.locator('[data-talkmap-report-row$="未呈现过程笔记.md"]').isVisible()
  check('其他文件 shows data, tool, excluded and unpresented .md files',
    hasDataFile && hasToolFile && hasExcludedFile && hasUnpresentedFile)

  // 3. Mark read lowers the unread count everywhere (badge + 待读 button + row status), and flips button to 标为未读.
  const pvReportRow = page.locator('[data-talkmap-report-row$="光伏周报_20261218.md"]')
  await pvReportRow.locator('[data-talkmap-report-action="mark-read"]').click()
  await wait(450)
  const s1BadgeAfterRead = await page.locator('[data-talkmap-report-badge="s1"]').innerText()
  const unreadAfterRead = await page.locator('[data-talkmap-unread-btn]').getAttribute('data-talkmap-unread-count')
  const pvStatusAfterRead = await pvReportRow.getAttribute('data-talkmap-report-status')
  const pvHasUnreadBtn = await pvReportRow.locator('[data-talkmap-report-action="mark-unread"]').isVisible()
  check('mark read updates row status and switches action to 标为未读', pvStatusAfterRead === 'read' && pvHasUnreadBtn, `status=${pvStatusAfterRead}`)
  check('mark read lowers badge unread count', !s1BadgeAfterRead.includes('未读'), s1BadgeAfterRead)
  check('mark read lowers 待读 N button', unreadAfterRead === '18', `got=${unreadAfterRead}`)

  // 4. 问这个对话 writes expected localStorage draft (string and object shapes, appending) and opens session.
  await page.evaluate(() => { localStorage.removeItem('dsh.conversation.s2') })
  await topicRow.locator('[data-talkmap-report-action="ask"]').click()
  await wait(200)
  const draftA = await page.evaluate(() => JSON.parse(localStorage.getItem('dsh.conversation.s2') ?? 'null'))
  const logsA = await page.evaluate(() => window.__harness.log.filter(e => e.kind.includes('openSession')).map(e => e.detail))
  check('问这个对话 writes string draft when empty',
    typeof draftA?.draft === 'string'
      && draftA.draft.includes('关于报告《光伏产业链专题.html》（20_工作台/报告/光伏产业链专题.html，')
      && draftA.draft.includes('我的疑问：第三章估值假设偏保守吗？'),
    JSON.stringify(draftA))
  check('问这个对话 opens target card session (s2)', logsA.includes('s2'), JSON.stringify(logsA))

  await page.evaluate(() => {
    localStorage.setItem('dsh.conversation.s2', JSON.stringify({ draft: '原有草稿一行', view: { scroll: 42 } }))
  })
  await topicRow.locator('[data-talkmap-report-action="ask"]').click()
  await wait(200)
  const draftB = await page.evaluate(() => JSON.parse(localStorage.getItem('dsh.conversation.s2') ?? 'null'))
  check('问这个对话 appends to existing string draft',
    typeof draftB?.draft === 'string'
      && draftB.draft.startsWith('原有草稿一行\n\n关于报告《光伏产业链专题.html》')
      && draftB.view?.scroll === 42,
    JSON.stringify(draftB))

  await page.evaluate(() => {
    localStorage.setItem('dsh.conversation.s2', JSON.stringify({
      draft: { text: '带引用草稿', references: [{ id: 'ref-1' }] },
      view: { scroll: 7 },
    }))
  })
  await topicRow.locator('[data-talkmap-report-action="ask"]').click()
  await wait(200)
  const draftC = await page.evaluate(() => JSON.parse(localStorage.getItem('dsh.conversation.s2') ?? 'null'))
  check('问这个对话 appends to object draft preserving references',
    typeof draftC?.draft === 'object'
      && draftC.draft.text.startsWith('带引用草稿\n\n关于报告《光伏产业链专题.html》')
      && draftC.draft.references?.[0]?.id === 'ref-1'
      && draftC.view?.scroll === 7,
    JSON.stringify(draftC))

  // 5. 待读 panel groups by box then conversation; click highlights card; 都读完了 bulk-marks conversation.
  await page.locator('[data-talkmap-report-drawer-close]').click()
  await wait(150)
  await page.locator('[data-talkmap-unread-btn]').click()
  await wait(300)
  const unreadPanelText = await page.locator('[data-talkmap-unread-panel]').innerText()
  const hasBoxHeading = unreadPanelText.includes('行业研究') && unreadPanelText.includes('宏观与策略')
  const hasConvRows = await page.locator('[data-talkmap-unread-conv="s1"]').isVisible()
    && await page.locator('[data-talkmap-unread-conv="s2"]').isVisible()
    && await page.locator('[data-talkmap-unread-conv="s3"]').isVisible()
    && await page.locator('[data-talkmap-unread-conv="s7"]').isVisible()
  check('待读 panel groups by box and conversation', hasBoxHeading && hasConvRows)

  // Save dark & light screenshots of the unread panel
  await page.screenshot({ path: path.join(SHOTS, 'reports-unread-dark.png') })
  await setTheme(false)
  await page.screenshot({ path: path.join(SHOTS, 'reports-unread-light.png') })
  await setTheme(true)

  // Click conversation s2 inside unread panel -> highlights card s2
  await page.locator('[data-talkmap-unread-conv-btn="s2"]').click()
  await wait(350)
  const s2Highlighted = await page.locator('[data-talkmap-session="s2"][data-talkmap-highlighted="1"]').count()
  check('clicking conversation in 待读 panel highlights its card', s2Highlighted === 1, `count=${s2Highlighted}`)

  // Click 都读完了 on s2 inside unread panel -> lowers count to 17 and removes s2 group.
  await page.locator('[data-talkmap-unread-conv-mark-read="s2"]').click()
  await wait(450)
  const unreadAfterConvBulk = await page.locator('[data-talkmap-unread-btn]').getAttribute('data-talkmap-unread-count')
  const s2StillInUnread = await page.locator('[data-talkmap-unread-conv="s2"]').count()
  check('都读完了 button in 待读 panel marks conversation read',
    unreadAfterConvBulk === '17' && s2StillInUnread === 0,
    `unread=${unreadAfterConvBulk}, s2Count=${s2StillInUnread}`)

  // 6. Excluding a folder via 更多 menu removes its files from unread (s3 inside stack drawer).
  await page.locator('[data-talkmap-unread-panel-close]').click()
  await wait(150)
  await page.locator('.react-flow__node[data-id="stack-ws-daily"]').click()
  await wait(300)
  const s3Badge = await page.locator('[data-talkmap-report-badge="s3"]').innerText()
  check('s3 badge renders inside stack drawer', s3Badge.includes('报告 1') && s3Badge.includes('未读 1'), s3Badge)
  await page.locator('[data-talkmap-report-badge="s3"]').click()
  await wait(250)
  const s3Row = page.locator('[data-talkmap-report-row$="储能电芯报价跟踪.md"]')
  await s3Row.locator('[data-talkmap-report-action="more"]').click()
  await wait(150)
  await page.locator('[data-talkmap-report-drawer] [role="menuitem"]', { hasText: '排除此文件夹' }).click()
  await wait(450)
  const unreadAfterExclude = await page.locator('[data-talkmap-unread-btn]').getAttribute('data-talkmap-unread-count')
  const s3BadgeAfterExclude = await page.locator('[data-talkmap-report-badge="s3"]').innerText()
  const ruleVisible = await page.locator('[data-talkmap-exclude-rule="20_工作台/储能周报/"]').isVisible()
  check('excluding a folder via 更多 menu removes its files from unread',
    unreadAfterExclude === '16' && !s3BadgeAfterExclude.includes('未读') && ruleVisible,
    `unread=${unreadAfterExclude}, badge=${s3BadgeAfterExclude}`)

  // Remove the rule and confirm unread restores to 17.
  await page.locator('[data-talkmap-exclude-remove="20_工作台/储能周报/"]').click()
  await wait(450)
  const unreadAfterRestore = await page.locator('[data-talkmap-unread-btn]').getAttribute('data-talkmap-unread-count')
  check('removing exclude rule restores unread count', unreadAfterRestore === '17', `unread=${unreadAfterRestore}`)

  // Close drawer + stack drawer.
  await page.locator('[data-talkmap-report-drawer-close]').click()
  await wait(150)
  await page.keyboard.press('Escape')
  await wait(150)

  // 7. 30+ file conversation (s7 on 宏观与策略 tab): screenshot + 全部标为读完 bulk mark!
  await page.locator('[data-talkmap-page-tab="ws-medkit"]').click()
  await wait(450)
  const s7Badge = await page.locator('[data-talkmap-report-badge="s7"]').innerText()
  check('30+ file conversation s7 badge shows 12 unread and 2 updated',
    s7Badge.includes('未读 12') && s7Badge.includes('有更新 2'),
    s7Badge.replace(/\n/g, ' '))
  await page.locator('[data-talkmap-report-badge="s7"]').click()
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

  // Bulk mark all 14 unread/updated files on s7 as read in one click!
  await page.locator('[data-talkmap-report-mark-all-read]').click()
  await wait(500)
  const unreadAfterBulkS7 = await page.locator('[data-talkmap-unread-btn]').getAttribute('data-talkmap-unread-count')
  const markAllGone = (await page.locator('[data-talkmap-report-mark-all-read]').count()) === 0
  const s7BadgeAfterBulk = await page.locator('[data-talkmap-report-badge="s7"]').innerText()
  const bulkPost = await page.evaluate(() =>
    window.__harness.posts.find(p => p.path.includes('/talk-pages/reports/mark') && Array.isArray(p.body?.paths) && p.body.paths.length === 14))
  check('全部标为读完 sends bulk paths[] and lowers 待读 N from 17 to 3',
    unreadAfterBulkS7 === '3' && markAllGone && !s7BadgeAfterBulk.includes('未读') && !s7BadgeAfterBulk.includes('有更新') && bulkPost !== undefined,
    `unread=${unreadAfterBulkS7}, bulkCount=${bulkPost?.body?.paths?.length}`)

  // 8. Global search finds a report by name and opens the drawer at that file (switching page back to ws-daily!).
  await page.locator('[data-talkmap-report-drawer-close]').click()
  await wait(150)
  await page.locator('[data-talkmap-global-search]').fill('光伏周报_20261211')
  await page.locator('[data-talkmap-global-search-run]').click()
  await wait(300)
  const searchSectionVisible = await page.locator('[data-talkmap-report-search-section]').isVisible()
  const searchHit = page.locator('[data-talkmap-report-search-hit$="光伏周报_20261211.md"]')
  const searchHitVisible = await searchHit.isVisible()
  check('global search shows report hit in 报告 section', searchSectionVisible && searchHitVisible)

  await searchHit.click()
  await wait(500)
  const drawerOpenFromSearch = await page.locator('[data-talkmap-report-drawer="s1"]').isVisible()
  const highlightedRow = await page.locator('[data-talkmap-report-row$="光伏周报_20261211.md"][data-talkmap-report-highlighted="1"]').count()
  const s1Highlighted = await page.locator('[data-talkmap-session="s1"][data-talkmap-highlighted="1"]').count()
  check('clicking search report hit switches page, opens drawer at file and unfolds family',
    drawerOpenFromSearch && highlightedRow === 1 && s1Highlighted === 1,
    `drawer=${drawerOpenFromSearch}, rowHL=${highlightedRow}, cardHL=${s1Highlighted}`)

  // 9. SSE `reports` event triggers debounced refetch and refreshes UI.
  await page.evaluate(() => {
    window.__harness.touchReport('D:/DemoResearch/industry/20_工作台/报告/光伏周报_20261218.md', { status: 'unread' })
  })
  await wait(650)
  const unreadAfterSse = await page.locator('[data-talkmap-unread-btn]').getAttribute('data-talkmap-unread-count')
  check('SSE reports event refreshes unread count', unreadAfterSse === '4', `unread=${unreadAfterSse}`)

  check('no console/page errors', pageErrors.length === 0, pageErrors.join(' | '))
} finally {
  await browser.close()
  server.close()
}

const failed = results.filter(r => !r.passed).length
console.log(`\nreports-ui: ${results.length - failed}/${results.length} passed`)
if (failed > 0) process.exit(1)
