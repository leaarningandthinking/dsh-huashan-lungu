/**
 * 财信证券 Provider（HTTP 网关直连）。
 *
 * 为什么是 HTTP 而不是 MCP：财信开放平台的 MCP 服务页明确标注「即将上线」，
 * 当前对外只有 Skill 那套 `common_bus` 网关 + `apiKey` 请求头。协议不同，
 * 不能塞进 mcp.ts 那条 ctx.tools.execute 的通道，所以单独一路 provider。
 * 官方 MCP 上线后，这个 key 通用，届时可切回 MCP 通道而不必重新申请。
 *
 * 能力边界（实测 2026-11-30，贵州茅台）：
 *   有 —— 行情详情（PE/PB/市值/行业/ROE）、日线 250 天、财务四表、资金分档、个股资讯/研报/公告
 *   无 —— 日线不含成交量；无千股千评（机构参与度/关注指数）
 *
 * 两处刻意的保守处理：
 *   1) 同比自己按「同期」算，不用接口的 `*YOY` 字段。那些字段单位不统一
 *      （`npParentCompanyYOY: -0.2465` 到底是 -0.25% 还是 -24.65%，无从确认），
 *      猜错就是往数据卡里灌错数。宁可自己算，算不出就给 null。
 *   2) 日线的 volume 一律 null。财信这个接口确实不返回量，用 0 填会算出
 *      「量能为零」的假象——那正是本项目明令禁止的做法。
 */
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { SourceId } from '../config.ts'
import { DEFAULT_CX_API_URL, SOURCE_LABEL } from '../config.ts'
import type {
  Bar, FinancePeriod, NewsItem, Provider, ProviderContext, Quote, Sentiment, StockData,
} from './types.ts'

export interface CxConfig {
  enabled: boolean
  apiUrl: string
  /** 面板里直接填；留空则回落到环境变量与 ~/.config/caixin/config.json */
  apiKey?: string
}

interface CxResp {
  retCode?: number | string
  message?: string
  msg?: string
  status?: string
  data?: unknown
}

/** 财信返回的是毫秒时间戳，统一转成 YYYY-MM-DD。 */
function dateOf(value: unknown): string {
  if (typeof value === 'number' && Number.isFinite(value)) {
    const ms = value > 1e11 ? value : value * 1000
    return new Date(ms).toISOString().slice(0, 10)
  }
  if (typeof value === 'string' && value !== '') return value.slice(0, 10)
  return ''
}

function num(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'string' && value.trim() !== '' && value !== '--') {
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : null
  }
  return null
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function rowsOf(data: unknown): Array<Record<string, unknown>> {
  if (Array.isArray(data)) return data.filter((item): item is Record<string, unknown> => typeof item === 'object' && item !== null)
  if (typeof data === 'object' && data !== null) return [data as Record<string, unknown>]
  return []
}

/**
 * 按 key 读本机财信 Skill 的配置。
 * 生产环境里 key 一般由面板填；这个回落是为了「本机已经装过财信 Skill」的用户
 * 装完插件就能用，不必再复制粘贴一遍。
 */
function readLocalKey(): string {
  const env = process.env.CXZQ_API_KEY
  if (typeof env === 'string' && env.startsWith('CXZQ_')) return env
  try {
    const path = join(homedir(), '.config', 'caixin', 'config.json')
    if (!existsSync(path)) return ''
    const raw = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
    const key = raw.CXZQ_API_KEY
    return typeof key === 'string' ? key : ''
  } catch {
    return ''
  }
}

export class CxProvider implements Provider {
  readonly id: SourceId = 'cx'
  readonly label = SOURCE_LABEL.cx

  private readonly key: string

  constructor(
    private readonly ctx: ProviderContext,
    private readonly config: CxConfig,
  ) {
    this.key = (config.apiKey ?? '').trim() !== '' ? (config.apiKey as string).trim() : readLocalKey()
  }

  available(): boolean {
    return this.config.enabled && this.key !== ''
  }

  /** 密钥是否来自本机财信 Skill 的配置（面板上要据此提示「已自动识别」）。 */
  keyFromLocal(): boolean {
    return (this.config.apiKey ?? '').trim() === '' && this.key !== ''
  }

  private async call(cmd: string, params: Record<string, unknown>): Promise<unknown> {
    if (this.key === '') throw new Error('未配置财信 API Key')
    const response = await fetch(this.config.apiUrl, {
      method: 'POST',
      headers: {
        accept: 'application/json, text/plain, */*',
        'content-type': 'application/json',
        apiKey: this.key,
      },
      body: JSON.stringify({ cmd, params }),
      signal: AbortSignal.timeout(this.ctx.timeoutMs),
    })
    if (!response.ok) throw new Error(`财信接口 HTTP ${response.status}`)
    const body = (await response.json()) as CxResp
    const code = body.retCode
    if (code !== undefined && code !== null && code !== 0 && code !== '0') {
      throw new Error(`财信接口错误 ${String(code)}：${body.message ?? body.msg ?? '未知原因'}`)
    }
    if (body.status === 'error') throw new Error(`财信接口错误：${body.message ?? body.msg ?? '未知原因'}`)
    return body.data
  }

