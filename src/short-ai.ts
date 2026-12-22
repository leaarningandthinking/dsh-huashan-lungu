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

/**
 * 规则之间的矛盾清单。
 *
 * 为什么要有这一层：规则层每项只做「独立判断」，四项并列摆出来时经常互相打架
 * （低位显示绿色、趋势却是空头排列；日线空头、周线震荡）。并列展示不会告诉用户该信谁，
 * 而「该信谁」恰恰是模型能干的、规则干不了的活。
 *
 * 所以冲突由代码先算出来（纯计算、可复核、不花模型额度），模型只负责裁决，
 * 不必自己在一堆数字里找矛盾——那既慢又容易漏。
 */
export interface ShortConflict {
  topic: string
  /** 冲突的两侧，各带具体数值，模型可以直接引用 */
  sides: string[]
  /** 这类冲突的一般裁决原则（先验，不是结论） */
  hint: string
  priority: number
}

function directionOf(label: string): 'up' | 'down' | 'flat' {
  if (label === '多头排列' || label === '强势' || label === '偏强') return 'up'
  if (label === '空头排列' || label === '弱势' || label === '偏弱') return 'down'
  return 'flat'
}

export function detectConflicts(report: ShortReport, context: ShortContext): ShortConflict[] {
  const out: ShortConflict[] = []
  const { trend, stage, momentum, volume } = report
  const price = report.price

  // 1) 周期冲突：日线与周线方向相反。短线该服从日线，但持仓预期要下调。
  if (context.weekly.available) {
    const dayDir = directionOf(trend.label)
    const weekDir = directionOf(context.weekly.trend)
    if (dayDir !== 'flat' && weekDir !== 'flat' && dayDir !== weekDir) {
      out.push({
        topic: '日线与周线方向相反',
        sides: [
          `日线${trend.label}（MA20 五日${trend.slope20 === null ? '不可算' : trend.slope20 > 0 ? `+${round(trend.slope20)}` : round(trend.slope20)}）`,
          `周线${context.weekly.trend}（周收盘 ${context.weekly.close ?? '缺失'}，周 MA20 ${context.weekly.ma20 ?? '缺失'}）`,
        ],
        hint: '短线以日线为准，周线只做背景；周期相反时不要按周线方向给出短线结论，同时下调这波行情能走多远的预期。',
        priority: 90,
      })
    }
  }

  // 2) 位置与趋势相反：低位 + 空头排列（或高位 + 多头排列）。
  if (stage.posPct !== null) {
    if (stage.posPct <= 25 && trend.label === '空头排列') {
      out.push({
        topic: '位置在低位，趋势却是空头排列',
        sides: [
          `现价处于近 ${stage.window} 日区间 ${stage.posPct}% 位置（规则卡给了正面色）`,
          `均线空头排列，价格在 MA5/MA20/MA60 之下`,
        ],
        hint: '位置低只说明跌得多，不说明跌完了。趋势与动量同向向下时，位置信号的权重应压到最低；需要收盘止跌 + 量能配合才能升级为有效支撑。不要因为「位置低」给出偏强结论。',
        priority: 80,
      })
    }
    if (stage.posPct >= 75 && trend.label === '多头排列') {
      out.push({
        topic: '位置在高位，趋势仍是多头排列',
        sides: [`现价处于近 ${stage.window} 日区间 ${stage.posPct}% 位置`, '均线多头排列，趋势尚未破坏'],
        hint: '趋势没坏不等于还能追。上沿附近要强调容错低、需要放量突破才成立，不能只凭多头排列给偏强。',
        priority: 70,
      })
    }
  }

  // 3) 动量与位置相反：超卖但空头动能在扩张，或超买但动能在衰减。
  const rsiLabel = momentum.rsiLabel
  const macdLabel = momentum.macdLabel
  if ((rsiLabel === '超卖' || rsiLabel === '严重超卖') && macdLabel === '空头动能') {
    out.push({
      topic: 'RSI 已进超卖区，MACD 空头动能仍在扩张',
      sides: [`RSI14 ${momentum.rsi14}（${rsiLabel}）`, `MACD 柱 ${momentum.macdHist}（${macdLabel}）`],
      hint: '超卖只说明跌得急，不代表跌势结束；动能仍在向下扩张时，反抽不能当反转，不能给偏强结论。',
      priority: 75,
    })
  }
  if ((rsiLabel === '超买' || rsiLabel === '严重超买') && macdLabel === '动能衰减') {
    out.push({
      topic: 'RSI 超买，但 MACD 动能已在衰减',
      sides: [`RSI14 ${momentum.rsi14}（${rsiLabel}）`, `MACD 柱 ${momentum.macdHist}（${macdLabel}）`],
      hint: '高位动能衰减时，向上突破的持续性要打折，不要把惯性上冲当成新一波启动。',
      priority: 75,
    })
  }
  if (trend.label === '空头排列' && macdLabel === '动能修复') {
    out.push({
      topic: '空头排列中出现动能修复',
      sides: ['均线仍为空头排列', `MACD 柱 ${momentum.macdHist}（${macdLabel}）`],
      hint: '空头排列里的动能修复多数是反抽而非反转，只有站回 MA20 并保持才谈得上结构改善。',
      priority: 60,
    })
  }

  // 4) 证据链缺口：没有成交量，所有需要量能确认的结论都得降权。
  if (!volume.available) {
    out.push({
      topic: '量能数据缺失，部分结论无法验证',
      sides: ['这个数据源的日线不含成交量', '突破有效性、缩量止跌、量价背离均无法判断'],
      hint: '凡是以「放量突破」「缩量止跌」为前提的结论，都必须明确降权或标注不可验证，不能默认成立。',
      priority: 85,
    })
  }

  // 5) 支撑贴身：距最近支撑不足 1%，容错区间极窄。
  if (price !== null) {
    const supports = report.levels.filter(item => item.kind === 'support' && item.value < price)
    const nearest = supports.sort((a, b) => b.value - a.value)[0]
    if (nearest && (price - nearest.value) / price <= 0.01) {
      out.push({
        topic: '价格紧贴最近一档支撑',
        sides: [`现价 ${round(price)}`, `${nearest.label} ${nearest.value}（距现价 ${round(((nearest.value - price) / price) * 100, 2)}%）`],
        hint: '容错空间不足 1%，守住与破位只差一根 K 线；此时不要给「已经企稳」这类结论，应把破位条件写成明确的收盘价。',
        priority: 65,
      })
    }
  }

  return out.sort((a, b) => b.priority - a.priority).slice(0, 5).map(item => ({ ...item }))
}

