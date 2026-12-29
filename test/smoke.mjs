/**
 * 冒烟测试：不联网也能验证「装上去到底能不能转」。
 *
 * 覆盖四层，每层失败都会在真实客户端里表现成不同的症状，所以分开测：
 *   1) 产物形状    —— dist/index.js 导出 name/inject/apply；dist/client.js 能被加载器展开
 *   2) 数据面      —— 东财直连真实取一次 600519（唯一需要网络的用例，失败只警告）
 *   3) 7 步链路    —— 用 mock 模型跑完整链路，验证每一步都真的被调用、都落了盘
 *   4) 面板入口    —— 客户端注册了 sidebar.panellist 与 main 两个槽位
 *
 * 运行：node test/smoke.mjs
 */
import { mkdtemp, rm, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import assert from 'node:assert/strict'

const results = []
function check(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => { results.push({ name, ok: true }) })
    .catch(error => { results.push({ name, ok: false, error: error.message }) })
}

/* ── 1. 宿主产物 ─────────────────────────────────────────────────────────── */

const home = await mkdtemp(join(tmpdir(), 'huashan-smoke-'))
process.env.DSH_HOME = home

const host = await import('../dist/index.js')
await check('宿主产物导出 name/inject/apply', () => {
  assert.equal(host.name, 'huashan-lungu')
  assert.deepEqual(host.inject, ['tools'])
  assert.equal(typeof host.apply, 'function')
})

/* ── mock 上下文 ─────────────────────────────────────────────────────────── */

const tools = []
const routes = []
const sections = []
const promptCalls = []

function makeLlm(answer = '这是一段 mock 分析结论。') {
  const calls = []
  return {
    calls,
    listProviders: async () => ['mock'],
    listModels: async () => ['mock-flash'],
    stream: async function* (request) {
      calls.push(request)
      yield { type: 'text-delta', text: answer }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }
}

const llm = makeLlm()
const ctx = {
  tools: {
    register(definition) { tools.push(definition); return () => {} },
    definitions() { return tools.map(item => ({ name: item.name })) },
    async execute({ calls }) {
      // MCP 通道：这里模拟一个返回行情的服务，用于验证 MCP 数据源分支
      return { results: calls.map(() => ({ result: { isError: false, value: { data: [{ currentPrice: 1472.36, name: '贵州茅台', pe: 21.4 }] } } })) }
    },
  },
  get(name) {
    if (name === 'llm') return llm
    if (name === 'connection') return { fetch: { register(route) { routes.push(route); return () => {} } } }
    if (name === 'systemPrompt') return { section(input) { sections.push(input) } }
    if (name === 'mcpManager') return { register() { return () => {} }, list() { return [] }, async restart() {} }
    if (name === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'mock', model: 'mock-flash' }) }
    return undefined
  },
  effect(fn) { return fn() },
  inject(_deps, callback) { promptCalls.push(_deps) },
  on() {},
}

await check('apply 能完成装配（工具/路由/提示词）', async () => {
  await host.apply(ctx, { sourceOrder: ['em'] })
  assert.ok(tools.length >= 4, `工具应至少 4 个，实际 ${tools.length}`)
  assert.ok(routes.length >= 8, `路由应至少 8 条，实际 ${routes.length}`)
})

await check('四个工具定义形状正确（register 要求 output.render）', () => {
  const names = tools.map(item => item.name)
  for (const expected of ['huashan_status', 'huashan_analyze', 'huashan_quote', 'huashan_masters']) {
    assert.ok(names.includes(expected), `缺少工具 ${expected}`)
  }
  for (const item of tools) {
    assert.equal(typeof item.description, 'string')
    assert.equal(item.parameters.type, 'object')
    assert.equal(typeof item.output.render, 'function')
    assert.equal(typeof item.output.schema, 'object')
    assert.equal(typeof item.execute, 'function')
  }
})

await check('提示词注入被调用（systemPrompt 分区）', () => {
  // 正文在 `text`。老版本写成 `content`：段注册成功但正文是 undefined，
  // 真跑一轮会在 renderPrompt 里炸。这里读 text，读不到才算「没注入」。
  const content = sections.map(item => item.text || '').join('\n')
  if (content === '') {
    // 精简 profile 里 systemPrompt 可能不存在，此时应订阅而不是静默丢弃
    assert.ok(promptCalls.some(deps => deps.includes('systemPrompt')), '应通过 inject 订阅 systemPrompt')
    return
  }
  assert.ok(content.includes('华山论股'))
  assert.ok(content.includes('huashan_analyze'))
  assert.ok(content.includes('不构成投资建议'))
})

