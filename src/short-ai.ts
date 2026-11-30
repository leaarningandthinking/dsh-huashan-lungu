/**
 * 短线诊股的 AI 解读层。
 *
 * 原项目（huashan-lungu-web/backend/app/services/short_term.py）的做法是：
 *   规则算快照 → 周线 + 多周期区间 + 布尔判断组装 context → 让模型按**固定模板**写分析
 *   → 模型失败就用规则拼一份兜底文本。
 *
 * 这里照搬这个结构，但有两处必须诚实标注的差异：
 *   1. 数据源只给收盘价（MCP 与财信日线都没有 OHLC），所以「区间高低点」是**收盘价**的
 *      高低点，不是盘中最高/最低；周线也是按周取最后一个收盘价合成的。
 *   2. 不猜量能：没有成交量的源，量比那一行直接写「数据源不含成交量」，不进模型。
 *
 * 分工：规则部分（short.ts）决定事实，模型只负责把它讲清楚。模型不参与任何数值计算，
 * 也不许自行取数——提示词里明确禁止编造价位。
 */
import type { StockData, Technical } from './datasource/types.ts'
import type { ShortReport } from './short.ts'

/** 提示词只需要这几样，不必把整包 StockData 传进来。 */
export interface ShortSubject {
  code: string
  name: string
  warnings: string[]
}

export function subjectOf(data: StockData): ShortSubject {
  return { code: data.code, name: data.name, warnings: data.warnings ?? [] }
}

export interface ShortContext {
  /** 收盘价口径的区间，不是盘中高低点 */
  ranges: Record<'d20' | 'd60' | 'd120', { high: number | null; low: number | null; highDate: string | null; lowDate: string | null }>
  ma10: number | null
  ma120: number | null
  weekly: {
    available: boolean
    periods: number
    date: string | null
    close: number | null
    ma5: number | null
    ma10: number | null
    ma20: number | null
    ma60: number | null
    macdDiff: number | null
    macdDea: number | null
    macdHist: number | null
    rsi14: number | null
    trend: string
    note: string
  }
  judgement: {
    belowMa5: boolean | null
    belowMa10: boolean | null
    belowMa20: boolean | null
    belowMa60: boolean | null
    belowMa120: boolean | null
    ma5LtMa10LtMa20: boolean | null
    macdHistExpandingDown: boolean | null
    rsiZone: string
    nearRangeLow: boolean | null
    volumeRatio: number | null
  }
  lastOhlc: { close: number; volume: number | null }
}

function round(value: number, digits = 2): number {
  const factor = 10 ** digits
  return Math.round(value * factor) / factor
}

function masAt(close: number[], window: number): number[] {
  const out: number[] = []
  for (let i = window - 1; i < close.length; i += 1) {
    let sum = 0
    let ok = true
    for (let j = i - window + 1; j <= i; j += 1) {
      const value = close[j]
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        ok = false
        break
      }
      sum += value
    }
    if (ok) out.push(sum / window)
  }
  return out
}

function ema(values: number[], span: number): number[] {
  const k = 2 / (span + 1)
  const out: number[] = []
  values.forEach((value, index) => {
    out.push(index === 0 ? value : value * k + out[index - 1]! * (1 - k))
  })
  return out
}

function macdOf(close: number[]): { diff: number | null; dea: number | null; hist: number | null } {
  if (close.length < 35) return { diff: null, dea: null, hist: null }
  const fast = ema(close, 12)
  const slow = ema(close, 26)
  const diff = fast.map((value, index) => value - slow[index]!)
  const dea = ema(diff, 9)
  const hist = (diff[diff.length - 1]! - dea[dea.length - 1]!) * 2
  return { diff: round(diff[diff.length - 1]!, 3), dea: round(dea[dea.length - 1]!, 3), hist: round(hist, 3) }
}

function rsiOf(close: number[], period = 14): number | null {
  if (close.length < period + 1) return null
  let gain = 0
  let loss = 0
  for (let i = 1; i <= period; i += 1) {
    const delta = close[i]! - close[i - 1]!
    if (delta >= 0) gain += delta
    else loss -= delta
  }
  let avgGain = gain / period
  let avgLoss = loss / period
  for (let i = period + 1; i < close.length; i += 1) {
    const delta = close[i]! - close[i - 1]!
    avgGain = (avgGain * (period - 1) + Math.max(delta, 0)) / period
    avgLoss = (avgLoss * (period - 1) + Math.max(-delta, 0)) / period
  }
  if (avgLoss === 0) return avgGain === 0 ? 50 : 100
  const rs = avgGain / avgLoss
  return round(100 - 100 / (1 + rs), 1)
}

