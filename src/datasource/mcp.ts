/**
 * 自有 MCP 数据源 Provider。
 *
 * 与东财直连的区别不在「取数」，而在「接口形状不确定」：用户接的 MCP 可能来自
 * 任何厂商，字段名、层级、是否返回数组都不一样。所以这里的策略是**先按约定映射、
 * 再按关键字兜底、解析不出来就如实降级**，绝不把猜到的数字当真值。
 *
 *   1) 用户在面板里配了工具映射（quote/financials/news）→ 直接调那个工具；
 *   2) 没配 → 从已注册的 mcp__* 工具名里按关键字猜（见 config.ts guessTool）；
 *   3) 调用统一走宿主 tools.execute，密钥由 mcp-client 持有，插件不碰凭证；
 *   4) 返回结构认不出来 → 抛错，让数据面降级到下一个 Provider，
 *      并把「MCP 返回结构不识别」写进数据卡的警告里。
 */
import type { SourceId } from '../config.ts'
import { guessTool, SOURCE_LABEL, type McpToolMap } from '../config.ts'
import type {
  Bar, FinancePeriod, NewsItem, Provider, ProviderContext, Quote, Sentiment, SymbolHit,
} from './types.ts'

/** 常见字段别名。命中哪个用哪个，全部缺失才算解析失败。 */
const FIELD_ALIASES = {
  price: ['currentPrice', 'closePrice', 'price', 'latestPrice', 'close', 'lastPrice', 'now', '最新价', '现价'],
  volume: ['volume', 'vol', 'tradeVolume', '成交量'],
  // changePriceRate 是**比例**（-0.004659 = -0.47%），单独识别，不能与百分数字段混用
  changePct: ['changePct', 'changePercent', 'pctChg', 'chgPct', '涨跌幅', 'chg'],
  changeRatio: ['changePriceRate', 'pctChangeRatio', 'chgRatio'],
  open: ['open', 'openPrice', '今开', '开盘'],
  high: ['high', 'highPrice', '最高'],
  low: ['low', 'lowPrice', '最低'],
  prevClose: ['preClose', 'prevClose', 'previousClose', '昨收'],
  turnover: ['turnoverRate', 'turnover', '换手率'],
  pe: ['pe', 'peTtm', 'peDynamic', '市盈率'],
  pb: ['pb', '市净率'],
  marketCap: ['marketCap', 'totalMarketCap', 'totalMV', '总市值'],
  name: ['name', 'stockName', 'secuName', '名称'],
  industry: ['industry', 'industryName', 'swIndustry', '行业'],
  date: ['date', 'infoPubDate', 'pubDate', 'publishTime', 'tradeDate', 'tradingDate', 'reportDate', 'endDate', 'time', '日期', '公告日期'],
  title: ['title', 'infoTitle', 'headline', 'newsTitle', '标题'],
  content: ['content', 'summary', 'intro', 'digest', 'abstract', '摘要', '正文'],
  url: ['url', 'h5JumpUrl', 'link', 'sourceUrl', '链接'],
  media: ['media', 'mediaName', 'source', '来源'],
  revenue: ['revenue', 'totalRevenue', 'totalOperateRevenue', 'operatingReenue', 'operatingRevenueTotal', '营业收入', '营业总收入'],
  revenueYoy: ['revenueYoy', 'revenueGrowth', 'totalOperateRevenueTz', '营收同比'],
  netProfit: ['npFromParentCompanyOwners', 'netProfit', 'parentNetProfit', 'mainIndexNetProfit', '归母净利润', '净利润'],
  netProfitYoy: ['netProfitYoy', 'netProfitGrowth', 'parentNetProfitTz', '净利同比'],
  roe: ['roeWeightedRate', 'roe', 'roeJq', 'weightedRoe', '净资产收益率'],
  grossMargin: ['grossIncomeRatio', 'grossMargin', 'salesGrossMargin', '毛利率'],
  netMargin: ['netProfitRatio', 'netMargin', 'salesNetMargin', '净利率'],
  eps: ['basicEPS', 'eps', 'epsJb', '每股收益'],
  bps: ['netAssetPS', 'bps', '每股净资产'],
  ocf: ['netOperateCashFlow', 'ocf', 'netCashOperate', '经营现金流'],
  cashFromSales: ['goodsSaleServiceRenderCash', 'cashFromSales', 'salesServices', '销售收现'],
  totalAssets: ['totalAssets', '总资产'],
  totalLiabilities: ['totalLiability', 'totalLiabilities', '总负债'],
  debtRatio: ['debtAssetsRatio', 'debtRatio', '资产负债率'],
  quarter: ['quarter', 'reportQuarter'],
} as const

type FieldKey = keyof typeof FIELD_ALIASES

