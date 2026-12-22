/**
 * 数据卡片：把取到的结构化数据压成给模型看的 markdown。
 *
 * 为什么不用 JSON 直灌：原项目踩过的坑是「JSON 一长就被截断，被截掉的正好是
 * 现金流和负债」。所以这里按分析师视角分别排布，字段少而稳，并且所有缺失值
 * 统一写「—」或「未取到」，绝不用 0 填充——0 会被模型当成真实数字引用。
 */
import type { AnalystRole, RiskRole } from './analysts.ts'
import { ANALYST_LABELS } from './analysts.ts'
import type { FinancePeriod, StockData } from '../datasource/types.ts'
import { isHkCode } from '../symbol.ts'

export interface Holding {
  code: string
  name: string
  /** 仓位占比（0~1），仅持仓模式有 */
  weight?: number | null
  /** 浮盈亏（-1~+1），仅持仓模式有 */
  pnl?: number | null
}

const DASH = '—'

function money(value: number | null | undefined, unit = '元'): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return DASH
  const abs = Math.abs(value)
  if (abs >= 1e8) return `${(value / 1e8).toFixed(2)} 亿${unit}`
  if (abs >= 1e4) return `${(value / 1e4).toFixed(2)} 万${unit}`
  return `${value.toFixed(2)}${unit === '' ? '' : ` ${unit}`}`
}

/** 报价单位：港股用港元，A 股用元（财报金额另算，港股按披露货币不硬标）。 */
function unitOf(code: string): string {
  return isHkCode(code) ? '港元' : '元'
}

function num(value: number | null | undefined, digits = 2): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return DASH
  return value.toFixed(digits)
}

function pct(value: number | null | undefined, digits = 2): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return DASH
  return `${value.toFixed(digits)}%`
}

function signedPct(value: number | null | undefined, digits = 2): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return DASH
  return `${value >= 0 ? '+' : ''}${value.toFixed(digits)}%`
}

function rows(title: string, items: Array<[string, string]>): string[] {
  const lines = [`### ${title}`]
  for (const [label, value] of items) lines.push(`- ${label}: ${value}`)
  lines.push('')
  return lines
}