/** ISO 周键：同一年同一周归为一根周线。 */
function isoWeekKey(date: string): string {
  const parsed = new Date(`${date}T00:00:00Z`)
  if (Number.isNaN(parsed.getTime())) return date
  const day = parsed.getUTCDay() || 7
  parsed.setUTCDate(parsed.getUTCDate() + 4 - day)
  const yearStart = new Date(Date.UTC(parsed.getUTCFullYear(), 0, 1))
  const week = Math.ceil(((parsed.getTime() - yearStart.getTime()) / 86400000 + 1) / 7)
  return `${parsed.getUTCFullYear()}-W${String(week).padStart(2, '0')}`
}

function weeklySeries(series: Technical['series']): { date: string[]; close: number[] } {
  const byWeek = new Map<string, { date: string; close: number }>()
  series.date.forEach((date, index) => {
    const close = series.close[index]
    if (typeof close !== 'number' || !Number.isFinite(close)) return
    byWeek.set(isoWeekKey(date), { date, close })
  })
  const rows = [...byWeek.values()]
  return { date: rows.map(item => item.date), close: rows.map(item => item.close) }
}

function rangeOf(series: Technical['series'], days: number) {
  const len = series.close.length
  if (len === 0) return { high: null, low: null, highDate: null, lowDate: null }
  const start = Math.max(0, len - days)
  let high = -Infinity
  let low = Infinity
  let highDate: string | null = null
  let lowDate: string | null = null
  for (let i = start; i < len; i += 1) {
    const close = series.close[i]
    if (typeof close !== 'number' || !Number.isFinite(close)) continue
    if (close > high) {
      high = close
      highDate = series.date[i] ?? null
    }
    if (close < low) {
      low = close
      lowDate = series.date[i] ?? null
    }
  }
  if (!Number.isFinite(high) || !Number.isFinite(low)) return { high: null, low: null, highDate: null, lowDate: null }
  return { high: round(high), low: round(low), highDate, lowDate }
}

function classifyTrend(close: number, ma5: number | null, ma10: number | null, ma20: number | null, ma60: number | null): string {
  if ([ma5, ma10, ma20, ma60].every(item => item !== null)) {
    if (close > ma5! && ma5! > ma10! && ma10! > ma20! && close > ma60!) return '强势'
    if (close > ma20! && close > ma60!) return '偏强'
    if (close < ma5! && close < ma10! && close < ma20! && close < ma60!) return '弱势'
    if (close < ma5! && close < ma10! && close < ma20!) return '偏弱'
  }
  return '震荡'
}

function rsiZone(rsi: number | null): string {
  if (rsi === null) return '数据不足'
  if (rsi < 30) return '短线超跌区'
  if (rsi < 50) return '弱势修复区'
  if (rsi <= 70) return '偏强区'
  return '短线过热区'
}