  private market(type: string, code: string, extra: Record<string, unknown> = {}): Promise<unknown> {
    return this.call('code_market_analysis', { type, code, ...extra })
  }

  private financeTable(type: string, code: string): Promise<unknown> {
    return this.call('code_finance_analysis', { type, code, reType: '1' })
  }

  /**
   * 行情 = 详情（估值/行业/名称）+ 日线最后两根（价与涨跌）。
   * 详情接口不返回现价，这是接口设计，不是缺数据。
   */
  async quote(code: string): Promise<Quote | null> {
    const [infoRaw, historyRaw] = await Promise.all([
      this.market('info', code),
      this.market('history', code, { days: 2 }),
    ])
    const info = rowsOf(infoRaw)[0]
    const bars = rowsOf(historyRaw)
    if (!info && bars.length === 0) return null

    const last = bars[bars.length - 1] ?? {}
    const price = num(last.closePrice) ?? num(last.currentPrice)
    const prevClose = num(last.preClose)
    // 停牌或当日无成交：price 为空就不给涨跌幅，不拿 0 冒充平盘。
    const changePct = price === null ? null : num(last.changePriceRate) === null ? null : (num(last.changePriceRate) as number) * 100

    const name = text(info?.abbrName) || text(last.stockName)
    if (name === '' && price === null) return null

    const note = price === null ? '财信未返回当日收盘价（可能停牌）' : undefined
    return {
      code,
      name,
      price,
      changePct,
      open: num(last.openPrice),
      high: num(last.maxPrice),
      low: num(last.minPrice),
      prevClose,
      // 财信行情详情不含换手率。
      turnover: null,
      pe: num(info?.pe),
      pb: num(info?.pb),
      marketCap: num(info?.totalMV),
      industry: text(info?.industry) === '' ? null : text(info?.industry),
      priceNote: note,
      fetchedAt: new Date().toISOString(),
      source: 'cx',
    }
  }

  /**
   * 日线。财信 history 上限 250 根，且**不含成交量**——量一律 null，
   * 由 registry 在技术指标里如实标注「量能缺失」，不用 0 填。
   */
  async bars(code: string, days: number): Promise<Bar[]> {
    const want = Math.min(250, Math.max(30, days + 30))
    const rows = rowsOf(await this.market('history', code, { days: want }))
    const out: Bar[] = []
    for (const row of rows) {
      const date = dateOf(row.tradingDate)
      const close = num(row.closePrice) ?? num(row.currentPrice)
      if (date === '' || close === null) continue
      out.push({
        date,
        open: num(row.openPrice),
        close,
        high: num(row.maxPrice),
        low: num(row.minPrice),
        volume: null,
      })
    }
    return out
  }

  /**
   * 财务：主要指标 + 资产负债表 + 现金流量表，按报告期合并，取最近 8 期。
   *
   * 口径对齐 em.ts（两边字段名不同但含义一致）：
   *   operatingReenue           → 营收（累计口径；operatingRevenue 是单季，别混）
   *   npFromParentCompanyOwners → 归母净利
   *   roeWeightedRate / grossIncomeRatio / netProfitRatio / debtAssetsRatio
   *   netOperateCashFlow / goodsSaleServiceRenderCash → 经营现金流与销售收现
   */
  async finance(code: string): Promise<FinancePeriod[]> {
    const [mainRaw, cashRaw, balanceRaw] = await Promise.all([
      this.financeTable('indicators', code),
      this.financeTable('cashflow', code),
      this.financeTable('balance', code),
    ])

    const cashByPeriod = new Map<string, Record<string, unknown>>()
    for (const row of rowsOf(cashRaw)) cashByPeriod.set(dateOf(row.endDate), row)
    const balanceByPeriod = new Map<string, Record<string, unknown>>()
    for (const row of rowsOf(balanceRaw)) balanceByPeriod.set(dateOf(row.endDate), row)

    const periods = rowsOf(mainRaw)
      .map(row => ({ row, period: dateOf(row.endDate) }))
      .filter(item => item.period !== '')
      .sort((a, b) => (a.period < b.period ? 1 : -1))

    // 同期映射：2026-09-30 的同比对手是 2025-09-30。不混季报口径。
    const samePeriodPrev = new Map<string, string>()
    const byMonthDay = new Map<string, string>()
    for (const { period } of periods) {
      const monthDay = period.slice(5)
      const prev = byMonthDay.get(monthDay)
      if (prev !== undefined) samePeriodPrev.set(period, prev)
      byMonthDay.set(monthDay, period)
    }
    const revenueByPeriod = new Map<string, number | null>()
    const profitByPeriod = new Map<string, number | null>()
    for (const { row, period } of periods) {
      revenueByPeriod.set(period, num(row.operatingReenue) ?? num(row.operatingRevenue))
      profitByPeriod.set(period, num(row.npFromParentCompanyOwners) ?? num(row.mainIndexNetProfit))
    }

    const out: FinancePeriod[] = []
    for (const { row, period } of periods.slice(0, 8)) {
      const cash = cashByPeriod.get(period)
      const balance = balanceByPeriod.get(period)
      const prev = samePeriodPrev.get(period)
      const revenue = revenueByPeriod.get(period) ?? null
      const profit = profitByPeriod.get(period) ?? null
      const prevRevenue = prev === undefined ? null : revenueByPeriod.get(prev) ?? null
      const prevProfit = prev === undefined ? null : profitByPeriod.get(prev) ?? null
      const quarter = num(row.quarter)
      out.push({
        period,
        periodName: quarter === null ? period : `${period.slice(0, 4)}${quarter === 4 ? '年报' : `Q${quarter}`}`,
        revenue,
        revenueYoy: yoy(revenue, prevRevenue),
        netProfit: profit,
        netProfitYoy: yoy(profit, prevProfit),
        roe: num(row.roeWeightedRate),
        grossMargin: num(row.grossIncomeRatio),
        netMargin: num(row.netProfitRatio),
        debtRatio: num(row.debtAssetsRatio),
        ocf: num(cash?.netOperateCashFlow) ?? num(row.netOperateCashFlow),
        cashFromSales: num(cash?.goodsSaleServiceRenderCash) ?? num(row.goodsSaleServiceRenderCash),
        eps: num(row.basicEPS),
        bps: num(row.netAssetPS),
        totalAssets: num(balance?.totalAssets),
        totalLiabilities: num(balance?.totalLiability),
      })
    }
    return out
  }