/* ── 2. 数据面（真实网络，失败只警告） ───────────────────────────────────── */

/* /settings 同时有 GET 与 POST 两条路由。路由表若拿 path 当唯一键，
   后插入的 POST 会把 GET 顶掉，面板「设置」页永远拿到「方法不允许」。
   这条断言就是钉住那个回归的。 */
await check('同一路径只注册一条路由，方法合并', async () => {
  const settingsRoutes = routes.filter(item => item.path.endsWith('/settings'))
  assert.ok(settingsRoutes.length === 1, `同一路径应只有 1 条（宿主会拒绝重复注册），实际 ${settingsRoutes.length}`)
  const route = settingsRoutes[0]
  assert.ok(route.methods.includes('GET') && route.methods.includes('POST'), `方法应含 GET 与 POST，实际 ${route.methods.join(',')}`)
  const response = await route.fetch(new Request('http://localhost/api/dsh-huashan-lungu/settings'))
  const body = await response.json()
  assert.equal(body.ok, true, JSON.stringify(body).slice(0, 200))
  assert.ok(body.value.effective, '设置里应带生效配置')
})

await check('短线诊股按规则分层，缺量能不猜', async () => {
  // 构造一段确定性的日线：60 天缓慢上行，最后一天 100。
  const close = []
  for (let i = 0; i < 61; i += 1) close.push(80 + i * 0.33)
  const series = { date: close.map((_, i) => `2026-09-${String((i % 28) + 1).padStart(2, '0')}`), close, volume: close.map(() => null) }
  const ma = window => {
    const slice = close.slice(close.length - window)
    return slice.reduce((sum, item) => sum + item, 0) / window
  }
  const data = {
    code: '600519',
    name: '测试股',
    quote: { code: '600519', name: '测试股', price: close[close.length - 1], changePct: 0.42, open: null, high: null, low: null, prevClose: null, turnover: null, pe: null, pb: null, marketCap: null, industry: null, fetchedAt: '2026-11-30T00:00:00.000Z', source: 'em' },
    technical: {
      summary: {
        lastDate: '2026-11-30', lastClose: close[close.length - 1], changePct5d: 1.2, changePct20d: 3.4,
        ma5: ma(5), ma20: ma(20), ma60: ma(60), rsi14: 62.5, macdDiff: 1.2, macdDea: 1.0, macdHist: 0.2,
        latestVolume: null, volumeMa5: null, volumeMa20: null, volumeRatioVs20d: null, trend: '多头排列',
      },
      series,
    },
    finance: [], sentiment: null, news: [],
    sources: { quote: 'em', technical: 'em' },
    warnings: [],
  }
  const report = host.buildShortReport(data)
  assert.equal(report.trend.label, '多头排列', `趋势判定错：${report.trend.label}`)
  assert.ok(report.stage.posPct > 90, `位置应在区间上沿，实际 ${report.stage.posPct}`)
  assert.equal(report.volume.available, false, '没有成交量时量能不能声称可用')
  assert.ok(report.volume.note.includes('不含成交量'), `量能说明未如实：${report.volume.note}`)
  assert.ok(report.levels.length > 0, '关键价位为空')
  assert.ok(report.plan.length > 0, '观察计划为空')
  assert.ok(report.levels.every(item => item.value > 0), '价位出现非正值')
  assert.ok(report.warnings.some(item => item.includes('量能')), '量能缺失未进 warnings')
  // 区间带结构：覆盖全部原始价位，low ≤ high，且按价位降序
  assert.ok(Array.isArray(report.zones) && report.zones.length > 0, '应带出区间带 zones')
  assert.equal(report.zones.reduce((sum, zone) => sum + zone.members.length, 0), report.levels.length, '区间带应覆盖全部价位')
  report.zones.forEach(zone => {
    assert.ok(zone.low <= zone.high && zone.low > 0, `区间带上下沿错：${zone.low}–${zone.high}`)
    assert.ok(Array.isArray(zone.members) && zone.members.length > 0, '区间带缺少成员')
  })
  for (let i = 1; i < report.zones.length; i += 1) {
    assert.ok(report.zones[i - 1].high >= report.zones[i].high, '区间带应按价位降序')
  }

  // K 线：没有开高低时必须退回收盘价折线，不能拿 close 冒充开盘价去拼蜡烛
  assert.ok(report.kline && report.kline.bars.length === 61, `应带出日 K，实际 ${report.kline?.bars?.length}`)
  assert.equal(report.kline.mode, 'close', '缺 OHLC 时应降级为 close 模式')
  assert.ok(report.kline.note && report.kline.note.includes('收盘价'), '降级原因应写明')
  assert.equal(report.kline.bars[0].open, null, '缺 OHLC 时 open 必须是 null')
  const tailBar = report.kline.bars[report.kline.bars.length - 1]
  assert.ok(Math.abs(tailBar.close - close[close.length - 1]) < 0.001, 'K 线收盘价应与原序列一致')
  assert.ok(typeof tailBar.ma5 === 'number' && typeof tailBar.ma20 === 'number' && typeof tailBar.ma60 === 'number', '均线应随 K 线带出')
})

