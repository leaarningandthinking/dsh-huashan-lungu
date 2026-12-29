/**
 * 东财 / 新浪直连 Provider。
 *
 * 这是原项目 akshare 取数层的等价重写：不装 Python、不依赖任何第三方包，
 * 只用 Node 原生 fetch。**口径与原项目一致**，差异只在通道：
 *
 *   原项目 ak.stock_zh_a_daily(adjust="qfq")   → push2his kline（klt=101, fqt=1 前复权）
 *   原项目 ak.stock_financial_abstract         → F10 主要指标 + 资产负债 + 现金流三张表合并
 *   原项目 ak.stock_comment_em                 → RPT_DMSK_TS_STOCKNEW（千股千评）
 *   原项目 ak.stock_news_em                    → search-api-web 站内搜索
 *   原项目 ak.stock_info_a_code_name           → searchapi suggest（按关键词）
 *
 * 三条纪律（这三条是数据面最容易悄悄出错的地方）：
 *   1) 取不到就返回 null / 空数组，绝不返回 0 —— 0 会被模型当真实值用；
 *   2) 东财的价格字段是「乘以 100 的整数」，统一除以 100，不做二次猜测；
 *   3) 单只票的取数失败只影响该字段，不影响整张卡（逐项 try/catch）。
 */
import type { SourceId } from '../config.ts'
import { SOURCE_LABEL } from '../config.ts'
import { isHkCode } from '../symbol.ts'
import type {
  Bar, FinancePeriod, NewsItem, Provider, ProviderContext, Quote, Sentiment, StockData, SymbolHit, Technical,
} from './types.ts'

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36'

/** 资金/行情类资讯关键字。与原项目 news.py 的 MARKET_SIGNAL_KEYWORDS 一致。 */
const MARKET_SIGNAL_KEYWORDS = [
  '主力资金', '资金流', '净流入', '净流出', '融资融券', '融资余额', '融券',
  '龙虎榜', '大宗交易', '沪深股通', '北向资金', '行情异动', '异动',
  '涨停', '跌停', '涨幅', '跌幅', '收盘', '换手率',
]

export function isMarketSignal(text: string): boolean {
  return MARKET_SIGNAL_KEYWORDS.some(keyword => text.includes(keyword))
}

/** 代码 → 东财 secid。港股固定 116；A 股沪市 1，深市/北交所 0。 */
export function secid(code: string): string {
  if (isHkCode(code)) return `116.${code}`
  const head = code[0]
  const market = head === '6' || head === '9' ? '1' : '0'
  return `${market}.${code}`
}

/** 沪市 → SH600519（F10 接口要这个形态）；港股 → 00700.HK。 */
export function secucode(code: string): string {
  if (isHkCode(code)) return `${code}.HK`
  const head = code[0]
  const suffix = head === '6' || head === '9' ? 'SH' : head === '4' || head === '8' ? 'BJ' : 'SZ'
  return `${code}.${suffix}`
}

async function request(url: string, timeoutMs: number, referer = 'https://quote.eastmoney.com/'): Promise<Response> {
  const res = await fetch(url, {
    headers: {
      'user-agent': UA,
      referer,
      accept: 'application/json, text/plain, */*',
    },
    signal: AbortSignal.timeout(timeoutMs),
  })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  return res
}

async function getJson<T>(url: string, timeoutMs: number, referer?: string): Promise<T> {
  const res = await request(url, timeoutMs, referer)
  const raw = await res.text()
  try {
    return JSON.parse(raw) as T
  } catch {
    throw new Error(`返回不是 JSON（前 80 字：${raw.slice(0, 80)}）`)
  }
}

/** 东财价格类字段统一除以 100；缺失/停牌时东财给 "-" 或 0，都当缺失。港股按 1000（3 位小数）。 */
function price(value: unknown, scale = 100): number | null {
  const n = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(n) || n === 0) return null
  return n / scale
}

function num(value: unknown): number | null {
  const n = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(n) ? n : null
}

interface Push2Quote {
  data?: Record<string, unknown> | null
}

interface KlineResp {
  data?: { klines?: string[] } | null
}