/** 基本面卡：估值 + 财务摘要（近 4 期）。 */
function fundamentalCard(stock: StockData): string {
  const { quote, finance } = stock
  if (!quote && finance.length === 0) return `# 基本面数据卡片 · ${stock.name}（${stock.code}）\n\n（基本面数据暂时拉不到）`

  const parts: string[] = [`# 基本面数据卡片 · ${stock.name}（${stock.code}）`, '']
  const quoteUnit = unitOf(stock.code)
  // 港股财报金额按公司披露货币（人民币/港元/美元都有），不硬标「元」也不硬标「港元」，
  // 只在数据质量提示里说明；A 股照旧标元。
  const financeUnit = isHkCode(stock.code) ? '' : '元'
  if (quote) {
    parts.push(`## 当前估值（${new Date(quote.fetchedAt).toLocaleString('zh-CN', { hour12: false })} · ${quote.source === 'mcp' ? '自有 MCP' : '东财直连'}）`)
    parts.push(`- 最新价: ${num(quote.price)} ${quoteUnit}`)
    // 价格口径必须说清：非交易时段拿到的是昨收，若被当成现价去算买卖点，结论就错了。
    if (quote.priceNote) parts.push(`- 价格口径: ${quote.priceNote}（不得当作盘中成交价使用）`)
    parts.push(`- 涨跌幅: ${signedPct(quote.changePct)}`)
    parts.push(`- 市盈率 PE: ${num(quote.pe)}`)
    parts.push(`- 市净率 PB: ${num(quote.pb)}`)
    parts.push(`- 总市值: ${money(quote.marketCap, quoteUnit)}`)
    parts.push(`- 换手率: ${pct(quote.turnover)}`)
    if (quote.industry) parts.push(`- 所属行业: ${quote.industry}`)
    parts.push('')
  }

  if (finance.length === 0) {
    parts.push('## 财务摘要')
    parts.push('- 未取到财务数据（不得据此推断盈利与现金流状况）')
    parts.push('')
  } else {
    const recent = finance.slice(0, 4)
    parts.push(`## 财务摘要（近 ${recent.length} 期 · 数据源 ${stock.sources.finance === 'mcp' ? '自有 MCP' : '东财直连'}）`)
    parts.push('')
    parts.push('### 利润表')
    for (const period of recent) {
      parts.push(`- ${period.periodName || period.period}: 营业收入 ${money(period.revenue, financeUnit)}（同比 ${signedPct(period.revenueYoy)}）`
        + `；归母净利润 ${money(period.netProfit, financeUnit)}（同比 ${signedPct(period.netProfitYoy)}）`
        + `；毛利率 ${pct(period.grossMargin)}；净利率 ${pct(period.netMargin)}`)
    }
    parts.push('')
    parts.push('### 现金流与偿债')
    for (const period of recent) {
      parts.push(`- ${period.periodName || period.period}: 经营现金流净额 ${money(period.ocf, financeUnit)}`
        + (period.cashFromSales !== null ? `；销售收现 ${money(period.cashFromSales, financeUnit)}` : '')
        + `；资产负债率 ${pct(period.debtRatio)}`)
    }
    parts.push('')
    parts.push('### 每股与回报')
    for (const period of recent) {
      parts.push(`- ${period.periodName || period.period}: ROE ${pct(period.roe)}；EPS ${num(period.eps)}；BPS ${num(period.bps)}`)
    }
    parts.push('')

    // 现金流质量：A 股看收现比（销售收现 ÷ 营业收入）；港股没有销售收现科目，
    // 用经营现金流净额 ÷ 营业收入替代，指标名直接写清楚分子口径。
    const hk = isHkCode(stock.code)
    const ratioRows = recent
      .filter(period => (hk ? period.ocf !== null : period.cashFromSales !== null) && period.revenue !== null && period.revenue !== 0)
      .map(period => {
        const numerator = hk ? period.ocf : period.cashFromSales
        return `${period.periodName || period.period} ${(((numerator ?? 0) / (period.revenue ?? 1)) * 100).toFixed(1)}%`
      })
    if (ratioRows.length > 0) {
      parts.push(hk ? '### 经营现金流 / 营业收入' : '### 收现比（销售收现 ÷ 营业收入）')
      parts.push(`- ${ratioRows.join('；')}`)
      parts.push('')
    }

    // 港股加看现金含量：经营现金流净额 ÷ 归母净利润，覆盖卡片展示的全部近 4 期。
    // 两种失真情形都保留该期并标「不适用」，避免模型把失真的百分比当成真实信号：
    //   1) 净利润 ≤ 0：亏损或零利润让比值变负、失去分母意义；
    //   2) 经营现金流 < 0：利润为正但现金流出，比值同样为负，且原因与亏损不同。
    if (hk) {
      const profitRows = recent
        .filter(period => period.ocf !== null && period.netProfit !== null)
        .map(period => {
          const label = period.periodName || period.period
          const netProfit = period.netProfit ?? 0
          const ocf = period.ocf ?? 0
          if (netProfit <= 0) return `${label} 不适用（净利润${netProfit < 0 ? '为负' : '为零'}）`
          if (ocf < 0) return `${label} 不适用（经营现金流为负）`
          return `${label} ${((ocf / netProfit) * 100).toFixed(1)}%`
        })
      if (profitRows.length > 0) {
        parts.push('### 经营现金流 / 净利润')
        parts.push(`- ${profitRows.join('；')}`)
        parts.push('- 注：净利润 ≤ 0 或经营现金流为负的期次比值不具解释力，标为不适用')
        parts.push('')
      }
    }
  }

  parts.push('## 行业估值对标')
  parts.push(quote?.industry
    ? `- 本次仅提供个股口径估值（PE ${num(quote.pe)} / PB ${num(quote.pb)}），未提供同行业 PE/PB 中位数，因此不做行业溢价或折价的量化对比，只做个股口径观察。`
    : '- 本次未提供可比行业估值对标，估值只能做个股口径观察。')
  if (stock.warnings.length > 0) {
    parts.push('')
    parts.push('## 数据质量提示')
    for (const warning of stock.warnings) parts.push(`- ${warning}`)
  }
  return parts.join('\n')
}