/**
 * 时间归一。新闻接口常给毫秒时间戳（1796030164000），
 * 直接 slice 会得到一串数字，进数据卡后模型会当成日期乱写。
 */
function timeOf(row: Record<string, unknown>): string {
  const raw = pick(row, 'date')
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    const ms = raw > 1e11 ? raw : raw * 1000
    return new Date(ms).toISOString().slice(0, 19).replace('T', ' ')
  }
  const raw2 = typeof raw === 'string' ? raw : ''
  if (/^\d{13}$/.test(raw2)) return new Date(Number(raw2)).toISOString().slice(0, 19).replace('T', ' ')
  return raw2.slice(0, 19)
}

/**
 * 报告期归一。MCP 返回的日期有三种形态：`2026-09-30`、`20260930`、
 * 毫秒时间戳 `1790697600000`（财信就是这种）。统一成 YYYY-MM-DD，
 * 否则「按报告期合并三张表」永远对不上。
 */
function periodOf(row: Record<string, unknown>): string {
  const raw = pick(row, 'date') ?? row.endDate ?? row.REPORT_DATE
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    const ms = raw > 1e11 ? raw : raw * 1000
    return new Date(ms).toISOString().slice(0, 10)
  }
  if (typeof raw === 'string') {
    const digits = raw.replace(/[^0-9]/g, '')
    if (/^\d{8}$/.test(digits)) return `${digits.slice(0, 4)}-${digits.slice(4, 6)}-${digits.slice(6, 8)}`
    if (/^\d{13}$/.test(digits)) return new Date(Number(digits)).toISOString().slice(0, 10)
    return raw.slice(0, 10)
  }
  return ''
}

function pick(row: Record<string, unknown>, key: FieldKey): unknown {
  for (const alias of FIELD_ALIASES[key]) {
    const value = row[alias]
    if (value !== undefined && value !== null && value !== '') return value
  }
  return undefined
}

function toNumber(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'string') {
    const cleaned = value.replace(/[,%\s]/g, '')
    if (cleaned === '' || cleaned === '-' || cleaned === '--') return null
    const n = Number(cleaned)
    return Number.isFinite(n) ? n : null
  }
  return null
}

function toText(value: unknown): string {
  if (typeof value === 'string') return value.trim()
  if (typeof value === 'number') return String(value)
  return ''
}

/**
 * 从任意 MCP 返回里挖出「一批记录」。
 *
 * MCP 工具的返回值通常是三种形状之一：
 *   ① 直接是数组；
 *   ② { rows: [...] } / { data: [...] } / { result: { data: [...] } }；
 *   ③ 单个对象（实时行情常常如此）。
 * 这里按「数组优先、层级不限」挖第一处对象数组，挖不到就把整体当一个对象。
 */
export function extractRows(payload: unknown, depth = 0): Array<Record<string, unknown>> {
  if (payload === null || payload === undefined) return []
  if (Array.isArray(payload)) {
    const objects = payload.filter((item): item is Record<string, unknown> => typeof item === 'object' && item !== null)
    return objects
  }
  if (typeof payload === 'object') {
    const row = payload as Record<string, unknown>
    // MCP 的 content 包装层：{ content: [{ type: 'text', text: '{"rows":[...]}' }] }
    if (Array.isArray(row.content)) {
      const texts = row.content
        .map(item => (typeof item === 'object' && item !== null ? toText((item as Record<string, unknown>).text) : ''))
        .filter(Boolean)
      for (const text of texts) {
        try {
          const parsed: unknown = JSON.parse(text)
          const rows = extractRows(parsed, depth + 1)
          if (rows.length > 0) return rows
        } catch { /* 不是 JSON 就跳过 */ }
      }
    }
    if (depth < 4) {
      for (const key of ['rows', 'data', 'result', 'list', 'records', 'items', 'indicators']) {
        const child = row[key]
        if (child === undefined) continue
        const rows = extractRows(child, depth + 1)
        if (rows.length > 0) return rows
      }
    }
    // 最后一层兜底：整体当一个对象（实时行情、单期财务都走这条）。
    return [row]
  }
  return []
}

/** 只把 MCP 返回里「认得出字段」的部分读出来，其余原样保留在 raw 里。 */
export class McpProvider implements Provider {
  readonly id: SourceId = 'mcp'
  readonly label = SOURCE_LABEL.mcp

  constructor(
    private readonly ctx: ProviderContext,
    private readonly tools: McpToolMap,
    private readonly enabled: boolean,
  ) {}

  available(): boolean {
    if (!this.enabled) return false
    if (typeof this.ctx.callMcp !== 'function') return false
    return this.resolveTool('quote') !== undefined || this.resolveTool('financials') !== undefined
  }