interface F10Resp<T> {
  data?: T[] | null
  pages?: number
}

interface SearchResp {
  result?: {
    cmsArticleWebOld?: Array<Record<string, unknown>>
  }
}

export class EmProvider implements Provider {
  readonly id: SourceId = 'em'
  readonly label = SOURCE_LABEL.em

  constructor(private readonly ctx: ProviderContext) {}

  available(): boolean {
    return true
  }

  async quote(code: string): Promise<Quote | null> {
    const hk = isHkCode(code)
    // f43 最新价 / f44 最高 / f45 最低 / f46 今开 / f60 昨收 / f170 涨跌幅
    // f168 换手 / f162 PE / f167 PB / f116 总市值 / f127 行业 / f59 价格小数位
    const fields = 'f43,f44,f45,f46,f57,f58,f59,f60,f116,f127,f162,f167,f168,f170'
    const url = `https://push2.eastmoney.com/api/qt/stock/get?secid=${secid(code)}&fields=${fields}`
    const body = await getJson<Push2Quote>(url, this.ctx.timeoutMs)
    const row = body.data
    if (!row) return null
    const name = typeof row.f58 === 'string' ? row.f58 : ''
    if (name === '') return null
    // 港股价格 3 位小数（f59=3），A 股 2 位（f59=2）。拿不到 f59 时按市场默认值。
    const digits = num(row.f59)
    const scale = digits !== null && digits >= 0 && digits <= 4 ? 10 ** digits : hk ? 1000 : 100
    // 非交易时段（含盘前、停牌）东财会把最新价给成占位符 "-"，此时 f43 为 null。
    // 这不是「这只票没数据」，而是「这一刻没有成交价」——回落到昨收并标注出来，
    // 总比面板空白、整块降级到下一个数据源要诚实。
    const live = price(row.f43, scale)
    const prevClose = price(row.f60, scale)
    const priceValue = live ?? prevClose
    const stale = live === null && prevClose !== null

    let pe = price(row.f162)
    if (hk && pe === null && priceValue !== null) {
      // 东财行情接口对港股不给 PE（实测 00700 / 00005 的 f162 都是 0），
      // 用最近报告期的 EPS(TTM) 按最新价折算；取不到就保持 null，绝不拍一个数。
      try {
        const rows = await this.hkMain(code, 'EPS_TTM', 1)
        const eps = num(rows[0]?.EPS_TTM)
        if (eps !== null && eps > 0) pe = Math.round((priceValue / eps) * 100) / 100
      } catch { /* 估值字段缺失不影响行情 */ }
    }

    return {
      code,
      name,
      price: priceValue,
      // 没有成交价就没有当日涨跌幅。这里必须是 null，不能用 0 冒充「平盘」。
      changePct: live === null ? null : price(row.f170),
      open: price(row.f46, scale),
      high: price(row.f44, scale),
      low: price(row.f45, scale),
      prevClose,
      turnover: price(row.f168),
      pe,
      pb: price(row.f167),
      marketCap: num(row.f116),
      industry: typeof row.f127 === 'string' && row.f127 !== '-' ? row.f127 : null,
      currency: hk ? 'HKD' : 'CNY',
      priceNote: stale ? '非交易时段，价格取昨收' : undefined,
      fetchedAt: new Date().toISOString(),
      source: 'em',
    }
  }

  async bars(code: string, days: number): Promise<Bar[]> {
    // klt=101 日线；fqt=1 前复权（与 ak.stock_zh_a_daily 的 adjust="qfq" 对应）
    // fields2：f51 日期 f52 开 f53 收 f54 高 f55 低 f56 量 f57 额 f58 振幅
    //
    // 参数上有个坑：不能同时给 beg=0。beg=0 会让 lmt 从「上市第一天」开始数，
    // 返回 2001 年的数据，而且前复权因子对早期价格是负数（真的会算出 -312 元）。
    // 正确写法是只给 end + lmt，表示「截至今天最近的 N 根」。
    const url = 'https://push2his.eastmoney.com/api/qt/stock/kline/get'
      + `?secid=${secid(code)}&klt=101&fqt=1&end=20500101`
      + '&fields1=f1,f2,f3,f4,f5,f6&fields2=f51,f52,f53,f54,f55,f56,f57,f58'
      + `&lmt=${Math.max(120, days + 30)}`
    const body = await getJson<KlineResp>(url, this.ctx.timeoutMs, 'https://quote.eastmoney.com/')
    const lines = body.data?.klines ?? []
    const out: Bar[] = []
    for (const line of lines) {
      const [date, open, close, high, low, volume] = line.split(',')
      const c = num(close)
      if (!date || c === null) continue
      out.push({
        date,
        open: num(open),
        close: c,
        high: num(high),
        low: num(low),
        volume: num(volume),
      })
    }
    return out
  }