/** 情绪卡：千股千评 + 交易情绪资讯（明确与经营新闻区分）。 */
function sentimentCard(stock: StockData): string {
  const parts: string[] = [`# 情绪数据卡片 · ${stock.name}（${stock.code}）`, '']
  const s = stock.sentiment
  if (!s) {
    parts.push(isHkCode(stock.code)
      ? '（港股无千股千评指标；情绪面仅依据下方交易情绪资讯判断）'
      : '（情绪数据暂时拉不到）')
  } else {
    parts.push('## 千股千评指标')
    parts.push(`- 机构参与度: ${s.institutionParticipation === null ? DASH : `${(s.institutionParticipation * 100).toFixed(2)}%`}`)
    parts.push(`- 关注指数: ${num(s.attentionIndex, 1)}`)
    parts.push(`- 主力成本: ${num(s.mainCost)} ${unitOf(stock.code)}`)
    parts.push(`- 主力净流入: ${money(s.mainNetInflow)}`)
    parts.push(`- 综合得分: ${num(s.score, 1)}${s.rank === null ? '' : `（人气排名 ${s.rank}）`}`)
    parts.push(`- 当日涨跌幅: ${signedPct(s.changePct)}；换手率: ${pct(s.turnover)}`)
    if (stock.quote?.price != null && s.mainCost != null && s.mainCost !== 0) {
      const gap = (stock.quote.price / s.mainCost - 1) * 100
      parts.push(`- 现价相对主力成本: ${signedPct(gap)}`)
    }
    parts.push('')
  }

  const signals = stock.news.filter(item => item.marketSignal)
  if (signals.length > 0) {
    parts.push('## 交易情绪资讯')
    parts.push('以下内容来自新闻源中的资金流、融资融券、龙虎榜、北向资金、涨跌幅或行情异动类条目；请把它们作为市场情绪和资金行为证据，不要写成公司新闻。')
    parts.push('')
    for (const item of signals.slice(0, 8)) {
      parts.push(`- ${item.date}｜${item.media}｜${item.title}`)
      if (item.content) parts.push(`  ${item.content.slice(0, 120)}`)
    }
    parts.push('')
  }
  if (stock.warnings.length > 0) {
    parts.push('## 数据质量提示')
    for (const warning of stock.warnings) parts.push(`- ${warning}`)
  }
  return parts.join('\n')
}

/** 新闻卡：只给事件型新闻，资金类条目单独标出。 */
function newsCard(stock: StockData): string {
  const parts: string[] = [`# 近期新闻资讯 · ${stock.name}（${stock.code}）`, '']
  parts.push('请只基于下列新闻标题、时间、来源和摘要提炼新闻事件；不要把行情、资金流、技术形态或投资逻辑作为新闻结论。')
  parts.push('')
  if (stock.news.length === 0) {
    parts.push('（新闻数据暂时拉不到）')
    return parts.join('\n')
  }
  const events = stock.news.filter(item => !item.marketSignal)
  const signals = stock.news.filter(item => item.marketSignal)
  if (events.length === 0) {
    parts.push('本次抓到的条目全部是资金/行情类资讯，未取得公司经营类新闻事件。')
  } else {
    parts.push('## 新闻条目')
    for (const item of events.slice(0, 10)) {
      parts.push(`- [${item.date}] ${item.title}`)
      parts.push(`  来源：${item.media || DASH}`)
      if (item.content) parts.push(`  摘要：${item.content.slice(0, 200)}`)
    }
  }
  if (signals.length > 0) {
    parts.push('')
    parts.push('## 另附：资金/行情类条目（不是经营新闻，不得当作新闻事件写）')
    for (const item of signals.slice(0, 6)) parts.push(`- [${item.date}] ${item.title}`)
  }
  return parts.join('\n')
}