await check('相近价位合并成区间带，跨现价的带记为争夺区', () => {
  // 61 天匀速上行到 99.8：MA5≈99.14、MA20≈96.67、MA60≈90.07；整数关口 95 / 100 都在 5% 内
  const close = []
  for (let i = 0; i < 61; i += 1) close.push(80 + i * 0.33)
  const series = { date: close.map((_, i) => `2026-09-${String((i % 28) + 1).padStart(2, '0')}`), close, volume: close.map(() => null) }
  const ma = window => {
    const slice = close.slice(close.length - window)
    return slice.reduce((sum, item) => sum + item, 0) / window
  }
  const last = close.length - 1
  const report = host.buildShortReport({
    code: '600519',
    name: '合并测试',
    quote: null,
    technical: {
      summary: {
        lastDate: series.date[last], lastClose: close[last], changePct5d: null, changePct20d: null,
        ma5: ma(5), ma20: ma(20), ma60: ma(60), rsi14: null, macdDiff: null, macdDea: null, macdHist: null,
        latestVolume: null, volumeMa5: null, volumeMa20: null, volumeRatioVs20d: null, trend: '多头排列',
      },
      series,
    },
    finance: [], sentiment: null, news: [], sources: { technical: 'em' }, warnings: [],
  })

  assert.equal(report.levels.length, 6, `应有 6 个原始价位，实际 ${report.levels.length}`)
  // 100 元关口(0.16%)、60 日高点 99.8、MA5 99.14 相距都不到现价 0.8% → 收成一条带
  const head = report.zones[0]
  assert.equal(head.members.length, 3, `最近价的 3 个价位应并成一条带，实际 ${head.members.map(item => item.label).join('/')}`)
  assert.equal(head.kind, 'contested', '同时含压力(关口/高点)与支撑(MA5)且跨现价，应记为争夺区')
  assert.ok(Math.abs(head.high - 100) < 0.01 && Math.abs(head.low - ma(5)) < 0.01, `带上下沿应取最高/最低成员，实际 ${head.low}–${head.high}`)
  assert.ok(head.label.includes('MA5') && head.label.includes('60 日高点'), `名称应列出成员：${head.label}`)
  assert.ok(head.note && head.note.includes('3 个价位') && head.note.includes('带宽'), `应写明合并原因与带宽：${head.note}`)
  // MA20 96.67 / 95 关口 / MA60 90.07 相互远离，各自成单价位
  assert.equal(report.zones.length, 4, `应剩 4 条区间带，实际 ${report.zones.length}`)
  for (const zone of report.zones.slice(1)) {
    assert.equal(zone.members.length, 1, `${zone.label} 不该被合并`)
    assert.equal(zone.note, null, '单价位不应带合并说明')
    assert.equal(zone.low, zone.high, '单价位 low 应等于 high')
    assert.notEqual(zone.kind, 'contested', '单价位不应是争夺区')
  }

  // 各窗口的阈值口径：键是实际参与计算的天数，30/60/120 里超出数据的落到实际根数（61）
  assert.deepEqual(Object.keys(report.zoneSets).sort(), ['30', '60', '61'], '61 根数据应有 30/60/61 三份窗口')
  assert.deepEqual(report.zoneSets['60'].zones, report.zones, '默认 zones 应取 60 日窗口那一份')
  for (const key of Object.keys(report.zoneSets)) {
    const set = report.zoneSets[key]
    assert.equal(set.window, Number(key), '窗口键应与 window 字段一致')
    assert.equal(set.zones.length > 0, true, `${key} 日窗口应有区间带`)
    assert.ok(set.amplitude > 0 && set.amplitudePct > 0, `${key} 日窗口应给出振幅`)
    assert.ok(Math.abs(set.gapPct - set.amplitudePct * 0.05) < 0.02, `间距阈值应为振幅 5%：${set.gapPct} vs ${set.amplitudePct}`)
    assert.ok(Math.abs(set.spanPct - set.amplitudePct * 0.15) < 0.05, `带宽阈值应为振幅 15%：${set.spanPct}`)
  }
  // 匀速上行：窗口越长振幅越大，阈值越宽
  assert.ok(report.zoneSets['61'].amplitude > report.zoneSets['30'].amplitude, '长窗口振幅应不小于短窗口')
  assert.ok(report.zoneSets['61'].gapPct >= report.zoneSets['30'].gapPct, '长窗口合并阈值应更宽')
})