  /**
   * 财务：三张表按报告期合并。
   *   主要指标（ZYZBAjaxNew）→ 营收/净利/同比/ROE/毛利率/净利率/EPS/BPS/每股经营现金流
   *   资产负债表（GBALANCE）  → 总资产/总负债 → 资产负债率
   *   现金流量表（GCASHFLOW） → 经营现金流净额/销售收现（收现比要用）
   *
   * 只保留最近 8 期：投研研判看同比与趋势足够，再多只会把提示词撑爆。
   */
  async finance(code: string): Promise<FinancePeriod[]> {
    if (isHkCode(code)) return this.hkFinance(code)
    const [main, balance, cashflow] = await Promise.all([
      this.financeMain(code),
      this.financeTable(code, 'RPT_F10_FINANCE_GBALANCE', 'REPORT_DATE,TOTAL_ASSETS,TOTAL_LIABILITIES,TOTAL_EQUITY'),
      this.financeTable(code, 'RPT_F10_FINANCE_GCASHFLOW', 'REPORT_DATE,NETCASH_OPERATE,SALES_SERVICES'),
    ])

    const byPeriod = new Map<string, FinancePeriod>()
    for (const row of main) {
      const period = str(row.REPORT_DATE).slice(0, 10)
      if (period === '') continue
      byPeriod.set(period, {
        period,
        periodName: str(row.REPORT_DATE_NAME),
        revenue: num(row.TOTALOPERATEREVE),
        revenueYoy: num(row.TOTALOPERATEREVETZ),
        netProfit: num(row.PARENTNETPROFIT),
        netProfitYoy: num(row.PARENTNETPROFITTZ),
        roe: num(row.ROEJQ),
        grossMargin: num(row.XSMLL),
        netMargin: num(row.XSJLL),
        debtRatio: null,
        ocf: null,
        cashFromSales: null,
        eps: num(row.EPSJB),
        bps: num(row.BPS),
        totalAssets: null,
        totalLiabilities: null,
      })
    }

    for (const row of balance) {
      const period = str(row.REPORT_DATE).slice(0, 10)
      const hit = byPeriod.get(period)
      if (!hit) continue
      const assets = num(row.TOTAL_ASSETS)
      const liabilities = num(row.TOTAL_LIABILITIES)
      hit.totalAssets = assets
      hit.totalLiabilities = liabilities
      if (assets !== null && assets !== 0 && liabilities !== null) {
        hit.debtRatio = (liabilities / assets) * 100
      }
    }

    for (const row of cashflow) {
      const period = str(row.REPORT_DATE).slice(0, 10)
      const hit = byPeriod.get(period)
      if (!hit) continue
      hit.ocf = num(row.NETCASH_OPERATE)
      hit.cashFromSales = num(row.SALES_SERVICES)
    }

    return [...byPeriod.values()]
      .sort((a, b) => (a.period < b.period ? 1 : -1))
      .slice(0, 8)
  }

  /** F10 主要指标。这个接口返回的是未压缩时的分页 JSON（pages + data）。 */
  private async financeMain(code: string): Promise<Array<Record<string, unknown>>> {
    const url = `https://emweb.securities.eastmoney.com/PC_HSF10/NewFinanceAnalysis/ZYZBAjaxNew?type=0&code=${secucode(code)}`
    const body = await getJson<F10Resp<Record<string, unknown>>>(url, this.ctx.timeoutMs, 'https://emweb.securities.eastmoney.com/')
    return body.data ?? []
  }