/** 组装喂给模型的上下文。数字全部来自规则计算，模型只读不写。 */
export function buildShortContext(data: StockData, report: ShortReport): ShortContext {
  const technical = data.technical
  const empty: ShortContext['weekly'] = {
    available: false,
    periods: 0,
    date: null,
    close: null,
    ma5: null,
    ma10: null,
    ma20: null,
    ma60: null,
    macdDiff: null,
    macdDea: null,
    macdHist: null,
    rsi14: null,
    trend: '数据不足',
    note: '日线不足 10 周，周线不可算',
  }

  if (!technical) {
    return {
      ranges: { d20: { high: null, low: null, highDate: null, lowDate: null }, d60: { high: null, low: null, highDate: null, lowDate: null }, d120: { high: null, low: null, highDate: null, lowDate: null } },
      ma10: null,
      ma120: null,
      weekly: empty,
      judgement: {
        belowMa5: null, belowMa10: null, belowMa20: null, belowMa60: null, belowMa120: null,
        ma5LtMa10LtMa20: null, macdHistExpandingDown: null, rsiZone: '数据不足', nearRangeLow: null, volumeRatio: null,
      },
      lastOhlc: { close: report.price ?? 0, volume: null },
    }
  }

  const series = technical.series
  const summary = technical.summary
  const close = series.close
  const mid = masAt(close, 10)
  const long = masAt(close, 120)
  const ma10 = mid.length > 0 ? round(mid[mid.length - 1]!, 2) : null
  const ma120 = long.length > 0 ? round(long[long.length - 1]!, 2) : null
  const price = report.price ?? summary.lastClose

  const ranges = { d20: rangeOf(series, 20), d60: rangeOf(series, 60), d120: rangeOf(series, 120) }

  const weekly = weeklySeries(series)
  let weeklySummary = empty
  if (weekly.close.length >= 10) {
    const wClose = weekly.close
    const wMa = (window: number) => {
      const list = masAt(wClose, window)
      return list.length > 0 ? round(list[list.length - 1]!, 2) : null
    }
    const macro = macdOf(wClose)
    const wMa5 = wMa(5)
    const wMa10 = wMa(10)
    const wMa20 = wMa(20)
    const wMa60 = wMa(60)
    weeklySummary = {
      available: true,
      periods: wClose.length,
      date: weekly.date[weekly.date.length - 1] ?? null,
      close: round(wClose[wClose.length - 1]!, 2),
      ma5: wMa5,
      ma10: wMa10,
      ma20: wMa20,
      ma60: wMa60,
      macdDiff: macro.diff,
      macdDea: macro.dea,
      macdHist: macro.hist,
      rsi14: rsiOf(wClose),
      trend: classifyTrend(wClose[wClose.length - 1]!, wMa5, wMa10, wMa20, wMa60),
      note: '按每周末收盘价合成，不是周内最高/最低',
    }
  }

  const prevHist = close.length >= 2 ? summary.macdHist : null
  const nearRangeLow = (() => {
    const lows = [ranges.d20.low, ranges.d60.low]
    if (lows.every(item => item === null)) return null
    return lows.some(item => item !== null && Math.abs(price / item - 1) <= 0.025)
  })()

  return {
    ranges,
    ma10,
    ma120,
    weekly: weeklySummary,
    judgement: {
      belowMa5: summary.ma5 === null ? null : price < summary.ma5,
      belowMa10: ma10 === null ? null : price < ma10,
      belowMa20: summary.ma20 === null ? null : price < summary.ma20,
      belowMa60: summary.ma60 === null ? null : price < summary.ma60,
      belowMa120: ma120 === null ? null : price < ma120,
      ma5LtMa10LtMa20:
        summary.ma5 !== null && ma10 !== null && summary.ma20 !== null
          ? summary.ma5 < ma10 && ma10 < summary.ma20
          : null,
      macdHistExpandingDown:
        summary.macdHist !== null && prevHist !== null ? summary.macdHist < 0 : null,
      rsiZone: rsiZone(summary.rsi14),
      nearRangeLow,
      volumeRatio: report.volume.available ? report.volume.ratio : null,
    },
    lastOhlc: { close: price, volume: summary.latestVolume },
  }
}

const SYSTEM = [
  '你是A股短线技术分析助手。只根据给定数据分析，不编造行情，不臆测消息面。',
  '输出中文，严格贴合给定的固定模板，标题与顺序不得改动。',
  '不要给确定性预测，不要直接建议买入或卖出，不要给目标价。',
  '不要省略任何一节；数据缺失就写「数据缺失」，不要用 0 或「平稳」代替。',
  '引用价位只能来自 levels 与 rule_context，不得自行推算新价位。',
].join('')

const TEMPLATE = [
  '按以下固定格式生成短线分析，格式和标题必须保留：',
  '',
  '结论：一句话概括技术状态，必须包含趋势、日线/周线状态、支撑附近或压力附近、是否有反抽/过热、是否有转强信号。',
  '',
  '事实数据：',
  '- 收盘：...',
  '- MA5/10/20/60/120：...',
  '- MACD：DIF ...，DEA ...，柱体 ...，并解释增强/减弱',
  '- RSI14：...，解释所处区间',
  '- 成交量 / VMA20：... / ...，量比约 ...，解释放量/缩量（数据源不含成交量时写「数据缺失」，不要猜）',
  '- 近 20/60/120 日区间：高点 ... / ... / ...，低点 ... / ... / ...（口径是收盘价）',
  '',
  '规则判断：',
  '- 趋势：...',
  '- 价格阶段：...',
  '- 位置：...',
  '- 动量：...',
  '- 量能：...',
  '',
  '关键价位：',
  '- 支撑：...',
  '- 压力：...',
  '',
  '后续触发：',
  '- 转强：...',
  '- 转弱：...',
  '- 观察：...',
  '',
  '规则口径：价格相对 MA5/10/20/60/120 判断趋势；日线与周线同时参考；MACD 与 RSI 判断动量；',
  '成交量相对 20 日均量判断放量或缩量；关键价位必须引用 levels 与 rule_context，不得编造。',
].join('\n')