await check('区间带阈值随窗口振幅缩放', () => {
  const levels = [
    { label: 'A', value: 100, kind: 'resistance', from: '区间' },
    { label: 'B', value: 98.9, kind: 'support', from: '均线' },
    { label: 'C', value: 97, kind: 'support', from: '均线' },
  ]
  // 低波动窗口（振幅 20）：间距上限 1 → 100/98.9 相距 1.1 不并，三个都是单价位
  const calm = host.buildZones(levels, 100, 20)
  assert.equal(calm.length, 3, `振幅 20 不应合并，实际 ${calm.length}`)
  // 高波动窗口（振幅 40）：间距上限 2、带宽上限 6 → 100/98.9/97 依次并成一条争夺区带
  const wild = host.buildZones(levels, 100, 40)
  assert.equal(wild.length, 1, `振幅 40 应全部并成一条带，实际 ${wild.length}`)
  assert.equal(wild[0].members.length, 3)
  assert.equal(wild[0].kind, 'contested')
  assert.equal(wild[0].low, 97)
  assert.equal(wild[0].high, 100)
  // 没有可用振幅时退回占现价 0.8% / 2% 的保守口径：间距上限 0.8 < 1.1，不并
  const fallback = host.buildZones(levels, 100, null)
  assert.equal(fallback.length, 3, '无振幅时应退回保守阈值')
})

await check('有开高低时给蜡烛模式，保留 OHLC 与成交量', () => {
  // 30 根带开高低的日线：可被直接画成蜡烛；成交量也保留（不填 0）
  const n = 40
  const date = []
  const close = []
  const open = []
  const high = []
  const low = []
  const volume = []
  for (let i = 0; i < n; i += 1) {
    const c = 100 + Math.sin(i / 4) * 5 + i * 0.1
    date.push(`2026-10-${String((i % 28) + 1).padStart(2, '0')}`)
    close.push(c)
    open.push(c - 0.4)
    high.push(c + 0.8)
    low.push(c - 0.9)
    volume.push(1000 + i * 10)
  }
  const last = n - 1
  const data = {
    code: '00700',
    name: '测试港股',
    quote: null,
    technical: {
      summary: {
        lastDate: date[last], lastClose: close[last], changePct5d: null, changePct20d: null,
        ma5: null, ma20: null, ma60: null, rsi14: null, macdDiff: null, macdDea: null, macdHist: null,
        latestVolume: volume[last], volumeMa5: null, volumeMa20: null, volumeRatioVs20d: null, trend: '震荡',
      },
      series: { date, close, open, high, low, volume },
    },
    finance: [], sentiment: null, news: [],
    sources: { technical: 'em' },
    warnings: [],
  }
  const report = host.buildShortReport(data)
  assert.ok(report.kline, 'K 线不应为空')
  assert.equal(report.kline.mode, 'ohlc', '有完整开高低时应为蜡烛模式')
  assert.equal(report.kline.note, null, '正常蜡烛模式不应有降级说明')
  assert.equal(report.kline.bars.length, n, '不足 120 根时全部带出')
  const first = report.kline.bars[0]
  assert.equal(first.open, Math.round(open[0] * 1000) / 1000)
  assert.equal(first.high, Math.round(high[0] * 1000) / 1000)
  assert.equal(first.low, Math.round(low[0] * 1000) / 1000)
  assert.equal(first.volume, volume[0])
  // 超过 120 根时只截最后 120 根，MA60 仍按全量序列计算
  const longN = 160
  const longClose = Array.from({ length: longN }, (_, i) => 50 + i * 0.2)
  const longSeries = {
    date: longClose.map((_, i) => `2026-01-${String((i % 28) + 1).padStart(2, '0')}`),
    close: longClose,
    open: longClose.map(v => v - 0.1),
    high: longClose.map(v => v + 0.2),
    low: longClose.map(v => v - 0.2),
    volume: longClose.map(() => 500),
  }
  const longReport = host.buildShortReport({ ...data, technical: { ...data.technical, series: longSeries } })
  assert.equal(longReport.kline.bars.length, 120, '最多带出 120 根')
  const expectedMa60 = longClose.slice(longN - 60).reduce((sum, v) => sum + v, 0) / 60
  assert.ok(Math.abs(longReport.kline.bars[119].ma60 - expectedMa60) < 0.01, 'MA60 应按完整序列计算')
})