  private async financeTable(code: string, reportName: string, columns: string): Promise<Array<Record<string, unknown>>> {
    const filter = encodeURIComponent(`(SECUCODE="${secucode(code)}")`)
    const url = 'https://datacenter.eastmoney.com/securities/api/data/v1/get'
      + `?reportName=${reportName}&columns=${columns}&filter=${filter}`
      + '&pageNumber=1&pageSize=10&sortTypes=-1&sortColumns=REPORT_DATE&source=HSF10&client=PC'
    const body = await getJson<{ result?: { data?: Array<Record<string, unknown>> } | null }>(
      url,
      this.ctx.timeoutMs,
      'https://emweb.securities.eastmoney.com/',
    )
    return body.result?.data ?? []
  }

  /**
   * 港股 F10 主要指标（RPT_HKF10_FN_MAININDICATOR）。
   *
   * 与 A 股三张表不同，港股这个接口一张表就把利润、现金流、偿债、每股、估值
   * 全带出来了，且按报告期倒序分页。财信网关与 MCP 目前只认 A 股，港股固定走这里。
   */
  private async hkMain(code: string, columns: string, pageSize: number): Promise<Array<Record<string, unknown>>> {
    const params = new URLSearchParams({
      reportName: 'RPT_HKF10_FN_MAININDICATOR',
      columns,
      filter: `(SECUCODE="${secucode(code)}")`,
      pageNumber: '1',
      pageSize: String(pageSize),
      sortTypes: '-1',
      sortColumns: 'REPORT_DATE',
    })
    const url = `https://datacenter.eastmoney.com/securities/api/data/v1/get?${params.toString()}`
    const body = await getJson<{ result?: { data?: Array<Record<string, unknown>> } | null }>(
      url,
      this.ctx.timeoutMs,
      'https://emweb.securities.eastmoney.com/',
    )
    return body.result?.data ?? []
  }

  private async hkFinance(code: string): Promise<FinancePeriod[]> {
    const rows = await this.hkMain(code, [
      'REPORT_DATE', 'REPORT_TYPE',
      'OPERATE_INCOME', 'OPERATE_INCOME_YOY',
      'HOLDER_PROFIT', 'HOLDER_PROFIT_YOY',
      'GROSS_PROFIT_RATIO', 'NET_PROFIT_RATIO', 'ROE_AVG', 'DEBT_ASSET_RATIO',
      'NETCASH_OPERATE', 'BASIC_EPS', 'BPS', 'TOTAL_ASSETS', 'TOTAL_LIABILITIES',
    ].join(','), 8)

    const out: FinancePeriod[] = []
    for (const row of rows) {
      const period = str(row.REPORT_DATE).slice(0, 10)
      if (period === '') continue
      out.push({
        period,
        periodName: str(row.REPORT_TYPE),
        revenue: num(row.OPERATE_INCOME),
        revenueYoy: num(row.OPERATE_INCOME_YOY),
        netProfit: num(row.HOLDER_PROFIT),
        netProfitYoy: num(row.HOLDER_PROFIT_YOY),
        roe: num(row.ROE_AVG),
        grossMargin: num(row.GROSS_PROFIT_RATIO),
        netMargin: num(row.NET_PROFIT_RATIO),
        debtRatio: num(row.DEBT_ASSET_RATIO),
        ocf: num(row.NETCASH_OPERATE),
        // 港股没有 A 股口径的「销售商品、提供劳务收到的现金」标准化科目，
        // 不拿别的科目硬顶收现比；现金流质量由卡片用「经营现金流 ÷ 营业收入」替代。
        cashFromSales: null,
        eps: num(row.BASIC_EPS),
        bps: num(row.BPS),
        totalAssets: num(row.TOTAL_ASSETS),
        totalLiabilities: num(row.TOTAL_LIABILITIES),
      })
    }
    return out.sort((a, b) => (a.period < b.period ? 1 : -1)).slice(0, 8)
  }