  private resolveTool(kind: keyof McpToolMap): string | undefined {
    const mapped = this.tools[kind]
    if (mapped !== undefined && mapped !== '') return mapped
    const all = this.ctx.mcpTools?.() ?? []
    return guessTool(all, kind)
  }

  private async call(kind: keyof McpToolMap, code: string, extra: Record<string, unknown> = {}): Promise<unknown> {
    const tool = this.resolveTool(kind)
    if (tool === undefined) throw new Error(`没有可用的 MCP 工具（${kind}），请在「设置 → 数据源」里指定`)
    if (typeof this.ctx.callMcp !== 'function') throw new Error('宿主没有 tools.execute，MCP 数据源不可用')
    return this.ctx.callMcp(tool, { code, ...extra })
  }

  async quote(code: string): Promise<Quote | null> {
    const payload = await this.call('quote', code)
    const rows = extractRows(payload)
    const row = rows[0]
    if (!row) return null
    const price = toNumber(pick(row, 'price'))
    if (price === null) return null

    // 涨跌幅两套口径：百分数字段直接用，比例字段乘 100。
    // 财信 `changePriceRate: -0.004659` 是比例，直接当百分数会显示成 -0.005%，
    // 差了 100 倍——这种错在报告里最难被发现。
    const pct = toNumber(pick(row, 'changePct'))
    const ratio = toNumber(pick(row, 'changeRatio'))
    const changePct = pct !== null ? pct : ratio === null ? null : ratio * 100

    let pe = toNumber(pick(row, 'pe'))
    let pb = toNumber(pick(row, 'pb'))
    let marketCap = toNumber(pick(row, 'marketCap'))
    let industry = toText(pick(row, 'industry')) || null

    // 实时行情接口普遍不含估值，用「详情」工具补一次。
    // 补不到就是 null —— 不拿上季度的 PE 冒充当前值。
    if (pe === null && pb === null && marketCap === null) {
      const detail = await this.detail(code)
      if (detail) {
        pe = toNumber(pick(detail, 'pe'))
        pb = toNumber(pick(detail, 'pb'))
        marketCap = toNumber(pick(detail, 'marketCap'))
        industry = industry ?? (toText(pick(detail, 'industry')) || null)
      }
    }

    return {
      code,
      name: toText(pick(row, 'name')) || code,
      price,
      changePct,
      open: toNumber(pick(row, 'open')),
      high: toNumber(pick(row, 'high')),
      low: toNumber(pick(row, 'low')),
      prevClose: toNumber(pick(row, 'prevClose')),
      turnover: toNumber(pick(row, 'turnover')),
      pe,
      pb,
      marketCap,
      industry,
      fetchedAt: new Date().toISOString(),
      source: 'mcp',
    }
  }

  /** 调「详情」工具；没配映射或解析不出就返回 null，不抛错打断行情。 */
  private async detail(code: string): Promise<Record<string, unknown> | null> {
    const tool = this.resolveTool('detail')
    if (tool === undefined || typeof this.ctx.callMcp !== 'function') return null
    try {
      return extractRows(await this.ctx.callMcp(tool, { code }))[0] ?? null
    } catch {
      return null
    }
  }

  /** 日线：优先用映射的 technical 工具；没有就返回空（技术面交给下一个 Provider）。 */
  async bars(code: string, days: number): Promise<Bar[]> {
    const tool = this.resolveTool('technical')
    if (tool === undefined || typeof this.ctx.callMcp !== 'function') return []
    const payload = await this.ctx.callMcp(tool, { code, days, limit: days })
    const rows = extractRows(payload)
    const bars: Bar[] = []
    for (const row of rows) {
      const close = toNumber(pick(row, 'price'))
      const date = toText(pick(row, 'date')).slice(0, 10)
      if (close === null || date === '') continue
      bars.push({
        date,
        open: toNumber(pick(row, 'open')),
        close,
        high: toNumber(pick(row, 'high')),
        low: toNumber(pick(row, 'low')),
        // 有的源给量、有的不给。不给就是 null，交给 registry 明确标注，
        // 绝不填 0——那会算出「量能归零」的假信号。
        volume: toNumber(pick(row, 'volume')),
      })
    }
    return bars.sort((a, b) => (a.date < b.date ? -1 : 1))
  }