await check('任务列表分得清圆桌与短线，名称缺失用行情回填', async () => {
  const store = new host.Store()
  // 旧记录：names 里存的其实是代码（建任务时还没取到行情），真名只在 stocks 里
  await store.writeRun('hs-test-old', {
    id: 'hs-test-old', status: 'done', mode: 'single', codes: ['000786'], names: ['000786'],
    stocks: [{ code: '000786', name: '北新建材' }], summary: '结论', createdAt: '2026-11-30T08:42:00.000Z',
  })
  await store.writeRun('st-test-new', {
    id: 'st-test-new', kind: 'short', status: 'done', mode: 'short', codes: ['600519'], names: ['贵州茅台'],
    summary: '偏多', createdAt: '2026-12-01T00:00:00.000Z',
  })
  const list = await store.listRuns(10)
  const round = list.find(item => item.id === 'hs-test-old')
  const short = list.find(item => item.id === 'st-test-new')
  assert.equal(round.kind, 'roundtable', '圆桌记录应归为 roundtable')
  assert.equal(round.names[0], '北新建材', '名称应从 stocks 回填')
  assert.equal(short.kind, 'short', '短线记录应归为 short')
  // 回填不到真名就留空：前端只显示代码，别把代码当名字显示两遍
  assert.equal(host.displayNames({ codes: ['000786'], names: ['000786'] })[0], '')
})

const quoteRoute = routes.find(item => item.path.endsWith('/quote'))
await check('东财直连能取到 600519 的行情与财务', async () => {
  const response = await quoteRoute.fetch(new Request('http://localhost/api/dsh-huashan-lungu/quote?code=600519'))
  const body = await response.json()
  assert.equal(body.ok, true, JSON.stringify(body).slice(0, 200))
  const data = body.value
  assert.equal(data.code, '600519')
  assert.ok(data.quote, '行情为空')
  assert.ok(data.quote.price > 0, '价格应为正数')
  assert.ok(data.name.length > 0, '名称应非空')
  assert.ok(data.finance.length > 0, '财务为空')
  assert.ok(data.finance[0].roe !== null || data.finance[0].revenue !== null, '财务字段全空')
  assert.ok(data.technical, '技术指标为空')
  console.log(`    行情 ${data.name} ${data.quote.price} 元；财务 ${data.finance.length} 期；技术 ${data.technical.summary.trend}`)
})

await check('取数失败时返回 null 而不是 0（缺失纪律）', async () => {
  const response = await quoteRoute.fetch(new Request('http://localhost/api/dsh-huashan-lungu/quote?code=999999'))
  const body = await response.json()
  // 不存在的代码：要么 ok 但字段为空，要么明确报错——都不能给出 price=0 这种假数据
  if (body.ok) {
    const data = body.value
    assert.ok(data.quote === null || data.quote.price === null || data.quote.price > 0)
  }
})

/* ── 3. 7 步链路（mock 模型） ───────────────────────────────────────────── */

const analyzeRoute = routes.find(item => item.path.endsWith('/analyze') && item.methods.includes('POST'))
const runRoute = routes.find(item => item.path.endsWith('/run'))