  /**
   * 情绪：千股千评（RPT_DMSK_TS_STOCKNEW）。
   * 这是原项目 stock_comment_em 的同源接口，字段名不一样但含义一一对应：
   *   ORG_PARTICIPATE → 机构参与度   FOCUS → 关注指数
   *   PRIME_COST     → 主力成本     PRIME_INFLOW → 主力净流入
   */
  async sentiment(code: string): Promise<Sentiment | null> {
    // 千股千评只有 A 股口径（实测港股 filter SECURITY_CODE=00700 返回空）。
    if (isHkCode(code)) return null
    const filter = encodeURIComponent(`(SECURITY_CODE="${code}")`)
    const url = 'https://datacenter-web.eastmoney.com/api/data/v1/get?reportName=RPT_DMSK_TS_STOCKNEW'
      + `&columns=ALL&filter=${filter}&pageNumber=1&pageSize=1&source=WEB&client=WEB`
    const body = await getJson<{ result?: { data?: Array<Record<string, unknown>> } | null }>(
      url,
      this.ctx.timeoutMs,
      'https://data.eastmoney.com/',
    )
    const row = body.result?.data?.[0]
    if (!row) return null
    return {
      institutionParticipation: num(row.ORG_PARTICIPATE),
      attentionIndex: num(row.FOCUS),
      mainCost: num(row.PRIME_COST),
      mainNetInflow: num(row.PRIME_INFLOW),
      score: num(row.TOTALSCORE),
      rank: num(row.RANK),
      changePct: num(row.CHANGE_RATE),
      turnover: num(row.TURNOVERRATE),
      fetchedAt: new Date().toISOString(),
    }
  }

  /** 新闻：站内搜索。返回 JSONP，需要剥掉回调壳。 */
  async news(code: string, limit: number): Promise<NewsItem[]> {
    const param = JSON.stringify({
      uid: '',
      keyword: code,
      type: ['cmsArticleWebOld'],
      client: 'web',
      clientType: 'web',
      clientVersion: 'curr',
      param: {
        cmsArticleWebOld: {
          searchScope: 'default',
          sort: 'default',
          pageIndex: 1,
          pageSize: Math.min(50, Math.max(1, limit)),
          preTag: '<em>',
          postTag: '</em>',
        },
      },
    })
    const url = `https://search-api-web.eastmoney.com/search/jsonp?cb=cb&param=${encodeURIComponent(param)}`
    const res = await request(url, this.ctx.timeoutMs, 'https://so.eastmoney.com/')
    const raw = await res.text()
    const json = raw.slice(raw.indexOf('(') + 1, raw.lastIndexOf(')'))
    let body: SearchResp
    try {
      body = JSON.parse(json) as SearchResp
    } catch {
      throw new Error('新闻接口返回无法解析')
    }
    const rows = body.result?.cmsArticleWebOld ?? []
    return rows.map(row => {
      const title = stripTags(str(row.title))
      const content = stripTags(str(row.content))
      return {
        date: str(row.date),
        title,
        content,
        media: str(row.mediaName),
        url: str(row.url),
        marketSignal: isMarketSignal(`${title} ${content}`),
      }
    })
  }

  /** 代码/名称搜索（面板输入框自动补全用）。 */
  async search(keyword: string, limit: number): Promise<SymbolHit[]> {
    const url = 'https://searchapi.eastmoney.com/api/suggest/get'
      + `?input=${encodeURIComponent(keyword)}&type=14&token=D43BF722C8E33BDC906FB84D85E326E8&count=${limit}`
    const body = await getJson<{
      QuotationCodeTable?: { Data?: Array<Record<string, unknown>> | null }
    }>(url, this.ctx.timeoutMs, 'https://www.eastmoney.com/')
    const rows = body.QuotationCodeTable?.Data ?? []
    const out: SymbolHit[] = []
    for (const row of rows) {
      const code = str(row.Code)
      const name = str(row.Name)
      const market = str(row.SecurityTypeName) || str(row.Classify)
      const type = str(row.SecurityType)
      const typeUs = str(row.TypeUS)
      // 港股不能按 SecurityType 认正股：实测 00700 / 03690 是 19，
      // 而 09992 泡泡玛特、09988 阿里巴巴-W、80700 腾讯-R 是 6；
      // 窝轮（如 13002）同样标 6，只认 19 会把 09992 这类正股全部筛掉。
      // 真正能区分的是 TypeUS：正股 = 3，窝轮 = 6，牛熊证 = 5，ETF/REIT = 1。
      // 保留 type=19 作为兜底，避免字段缺失时退化成空。
      const isAShare = /^\d{6}$/.test(code)
      const isHkStock = /^\d{5}$/.test(code) && market === '港股'
        && (typeUs === '3' || (typeUs === '' && type === '19'))
      if (!isAShare && !isHkStock) continue
      out.push({ code, name, market })
      if (out.length >= limit) break
    }
    return out
  }
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : typeof value === 'number' ? String(value) : ''
}