/** 技术卡：指标摘要 + 近 60 日序列（压成紧凑 CSV，避免 JSON 撑爆）。 */
function technicalCard(stock: StockData): string {
  const parts: string[] = [`# 技术指标卡片 · ${stock.name}（${stock.code}）`, '']
  const t = stock.technical
  if (!t) {
    parts.push('（技术数据暂时拉不到：日线不足或接口失败）')
    return parts.join('\n')
  }
  const s = t.summary
  parts.push('## 技术摘要')
  parts.push(`- 最新交易日: ${s.lastDate}`)
  parts.push(`- 最新收盘价: ${num(s.lastClose)} ${unitOf(stock.code)}`)
  parts.push(`- 近 5 日涨跌幅: ${signedPct(s.changePct5d)}`)
  parts.push(`- 近 20 日涨跌幅: ${signedPct(s.changePct20d)}`)
  parts.push(`- MA5: ${num(s.ma5)}；MA20: ${num(s.ma20)}；MA60: ${num(s.ma60)}`)
  parts.push(`- RSI14: ${num(s.rsi14)}`)
  parts.push(`- MACD Diff: ${num(s.macdDiff, 3)}；DEA: ${num(s.macdDea, 3)}；柱: ${num(s.macdHist, 3)}`)
  // 成交量单位随市场：东财 A 股日线是「手」，港股是「股」。标错单位会让量能判断差 100 倍。
  const volumeUnit = isHkCode(stock.code) ? '股' : '手'
  parts.push(`- 最新成交量: ${num(s.latestVolume, 0)} ${volumeUnit}；5 日均量: ${num(s.volumeMa5, 0)}；20 日均量: ${num(s.volumeMa20, 0)}`)
  parts.push(`- 量能 / 20 日均量: ${num(s.volumeRatioVs20d)}`)
  parts.push(`- 趋势判断: ${s.trend}`)
  parts.push('')

  const tail = Math.min(60, t.series.date.length)
  parts.push(`## 近 ${tail} 日价格与成交量序列（日期,收盘,成交量）`)
  const start = t.series.date.length - tail
  for (let i = start; i < t.series.date.length; i += 1) {
    parts.push(`${t.series.date[i]},${num(t.series.close[i])},${num(t.series.volume[i], 0)}`)
  }
  return parts.join('\n')
}

/** 按角色出卡。 */
export function buildDataCard(role: AnalystRole, stock: StockData): string {
  switch (role) {
    case 'fundamental': return fundamentalCard(stock)
    case 'sentiment': return sentimentCard(stock)
    case 'news': return newsCard(stock)
    case 'technical': return technicalCard(stock)
  }
}

/** 喂给大师 / 风控 / 投资经理的汇总数据卡（对应 structured_report.py）。 */
export function buildDebateCard(
  holdings: Holding[],
  analystResults: Partial<Record<AnalystRole, { text: string; failed?: boolean }>>,
  mode: string,
): string {
  const parts: string[] = []
  if (mode === 'single') {
    parts.push('# 单股研究标的')
    parts.push('用户仅选择了单只股票进行论股分析，未提供当前持仓、成本价、持仓占比或浮盈亏。')
    parts.push('后续讨论应按「候选标的研究/是否值得建立或继续观察」的口径处理，不要假设用户已经持有仓位。')
    for (const h of holdings) parts.push(`- ${h.name}（${h.code}）`)
  } else {
    parts.push('# 用户持仓')
    for (const h of holdings) {
      let line = `- ${h.name}（${h.code}`
      if (h.weight !== undefined && h.weight !== null) line += `, 占比 ${(h.weight * 100).toFixed(1)}%`
      if (h.pnl !== undefined && h.pnl !== null) line += `, 浮盈亏 ${h.pnl >= 0 ? '+' : ''}${(h.pnl * 100).toFixed(1)}%`
      line += '）'
      parts.push(line)
    }
  }
  parts.push('')

  for (const role of ['fundamental', 'sentiment', 'news', 'technical'] as AnalystRole[]) {
    const label = ANALYST_LABELS[role]
    const result = analystResults[role]
    parts.push(`## ${label}的报告`)
    if (!result || result.failed || result.text.trim() === '') {
      parts.push('（该维度数据暂时缺失）')
    } else {
      const text = result.text.trim()
      parts.push(text.length > 4000 ? `${text.slice(0, 4000)}\n…（已截断）` : text)
    }
    parts.push('')
  }
  return parts.join('\n')
}