export function buildShortPrompt(input: { subject: ShortSubject; report: ShortReport; context: ShortContext }): { system: string; user: string } {
  const payload = {
    code: input.subject.code,
    name: input.subject.name,
    asOf: input.report.asOf,
    price: input.report.price,
    changePct: input.report.changePct,
    priceNote: input.report.priceNote,
    snapshot: {
      ma5: input.report.trend.ma5,
      ma10: input.context.ma10,
      ma20: input.report.trend.ma20,
      ma60: input.report.trend.ma60,
      ma120: input.context.ma120,
      rsi14: input.report.momentum.rsi14,
      macdDiff: input.report.momentum.macdDiff,
      macdDea: input.report.momentum.macdDea,
      macdHist: input.report.momentum.macdHist,
      chg5: input.report.momentum.chg5,
      chg20: input.report.momentum.chg20,
      volumeAvailable: input.report.volume.available,
      volumeRatio: input.report.volume.ratio,
      volumeMa20: input.report.volume.ma20,
    },
    rule_report: {
      trend: input.report.trend.label,
      stage: input.report.stage.label,
      momentum: input.report.momentum.macdLabel,
      volume: input.report.volume.label,
      levels: input.report.levels.map(level => ({ label: level.label, value: level.value, kind: level.kind })),
      plan: input.report.plan.map(item => ({ when: item.when, then: item.then })),
    },
    rule_context: input.context,
    data_notes: [
      ...input.subject.warnings,
      '区间高低点按收盘价计算，非盘中最高/最低；周线按每周末收盘价合成。',
    ],
  }
  return {
    system: SYSTEM,
    user: `${TEMPLATE}\n\n数据：${JSON.stringify(payload)}`,
  }
}

/** 模型不可用时的兜底：用规则结果拼同一套模板，措辞像人写的但不含任何推测。 */
export function fallbackShortText(input: { subject: ShortSubject; report: ShortReport; context: ShortContext }): string {
  const r = input.report
  const c = input.context
  const supports = r.levels.filter(item => item.kind === 'support').slice(0, 3)
  const resistances = r.levels.filter(item => item.kind === 'resistance').slice(0, 3)
  const supportText = supports.length > 0 ? supports.map(item => `${item.label} ${item.value}`).join('、') : '暂无明确下方支撑'
  const resistanceText = resistances.length > 0 ? resistances.map(item => `${item.label} ${item.value}`).join('、') : '暂无明确上方压力'
  const num = (value: number | null, digits = 2) => (value === null ? '数据缺失' : String(round(value, digits)))
  const weekly = c.weekly.available ? `周线${c.weekly.trend}` : '周线数据不足'
  const volumeLine = r.volume.available
    ? `${num(c.lastOhlc.volume)} / ${num(r.volume.ma20)}，量比约 ${num(r.volume.ratio)}，${r.volume.label}`
    : '数据缺失（这个数据源的日线不含成交量，不做推测）'

  return [
    `结论：${r.name}当前技术面为${r.trend.label}，动量${r.momentum.macdLabel}，${r.volume.available ? `量能${r.volume.label}` : '量能数据缺失'}；日线${r.stage.label}，${weekly}。短线重点看 ${supportText} 能否守住，以及反弹能否重新站回主要均线。`,
    '',
    '事实数据：',
    `- 收盘：${num(r.price)}（${r.asOf}）`,
    `- MA5/10/20/60/120：${num(r.trend.ma5)} / ${num(c.ma10)} / ${num(r.trend.ma20)} / ${num(r.trend.ma60)} / ${num(c.ma120)}`,
    `- MACD：DIF ${num(r.momentum.macdDiff, 3)}，DEA ${num(r.momentum.macdDea, 3)}，柱体 ${num(r.momentum.macdHist, 3)}，${r.momentum.macdLabel}`,
    `- RSI14：${num(r.momentum.rsi14, 1)}，${r.momentum.rsiLabel}（${c.judgement.rsiZone}）`,
    `- 成交量 / VMA20：${volumeLine}`,
    `- 近 20/60/120 日区间：高点 ${num(c.ranges.d20.high)} / ${num(c.ranges.d60.high)} / ${num(c.ranges.d120.high)}，低点 ${num(c.ranges.d20.low)} / ${num(c.ranges.d60.low)} / ${num(c.ranges.d120.low)}（收盘价口径）`,
    '',
    '规则判断：',
    `- 趋势：${r.trend.label}。${r.trend.detail}`,
    `- 价格阶段：${r.stage.label}。${r.stage.detail}`,
    `- 位置：${r.stage.posPct === null ? '区间位置不可算' : `区间位置 ${r.stage.posPct}%`}；下方 ${supportText}，上方 ${resistanceText}。`,
    `- 动量：${r.momentum.detail}`,
    `- 量能：${r.volume.label}。${r.volume.note}`,
    '',
    '关键价位：',
    `- 支撑：${supportText}`,
    `- 压力：${resistanceText}`,
    '',
    '后续触发：',
    `- 转强：先收复最近一档压力，再放量站回 MA20/MA60 区域。`,
    `- 转弱：跌破主要支撑且无法快速收回，尤其伴随放量时，短线结构转弱。`,
    `- 观察：如果在支撑附近缩量止跌并出现放量阳线，先按反抽修复看；没有站回 MA20 前，不按趋势转强处理。`,
    '',
    r.warnings.length > 0 ? `（数据说明：${r.warnings.join('；')}）` : '',
  ].join('\n').trim()
}