function stripTags(input: string): string {
  return input.replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').trim()
}

/* ── 指标计算：与 backend/app/data/technical.py 的算法逐行对应 ─────────────── */

/** 指数移动平均（adjust=false 等价：首值取原值，之后递推）。 */
function ema(values: number[], span: number): number[] {
  const alpha = 2 / (span + 1)
  const out: number[] = []
  for (let i = 0; i < values.length; i += 1) {
    out.push(i === 0 ? values[i]! : values[i]! * alpha + out[i - 1]! * (1 - alpha))
  }
  return out
}

export function macd(closes: number[]): { diff: number[]; dea: number[]; hist: number[] } {
  const ema12 = ema(closes, 12)
  const ema26 = ema(closes, 26)
  const diff = closes.map((_, i) => ema12[i]! - ema26[i]!)
  const dea = ema(diff, 9)
  const hist = diff.map((d, i) => (d - dea[i]!) * 2)
  return { diff, dea, hist }
}

/** RSI（Wilder 平滑）：与原项目 _rsi 的 ewm(alpha=1/period) 等价。 */
export function rsi(closes: number[], period = 14): number[] {
  const alpha = 1 / period
  const avgGain: number[] = []
  const avgLoss: number[] = []
  for (let i = 0; i < closes.length; i += 1) {
    const delta = i === 0 ? 0 : closes[i]! - closes[i - 1]!
    const gain = Math.max(0, delta)
    const loss = Math.max(0, -delta)
    // 手工递推：不能写成 `arr.map((v,i)=> i? v*α + arr[i-1]*(1-α) : v)`——
    // 那样 arr 初始化未完成就被引用（TDZ），整个函数会抛错。
    avgGain.push(i === 0 ? gain : gain * alpha + avgGain[i - 1]! * (1 - alpha))
    avgLoss.push(i === 0 ? loss : loss * alpha + avgLoss[i - 1]! * (1 - alpha))
  }
  return closes.map((_, i) => {
    const loss = avgLoss[i]!
    if (loss === 0) return avgGain[i] === 0 ? 50 : 100
    const rs = avgGain[i]! / loss
    return 100 - 100 / (1 + rs)
  })
}

export function movingAverage(values: number[], window: number): Array<number | null> {
  return values.map((_, i) => {
    if (i + 1 < window) return null
    const slice = values.slice(i + 1 - window, i + 1)
    return slice.reduce((sum, v) => sum + v, 0) / window
  })
}

function pctChange(values: number[], periods: number): number | null {
  if (values.length <= periods) return null
  const base = values[values.length - 1 - periods]!
  const latest = values[values.length - 1]!
  if (!Number.isFinite(base) || base === 0) return null
  return (latest / base - 1) * 100
}

function volumeRatio(values: Array<number | null>, periods: number): number | null {
  const nums = values.filter((v): v is number => typeof v === 'number')
  if (nums.length < periods) return null
  const avg = nums.slice(-periods).reduce((s, v) => s + v, 0) / periods
  if (avg === 0) return null
  return nums[nums.length - 1]! / avg
}

function classifyTrend(lastClose: number, ma20: number | null, ma60: number | null): string {
  if (ma20 === null || ma60 === null) return '数据不足'
  if (lastClose > ma20 && ma20 > ma60) return '多头排列'
  if (lastClose < ma20 && ma20 < ma60) return '空头排列'
  if (lastClose > ma20 && ma20 < ma60) return '反弹中'
  return '震荡'
}

