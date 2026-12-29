/** 数据面的统一形状。所有 Provider 都实现同一组方法，编排层不关心数据从哪来。 */
import type { SourceId } from '../config.ts'

export interface Quote {
  code: string
  name: string
  /** 最新价（元/股） */
  price: number | null
  /** 涨跌幅 % */
  changePct: number | null
  open: number | null
  high: number | null
  low: number | null
  prevClose: number | null
  /** 换手率 % */
  turnover: number | null
  pe: number | null
  pb: number | null
  /** 总市值（元） */
  marketCap: number | null
  /** 计价货币：A 股 CNY，港股 HKD。卡片按此选「元 / 港元」 */
  currency?: 'CNY' | 'HKD'
  /** 行业名（东财口径）；拿不到为 null，不要编 */
  industry: string | null
  /** 价格口径说明（如「非交易时段，价格取昨收」）；正常行情为 undefined */
  priceNote?: string
  fetchedAt: string
  source: SourceId
}

export interface Bar {
  date: string
  open: number | null
  close: number
  high: number | null
  low: number | null
  volume: number | null
}

export interface TechnicalSummary {
  lastDate: string
  lastClose: number
  changePct5d: number | null
  changePct20d: number | null
  ma5: number | null
  ma20: number | null
  ma60: number | null
  rsi14: number | null
  macdDiff: number | null
  macdDea: number | null
  macdHist: number | null
  latestVolume: number | null
  volumeMa5: number | null
  volumeMa20: number | null
  volumeRatioVs20d: number | null
  trend: string
}

export interface Technical {
  summary: TechnicalSummary
  series: {
    date: string[]
    close: number[]
    volume: Array<number | null>
    /**
     * 开 / 高 / 低（与 close 等长）。只有部分数据源提供；不提供时缺省，
     * 消费方必须自己区分「没有」和「有值」，不能拿 close 冒充开盘价。
     */
    open?: Array<number | null>
    high?: Array<number | null>
    low?: Array<number | null>
  }
}

/** 一个报告期的财务快照。金额单位：元。 */
export interface FinancePeriod {
  /** 2026-09-30 */
  period: string
  periodName: string
  revenue: number | null
  revenueYoy: number | null
  netProfit: number | null
  netProfitYoy: number | null
  /** 加权 ROE % */
  roe: number | null
  grossMargin: number | null
  netMargin: number | null
  debtRatio: number | null
  /** 经营活动现金流净额 */
  ocf: number | null
  /** 销售商品、提供劳务收到的现金 */
  cashFromSales: number | null
  eps: number | null
  bps: number | null
  totalAssets: number | null
  totalLiabilities: number | null
}

export interface Sentiment {
  /** 机构参与度（0~1 的比例值，展示时乘 100） */
  institutionParticipation: number | null
  /** 关注指数 0~100 */
  attentionIndex: number | null
  /** 主力成本 */
  mainCost: number | null
  /** 主力净流入（元） */
  mainNetInflow: number | null
  /** 综合得分 */
  score: number | null
  /** 人气排名 */
  rank: number | null
  changePct: number | null
  turnover: number | null
  fetchedAt: string
}

export interface NewsItem {
  date: string
  title: string
  content: string
  media: string
  url: string
  /** true = 资金/行情类资讯，不是经营事件。新闻分析师必须区别对待。 */
  marketSignal: boolean
}

export interface SymbolHit {
  code: string
  name: string
  market: string
}

/** 单只票的完整数据卡原料。缺失的字段一律 null，绝不用 0 冒充。 */
export interface StockData {
  code: string
  name: string
  quote: Quote | null
  technical: Technical | null
  finance: FinancePeriod[]
  sentiment: Sentiment | null
  news: NewsItem[]
  /** 每一项数据实际来自哪个 Provider */
  sources: Record<string, SourceId>
  /** 取数过程中的降级与失败说明，会原样进数据卡，让模型如实标注 */
  warnings: string[]
}

export interface ProviderContext {
  /** 取数超时（毫秒） */
  timeoutMs: number
  /** 调用 MCP 工具的统一入口（仅 mcp provider 用） */
  callMcp?: (tool: string, args: Record<string, unknown>) => Promise<unknown>
  /** 当前可用的 MCP 工具名清单（用于工具映射与关键字猜测） */
  mcpTools?: () => string[]
  /** 结构化日志 */
  log?: (message: string) => void
}

export interface Provider {
  readonly id: SourceId
  readonly label: string
  /** 是否可用（MCP 没配就是不可用；东财永远可用）。 */
  available(): boolean
  quote(code: string): Promise<Quote | null>
  bars(code: string, days: number): Promise<Bar[]>
  finance(code: string): Promise<FinancePeriod[]>
  sentiment(code: string): Promise<Sentiment | null>
  news(code: string, limit: number): Promise<NewsItem[]>
  search?(keyword: string, limit: number): Promise<SymbolHit[]>
}