  /**
   * 情绪：财信没有千股千评，只有资金分档。
   * 这里只给「主力净流入」= 超大单 + 大单的成交额净差，其余一律 null。
   * 机构参与度 / 关注指数这类派生指标没有原始输入，编不出来。
   */
  async sentiment(code: string): Promise<Sentiment | null> {
    const data = rowsOf(await this.market('fund', code))[0]
    if (!data) return null
    const net = (group: unknown): number => {
      const row = group as Record<string, unknown> | undefined
      if (!row) return 0
      const inflow = num(row.turnover_in)
      const outflow = num(row.turnover_out)
      if (inflow === null || outflow === null) return 0
      return inflow - outflow
    }
    const hasAny = data.large5_grp !== undefined || data.large_grp !== undefined
    if (!hasAny) return null
    return {
      institutionParticipation: null,
      attentionIndex: null,
      mainCost: null,
      mainNetInflow: net(data.large5_grp) + net(data.large_grp),
      score: null,
      rank: null,
      changePct: null,
      turnover: null,
      fetchedAt: new Date().toISOString(),
    }
  }

  /**
   * 新闻：个股资讯（type 5）+ 研报（type 4）。
   * 研报并入新闻是有意的——论股里「机构最近怎么说」比「转发了几条消息」更有信息量，
   * 媒体名会带上券商名，模型自己会区分。
   */
  async news(code: string, limit: number): Promise<NewsItem[]> {
    const pageSize = Math.min(20, Math.max(3, limit))
    const results = await Promise.all([5, 4].map(type =>
      this.call('skill_news_list_by_page', { type, page_num: 1, page_size: pageSize, code })
        .then(rowsOf)
        .catch(() => [] as Array<Record<string, unknown>>)))
    const seen = new Set<string>()
    const out: NewsItem[] = []
    for (const row of [...results[0], ...results[1]]) {
      const title = text(row.title).trim()
      if (title === '' || seen.has(title)) continue
      seen.add(title)
      out.push({
        date: dateOf(row.infoPubDate) || dateOf(row.modifyTime),
        title,
        content: text(row.summary) || text(row.content),
        media: text(row.media),
        url: text(row.h5JumpUrl),
        marketSignal: false,
      })
      if (out.length >= limit) break
    }
    return out
  }
}

/** 同比：拿不到去年同期的基数就是 null，绝不返回 0。 */
function yoy(current: number | null, previous: number | null): number | null {
  if (current === null || previous === null || previous === 0) return null
  return ((current - previous) / Math.abs(previous)) * 100
}

/** 给 status 自检用：探测 key 与端点是否真的能取到数。 */
export async function probeCx(config: CxConfig, timeoutMs: number): Promise<{ ok: boolean; message: string; sample?: StockData['name'] }> {
  const provider = new CxProvider({ timeoutMs }, config)
  if (!provider.available()) return { ok: false, message: '未配置财信 API Key' }
  try {
    const quote = await provider.quote('600519')
    if (!quote) return { ok: false, message: '接口通但未返回行情，请确认 Key 权限' }
    return { ok: true, message: `连通正常（${quote.name} ${quote.price ?? '-'} 元）`, sample: quote.name }
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) }
  }
}