/** 用日线算技术指标。与原项目 get_technical 的输出字段一一对应。 */
export function buildTechnical(code: string, bars: Bar[], days: number): Technical | null {
  if (bars.length < 30) return null
  const closes = bars.map(bar => bar.close)
  const volumes = bars.map(bar => bar.volume)
  const { diff, dea, hist } = macd(closes)
  const rsi14 = rsi(closes, 14)
  const ma5 = movingAverage(closes, 5)
  const ma20 = movingAverage(closes, 20)
  const ma60 = movingAverage(closes, 60)

  const tailStart = Math.max(0, bars.length - days)
  const tailBars = bars.slice(tailStart)
  const tailDates = tailBars.map(bar => bar.date)
  const tailCloses = tailBars.map(bar => bar.close)
  const tailVolumes = tailBars.map(bar => bar.volume)
  const tailOpens = tailBars.map(bar => bar.open)
  const tailHighs = tailBars.map(bar => bar.high)
  const tailLows = tailBars.map(bar => bar.low)

  const last = bars.length - 1
  const lastBar = bars[last]!
  return {
    summary: {
      lastDate: lastBar.date,
      lastClose: lastBar.close,
      changePct5d: pctChange(closes, 5),
      changePct20d: pctChange(closes, 20),
      ma5: ma5[last] ?? null,
      ma20: ma20[last] ?? null,
      ma60: ma60[last] ?? null,
      rsi14: rsi14[last] ?? null,
      macdDiff: diff[last] ?? null,
      macdDea: dea[last] ?? null,
      macdHist: hist[last] ?? null,
      latestVolume: lastBar.volume,
      volumeMa5: movingAverage(volumes.filter((v): v is number => typeof v === 'number'), 5).slice(-1)[0] ?? null,
      volumeMa20: movingAverage(volumes.filter((v): v is number => typeof v === 'number'), 20).slice(-1)[0] ?? null,
      volumeRatioVs20d: volumeRatio(volumes, 20),
      trend: classifyTrend(lastBar.close, ma20[last] ?? null, ma60[last] ?? null),
    },
    series: {
      date: tailDates,
      close: tailCloses,
      volume: tailVolumes,
      open: tailOpens,
      high: tailHighs,
      low: tailLows,
    },
  }
}

/** 组装单只票的数据卡原料：逐项取数、逐项降级，任何一项失败不拖垮其他项。 */
export async function collectStock(
  code: string,
  provider: Provider,
  options: { days: number; newsLimit: number; timeoutMs: number },
): Promise<StockData> {
  const ctx: ProviderContext = { timeoutMs: options.timeoutMs }
  void ctx

  const warnings: string[] = []
  const sources: Record<string, string> = {}

  const settle = async <T>(
    label: string,
    factory: () => Promise<T>,
    fallback: T,
  ): Promise<T> => {
    try {
      const value = await factory()
      return value
    } catch (error) {
      warnings.push(`${label}取数失败：${error instanceof Error ? error.message : String(error)}`)
      return fallback
    }
  }

  const quote = await settle('行情', () => provider.quote(code), null)
  if (quote) sources.quote = provider.id

  const bars = await settle('日线', () => provider.bars(code, options.days), [] as Bar[])
  const technical = buildTechnical(code, bars, options.days)
  if (technical) sources.technical = provider.id
  else if (bars.length > 0) warnings.push('日线不足 30 个交易日，未计算技术指标')

  const finance = await settle('财务', () => provider.finance(code), [] as FinancePeriod[])
  if (finance.length > 0) sources.finance = provider.id

  const sentiment = await settle('情绪', () => provider.sentiment(code), null)
  if (sentiment) sources.sentiment = provider.id

  const news = await settle('新闻', () => provider.news(code, options.newsLimit), [] as NewsItem[])
  if (news.length > 0) sources.news = provider.id

  return {
    code,
    name: quote?.name ?? '',
    quote,
    technical,
    finance,
    sentiment,
    news,
    sources: sources as StockData['sources'],
    warnings,
  }
}