await check('7 步链路跑通（mock 模型）', async () => {
  const response = await analyzeRoute.fetch(new Request('http://localhost/api/dsh-huashan-lungu/analyze', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ input: '600519 贵州茅台', masters: ['duan', 'buffett'] }),
  }))
  const body = await response.json()
  assert.equal(body.ok, true, JSON.stringify(body).slice(0, 300))
  const runId = body.value.runId

  let run = null
  const deadline = Date.now() + 120_000
  while (Date.now() < deadline) {
    const current = await runRoute.fetch(new Request(`http://localhost/api/dsh-huashan-lungu/run?id=${encodeURIComponent(runId)}`))
    const payload = await current.json()
    run = payload.value
    if (run.status !== 'running') break
    await new Promise(resolve => setTimeout(resolve, 600))
  }

  assert.ok(run, '拿不到 run')
  assert.notEqual(run.status, 'running', '链路超时未结束')
  assert.equal(run.status, 'done', `链路失败：${run.error || ''}`)
  for (const stage of run.stages) {
    assert.ok(['done', 'skipped'].includes(stage.status), `阶段 ${stage.step} ${stage.name} 状态 ${stage.status}`)
  }
  // 2 位大师 × 2 轮 = 4 段发言
  assert.equal(run.transcript.length, 4, `大师发言应为 4 段，实际 ${run.transcript.length}`)
  assert.ok(run.analysts.fundamental?.text, '基本面分析师无产出')
  assert.ok(run.researchManager?.text, '研究经理无产出')
  assert.ok(run.manager?.text, '投资经理无产出')
  assert.ok(run.summary.length > 0, '摘要为空')
  console.log(`    任务 ${run.id}：${run.stages.length} 阶段、分析师 ${Object.keys(run.analysts).length} 位、发言 ${run.transcript.length} 段`)

  // 落盘检查
  const files = await readdir(join(home, 'huashan-lungu', 'runs'))
  assert.ok(files.some(name => name.includes(runId)), 'run 未落盘')
})

await check('多标的（持仓模式）能识别仓位并分流', async () => {
  const response = await analyzeRoute.fetch(new Request('http://localhost/api/dsh-huashan-lungu/analyze', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ input: '600519 贵州茅台 30% +5%\n000858 五粮液 20% -3%', masters: [] }),
  }))
  const body = await response.json()
  assert.equal(body.ok, true, JSON.stringify(body).slice(0, 200))
  assert.equal(body.value.mode, 'portfolio')
  assert.equal(body.value.holdings.length, 2)
  assert.equal(body.value.holdings[0].weight, 0.3)
  assert.equal(body.value.holdings[0].pnl, 0.05)
})

await check('非法输入被拒绝且说明原因', async () => {
  const response = await analyzeRoute.fetch(new Request('http://localhost/api/dsh-huashan-lungu/analyze', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ input: '茅台' }),
  }))
  const body = await response.json()
  assert.equal(body.ok, false)
  assert.ok(typeof body.error === 'string' && body.error.length > 0)
})

/* ── 4. 客户端产物 ───────────────────────────────────────────────────────── */