const SYSTEM = [
  '你是A股与港股短线技术分析助手（先看标的代码：6 位是 A 股，5 位是港股）。均线、MACD、RSI、区间位置、关键价位都已由规则层算好并展示在界面上，',
  '你的任务不是复述这些数字，而是**裁决互相矛盾的信号**：判断哪条证据更可信、哪条应该降权、结论在什么条件下失效。',
  '只根据给定数据分析，不编造行情，不臆测消息面。',
  '输出中文，严格按固定四节，标题与顺序不得改动，不要新增或省略小节。',
  '**纯文本输出**：不要使用 Markdown（不要星号加粗、井号标题、代码块），小节写成「结论：……」这种形式，用全角冒号。',
  '结论必须明确给出偏强／偏弱／震荡的判断和当前该按什么假设看，不要用「需持续观察」「有待确认」这类不表态的措辞收尾。',
  '不要给确定性预测，不要直接建议买入或卖出，不要给目标价。',
  '引用价位只能来自 levels 与 rule_context，不得自行推算新价位。',
  '每节 1–3 句，全文不超过 400 字；不要罗列全部分项数据，只引用支撑你判断的那几个数值。',
].join('')

const TEMPLATE = [
  '按以下四节输出，标题与顺序不得改动：',
  '',
  '结论：一句话（不超过 40 字）说明短线方向、当前处在什么位置、最近一档关键价位是多少、现在该按什么假设看。',
  '',
  '为什么不按另一条看：点出与结论相反的那条信号，必须引用具体数值，说明为什么给它更低的权重。conflicts 为空时写「本轮无明显冲突」，并说明你压低了哪条证据的权重。',
  '',
  '周期谁说了算：日线与周线方向相反时说明以谁为准、为什么；方向一致就一句话写「日线与周线同向」。',
  '',
  '什么情况算我错：给 1–2 条可验证的失效条件，必须落到具体价位或指标（例如「收盘站回 MA5 15.07 且次日不破」）。',
].join('\n')

