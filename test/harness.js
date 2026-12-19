/**
 * Offline harness for the talk-pages client bundle.
 *
 * Loads the real built artifact (client/client.js) in a real browser with a
 * fake Cordis context and fake DSH services, so UI/layout changes can be
 * verified and screenshotted WITHOUT restarting the app. Nothing here ships:
 * `test/` is not in package.json's files list and the bundle never imports it.
 *
 * window.__harness surface (used by the Playwright probe):
 *   boot()            capture the loader module, apply() it, mount the overlay
 *   open() / close()  drive the map's own toggle
 *   state()           the mock map payload the client currently sees
 *   posts             every POST body the client sent (layout assertions)
 *   nodeBoxes()       DOM rects of cards / frames, in screen coordinates
 */
(function () {
  const React = window.React
  const ReactDOM = window.ReactDOM

  // ---- jsx-runtime shim ------------------------------------------------
  // The shell hands the plugin real react/jsx-runtime; UMD builds do not ship
  // it, so the harness provides the same three functions.
  const jsx = (type, config, key) => {
    const props = Object.assign({}, config || {})
    if (key !== undefined) props.key = key
    return React.createElement(type, props)
  }
  const jsxRuntime = { jsx, jsxs: jsx, jsxDEV: jsx, Fragment: React.Fragment }

  const registry = {}
  window.__ModuleLoader__ = { load(entry) { registry[entry.id] = entry } }

  // ---- mock map state --------------------------------------------------
  const T0 = Date.now()
  const MIN = 60_000

  function session(id, title, extra) {
    return Object.assign({
      displayTitle: title,
      blank: false,
      origin: 'user',
      updatedAt: T0 - 5 * MIN,
      running: false,
      retainedBy: { mainView: 0 },
    }, extra || {})
  }

  const sessionRows = {}
  const workspaceList = [
    { workspaceId: 'ws-daily', title: '日常任务', path: 'D:/Projects/daily', sessionIds: ['s1', 's2', 's3', 's4', 's5'] },
    { workspaceId: 'ws-medkit', title: 'Open MedKit', path: 'D:/Projects/medkit', sessionIds: ['s6', 's7', 's8'] },
    { workspaceId: 'ws-lab', title: '实验场', path: 'D:/Projects/lab', sessionIds: ['s9'] },
    // Imported folder whose session has no card yet: the auto-sync on open must add it.
    { workspaceId: 'ws-sync', title: '自动同步', path: 'D:/Projects/sync', sessionIds: ['s10'] },
    // Two pages with NO box at all: their sessions must arrive as FREE cards, laid
    // out in a tidy row — that is what the page model's auto-sync does now.
    { workspaceId: 'ws-plan', title: '计划清单', path: 'D:/Projects/plan', sessionIds: ['s26', 's27'] },
    { workspaceId: 'ws-notes', title: '随手记', path: 'D:/Projects/notes', sessionIds: ['s28'] },
  ]
  /** demo=1: fictional showcase data — no real session titles leak into the demo page. */
  const demoMode = new URLSearchParams(location.search).get('demo') === '1' || window.__talkMapDemo === true
  /** reports=1: fictional research conversations and report files for reports-ui.mjs. */
  const reportsMode = new URLSearchParams(location.search).get('reports') === '1' || window.__talkMapReports === true

  const DEMO_TITLES = {
    s1: '产品官网重构', s2: '周报自动汇总', s3: '客户反馈分析',
    s4: '插画素材整理', s5: '竞品功能对比',
    s6: '移动端适配清单', s7: '埋点方案设计', s8: '发布会筹备',
    s9: '本地模型评测', s10: '共享日历接入',
  }

  const titles = demoMode === true ? DEMO_TITLES : {
    s1: '对话地图插件改版', s2: '桌面自动化脚本清理', s3: 'DSH 会话日志解析',
    s4: 'Matter.js 物理参数换算', s5: '云盘同步目录整理',
    s6: '医学影像标注流程', s7: '标注工具离线化', s8: '数据集切分脚本',
    s9: '代理端口探测', s10: '自动同步进来的会话',
    s26: '下周排期草案', s27: '发布检查清单', s28: '随手记的灵感',
  }
  // Distinct recency stamps: the folder must lay these out newest-first, so the
  // probe can assert the slot order against this table.
  let spawnCount = 0
  const minutesAgo = {
    s1: 2, s2: 15, s3: 90, s4: 240, s5: 40, s6: 5, s7: 60, s8: 30, s9: 8, s10: 300,
    s26: 12, s27: 45, s28: 130,
  }
  for (const ws of workspaceList) {
    for (const id of ws.sessionIds) {
      sessionRows[id] = session(id, titles[id], { updatedAt: T0 - minutesAgo[id] * MIN })
    }
  }
  sessionRows.s1.running = true
  sessionRows.s3.completed = true
  sessionRows.s8.blank = true // a blank session must not render a card

  // `let` so touch()/pin()/archive() can hand the tree a NEW object — the
  // client's memos compare identity, so mutating in place would look like
  // "nothing changed".
  let sessionsState = { ids: Object.keys(sessionRows), byId: sessionRows }
  let pinnedSessionIds = []
  let archivedSessionIds = []
  const buildWorkspaces = () => ({
    items: workspaceList,
    baselinesReady: true,
    pinnedSessionIds,
    archivedSessionIds,
  })
  let workspacesState = buildWorkspaces()
  // ui-session's projection: s1 still running (white lamp), s3 finished while
  // unwatched (green lamp), s2 blocked on the user (amber lamp).
  let churnTimer
  /** Artificial latency for the card-body route (proves the local cache path). */
  let previewDelayMs = Number(new URLSearchParams(location.search).get('slowPreviews') ?? 0) || 0
  let statusById = new Map([
    ['s1', { running: true }],
    ['s3', { completionUnread: true }],
    ['s2', { pendingInteraction: { kind: 'approval' } }],
  ])

  const PAD = 32
  const LABEL = 30
  const CARD_W = 224
  const CARD_H = 120
  const GAP_X = 48
  const GAP_Y = 56
  const FRAME_SHAPE = {
    'ws-daily': { cols: 3, rows: 1 },
    'ws-medkit': { cols: 2, rows: 1 },
    'ws-lab': { cols: 1, rows: 1 },
    'ws-sync': { cols: 1, rows: 1 },
  }

  function frame(id) {
    // Fixed shapes on purpose: the daily folder is deliberately ONE row tall, so
    // five conversations cannot fit and the overflow stack has to appear.
    const shape = FRAME_SHAPE[id]
    return {
      x: id === 'ws-medkit' ? 960 : 0,
      y: id === 'ws-lab' ? 640 : id === 'ws-sync' ? 1000 : 0,
      width: shape.cols * (CARD_W + GAP_X) - GAP_X + PAD * 2,
      height: shape.rows * (CARD_H + GAP_Y) - GAP_Y + PAD * 2 + LABEL,
    }
  }

  const frames = {
    'ws-daily': frame('ws-daily'),
    'ws-medkit': frame('ws-medkit'),
    'ws-lab': frame('ws-lab'),
    'ws-sync': frame('ws-sync'),
  }

  const cards = {}
  let counter = 0
  // ws-sync has a frame but no card, and ws-plan/ws-notes have neither: opening
  // the map has to pull their sessions in as FREE cards by itself.
  const NO_SEEDED_CARDS = new Set(['ws-sync', 'ws-plan', 'ws-notes'])
  for (const ws of workspaceList) {
    if (NO_SEEDED_CARDS.has(ws.workspaceId)) continue
    const rect = frames[ws.workspaceId]
    const cols = Math.max(1, Math.floor((rect.width - PAD * 2 + GAP_X) / (CARD_W + GAP_X)))
    ws.sessionIds.forEach((sessionId, index) => {
      if (sessionRows[sessionId].blank) return
      const col = index % cols
      const row = Math.floor(index / cols)
      cards[`card-${++counter}`] = {
        boardId: 'inbox',
        sessionId,
        x: rect.x + PAD + col * (CARD_W + GAP_X),
        y: rect.y + PAD + LABEL + row * (CARD_H + GAP_Y),
        createdAt: T0,
      }
    })
  }

  // One association edge on the board, so the edge context menu always has
  // something to open (the per-edge auto-push switch lives there).
  const edges = {}
  if (Object.keys(cards).length >= 2) {
    edges['edge-fixture'] = {
      boardId: 'inbox',
      fromCardId: 'card-1',
      toCardId: 'card-2',
      // A digest channel that is currently in sync: the line animates.
      injection: { kind: 'digest', autoPush: true },
      lastPushAt: T0,
    }
  }

  const digests = {
    s1: { atSeq: 12, summary: '把卡片改成网格槽位，含退让与补位动画。', keyFindings: [], nextStep: '补完工作区伸缩与双击新建', generatedAt: T0 },
    s2: { atSeq: 8, summary: '清理临时截图与旧脚本，统一放回收区。', keyFindings: [], nextStep: '核对 skill 内嵌脚本', generatedAt: T0 - 20 * MIN },
    s6: { atSeq: 5, summary: '标注流程拆成标注、复核两段。', keyFindings: [], nextStep: '补离线包说明', generatedAt: T0 - 200 * MIN },
    s7: { atSeq: 9, summary: '标注工具离线化，导出 JSON 走本地校验。', keyFindings: ['离线包不带网络请求', '导出前先跑一遍校验'], nextStep: '补一份示例标注', generatedAt: T0 - 260 * MIN },
  }

  /**
   * Last thing the user said per session — the card body since the summary went.
   * The HOST filters by source.kind, so the route only ever returns human text;
   * the client's job is just to render it (no pattern matching any more).
   */
  const userMessages = {
    s1: '把卡片改成网格槽位，含退让与补位动画',
    s2: '清理一下临时截图和旧脚本',
  }
  // ---- demo=1: fictional showcase data ------------------------------------
  // Everything a first-time viewer sees on the demo page is invented here:
  // workspace names, session titles, card bodies, digests. The probe runs
  // without the flag and keeps its own fixtures untouched.
  if (demoMode === true) {
    const wsNames = {
      'ws-daily': '产品设计', 'ws-medkit': '内容运营',
      'ws-lab': '灵感速记', 'ws-sync': '团队共享',
      'ws-plan': '排期计划', 'ws-notes': '随手记',
    }
    for (const ws of workspaceList) {
      ws.title = wsNames[ws.workspaceId] ?? ws.title
      ws.path = 'D:/Demo/' + ws.workspaceId
    }
    // More conversations so the folders and the stack drawer feel lived-in.
    sessionRows.s11 = session('s11', '官网改版方案', { updatedAt: T0 - 3 * MIN })
    sessionRows.s12 = session('s12', '官网改版方案（分叉）', { updatedAt: T0 - MIN, parentId: 's11' })
    sessionRows.s13 = session('s13', '海报文案三选一', { updatedAt: T0 - 20 * MIN })
    sessionRows.s14 = session('s14', '短视频脚本打磨', { updatedAt: T0 - 45 * MIN })
    sessionRows.s15 = session('s15', '投放数据复盘', { updatedAt: T0 - 3 * 60 * MIN, completed: true })
    sessionRows.s16 = session('s16', '选题灵感池', { updatedAt: T0 - 6 * MIN })
    workspaceList[0].sessionIds.push('s11', 's12', 's13')
    workspaceList[1].sessionIds.push('s14', 's15')
    workspaceList[2].sessionIds.push('s16')
    // Frames grow a row so the showcase cards have real slots (the fold
    // stack still appears where cards genuinely overflow).
    const grow = (id, extra) => { frames[id].height += extra * (CARD_H + GAP_Y) }
    grow('ws-daily', 1)
    // ws-lab grows a row too; push the shared folder below it so the two
    // frames never overlap on the demo board.
    frames['ws-sync'].y += 180
    FRAME_SHAPE['ws-daily'] = { cols: 3, rows: 2 }
    FRAME_SHAPE['ws-medkit'] = { cols: 2, rows: 2 }
    FRAME_SHAPE['ws-lab'] = { cols: 1, rows: 2 }
    grow('ws-medkit', 1)
    grow('ws-lab', 1)
    // Place each demo card in a free slot: frame grid is cols-wide, row-major.
    const demoAdd = (sessionId, wsId, col, row) => {
      const rect = frames[wsId]
      cards[`card-${++counter}`] = {
        boardId: 'inbox',
        sessionId,
        x: rect.x + PAD + col * (CARD_W + GAP_X),
        y: rect.y + PAD + LABEL + row * (CARD_H + GAP_Y),
        createdAt: T0,
      }
    }
    demoAdd('s11', 'ws-daily', 0, 1)
    demoAdd('s12', 'ws-daily', 1, 1)
    demoAdd('s13', 'ws-daily', 2, 1)
    demoAdd('s14', 'ws-medkit', 0, 1)
    demoAdd('s15', 'ws-medkit', 1, 1)
    demoAdd('s16', 'ws-lab', 0, 1)
    // One stored edge between two visible cards so the dashed line shows;
    // never pushed → not synced → the line is visible (and the fork line
    // between s11 and s12 renders through the derived lineage rule).
    cards['card-demo-a'] = undefined
    delete cards['card-demo-a']
    const demoFrom = Object.entries(cards).find(([, card]) => card?.sessionId === 's13')
    const demoTo = Object.entries(cards).find(([, card]) => card?.sessionId === 's11')
    if (demoFrom !== undefined && demoTo !== undefined) {
      edges[`edge-demo-${demoFrom[0]}-${demoTo[0]}`] = {
        boardId: 'inbox',
        fromCardId: demoFrom[0],
        toCardId: demoTo[0],
        injection: { kind: 'digest', autoPush: false },
      }
    }
    sessionsState = { ids: Object.keys(sessionRows), byId: sessionRows }
    // Fictional card bodies (the last human message) for the showcase.
    Object.assign(userMessages, {
      s1: '把首页改成瀑布流布局，移动端的断点要单独调',
      s2: '把这周的数据汇总成周报，重点看留存和转化两条曲线',
      s3: '客户反馈按功能归类，标出出现三次以上的关键词',
      s4: '插画按风格分文件夹，命名统一加日期前缀',
      s5: '竞品的新功能逐条对比，输出一张差异表',
      s11: '官网首屏文案换三版轮播，先做静态页验证',
      s12: '分叉自官网改版：只讨论配色与字体，不动布局',
      s13: '海报主视觉用插画风，标题字要够大够克制',
    })
    // The probe digests quote real sessions; in demo mode they are all
    // fictional. Replace the whole table instead of patching entries.
    for (const key of Object.keys(digests)) delete digests[key]
    Object.assign(digests, {
      s11: { atSeq: 6, summary: '首屏轮播三版文案定稿，静态页已可预览。', keyFindings: [], nextStep: '接入真实图片后走查断点', generatedAt: T0 - 2 * MIN },
      s12: { atSeq: 3, summary: '配色候选：墨绿 / 暖灰 / 靛蓝，字体沿用系统栈。', keyFindings: [], nextStep: '出两版对比稿', generatedAt: T0 - MIN },
      s1: { atSeq: 9, summary: '首页瀑布流布局完成桌面端，断点待调。', keyFindings: [], nextStep: '移动端走查', generatedAt: T0 - MIN },
      s2: { atSeq: 4, summary: '周报模板定稿：留存、转化两图加一段结论。', keyFindings: [], nextStep: '补上周环比', generatedAt: T0 - 10 * MIN },
    })
    // One more lamp so the drawer shows a green card as well.
    statusById.set('s15', { completionUnread: true })
    // More folders and conversations: the showcase should feel lived-in.
    FRAME_SHAPE['ws-physics'] = { cols: 2, rows: 2 }
    FRAME_SHAPE['ws-travel'] = { cols: 2, rows: 1 }
    frames['ws-physics'] = { x: 960, y: 640,
      width: 2 * (CARD_W + GAP_X) - GAP_X + PAD * 2,
      height: 2 * (CARD_H + GAP_Y) - GAP_Y + PAD * 2 + LABEL }
    frames['ws-travel'] = { x: 960, y: 1180,
      width: 2 * (CARD_W + GAP_X) - GAP_X + PAD * 2,
      height: 1 * (CARD_H + GAP_Y) - GAP_Y + PAD * 2 + LABEL }
    workspaceList.push(
      { workspaceId: 'ws-physics', title: '物理备课', path: 'D:/Demo/physics',
        sessionIds: ['s17', 's18', 's19', 's20'] },
      { workspaceId: 'ws-travel', title: '旅行计划', path: 'D:/Demo/travel',
        sessionIds: ['s21', 's22'] },
    )
    sessionRows.s17 = session('s17', '力的合成与分解课件', { updatedAt: T0 - 30 * MIN })
    sessionRows.s18 = session('s18', '力学错题集重排', { updatedAt: T0 - 2 * 60 * MIN, parentId: 's17' })
    sessionRows.s19 = session('s19', '弹力教学动画脚本', { updatedAt: T0 - 5 * 60 * MIN })
    sessionRows.s20 = session('s20', '课堂互动问答设计', { updatedAt: T0 - 26 * 60 * MIN })
    sessionRows.s21 = session('s21', '长沙行程规划', { updatedAt: T0 - 40 * MIN })
    sessionRows.s22 = session('s22', '车票与预算比价', { updatedAt: T0 - 8 * 60 * MIN })
    sessionRows.s23 = session('s23', '短视频选题库扩充', { updatedAt: T0 - 55 * MIN })
    sessionRows.s24 = session('s24', '公众号排版模板', { updatedAt: T0 - 70 * MIN })
    sessionRows.s25 = session('s25', '组件库升级评估', { updatedAt: T0 - 120 * MIN })
    demoAdd('s17', 'ws-physics', 0, 0)
    demoAdd('s18', 'ws-physics', 1, 0)
    demoAdd('s19', 'ws-physics', 0, 1)
    demoAdd('s20', 'ws-physics', 1, 1)
    demoAdd('s21', 'ws-travel', 0, 0)
    demoAdd('s22', 'ws-travel', 1, 0)
    // Three free cards off to the side: they belong to no folder, which is
    // exactly what the loose-card layout looks like on a real board.
    const demoFree = (sessionId, x, y) => {
      cards["card-" + (++counter)] = {
        boardId: 'inbox',
        sessionId,
        x,
        y,
        createdAt: T0,
      }
    }
    demoFree('s23', 420, 1180)
    demoFree('s24', 420, 1340)
    demoFree('s25', 692, 1180)
    // A page with NO box at all: those three cards are free (they were never in
    // a folder, and the v5 migration only groups cards whose workspace HAD one).
    workspaceList.push({ workspaceId: 'ws-free', title: '自由卡片', path: 'D:/Demo/free',
      sessionIds: ['s23', 's24', 's25'] })
    Object.assign(userMessages, {
      s17: '第三章的课件把矢量图换成动画演示',
      s18: '错题按受力分析、运动合成两类重排',
      s19: '弹簧那段动画分四步：原长、受压、回弹、振荡衰减',
      s20: '每讲完一个知识点插两个随堂选择题',
      s21: '第一天午后到，先排岳麓书院，晚上去坡子街',
      s22: '高铁和动车差价六十，时间差不多，选哪个',
      s23: '选题池补十条，按播放潜力排个序',
      s24: '正文两端对齐，小标题统一加图标前缀',
      s25: '先升主版本，回归跑一遍再谈细节适配',
    })
    // A second stored line plus the derived fork (s17 → s18) so the board
    // shows both kinds of connection at once.
    const demoA = Object.entries(cards).find(([, card]) => card?.sessionId === 's20')
    const demoB = Object.entries(cards).find(([, card]) => card?.sessionId === 's19')
    if (demoA !== undefined && demoB !== undefined) {
      edges['edge-demo-teach'] = {
        boardId: 'inbox',
        fromCardId: demoA[0],
        toCardId: demoB[0],
        injection: { kind: 'digest', autoPush: false },
      }
    }
    // 待发送示例: the composer stores its draft in dsh.conversation.<id>;
    // seed two so the cards carry the "待发送" chip out of the box.
    try {
      const drafts = {
        s21: '想加一天岳阳楼，预算会不会超',
        s13: '海报文案先出三版：直给型、悬念型、数据型',
      }
      for (const [id, text] of Object.entries(drafts)) {
        const key = 'dsh.conversation.' + id
        if (window.localStorage.getItem(key) === null) {
          window.localStorage.setItem(key, JSON.stringify({ draft: { text } }))
        }
      }
    } catch { /* private mode: no drafts, no crash */ }
    // 自动保存: mirror the served payload into localStorage on every write,
    // and re-read it on the next open — the visitor's layout survives reload.
    sessionsState = { ids: Object.keys(sessionRows), byId: sessionRows }
    globalThis.__demoStateKey = 'dsh-talk-pages.demo-state.v1'
    try {
      const raw = window.localStorage.getItem(globalThis.__demoStateKey)
      if (raw !== null) globalThis.__demoSaved = JSON.parse(raw)
    } catch { globalThis.__demoSaved = null }
  }

  const globalState = {
    version: 1,
    activeBoard: 'inbox',
    cameraByBoard: {},
    layoutVersion: 3,
    wsFrames: frames,
    wsColors: { 'ws-medkit': 'blue' },
    locale: 'zh',
    autoAdd: true,
  }

  const payload = {
    boards: { inbox: { name: '收件箱', color: '#888', order: 0, createdAt: T0 } },
    cards,
    edges,
    digests,
    global: globalState,
  }
  // A saved demo layout wins over the freshly built one (cards, edges and
  // the frame/camera globals the visitor moved).
  if (demoMode === true && globalThis.__demoSaved !== undefined && globalThis.__demoSaved !== null) {
    const saved = globalThis.__demoSaved
    if (saved.cards !== undefined) payload.cards = saved.cards
    if (saved.edges !== undefined) payload.edges = saved.edges
    if (saved.digests !== undefined) payload.digests = saved.digests
    if (saved.global !== undefined) payload.global = saved.global
  }

  // ---- reports mock state (docs/REPORTS.md) ----------------------------
  const eventSources = []
  function emitSse(eventName, data) {
    const frame = { data: JSON.stringify(data) }
    for (const src of eventSources) {
      src._dispatch(eventName, frame)
    }
  }

  function buildReportsMock() {
    const DAY = 86_400_000
    const roots = {}

    if (reportsMode) {
      // Purely fictional workspace/session labels for report testing & screenshots.
      const wsOverrides = {
        'ws-daily': { title: '行业研究', path: 'D:/DemoResearch/industry' },
        'ws-medkit': { title: '宏观与策略', path: 'D:/DemoResearch/macro' },
        'ws-lab': { title: '量化工具箱', path: 'D:/DemoResearch/quant' },
      }
      for (const ws of workspaceList) {
        if (wsOverrides[ws.workspaceId]) {
          ws.title = wsOverrides[ws.workspaceId].title
          ws.path = wsOverrides[ws.workspaceId].path
        }
      }
      const fictionalTitles = {
        s1: '光伏产业链梳理',
        s2: '示例宏观周报',
        s3: '储能电芯成本跟踪',
        s4: '组件排产调研纪要',
        s5: '逆变器出口月度复盘',
        s6: '消费电子季度复盘',
        s7: '新能源车销量看板',
        s9: '因子回测模板整理',
      }
      for (const [id, title] of Object.entries(fictionalTitles)) {
        if (sessionRows[id]) sessionRows[id] = { ...sessionRows[id], displayTitle: title }
      }
      Object.assign(userMessages, {
        s1: '把上游硅料价格、组件排产和龙头估值整合成专题报告',
        s2: '整理本周利率与 PMI 变化，更新周报里两张预测表',
        s3: '跟踪 314Ah 电芯报价与碳酸锂传导',
        s6: '汇总三季度手机与 AI PC 出货节奏',
        s7: '把最新周度上险数据更新到看板',
      })
      Object.assign(digests, {
        s1: {
          atSeq: 18,
          summary: '梳理了硅料—硅片—电池—组件四环节供需与盈利弹性，已产出专题报告及周报系列。',
          keyFindings: ['TOPCon 渗透率接近高位', '硅料库存出现阶段性去化'],
          nextStep: '补齐二季度海外装机敏感性测算',
          generatedAt: T0 - 10 * MIN,
        },
        s2: {
          atSeq: 9,
          summary: '汇总本周国内 PMI、社融与美债利率走势，并修订了宏观周报核心结论。',
          keyFindings: ['制造业景气小幅回升'],
          nextStep: '核对下周议息会议前瞻',
          generatedAt: T0 - 25 * MIN,
        },
      })
      sessionsState = { ids: Object.keys(sessionRows), byId: { ...sessionRows } }

      const rootA = 'D:/DemoResearch/industry'
      const rootB = 'D:/DemoResearch/macro'
      roots[rootA] = {
        root: rootA,
        stateFile: `${rootA}/.talk-pages/reports.json`,
        scanning: false,
        excludeRules: ['20_工作台/21_每日复盘/'],
        files: [
          // 1) Updated report owned by s1, last changed by s2 (cross-session ask target test!)
          {
            path: `${rootA}/20_工作台/报告/光伏产业链专题.html`,
            rel: '20_工作台/报告/光伏产业链专题.html',
            name: '光伏产业链专题.html',
            kind: 'report',
            owner: { sessionId: 's1', how: 'presented' },
            touchedBy: [
              { sessionId: 's2', at: T0 - 30 * MIN, how: 'edited' },
              { sessionId: 's1', at: T0 - 2 * DAY, how: 'presented' },
            ],
            lastChangeBy: { sessionId: 's2', at: T0 - 30 * MIN },
            description: '四环节产能、价格传导与龙头盈利对比（示例数据）',
            firstSeenAt: T0 - 3 * DAY,
            modifiedAt: T0 - 30 * MIN,
            status: 'updated',
            markedAt: T0 - DAY,
            note: '第三章估值假设偏保守吗？',
            changedSections: ['三、上游硅料供需', '五、盈利预测与敏感性'],
          },
          // 2) Version family (3 files: newest + 2 older folded)
          {
            path: `${rootA}/20_工作台/报告/光伏周报_20261218.md`,
            rel: '20_工作台/报告/光伏周报_20261218.md',
            name: '光伏周报_20261218.md',
            kind: 'report',
            owner: { sessionId: 's1', how: 'presented' },
            touchedBy: [{ sessionId: 's1', at: T0 - 2 * 60 * MIN, how: 'presented' }],
            lastChangeBy: { sessionId: 's1', at: T0 - 2 * 60 * MIN },
            description: '最新一期示例光伏周报',
            firstSeenAt: T0 - 2 * 60 * MIN,
            modifiedAt: T0 - 2 * 60 * MIN,
            status: 'unread',
            family: '20_工作台/报告/光伏周报',
          },
          {
            path: `${rootA}/20_工作台/报告/光伏周报_20261211.md`,
            rel: '20_工作台/报告/光伏周报_20261211.md',
            name: '光伏周报_20261211.md',
            kind: 'report',
            owner: { sessionId: 's1', how: 'presented' },
            touchedBy: [{ sessionId: 's1', at: T0 - 7 * DAY, how: 'presented' }],
            lastChangeBy: { sessionId: 's1', at: T0 - 7 * DAY },
            description: '上周归档示例周报',
            firstSeenAt: T0 - 7 * DAY,
            modifiedAt: T0 - 7 * DAY,
            status: 'read',
            markedAt: T0 - 6 * DAY,
            family: '20_工作台/报告/光伏周报',
          },
          {
            path: `${rootA}/20_工作台/报告/光伏周报_20261204.md`,
            rel: '20_工作台/报告/光伏周报_20261204.md',
            name: '光伏周报_20261204.md',
            kind: 'report',
            owner: { sessionId: 's1', how: 'written' },
            touchedBy: [{ sessionId: 's1', at: T0 - 14 * DAY, how: 'written' }],
            lastChangeBy: { sessionId: 's1', at: T0 - 14 * DAY },
            firstSeenAt: T0 - 14 * DAY,
            modifiedAt: T0 - 14 * DAY,
            status: 'read',
            markedAt: T0 - 13 * DAY,
            family: '20_工作台/报告/光伏周报',
          },
          // 3) Reading report outside workspace root (rel: null)
          {
            path: 'D:/ExternalArchive/参考白皮书_示例.pdf',
            rel: null,
            name: '参考白皮书_示例.pdf',
            kind: 'report',
            owner: { sessionId: 's1', how: 'presented' },
            touchedBy: [{ sessionId: 's1', at: T0 - 4 * DAY, how: 'presented' }],
            lastChangeBy: { sessionId: null, at: T0 - 5 * 60 * MIN },
            description: '放在工作区目录之外的外部参考白皮书',
            firstSeenAt: T0 - 4 * DAY,
            modifiedAt: T0 - 5 * 60 * MIN,
            status: 'reading',
            markedAt: T0 - DAY,
          },
          // 4) Candidate entry
          {
            path: `${rootA}/20_工作台/报告/临时排产估算.md`,
            rel: '20_工作台/报告/临时排产估算.md',
            name: '临时排产估算.md',
            kind: 'report',
            owner: { sessionId: 's1', how: 'command' },
            touchedBy: [{ sessionId: 's1', at: T0 - 45 * MIN, how: 'command' }],
            lastChangeBy: { sessionId: 's1', at: T0 - 45 * MIN },
            description: '命令执行期间新生成的文件，待确认归属',
            firstSeenAt: T0 - 45 * MIN,
            modifiedAt: T0 - 45 * MIN,
            status: 'unread',
            candidate: true,
          },
          // 4b) Unpresented .md written directly (countsForUnread: false -> must land in 其他文件)
          {
            path: `${rootA}/20_工作台/草稿/未呈现过程笔记.md`,
            rel: '20_工作台/草稿/未呈现过程笔记.md',
            name: '未呈现过程笔记.md',
            kind: 'report',
            owner: { sessionId: 's1', how: 'written' },
            touchedBy: [{ sessionId: 's1', at: T0 - 70 * MIN, how: 'written' }],
            lastChangeBy: { sessionId: 's1', at: T0 - 70 * MIN },
            description: '会话写入但未显式呈现的 .md 文件（不计入待读）',
            firstSeenAt: T0 - 70 * MIN,
            modifiedAt: T0 - 70 * MIN,
            status: 'unread',
            countsForUnread: false,
          },
          // 5) Data & tool files (collapsed in 其他文件)
          {
            path: `${rootA}/20_工作台/数据/硅料报价示例.xlsx`,
            rel: '20_工作台/数据/硅料报价示例.xlsx',
            name: '硅料报价示例.xlsx',
            kind: 'data',
            owner: { sessionId: 's1', how: 'written' },
            touchedBy: [{ sessionId: 's1', at: T0 - 3 * 60 * MIN, how: 'written' }],
            lastChangeBy: { sessionId: 's1', at: T0 - 3 * 60 * MIN },
            description: '示例月度价格台账',
            firstSeenAt: T0 - 5 * DAY,
            modifiedAt: T0 - 3 * 60 * MIN,
            status: 'unread',
          },
          {
            path: `${rootA}/20_工作台/脚本/build_pv_chart.py`,
            rel: '20_工作台/脚本/build_pv_chart.py',
            name: 'build_pv_chart.py',
            kind: 'tool',
            owner: { sessionId: 's1', how: 'written' },
            touchedBy: [{ sessionId: 's1', at: T0 - DAY, how: 'written' }],
            lastChangeBy: { sessionId: 's1', at: T0 - DAY },
            firstSeenAt: T0 - 2 * DAY,
            modifiedAt: T0 - DAY,
            status: 'read',
          },
          // 6) Excluded file matching default rule 20_工作台/21_每日复盘/
          {
            path: `${rootA}/20_工作台/21_每日复盘/2026-12-18复盘.md`,
            rel: '20_工作台/21_每日复盘/2026-12-18复盘.md',
            name: '2026-12-18复盘.md',
            kind: 'report',
            owner: { sessionId: 's1', how: 'written' },
            touchedBy: [{ sessionId: 's1', at: T0 - 6 * 60 * MIN, how: 'written' }],
            lastChangeBy: { sessionId: null, at: T0 - 6 * 60 * MIN },
            firstSeenAt: T0 - 6 * 60 * MIN,
            modifiedAt: T0 - 6 * 60 * MIN,
            status: 'unread',
          },
          // 7) Missing file with candidates
          {
            path: `${rootA}/20_工作台/报告/旧版产能规划.pptx`,
            rel: '20_工作台/报告/旧版产能规划.pptx',
            name: '旧版产能规划.pptx',
            kind: 'report',
            owner: { sessionId: 's1', how: 'presented' },
            touchedBy: [{ sessionId: 's1', at: T0 - 10 * DAY, how: 'presented' }],
            lastChangeBy: { sessionId: null, at: T0 - 2 * DAY },
            description: '文件已移动或重命名，等待重新定位',
            firstSeenAt: T0 - 10 * DAY,
            modifiedAt: T0 - 4 * DAY,
            status: 'unread',
            missing: {
              since: T0 - 2 * DAY,
              candidates: [
                `${rootA}/20_工作台/归档/产能规划_修订版.pptx`,
                `${rootA}/20_工作台/报告/光伏产能规划_v2.pptx`,
              ],
            },
          },
          // 8) s2: 示例宏观周报 (unread + read)
          {
            path: `${rootA}/20_工作台/宏观/示例宏观周报_20261218.md`,
            rel: '20_工作台/宏观/示例宏观周报_20261218.md',
            name: '示例宏观周报_20261218.md',
            kind: 'report',
            owner: { sessionId: 's2', how: 'presented' },
            touchedBy: [{ sessionId: 's2', at: T0 - 50 * MIN, how: 'presented' }],
            lastChangeBy: { sessionId: 's2', at: T0 - 50 * MIN },
            description: 'PMI、社融与利率本周小结（虚构示例）',
            firstSeenAt: T0 - 50 * MIN,
            modifiedAt: T0 - 50 * MIN,
            status: 'unread',
          },
          // 9) s3: 储能电芯成本跟踪 (unread, inside a different folder for folder-exclude test!)
          {
            path: `${rootA}/20_工作台/储能周报/储能电芯报价跟踪.md`,
            rel: '20_工作台/储能周报/储能电芯报价跟踪.md',
            name: '储能电芯报价跟踪.md',
            kind: 'report',
            owner: { sessionId: 's3', how: 'presented' },
            touchedBy: [{ sessionId: 's3', at: T0 - 90 * MIN, how: 'presented' }],
            lastChangeBy: { sessionId: null, at: T0 - 90 * MIN },
            description: '314Ah 与 280Ah 电芯周度示例报价',
            firstSeenAt: T0 - 2 * DAY,
            modifiedAt: T0 - 90 * MIN,
            status: 'unread',
          },
        ],
      }
      const s7Files = []
      for (let i = 1; i <= 12; i += 1) {
        const num = String(i).padStart(2, '0')
        s7Files.push({
          path: `${rootB}/reports/ev/新能源车周度跟踪_${num}.html`,
          rel: `reports/ev/新能源车周度跟踪_${num}.html`,
          name: `新能源车周度跟踪_${num}.html`,
          kind: 'report',
          owner: { sessionId: 's7', how: 'presented' },
          touchedBy: [{ sessionId: 's7', at: T0 - i * 40 * MIN, how: 'presented' }],
          lastChangeBy: { sessionId: 's7', at: T0 - i * 40 * MIN },
          description: `第 ${num} 期虚构上险与订单跟踪报告`,
          firstSeenAt: T0 - i * DAY,
          modifiedAt: T0 - i * 40 * MIN,
          status: 'unread',
        })
      }
      for (let i = 1; i <= 2; i += 1) {
        s7Files.push({
          path: `${rootB}/reports/ev/渗透率模型分析_0${i}.md`,
          rel: `reports/ev/渗透率模型分析_0${i}.md`,
          name: `渗透率模型分析_0${i}.md`,
          kind: 'report',
          owner: { sessionId: 's7', how: 'presented' },
          touchedBy: [{ sessionId: 's7', at: T0 - i * 25 * MIN, how: 'edited' }],
          lastChangeBy: { sessionId: 's6', at: T0 - i * 25 * MIN },
          description: '分价格带渗透率弹性与盈利敏感性测算',
          firstSeenAt: T0 - 5 * DAY,
          modifiedAt: T0 - i * 25 * MIN,
          status: 'updated',
          markedAt: T0 - 2 * DAY,
          changedSections: ['二、分车型结构变化', '四、2027 销量预测'],
        })
      }
      for (let i = 1; i <= 4; i += 1) {
        s7Files.push({
          path: `${rootB}/reports/ev/历史月报归档_0${i}.md`,
          rel: `reports/ev/历史月报归档_0${i}.md`,
          name: `历史月报归档_0${i}.md`,
          kind: 'report',
          owner: { sessionId: 's7', how: 'presented' },
          touchedBy: [{ sessionId: 's7', at: T0 - (10 + i) * DAY, how: 'presented' }],
          lastChangeBy: { sessionId: 's7', at: T0 - (10 + i) * DAY },
          firstSeenAt: T0 - (12 + i) * DAY,
          modifiedAt: T0 - (10 + i) * DAY,
          status: 'read',
          markedAt: T0 - (9 + i) * DAY,
        })
      }
      for (let i = 1; i <= 6; i += 1) {
        s7Files.push({
          path: `${rootB}/drafts/ev_note_0${i}.md`,
          rel: `drafts/ev_note_0${i}.md`,
          name: `ev_note_0${i}.md`,
          kind: 'report',
          owner: { sessionId: 's7', how: 'written' },
          touchedBy: [{ sessionId: 's7', at: T0 - i * 3 * 60 * MIN, how: 'written' }],
          lastChangeBy: { sessionId: 's7', at: T0 - i * 3 * 60 * MIN },
          description: '未显式呈现的中间笔记（不计入待读）',
          firstSeenAt: T0 - i * 3 * 60 * MIN,
          modifiedAt: T0 - i * 3 * 60 * MIN,
          status: 'unread',
          countsForUnread: false,
        })
      }
      for (let i = 1; i <= 4; i += 1) {
        s7Files.push({
          path: `${rootB}/data/sales_2026_q${i}.csv`,
          rel: `data/sales_2026_q${i}.csv`,
          name: `sales_2026_q${i}.csv`,
          kind: 'data',
          owner: { sessionId: 's7', how: 'written' },
          touchedBy: [{ sessionId: 's7', at: T0 - i * DAY, how: 'written' }],
          lastChangeBy: { sessionId: 's7', at: T0 - i * DAY },
          firstSeenAt: T0 - i * DAY,
          modifiedAt: T0 - i * DAY,
          status: 'unread',
        })
      }
      for (let i = 1; i <= 2; i += 1) {
        s7Files.push({
          path: `${rootB}/scripts/ev_plot_0${i}.py`,
          rel: `scripts/ev_plot_0${i}.py`,
          name: `ev_plot_0${i}.py`,
          kind: 'tool',
          owner: { sessionId: 's7', how: 'written' },
          touchedBy: [{ sessionId: 's7', at: T0 - i * 2 * DAY, how: 'written' }],
          lastChangeBy: { sessionId: 's7', at: T0 - i * 2 * DAY },
          firstSeenAt: T0 - i * 2 * DAY,
          modifiedAt: T0 - i * 2 * DAY,
          status: 'read',
        })
      }
      s7Files.push({
        path: `${rootB}/reports/ev/待确认_电池回收简报.md`,
        rel: 'reports/ev/待确认_电池回收简报.md',
        name: '待确认_电池回收简报.md',
        kind: 'report',
        owner: { sessionId: 's7', how: 'command' },
        touchedBy: [{ sessionId: 's7', at: T0 - 2 * 60 * MIN, how: 'command' }],
        lastChangeBy: { sessionId: 's7', at: T0 - 2 * 60 * MIN },
        firstSeenAt: T0 - 2 * 60 * MIN,
        modifiedAt: T0 - 2 * 60 * MIN,
        status: 'unread',
        candidate: true,
      })
      s7Files.push({
        path: `${rootB}/reports/ev/已移动_海外出口专题.pptx`,
        rel: 'reports/ev/已移动_海外出口专题.pptx',
        name: '已移动_海外出口专题.pptx',
        kind: 'report',
        owner: { sessionId: 's7', how: 'presented' },
        touchedBy: [{ sessionId: 's7', at: T0 - 8 * DAY, how: 'presented' }],
        lastChangeBy: { sessionId: null, at: T0 - 3 * DAY },
        firstSeenAt: T0 - 8 * DAY,
        modifiedAt: T0 - 3 * DAY,
        status: 'unread',
        missing: { since: T0 - 3 * DAY, candidates: [`${rootB}/archive/海外出口专题_v2.pptx`] },
      })

      roots[rootB] = {
        root: rootB,
        stateFile: `${rootB}/.talk-pages/reports.json`,
        scanning: false,
        excludeRules: [],
        files: [
          {
            path: `${rootB}/reports/消费电子季度复盘.html`,
            rel: 'reports/消费电子季度复盘.html',
            name: '消费电子季度复盘.html',
            kind: 'report',
            owner: { sessionId: 's6', how: 'presented' },
            touchedBy: [{ sessionId: 's6', at: T0 - 4 * 60 * MIN, how: 'presented' }],
            lastChangeBy: { sessionId: 's6', at: T0 - 4 * 60 * MIN },
            description: '示例季度出货量与毛利率汇总',
            firstSeenAt: T0 - 3 * DAY,
            modifiedAt: T0 - 4 * 60 * MIN,
            status: 'unread',
          },
          ...s7Files,
        ],
      }
    }

    function matchRule(rel, rule) {
      if (rel === null) return false
      if (rule.endsWith('/')) return rel.startsWith(rule)
      return rel === rule
    }

    function serializeRoot(rootState) {
      const files = rootState.files.map((file) => {
        const excludedBy = rootState.excludeRules.find(rule => matchRule(file.rel, rule))
        const countsForUnread = file.countsForUnread === false
          ? false
          : file.kind === 'report'
            && excludedBy === undefined
            && file.missing === undefined
            && file.candidate !== true
        return {
          ...file,
          ...(excludedBy !== undefined ? { excludedBy } : { excludedBy: undefined }),
          countsForUnread,
        }
      }).map((entry) => {
        if (entry.excludedBy === undefined) delete entry.excludedBy
        return entry
      })
      const bySession = {}
      for (const entry of files) {
        const sid = entry.owner.sessionId
        if (!bySession[sid]) bySession[sid] = { total: 0, reports: 0, unread: 0, updated: 0, candidates: 0, pinned: 0 }
        const s = bySession[sid]
        s.total += 1
        if (entry.kind === 'report') s.reports += 1
        if (entry.candidate === true) s.candidates += 1
        if (entry.countsForUnread && entry.status === 'unread') s.unread += 1
        if (entry.countsForUnread && entry.status === 'updated') s.updated += 1
        if (typeof entry.pinnedAt === 'number') s.pinned += 1
      }
      return {
        root: rootState.root,
        stateFile: rootState.stateFile,
        scanning: rootState.scanning,
        excludeRules: [...rootState.excludeRules],
        files,
        bySession,
      }
    }

    function findByPath(filePath) {
      for (const rootState of Object.values(roots)) {
        const idx = rootState.files.findIndex(f => f.path === filePath)
        if (idx >= 0) return { rootState, file: rootState.files[idx], idx }
      }
      return null
    }

    return { roots, serializeRoot, findByPath }
  }
  const reportsMock = buildReportsMock()

  // ---- fetch / EventSource mocks ------------------------------------
  /** '/talk-pages/search' hits, and a switch to make the RPC path fail. */
  const searchRouteCalls = []
  const searchContextCalls = []
  const digestCalls = []
  const searchRouteScopes = []
  const searchSessionCalls = []
  let searchRpcFails = false
  let searchDelayMs = 0
  let searchRouteFails = false
  let searchRouteMessage = 'host search route down'
  const posts = []
  /** Every POST the map makes to dsh-recycle-bin's route. */
  const recycleCalls = []
  /** Simulate the host refusing a move because the session still has work. */
  let recycleBusyFlag = false
  let recycleBusyLeft = 0
  function json(body, status) {
    return Promise.resolve(new Response(JSON.stringify(body), {
      status: status || 200,
      headers: { 'content-type': 'application/json' },
    }))
  }
  window.fetch = function (url, init) {
    const path = String(url)
    if (path.indexOf('dsh-session-recycle-bin/api') >= 0) {
      let body = null
      try { body = JSON.parse(init?.body ?? 'null') } catch { body = null }
      recycleCalls.push(body)
      // Refuse the first move while the flag is on — the host's `session-open`
      // answer for a session that still has work.
      if (recycleBusyFlag && recycleBusyLeft > 0) {
        recycleBusyLeft -= 1
        return json({
          ok: false,
          code: 'session-open',
          message: 'the session still has work in this Harness process: the Agent is running or has queued input',
        }, 409)
      }
      const count = Array.isArray(body?.sessionIds) ? body.sessionIds.length : 1
      return json({ ok: true, trashedCount: count, archivedCount: count, failedCount: 0 })
    }
    if (init && init.method === 'POST') {
      let body = null
      try { body = JSON.parse(init.body) } catch { body = init.body }
      posts.push({ path, body })
      // Behave like the real host: persist card writes into the served state, so
      // a later /talk-pages/state read reflects them (the client refreshes on open).
      if (path.includes('/talk-pages/cards/upsert') && body !== null) {
        Object.assign(payload.cards, body.cards ?? {})
      }
      if (path.includes('/talk-pages/cards/delete') && body !== null) {
        for (const id of body.ids ?? []) delete payload.cards[id]
      }
      if (path.includes('/talk-pages/global') && body !== null && body.global !== undefined) {
        payload.global = body.global
      }
      // ---- reports mutation routes --------------------------------------
      if (path.indexOf('/talk-pages/reports/mark') >= 0) {
        if (Array.isArray(body?.paths)) {
          const touchedRoots = new Set()
          let count = 0
          for (const p of body.paths) {
            const found = reportsMock.findByPath(p)
            if (!found) continue
            found.file.status = body.status
            found.file.markedAt = Date.now()
            if (body.status !== 'updated') delete found.file.changedSections
            touchedRoots.add(found.rootState.root)
            count += 1
          }
          for (const r of touchedRoots) emitSse('reports', { root: r })
          return json({ ok: true, count })
        }
        const found = reportsMock.findByPath(body?.path)
        if (!found) return json({ error: 'not found' }, 404)
        found.file.status = body.status
        found.file.markedAt = Date.now()
        if (body.status !== 'updated') delete found.file.changedSections
        emitSse('reports', { root: found.rootState.root })
        return json({ ok: true, entry: reportsMock.serializeRoot(found.rootState).files[found.idx] })
      }
      if (path.indexOf('/talk-pages/reports/pin') >= 0) {
        const found = reportsMock.findByPath(body?.path)
        if (!found) return json({ error: 'not found' }, 404)
        if (body.pinned === true) found.file.pinnedAt = Date.now()
        else delete found.file.pinnedAt
        emitSse('reports', { root: found.rootState.root })
        return json({ ok: true, entry: reportsMock.serializeRoot(found.rootState).files[found.idx] })
      }
      if (path.indexOf('/talk-pages/reports/note') >= 0) {
        const found = reportsMock.findByPath(body?.path)
        if (!found) return json({ error: 'not found' }, 404)
        if (body.note && String(body.note).trim() !== '') found.file.note = String(body.note)
        else delete found.file.note
        emitSse('reports', { root: found.rootState.root })
        return json({ ok: true, entry: reportsMock.serializeRoot(found.rootState).files[found.idx] })
      }
      if (path.indexOf('/talk-pages/reports/exclude') >= 0) {
        const rootState = reportsMock.roots[String(body?.root ?? '')]
        if (!rootState) return json({ error: 'unknown root' }, 404)
        const rule = String(body?.rule ?? '')
        if (body.on) {
          if (rule && !rootState.excludeRules.includes(rule)) rootState.excludeRules.push(rule)
        } else {
          rootState.excludeRules = rootState.excludeRules.filter(r => r !== rule)
        }
        emitSse('reports', { root: rootState.root })
        return json({ ok: true })
      }
      if (path.indexOf('/talk-pages/reports/assign') >= 0) {
        const found = reportsMock.findByPath(body?.path)
        if (!found) return json({ error: 'not found' }, 404)
        found.file.owner = { sessionId: String(body.sessionId), how: 'assigned' }
        delete found.file.candidate
        emitSse('reports', { root: found.rootState.root })
        return json({ ok: true, entry: reportsMock.serializeRoot(found.rootState).files[found.idx] })
      }
      if (path.indexOf('/talk-pages/reports/dismiss') >= 0) {
        const found = reportsMock.findByPath(body?.path)
        if (!found) return json({ error: 'not found' }, 404)
        found.rootState.files.splice(found.idx, 1)
        emitSse('reports', { root: found.rootState.root })
        return json({ ok: true })
      }
      if (path.indexOf('/talk-pages/reports/relink') >= 0) {
        const found = reportsMock.findByPath(body?.path)
        if (!found) return json({ error: 'not found' }, 404)
        const newPath = String(body.newPath ?? '')
        found.file.movedFrom = found.file.rel ?? found.file.path
        found.file.path = newPath
        const prefix = found.rootState.root.replace(/\\/g, '/') + '/'
        const norm = newPath.replace(/\\/g, '/')
        found.file.rel = norm.startsWith(prefix) ? norm.slice(prefix.length) : null
        found.file.name = norm.split('/').pop() || found.file.name
        delete found.file.missing
        emitSse('reports', { root: found.rootState.root })
        return json({ ok: true, entry: reportsMock.serializeRoot(found.rootState).files[found.idx] })
      }
      if (path.indexOf('/talk-pages/reports/rescan') >= 0) {
        const targets = body?.root && reportsMock.roots[body.root]
          ? [reportsMock.roots[body.root]]
          : Object.values(reportsMock.roots)
        for (const r of targets) emitSse('reports', { root: r.root })
        return json({ ok: true })
      }
      if (path.indexOf('/talk-pages/reports/open') >= 0) {
        const found = reportsMock.findByPath(body?.path)
        if (!found) return json({ error: 'not found' }, 404)
        log('reports.open', { path: body.path, reveal: body.reveal === true })
        if (found.file.status === 'unread' && body.reveal !== true) {
          found.file.status = 'reading'
          found.file.markedAt = Date.now()
          emitSse('reports', { root: found.rootState.root })
        }
        return json({ ok: true, entry: reportsMock.serializeRoot(found.rootState).files[found.idx] })
      }
      if (demoMode === true) {
        try {
          window.localStorage.setItem(globalThis.__demoStateKey ?? 'dsh-talk-pages.demo-state.v1',
            JSON.stringify(payload))
        } catch { /* quota: the board still works this session */ }
      }
      // Host-side fallback for the drawer's full-text search (the client calls
    // this when the shared RPC surface does not answer).
    // Extra hits inside one conversation (asked for with the ＋ button).
    if (path.indexOf('/talk-pages/search-session') >= 0) {
      searchSessionCalls.push({ sessionId: body?.sessionId, query: body?.query })
      return json({
        blocks: [['用 **物理参数** 换算，见 `PX_PER_M`'], ['第二条：*物理量* 走 PX_PER_M']],
        seqs: [42, 43],
      })
    }
    // On-demand digest: the push path refreshes before injecting (hash-aware).
    if (path.indexOf('/talk-pages/digest/ensure') >= 0 || path.indexOf('/talk-pages/digest/refresh') >= 0) {
      digestCalls.push({ sessionId: String(body?.sessionId ?? ''), kind: path.includes('ensure') ? 'ensure' : 'refresh' })
      return json({ sessionId: String(body?.sessionId ?? ''), digest: digests[String(body?.sessionId ?? '')] ?? null })
    }
    // Lazy passage for one hit (hover).
    if (path.indexOf('/talk-pages/search-context') >= 0) {
      searchContextCalls.push({ sessionId: body?.sessionId, seq: body?.seq })
      return json({ lines: ['上文第一行', '上文第二行', '…按 SI 单位换算 Matter.js 的物理参数…', '下文第一行', '下文第二行'] })
    }
    if (path.indexOf('/talk-pages/search') >= 0) {
      if (searchRouteFails) return Promise.resolve(new Response(JSON.stringify({ error: searchRouteMessage }), { status: 500, headers: { 'content-type': 'application/json' } }))
      searchRouteCalls.push(String(body?.query ?? ''))
      searchRouteScopes.push(String(body?.cwd ?? ''))
      const query = String(body?.query ?? '')
      // Grouped shape: one conversation, two matched lines.
      // Two conversations: one spawned by an agent, one yours.
      const items = query.includes('物理') || query.includes('Matter')
        ? [
          { sessionId: 's3', blocks: [['用 **物理参数** 换算，见 \u0060PX_PER_M\u0060 与 [文档](https://x)']], seqs: [42], roles: ['user'] },
          { sessionId: 's1', blocks: [['…物理引擎参数换算…']], seqs: [7], roles: ['agent'] },
        ]
        : []
      if (searchDelayMs > 0) {
        return new Promise((resolve) => {
          setTimeout(() => { resolve(new Response(JSON.stringify({ items, hasMore: false }), { status: 200, headers: { 'content-type': 'application/json' } })) }, searchDelayMs)
        })
      }
      return json({ items, hasMore: false })
    }
    // The card body is the user's last message now, not an LLM digest.
      if (path.indexOf('/talk-pages/last-user') >= 0) {
        const texts = {}
        for (const sessionId of body?.sessionIds ?? []) {
          texts[sessionId] = userMessages[sessionId] ?? '你最后说的那句话'
        }
        if (previewDelayMs <= 0) return json({ texts })
        return new Promise((resolve) => {
          setTimeout(() => { resolve(new Response(JSON.stringify({ texts }), { status: 200, headers: { 'content-type': 'application/json' } })) }, previewDelayMs)
        })
      }
      return json({ ok: true })
    }
    if (path.indexOf('/talk-pages/state') >= 0) return json(payload)
    if (path.indexOf('/talk-pages/reports') >= 0) {
      const parsed = new URL(path, location.origin)
      const rootParam = parsed.searchParams.get('root') ?? ''
      const rootState = reportsMock.roots[rootParam]
      if (!rootState) {
        return json({ error: 'root not tracked' }, 404)
      }
      return json(reportsMock.serializeRoot(rootState))
    }
    if (path.indexOf('/talk-pages/defaults') >= 0) {
      return json({ model: { provider: 'deepseek', model: 'deepseek-v4-pro' }, preset: 'standard' })
    }
    // Host-side fallback for the drawer's full-text search (the client calls
    // this when the shared RPC surface does not answer).
    // On-demand digest: the push path refreshes before injecting (hash-aware).
    if (path.indexOf('/talk-pages/digest/ensure') >= 0 || path.indexOf('/talk-pages/digest/refresh') >= 0) {
      digestCalls.push({ sessionId: String(body?.sessionId ?? ''), kind: path.includes('ensure') ? 'ensure' : 'refresh' })
      return json({ sessionId: String(body?.sessionId ?? ''), digest: digests[String(body?.sessionId ?? '')] ?? null })
    }
    // Lazy passage for one hit (hover).
    if (path.indexOf('/talk-pages/search-context') >= 0) {
      searchContextCalls.push({ sessionId: body?.sessionId, seq: body?.seq })
      return json({ lines: ['上文第一行', '上文第二行', '…按 SI 单位换算 Matter.js 的物理参数…', '下文第一行', '下文第二行'] })
    }
    if (path.indexOf('/talk-pages/search') >= 0) {
      if (searchRouteFails) return Promise.resolve(new Response(JSON.stringify({ error: searchRouteMessage }), { status: 500, headers: { 'content-type': 'application/json' } }))
      searchRouteCalls.push(String(body?.query ?? ''))
      searchRouteScopes.push(String(body?.cwd ?? ''))
      const query = String(body?.query ?? '')
      // Grouped shape: one conversation, two matched lines.
      const items = query.includes('物理') || query.includes('Matter')
        ? [{
          sessionId: 's3',
          blocks: [
            ['…按 SI 单位换算 Matter.js 的物理参数…'],
            ['…物理量单位统一走 PX_PER_M…'],
          ],
          seqs: [42, 43],
        }]
        : []
      return json({ items, hasMore: false })
    }
    // The card body is the user's last message now, not an LLM digest.
    if (path.indexOf('/talk-pages/last-user') >= 0) {
      const texts = {}
      for (const sessionId of body?.sessionIds ?? []) {
        texts[sessionId] = userMessages[sessionId] ?? '你最后说的那句话'
      }
      return json({ texts })
    }
    return json({})
  }
  window.EventSource = class EventSourceStub {
    constructor(url) {
      this.url = url
      this._listeners = new Map()
      eventSources.push(this)
    }
    addEventListener(type, fn) {
      let list = this._listeners.get(type)
      if (!list) { list = []; this._listeners.set(type, list) }
      list.push(fn)
    }
    _dispatch(type, event) {
      for (const fn of this._listeners.get(type) ?? []) {
        try { fn(event) } catch { /* ignore listener error */ }
      }
    }
    close() {
      const idx = eventSources.indexOf(this)
      if (idx >= 0) eventSources.splice(idx, 1)
    }
  }

  // ---- fake cordis context --------------------------------------------
  const registered = {}
  /** `main` entries by key — the map is one now, like the recycle bin's page. */
  const panels = {}
  const remoteListeners = new Map()
  let selectedPanel = null
  /** The fake shell's sidebar: the map folds it away while it is open. */
  let sidebarCollapsed = false
  /** Lets the probe simulate a preset RPC that answers nothing (real failure). */
  let presetsFail = false
  const ctx = {
    sessions: {
      // ctx.sessions.list is itself the list surface (getSnapshot/subscribe).
      list: {
        getSnapshot: () => sessionsState,
        subscribe: () => () => {},
      },
      open: (id) => { log('openSession', id) },
    },
    workspaces: { list: { getSnapshot: () => workspacesState, subscribe: () => () => {} } },
    connection: {
      // The real unary RPC face: rpc.call(channel, endpoint, { args }) → { ok, value }.
      rpc: {
        call: (channel, endpoint, payload) => {
          log('rpc.call', { channel, endpoint, args: payload?.args })
          if (endpoint === 'session/create') {
            const request = payload?.args?.request ?? {}
            spawnCount += 1
            const sessionId = 's-spawn-' + spawnCount
            sessionRows[sessionId] = session(sessionId, '连线新建的对话', { updatedAt: Date.now() })
            const workspace = workspaceList.find(item => item.workspaceId === request.workspaceId)
            if (workspace !== undefined) workspace.sessionIds = [...workspace.sessionIds, sessionId]
            sessionsState = { ids: Object.keys(sessionRows), byId: { ...sessionRows } }
            workspacesState = buildWorkspaces()
            sync()
            log('rpc.create', request)
            return Promise.resolve({ ok: true, value: { sessionId } })
          }
          if (endpoint === 'session/search') {
            if (searchRpcFails) {
              return Promise.resolve({ ok: false, error: { code: 'gateway/unavailable', message: 'rpc surface unavailable' } })
            }
            const query = String(payload?.args?.request?.query ?? '')
            log('rpc.search', { query })
            // Fixture: the word appears in a conversation that is NOT on the map.
            const hits = query.includes('物理') || query.includes('Matter')
              ? [{ sessionId: 's3', blocks: [['用 **物理参数** 换算']] }]
              : []
            return Promise.resolve({ ok: true, value: { items: hits, hasMore: false } })
          }
          if (endpoint === 'session/prompt') {
            log('rpc.prompt', payload?.args?.request)
            return Promise.resolve({ ok: true, value: { accepted: true } })
          }
          if (endpoint === 'workspace/create') {
            log('rpc.workspaceCreate', payload?.args?.request)
            return Promise.resolve({ ok: true, value: { workspace: { workspaceId: 'ws-created' }, created: true } })
          }
          if (endpoint === 'workspace/rename') {
            const request = payload?.args?.request ?? {}
            const workspace = workspaceList.find(item => item.workspaceId === request.workspaceId)
            if (workspace !== undefined) workspace.title = request.title
            workspacesState = buildWorkspaces()
            sync()
            return Promise.resolve({ ok: true, value: { workspaceId: request.workspaceId, title: request.title } })
          }
          if (endpoint === 'session/rename') {
            const request = payload?.args?.request ?? {}
            const row = sessionRows[request.sessionId]
            if (row !== undefined) sessionRows[request.sessionId] = { ...row, displayTitle: request.title }
            sessionsState = { ids: Object.keys(sessionRows), byId: { ...sessionRows } }
            sync()
            return Promise.resolve({ ok: true, value: { title: request.title, seq: 1 } })
          }
          return Promise.resolve({ ok: false, error: { code: 'gateway/bad-request', message: 'unknown endpoint ' + String(endpoint) } })
        },
      },
      api: {
      // RPC results, not HTTP responses: `{ result: { ok, value } }`.
      llm: { models: () => Promise.resolve({ result: { ok: true, value: { groups: [
        { id: 'deepseek', name: 'DeepSeek', models: [{ id: 'deepseek-v4-pro', name: 'V4 Pro' }] },
      ] } } }) },
      agentPresets: { list: () => presetsFail
        ? Promise.reject(new Error('preset rpc unavailable'))
        : Promise.resolve({ result: { ok: true, value: { presets: [
          { id: 'standard', name: '标准模式' }, { id: 'cordis', name: '创造模式' },
        ] } } }) },
      workspace: { create: () => Promise.resolve({ result: { ok: true, value: { workspace: { workspaceId: 'ws-new' } } } }) },
      },
    },
    uiWorkspace: {
      openSession: (id) => log('ui.openSession', id),
      startSession: (workspaceId, options) => log('ui.startSession', { workspaceId, options }),
      forkSession: () => Promise.resolve('s-fork'),
      // The shipped pin: flipping it must come back through workspaces.list.
      pinSession: (sessionId) => {
        log('ui.pinSession', sessionId)
        if (!pinnedSessionIds.includes(sessionId)) pinnedSessionIds = [...pinnedSessionIds, sessionId]
        workspacesState = buildWorkspaces()
        sync()
        return Promise.resolve({ ok: true })
      },
      unpinSession: (sessionId) => {
        log('ui.unpinSession', sessionId)
        pinnedSessionIds = pinnedSessionIds.filter(id => id !== sessionId)
        workspacesState = buildWorkspaces()
        sync()
        return Promise.resolve({ ok: true })
      },
      archiveSession: (sessionId, options) => {
        log('ui.archiveSession', { sessionId, options })
        archivedSessionIds = [...archivedSessionIds, sessionId]
        workspacesState = buildWorkspaces()
        sync()
        return Promise.resolve()
      },
      unarchiveSession: (sessionId) => {
        log('ui.unarchiveSession', sessionId)
        archivedSessionIds = archivedSessionIds.filter(id => id !== sessionId)
        workspacesState = buildWorkspaces()
        sync()
        return Promise.resolve()
      },
    },
    // Panel navigation: the map registers a `main` entry and selects it here,
    // exactly like the recycle bin / Plugins page do in the real shell.
    layout: {
      selectPanel(panelId) {
        if (panelId !== null && panels[panelId] === undefined) {
          throw new Error(`selectPanel: no main entry registered for ${panelId}`)
        }
        selectedPanel = panelId
        sync()
      },
      toggleSidebar() {
        sidebarCollapsed = !sidebarCollapsed
        log('layout.toggleSidebar', { collapsed: sidebarCollapsed })
        sync()
      },
    },
    effect(fn) { const dispose = fn(); return typeof dispose === 'function' ? dispose : () => {} },
    slots: {
      inject(_name, callback) { callback() },
      register(descriptor, component) {
        registered[descriptor.name] = { descriptor, component }
        if (descriptor.name === 'main' && typeof descriptor.key === 'string') panels[descriptor.key] = component
        return () => {
          delete registered[descriptor.name]
          if (descriptor.name === 'main') delete panels[descriptor.key]
        }
      },
    },
    get(name) { return ctx[name] },
    inject() {},
    // The Host event stream: api-session/error is what the red lamp reads.
    remote: {
      $on(event, listener) {
        remoteListeners.set(event, listener)
        return () => { remoteListeners.delete(event) }
      },
    },
  }

  const logEntries = []
  function log(kind, detail) {
    logEntries.push({ kind, detail })
    console.log('[harness]', kind, detail)
  }

  // ---- mount -----------------------------------------------------------
  let root = null
  const props = {
    useSessions: (select) => select ? select(sessionsState) : sessionsState,
    useWorkspaces: (select) => select ? select(workspacesState) : workspacesState,
    useSessionStatus: (select) => select ? select(statusById) : statusById,
  }

  function sync() {
    const MapPanel = panels['talk-pages']
    const Toggle = registered['sidebar.footer.action']?.component
    if (root === null) {
      root = ReactDOM.createRoot(document.getElementById('host'))
    }
    const h = React.createElement
    // A miniature shell: sidebar column (with this plugin's footer action, which
    // is how the map learns whether the sidebar is already a rail) + main column.
    root.render(h('div', { style: { display: 'flex', height: '100vh', minHeight: 0 } },
      h('div', {
        'data-harness-sidebar': sidebarCollapsed ? 'rail' : 'wide',
        style: {
          flex: 'none',
          width: sidebarCollapsed ? 56 : 220,
          borderRight: '1px solid #33363d',
          display: 'flex',
          flexDirection: 'column',
          justifyContent: 'flex-end',
          padding: 8,
          boxSizing: 'border-box',
          background: '#1f2126',
        },
      }, Toggle === undefined ? null : h(Toggle, { wide: !sidebarCollapsed })),
      h('div', { style: { flex: 1, minWidth: 0, position: 'relative', display: 'flex', flexDirection: 'column' } },
        selectedPanel === 'talk-pages' && MapPanel !== undefined
          ? h(MapPanel, props)
          : h('div', {
              'data-harness-placeholder': 'conversation',
              style: { padding: 24, fontSize: 13, color: '#8b90a0' },
            }, '会话（占位）')),
    ))
  }

  window.__harness = {
    boot() {
      const entry = registry['dsh-talk-pages']
      if (entry === undefined) throw new Error('client.js did not reach __ModuleLoader__')
      const moduleExports = entry.factory((id) => {
        if (id === 'react') return React
        if (id === 'react-dom') return ReactDOM
        if (id === 'react/jsx-runtime' || id === 'react/jsx-dev-runtime') return jsxRuntime
        if (id === 'react-dom/client') return { createRoot: ReactDOM.createRoot }
        throw new Error(`harness has no module ${id}`)
      })
      moduleExports.apply(ctx)
      sync()
      // The overlay subscribes to the map-ui store; the plugin's own hotkey
      // (alt+F) is the supported way to open it, so drive that.
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'F', code: 'KeyF', altKey: true, bubbles: true }))
      return { registered: Object.keys(registered), panels: Object.keys(panels), selectedPanel }
    },
    sync,
    posts,
    log: logEntries,
    state: () => payload,
    getRoot: () => root,
    panelState: () => ({ selectedPanel }),
    /** Every dsh-recycle-bin POST the map made (delete path). */
    recycleCalls: () => recycleCalls.slice(),
    /** Refuse the next N moves with session-open (1 = only the first). */
    recycleBusy(on, times = 1) {
      recycleBusyFlag = on
      recycleBusyLeft = on ? times : 0
    },
    pinned: () => pinnedSessionIds.slice(),
    archived: () => archivedSessionIds.slice(),
    /** Test hook: put a session in the archive as the sidebar would. */
    archive(sessionId) {
      archivedSessionIds = [...archivedSessionIds, sessionId]
      workspacesState = buildWorkspaces()
      sync()
    },
    /** What the fake shell's sidebar looks like right now. */
    sidebarState: () => ({
      collapsed: sidebarCollapsed,
      width: document.querySelector('[data-harness-sidebar]')?.getBoundingClientRect().width ?? 0,
      toggles: logEntries.filter(entry => entry.kind === 'layout.toggleSidebar').length,
    }),
    /** Pretend this conversation just sent a message: bump its stamp + re-render. */
    touch(sessionId) {
      if (sessionRows[sessionId] === undefined) throw new Error(`unknown session ${sessionId}`)
      sessionRows[sessionId] = { ...sessionRows[sessionId], updatedAt: Date.now() }
      sessionsState = { ids: Object.keys(sessionRows), byId: { ...sessionRows } }
      sync()
    },
    /** 'fail' = the preset RPC rejects (a cold boot / unavailable build). */
    setPresetsMode(mode) {
      presetsFail = mode === 'fail'
    },
    /**
     * A whole new WORKSPACE appears (the user imported a session in a fresh cwd).
     * The map has no folder for it, so the auto-sync on open has to create one.
     */
    addWorkspace(workspaceId, title, sessionId, sessionTitle) {
      sessionRows[sessionId] = session(sessionId, sessionTitle, { updatedAt: Date.now() })
      workspaceList.push({ workspaceId, title, path: 'D:/Projects/' + workspaceId, sessionIds: [sessionId] })
      sessionsState = { ids: Object.keys(sessionRows), byId: { ...sessionRows } }
      workspacesState = buildWorkspaces()
      sync()
    },
    /** A brand-new session lands in this workspace (no card yet). */
    addSession(workspaceId, sessionId, title) {
      sessionRows[sessionId] = session(sessionId, title, { updatedAt: Date.now() })
      const workspace = workspaceList.find(item => item.workspaceId === workspaceId)
      if (workspace === undefined) throw new Error(`unknown workspace ${workspaceId}`)
      workspace.sessionIds = [...workspace.sessionIds, sessionId]
      sessionsState = { ids: Object.keys(sessionRows), byId: { ...sessionRows } }
      workspacesState = buildWorkspaces()
      sync()
    },
    /**
     * Repaint the session list every 150ms, the way a running turn keeps the
     * shell updating. Used to prove the card-body request is not starved by that
     * churn (a debounce restarted by every change would never fire).
     */
    churn(on) {
      if (churnTimer !== undefined) {
        clearInterval(churnTimer)
        churnTimer = undefined
      }
      if (!on) return
      churnTimer = setInterval(() => {
        sessionRows.s8 = { ...sessionRows.s8, updatedAt: Date.now() }
        sessionsState = { ids: Object.keys(sessionRows), byId: { ...sessionRows } }
        sync()
      }, 150)
    },
    /** Make the card-body route slow, to prove the local cache paints first. */
    slowPreviews(ms) {
      previewDelayMs = ms
    },
    /** Raise the Host's api-session/error for one session (the red lamp). */
    raiseError(sessionId) {
      remoteListeners.get('api-session/error')?.(sessionId, 'boom')
    },
    /**
     * Flip a session's running flag. Proves the map's OWN "finished while the map
     * was up" tracking — this harness never sets completionUnread by itself.
     */
    setRunning(sessionId, running) {
      const next = new Map(statusById)
      const fact = { ...(next.get(sessionId) ?? {}) }
      if (running) fact.running = true
      else delete fact.running
      next.set(sessionId, fact)
      statusById = next
      sessionRows[sessionId] = { ...sessionRows[sessionId], running, updatedAt: Date.now() }
      sessionsState = { ids: Object.keys(sessionRows), byId: { ...sessionRows } }
      sync()
    },
    /**
     * The user opened this session from somewhere else (a desktop notification,
     * the sidebar): the shell marks the completion read and clears the status
     * bit — the map must stop showing its own 待查看 mark.
     */
    /**
     * The shell flags a completion as unread (what a real deployment does when a
     * run ends while the conversation is not on screen).
     */
    hostUnread(sessionId) {
      const next = new Map(statusById)
      const fact = { ...(next.get(sessionId) ?? {}) }
      fact.completionUnread = true
      next.set(sessionId, fact)
      statusById = next
      sync()
    },
    /**
     * The shell reports the completion as "not unread" WITHOUT ever flagging it —
     * what a real deployment does when the conversation is still the main view
     * (the map is covering it). This used to kill our lamp.
     */
    hostNotUnread(sessionId) {
      const next = new Map(statusById)
      const fact = { ...(next.get(sessionId) ?? {}) }
      fact.completionUnread = false
      next.set(sessionId, fact)
      statusById = next
      sync()
    },
    notificationJump(sessionId) {
      const next = new Map(statusById)
      const fact = { ...(next.get(sessionId) ?? {}) }
      delete fact.running
      fact.completionUnread = false
      next.set(sessionId, fact)
      statusById = next
      sessionRows[sessionId] = { ...sessionRows[sessionId], running: false }
      sessionsState = { ids: Object.keys(sessionRows), byId: { ...sessionRows } }
      sync()
    },
    /** Make the connection RPC path fail, forcing the Host-route fallback. */
    failSearchRpc(fail) {
      searchRpcFails = fail === true
    },
    slowSearch(ms) {
      searchDelayMs = Number(ms) || 0
    },
    failSearchRoute(fail) {
      searchRouteFails = fail === true
    },
    /** Make the route answer with a specific message (e.g. index disabled). */
    searchRouteError(text) {
      searchRouteMessage = String(text)
    },
    searchRouteCalls() {
      return searchRouteCalls.slice()
    },
    /** The cwd scope of each search request ('' = global). */
    searchRouteScopes() {
      return searchRouteScopes.slice()
    },
    /** Which hits asked for their passage (hover), and when. */
    digestCalls() { return [...digestCalls] },
    searchContextCalls() {
      return searchContextCalls.slice()
    },
    /** Which conversations asked for their extra hits (the ＋ button). */
    searchSessionCalls() {
      return searchSessionCalls.slice()
    },
    /** Page tab bar exactly as rendered (id, title, count, active). */
    pageTabs() {
      return [...document.querySelectorAll('[data-talkmap-page-tab]')].map(el => ({
        id: el.getAttribute('data-talkmap-page-tab'),
        title: el.querySelector('[class*="pageTabTitle"]')?.textContent ?? '',
        count: Number(el.querySelector('[class*="pageTabCount"]')?.textContent ?? '0'),
        active: el.getAttribute('data-talkmap-page-active') === 'true',
      }))
    },
    /** The canvas global as served back to the client (boxes/pages/snap). */
    globalState() { return payload.global },
    /** Toggle light/dark mode the exact way DSH's ThemePresenter does. */
    setDark(dark) {
      if (dark) document.body.setAttribute('data-ds-dark-theme', '')
      else document.body.removeAttribute('data-ds-dark-theme')
    },
    /** Emit a mock SSE `reports` event for one workspace root. */
    emitReports(rootPath) {
      emitSse('reports', { root: rootPath })
    },
    /** Mutate a report entry directly in the mock (simulating a watcher/host update). */
    touchReport(filePath, patch) {
      const found = reportsMock.findByPath(filePath)
      if (!found) throw new Error('unknown report path ' + filePath)
      Object.assign(found.file, patch)
      emitSse('reports', { root: found.rootState.root })
    },
    /** Click a page tab by id (what a user does with the mouse). */
    openPage(pageId) {
      const tab = document.querySelector(`[data-talkmap-page-tab="${pageId}"]`)
      if (tab === null) throw new Error(`no page tab ${pageId}`)
      tab.click()
    },
    nodeBoxes() {
      const out = { cards: {}, frames: {} }
      for (const el of document.querySelectorAll('.react-flow__node')) {
        const id = el.getAttribute('data-id')
        const r = el.getBoundingClientRect()
        const box = { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) }
        if (id && id.startsWith('frame-')) out.frames[id.slice(6)] = box
        else if (id) out.cards[id] = box
      }
      return out
    },
  }
})()