await check('客户端产物能被加载器展开，并注册两个槽位', async () => {
  const { readFile } = await import('node:fs/promises')
  const source = await readFile(new URL('../dist/client.js', import.meta.url), 'utf8')
  let loaded = null
  const fakeWindow = {
    __ModuleLoader__: {
      load(input) { loaded = input },
    },
  }
  const reactStub = {
    createElement: (type, props, ...children) => ({ type, props: { ...(props || {}), children } }),
    useState: value => [value, () => {}],
    useEffect: () => {},
    useRef: () => ({ current: null }),
    useCallback: fn => fn,
    useMemo: fn => fn(),
  }
  const fn = new Function('window', 'require', `${source}; return window.__ModuleLoader__`)
  const loader = fn(fakeWindow, name => {
    if (name === 'react') return reactStub
    throw new Error(`不应有其它依赖：${name}`)
  })
  assert.ok(loaded, '未调用 __ModuleLoader__.load')
  assert.equal(loaded.id, 'dsh-huashan-lungu')
  const module = loaded.factory(name => {
    if (name === 'react') return reactStub
    throw new Error(`不应有其它依赖：${name}`)
  })
  assert.equal(module.name, 'huashan-lungu')
  assert.deepEqual(module.inject, ['slots'])
  assert.equal(typeof module.apply, 'function')

  const registered = []
  module.apply({
    slots: {
      inject(_slot, callback) { callback() },
      register(meta) { registered.push(meta); return () => {} },
    },
  })
  const names = registered.map(item => item.name)
  assert.ok(names.includes('sidebar.panellist'), `应注册侧栏入口，实际 ${names.join(',')}`)
  assert.ok(names.includes('main'), '应注册主区面板')
  const sidebar = registered.find(item => item.name === 'sidebar.panellist')
  assert.equal(sidebar.label(), '华山论股')
  void loader

  // 数据源分组：同源时 MCP 与财信网关折成一条，不同源时各占一行。
  // 合并只影响展示，底层 sourceOrder 仍保留三项——顺序不能丢。
  const merged = module.groupSources(['mcp', 'cx', 'em'], true)
  assert.equal(merged.length, 2, `同源应合并成 2 组，实际 ${merged.length}`)
  assert.deepEqual(merged[0].ids, ['mcp', 'cx'], '合并组应保留两个接入方式')
  assert.deepEqual(merged[1].ids, ['em'])
  const split = module.groupSources(['mcp', 'cx', 'em'], false)
  assert.equal(split.length, 3, '不同源时不应合并')
  assert.deepEqual(split.map(item => item.ids[0]), ['mcp', 'cx', 'em'], '分组不能改变优先级顺序')

  // 区间带兜底与距现价口径：旧记录没有 zones 时一个价位一个区；带在现价上方取低沿、下方取高沿
  const legacy = module.zoneList(undefined, [
    { label: 'MA60', value: 1411.73, kind: 'support', from: '均线' },
    { label: '1550 元关口', value: 1550, kind: 'resistance', from: '整数关口' },
  ])
  assert.equal(legacy.length, 2, '旧记录没有 zones 时应按 levels 退化')
  assert.equal(legacy[0].low, legacy[0].high, '旧记录单价位 low 应等于 high')
  assert.equal(legacy[0].members.length, 1)
  const kept = module.zoneList([{ low: 1500, high: 1504.63, kind: 'support', label: 'MA20 · 1500 元关口', note: 'x', members: [{}, {}] }], [])
  assert.equal(kept.length, 1, '有 zones 时应原样使用')
  const band = { low: 1500, high: 1504.63, kind: 'support', label: '', note: null, members: [{}, {}] }
  assert.ok(Math.abs(module.zoneGap(band, 1534.37).pct - ((1504.63 - 1534.37) / 1534.37) * 100) < 1e-9, '现价在带上方时应取高沿（最近的边）')
  assert.ok(Math.abs(module.zoneGap(band, 1450).pct - ((1500 - 1450) / 1450) * 100) < 1e-9, '现价在带下方时应取低沿')
  assert.equal(module.zoneGap(band, 1502).inside, true, '现价落在带内应标 inside')
  assert.equal(module.zoneGap(band, null), null, '没有现价时不给距离')

  // 窗口取带：按当前显示根数取 zoneSets 对应份；没有对应窗口时退回默认 zones / levels
  const zoned = {
    levels: [{ label: 'MA60', value: 90, kind: 'support', from: '均线' }],
    zones: [{ low: 89, high: 91, kind: 'support', label: 'MA60', note: null, members: [{}] }],
    zoneSets: {
      30: { window: 30, amplitude: 10, amplitudePct: 5, gapPct: 0.25, spanPct: 0.75, zones: [{ low: 90, high: 90, kind: 'support', label: 'MA60', note: null, members: [{}] }] },
      60: { window: 60, amplitude: 20, amplitudePct: 10, gapPct: 0.5, spanPct: 1.5, zones: [{ low: 89, high: 91, kind: 'support', label: 'MA60', note: 'x', members: [{}, {}] }] },
    },
  }
  const picked30 = module.zonePick(zoned, 30)
  assert.equal(picked30.meta.window, 30, '应按显示根数取 30 日窗口的口径')
  assert.equal(picked30.zones.length, 1)
  assert.equal(picked30.zones[0].members.length, 1, '30 日窗口里返图的是该窗口自己的合并结果')
  const pickedFallback = module.zonePick(zoned, 99)
  assert.equal(pickedFallback.meta, null, '没有对应窗口不应给口径')
  assert.equal(pickedFallback.zones.length, 1, '应按默认 zones 退回')
  assert.equal(pickedFallback.zones[0].members.length, 1, '默认 zones 原样使用')
  const legacyPick = module.zonePick({ levels: zoned.levels }, 30)
  assert.equal(legacyPick.meta, null)
  assert.equal(legacyPick.zones.length, 1, '旧记录按 levels 退回')

  // 收盘价折线配色：必须有自己的颜色变量，不能借用均线色/价位色板（此前借用 --hl-lv-4，与 MA20 几乎同色）
  const cssText = module.CSS
  assert.ok(/\.hl-k-close-line\{[^}]*stroke:var\(--hl-close\)/.test(cssText), '收盘价折线应使用 --hl-close 而不是价位色板')
  const themeBlocks = {
    浅色: /\.hl-root\{([\s\S]*?)\n\}/.exec(cssText),
    深色: /html\[data-hl-theme="dark"\] \.hl-root\{([\s\S]*?)\n\}/.exec(cssText),
  }
  for (const [label, match] of Object.entries(themeBlocks)) {
    assert.ok(match, `${label}主题令牌块未找到`)
    const pick = name => {
      const hit = new RegExp(`${name}:(#[0-9A-Fa-f]{6})`).exec(match[1])
      return hit ? hit[1].toUpperCase() : null
    }
    const closeColor = pick('--hl-close')
    assert.ok(closeColor, `${label}主题缺少 --hl-close`)
    for (const ma of ['--hl-ma5', '--hl-ma20', '--hl-ma60']) {
      assert.notEqual(closeColor, pick(ma), `${label}主题下收盘价折线与 ${ma} 撞色（都用了 ${closeColor}）`)
    }
  }

  // 折线模式图例要写明「收盘价」，否则只看颜色分不清哪条是收盘价
  const legendBars = []
  for (let i = 0; i < 40; i += 1) {
    const c = 100 + Math.sin(i / 3) * 3 + i * 0.1
    legendBars.push({ date: `2026-10-${String((i % 28) + 1).padStart(2, '0')}`, close: c, ma5: c, ma20: c - 0.2, ma60: c - 0.4, volume: null })
  }
  const tree = module.KlineChart({ kline: { mode: 'close', bars: legendBars, note: '退化' }, zones: [], levels: [], code: '600519', price: 104, win: 30 })
  const legends = []
  const walk = node => {
    if (Array.isArray(node)) { node.forEach(walk); return }
    if (!node || typeof node !== 'object') return
    const cls = node.props && typeof node.props.className === 'string' ? node.props.className : ''
    if (cls.split(/\s+/).includes('hl-klegend-item')) {
      const flat = []
      const text = child => {
        if (Array.isArray(child)) { child.forEach(text); return }
        if (typeof child === 'string') { flat.push(child); return }
        if (child && typeof child === 'object') text(child.props && child.props.children)
      }
      text(node.props.children)
      legends.push({ cls, text: flat.join('') })
    }
    walk(node.props && node.props.children)
  }
  walk(tree)
  assert.deepEqual(legends.map(item => item.text), ['收盘价', 'MA5', 'MA20', 'MA60'], '折线模式图例应包含收盘价 + 三条均线')
  assert.ok(legends[0].cls.includes('close'), '收盘价图例应带 close 类以取 --hl-close 颜色')
  const candleTree = module.KlineChart({ kline: { mode: 'ohlc', bars: legendBars.map(b => ({ ...b, open: b.close, high: b.close + 0.5, low: b.close - 0.5 })) }, zones: [], levels: [], code: '600519', price: 104, win: 30 })
  assert.ok(!JSON.stringify(candleTree).includes('hl-klegend-item close'), '蜡烛模式不应出现收盘价折线图例')

  // 示例股票池：数量与代码格式。写错一位会让 placeholder 变成「查无此股」。
  assert.equal(module.A50.length, 50, `A50 示例池应有 50 只，实际 ${module.A50.length}`)
  const codes = module.A50.map(item => item[0])
  assert.equal(new Set(codes).size, codes.length, 'A50 示例池有重复代码')
  assert.ok(codes.every(code => /^\d{6}$/.test(code)), 'A50 代码必须是 6 位数字')
})

/* ── 汇总 ───────────────────────────────────────────────────────────────── */

// 清理失败不算测试失败：最后几个用例的论股任务还在后台落盘，
// 清理和写入撞上会报 ENOTEMPTY，那是清理自己的时序问题，不是被测代码的问题。
await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 }).catch(() => {})

const failed = results.filter(item => !item.ok)
for (const item of results) {
  console.log(`${item.ok ? '✓' : '✗'} ${item.name}${item.ok ? '' : `\n    ${item.error}`}`)
}
console.log(`\n${results.length - failed.length}/${results.length} 通过`)
if (failed.length > 0) process.exitCode = 1