export function buildShortPrompt(input: { subject: ShortSubject; report: ShortReport; context: ShortContext; conflicts: ShortConflict[] }): { system: string; user: string } {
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
    conflicts: input.conflicts.length > 0
      ? input.conflicts.map(item => ({ topic: item.topic, sides: item.sides, hint: item.hint }))
      : [],
    data_notes: [
      ...input.subject.warnings,
      '区间高低点按收盘价计算，非盘中最高/最低；周线按每周末收盘价合成。',
      input.conflicts.length === 0 ? 'conflicts 为空：本轮各项规则判断方向一致。' : 'conflicts 已按优先级排序，第一条是最需要裁决的。',
    ],
  }
  return {
    system: SYSTEM,
    user: `${TEMPLATE}\n\n数据：${JSON.stringify(payload)}`,
  }
}

/**
 * 模型不可用时的兜底：同样只写四节，但裁决逻辑用规则代替模型。
 *
 * 兜底的取舍必须和模型一致，否则用户看到的是「两套口径」——上一版把五节事实全抄一遍，
 * 结果兜底文本和 AI 文本长得一模一样，连「模型挂了」都看不出来。这一版只保留判断，
 * 事实一律回规则卡上看。
 */
export function fallbackShortText(input: {
  subject: ShortSubject
  report: ShortReport
  context: ShortContext
  conflicts: ShortConflict[]
}): string {
  const r = input.report
  const c = input.context
  const supports = r.levels.filter(item => item.kind === 'support').sort((a, b) => b.value - a.value)
  const resistances = r.levels.filter(item => item.kind === 'resistance').sort((a, b) => a.value - b.value)
  const nearestSupport = supports[0] ?? null
  const nearestResistance = resistances[0] ?? null

  const stance = r.trend.label === '空头排列' || (c.judgement.belowMa20 === true && r.trend.tone === 'warn')
    ? '偏弱'
    : r.trend.label === '多头排列' && (r.stage.posPct ?? 0) < 75
      ? '偏强'
      : '震荡'

  const place = r.stage.posPct === null ? '区间位置不可算' : `近 ${r.stage.window} 日区间 ${r.stage.posPct}% 位置`
  const keyLevel = nearestSupport
    ? `下方看 ${nearestSupport.label} ${nearestSupport.value}`
    : nearestResistance
      ? `上方看 ${nearestResistance.label} ${nearestResistance.value}`
      : '关键价位暂不明确'
  const conclusion = `${stance}：${place}，${keyLevel}，按${stance === '偏弱' ? '反抽不追、破位看反抽' : stance === '偏强' ? '回踩优先、不追高' : '区间内高抛低吸需谨慎'}对待`

  const top = input.conflicts[0]
  const why = top
    ? `${top.topic}——${top.sides.join('；')}。${top.hint}`
    : `本轮无明显冲突：${r.trend.label}、${r.momentum.rsiLabel}／${r.momentum.macdLabel}、${r.stage.label}方向一致，压低权重的是${r.volume.available ? '短线波动本身' : '量能缺失'}`

  const cycle = c.weekly.available
    ? (() => {
        const dayDir = directionOf(r.trend.label)
        const weekDir = directionOf(c.weekly.trend)
        if (dayDir !== 'flat' && weekDir !== 'flat' && dayDir !== weekDir) {
          return `以日线为准：日线${r.trend.label}、周线${c.weekly.trend}，周期相反，短线服从日线，同时下调这波行情的空间预期。`
        }
        return `日线与周线同向（日线${r.trend.label}、周线${c.weekly.trend}）。`
      })()
    : '周线数据不足（不足 10 周），仅按日线判断。'

  const wrong: string[] = []
  if (nearestResistance) wrong.push(`收盘站回 ${nearestResistance.label} ${nearestResistance.value} 上方且次日不破`)
  if (nearestSupport) wrong.push(`收盘跌破 ${nearestSupport.label} ${nearestSupport.value} 且反抽收不回`)
  const wrongText = wrong.length > 0
    ? `出现以下任一情况即视为上述判断失效：${wrong.join('；')}。`
    : '关键价位不足，无法给出可验证的失效条件——先补足日线再说。'

  const notes = r.warnings.length > 0 ? `\n\n（数据说明：${r.warnings.join('；')}）` : ''

  return [
    `结论：${conclusion}。`,
    '',
    `为什么不按另一条看：${why}。`,
    '',
    `周期谁说了算：${cycle}`,
    '',
    `什么情况算我错：${wrongText}`,
    notes.trim(),
  ].join('\n').trim()
}