  async finance(code: string): Promise<FinancePeriod[]> {
    // 财务往往是「一个报表一个工具」。指标表覆盖营收/净利/ROE/现金流，
    // 资产负债率与总资产常只出现在另外两张表里，所以按需再补两次。
    const payload = await this.call('financials', code, { reType: '1' })
    const rows = extractRows(payload)
    if (rows.length === 0) return []

    const [cashflowRows, balanceRows] = await Promise.all([
      this.extraTable('cashflow', code),
      this.extraTable('balance', code),
    ])
    const byPeriod = (list: Array<Record<string, unknown>>): Map<string, Record<string, unknown>> => {
      const map = new Map<string, Record<string, unknown>>()
      for (const row of list) {
        const key = periodOf(row)
        if (key !== '') map.set(key, row)
      }
      return map
    }
    const cashByPeriod = byPeriod(cashflowRows)
    const balanceByPeriod = byPeriod(balanceRows)

    const out: FinancePeriod[] = []
    for (const row of rows) {
      const period = periodOf(row)
      if (period === '') continue
      const cash = cashByPeriod.get(period)
      const balance = balanceByPeriod.get(period)
      const assets = toNumber(pick(row, 'totalAssets')) ?? toNumber(pick(balance ?? {}, 'totalAssets'))
      const liabilities = toNumber(pick(row, 'totalLiabilities')) ?? toNumber(pick(balance ?? {}, 'totalLiabilities'))
      const quarter = toNumber(pick(row, 'quarter'))
      out.push({
        period,
        // 有季度号就写成 2026Q3，没有就用日期：报告里一眼能看出这是第几季
        periodName: quarter === null ? period : `${period.slice(0, 4)}${quarter === 4 ? '年报' : `Q${quarter}`}`,
        revenue: toNumber(pick(row, 'revenue')),
        revenueYoy: toNumber(pick(row, 'revenueYoy')),
        netProfit: toNumber(pick(row, 'netProfit')),
        netProfitYoy: toNumber(pick(row, 'netProfitYoy')),
        roe: toNumber(pick(row, 'roe')),
        grossMargin: toNumber(pick(row, 'grossMargin')),
        netMargin: toNumber(pick(row, 'netMargin')),
        // 接口直接给资产负债率时优先用它：自己用总负债/总资产算，
        // 在「总资产含少数股东权益」的口径下会差零点几个点。
        debtRatio: toNumber(pick(row, 'debtRatio'))
          ?? (assets !== null && liabilities !== null && assets !== 0 ? (liabilities / assets) * 100 : null),
        ocf: toNumber(pick(row, 'ocf')) ?? toNumber(pick(cash ?? {}, 'ocf')),
        cashFromSales: toNumber(pick(row, 'cashFromSales')) ?? toNumber(pick(cash ?? {}, 'cashFromSales')),
        eps: toNumber(pick(row, 'eps')),
        bps: toNumber(pick(row, 'bps')),
        totalAssets: assets,
        totalLiabilities: liabilities,
      })
    }
    return out.sort((a, b) => (a.period < b.period ? 1 : -1)).slice(0, 8)
  }

  /** 拉一张附加报表；没配映射、调用失败都返回空数组（让它安静降级）。 */
  private async extraTable(kind: 'cashflow' | 'balance', code: string): Promise<Array<Record<string, unknown>>> {
    const tool = this.resolveTool(kind)
    if (tool === undefined || typeof this.ctx.callMcp !== 'function') return []
    try {
      return extractRows(await this.ctx.callMcp(tool, { code, reType: '1' }))
    } catch {
      return []
    }
  }

  /** 情绪面 MCP 通常没有；返回 null 让数据面降级，不硬凑。 */
  async sentiment(_code: string): Promise<Sentiment | null> {
    return null
  }

  async news(code: string, limit: number): Promise<NewsItem[]> {
    const payload = await this.call('news', code, { page_num: 1, page_size: limit })
    const rows = extractRows(payload)
    return rows
      .map(row => {
        const title = toText(pick(row, 'title'))
        const content = toText(pick(row, 'content'))
        return {
          date: timeOf(row),
          title,
          content,
          media: toText(pick(row, 'media')),
          url: toText(pick(row, 'url')),
          marketSignal: /(主力资金|资金流|净流入|净流出|融资融券|龙虎榜|北向资金|行情异动|涨停|跌停|换手率)/.test(`${title} ${content}`),
        }
      })
      .filter(item => item.title !== '')
      .slice(0, limit)
  }

  async search(keyword: string, limit: number): Promise<SymbolHit[]> {
    const tool = this.resolveTool('search')
    if (tool === undefined || typeof this.ctx.callMcp !== 'function') return []
    const payload = await this.ctx.callMcp(tool, { keyword, limit })
    return extractRows(payload)
      .map(row => ({
        code: toText((row as Record<string, unknown>).code ?? (row as Record<string, unknown>).symbol),
        name: toText(pick(row, 'name')),
        market: toText((row as Record<string, unknown>).market ?? ''),
      }))
      .filter(hit => /^\d{6}$/.test(hit.code))
      .slice(0, limit)
  }
}