/** 风控要看的输入：数据卡 + 研究经理 + 圆桌记录。 */
export function buildRiskInput(
  debateCardText: string,
  researchManager: string,
  transcript: Array<{ master: string; round: number; text: string }>,
  label: (role: RiskRole) => string,
): string {
  const parts = [debateCardText, '', '## 研究经理的分歧地图', researchManager || '（本轮未产出）', '']
  if (transcript.length === 0) {
    parts.push('## 大师圆桌观点', '（本轮未选大师或未产出）')
  } else {
    parts.push('## 大师圆桌观点')
    for (const turn of transcript) {
      parts.push(`### 第 ${turn.round} 轮 · ${turn.master}`)
      parts.push(turn.text)
      parts.push('')
    }
  }
  void label
  return parts.join('\n')
}

/** 投资经理要看的输入：数据卡 + 研究经理 + 圆桌 + 风控。 */
export function buildManagerInput(
  debateCardText: string,
  researchManager: string,
  transcript: Array<{ master: string; round: number; text: string }>,
  risk: Partial<Record<RiskRole, string>>,
): string {
  const parts = [debateCardText, '', '## 研究经理的分歧地图', researchManager || '（本轮未产出）', '']
  parts.push('## 大师圆桌观点')
  if (transcript.length === 0) parts.push('（本轮未选大师或未产出）')
  for (const turn of transcript) {
    parts.push(`### 第 ${turn.round} 轮 · ${turn.master}`)
    parts.push(turn.text)
    parts.push('')
  }
  parts.push('## 风控审核')
  const risks = Object.entries(risk)
  if (risks.length === 0) parts.push('（本轮未产出）')
  for (const [role, text] of risks) {
    parts.push(`### ${role === 'aggressive' ? '激进派风控官' : '保守派风控官'}`)
    parts.push(text ?? '')
    parts.push('')
  }
  return parts.join('\n')
}

/** 摘要要看的输入：前面所有产物。 */
export function buildSummaryInput(
  debateCardText: string,
  researchManager: string,
  transcript: Array<{ master: string; round: number; text: string }>,
  risk: Partial<Record<RiskRole, string>>,
  manager: string,
): string {
  const parts = [debateCardText, '', '## 研究经理的分歧地图', researchManager || '（本轮未产出）', '']
  parts.push('## 大师圆桌观点')
  if (transcript.length === 0) parts.push('（本轮未选大师）')
  for (const turn of transcript) {
    parts.push(`### 第 ${turn.round} 轮 · ${turn.master}`)
    parts.push(turn.text)
    parts.push('')
  }
  parts.push('## 风控审核')
  const risks = Object.entries(risk)
  if (risks.length === 0) parts.push('（本轮未产出）')
  for (const [role, text] of risks) parts.push(`### ${role === 'aggressive' ? '激进派' : '保守派'}：${text ?? ''}`)
  parts.push('')
  parts.push('## 投资经理决策')
  parts.push(manager || '（本轮未产出）')
  return parts.join('\n')
}

/** 财务期的紧凑摘要，给模型在辩论里引用（避免每次都翻整张卡）。 */
export function financeHint(finance: FinancePeriod[]): string {
  const latest = finance[0]
  if (!latest) return '财务数据未取到'
  return `${latest.periodName || latest.period} 营收 ${money(latest.revenue)}、归母净利 ${money(latest.netProfit)}、ROE ${pct(latest.roe)}`
}
