/**
 * 短线诊股：按固定技术规则生成「观察计划」，不调大模型。
 *
 * 为什么单开一条：完整论股要跑七步、十几轮模型调用，一两分钟起。
 * 盯盘的时候想要的是「这只票现在在什么位置、短线结构有没有坏、关键价位在哪」，
 * 这部分完全由规则决定，模型参与只会让它变慢、还多一层随机性。
 *
 * 输出纪律与原项目一致：
 *   · 拿不到的字段给 null 并说明，不用 0 冒充（典型：MCP 日线不含成交量）
 *   · 只给「条件 → 观察什么」，不给买卖建议、不给目标价
 *   · 每条结论都带依据数值，方便自己复核
 */
import type { StockData, Technical } from './datasource/types.ts'
import { isHkCode } from './symbol.ts'

export type Tone = 'good' | 'warn' | 'neutral'

export interface ShortLevel {
  label: string
  value: number
  kind: 'support' | 'resistance' | 'reference'
  from: '均线' | '区间' | '整数关口'
}

export interface ShortPlanItem {
  when: string
  then: string
  tone: Tone
}

export interface ShortReport {
  code: string
  name: string
  asOf: string
  price: number | null
  changePct: number | null
  priceNote: string | null
  trend: { label: string; tone: Tone; ma5: number | null; ma20: number | null; ma60: number | null; slope20: number | null; detail: string }
  stage: { label: string; tone: Tone; posPct: number | null; high: number | null; low: number | null; window: number; detail: string }
  momentum: { rsi14: number | null; rsiLabel: string; macdLabel: string; macdDiff: number | null; macdDea: number | null; macdHist: number | null; chg5: number | null; chg20: number | null; detail: string }
  volume: { available: boolean; ratio: number | null; ma20: number | null; label: string; note: string }
  levels: ShortLevel[]
  plan: ShortPlanItem[]
  warnings: string[]
  sources: Record<string, string>
  generatedAt: string
}

function round(value: number, digits = 2): number {
  const factor = 10 ** digits
  return Math.round(value * factor) / factor
}

function masOf(series: Technical['series'], window: number): number[] {
  const out: number[] = []
  for (let i = window - 1; i < series.close.length; i += 1) {
    const slice = series.close.slice(i - window + 1, i + 1)
    if (slice.some(item => typeof item !== 'number')) continue
    out.push(slice.reduce((sum, item) => sum + item, 0) / window)
  }
  return out
}

function judgeTrend(summary: Technical['summary'], series: Technical['series']) {
  const { ma5, ma20, ma60 } = summary
  const ma20s = masOf(series, 20)
  // 用 5 个交易日的 MA20 变化衡量斜率，比单日差值抗噪。
  const slope20 = ma20s.length >= 6 ? ma20s[ma20s.length - 1]! - ma20s[ma20s.length - 6]! : null

  if (ma5 === null || ma20 === null) {
    return { label: '数据不足', tone: 'neutral' as Tone, ma5, ma20, ma60, slope20, detail: '日线不足，无法判断均线结构' }
  }
  let label = '均线纠缠'
  let tone: Tone = 'neutral'
  if (ma60 !== null && ma5 > ma20 && ma20 > ma60) {
    label = '多头排列'
    tone = 'good'
  } else if (ma60 !== null && ma5 < ma20 && ma20 < ma60) {
    label = '空头排列'
    tone = 'warn'
  }
  const slopeText = slope20 === null
    ? '斜率不可算'
    : slope20 > 0
      ? `MA20 五日上行 ${round(slope20)}`
      : slope20 < 0
        ? `MA20 五日日下行 ${round(Math.abs(slope20))}`
        : 'MA20 走平'
  const parts = [`MA5 ${round(ma5)}`, `MA20 ${round(ma20)}`, ma60 === null ? 'MA60 缺失' : `MA60 ${round(ma60)}`, slopeText]
  if (label === '均线纠缠' && slope20 !== null) {
    tone = slope20 > 0 ? 'neutral' : 'warn'
  }
  return { label, tone, ma5, ma20, ma60, slope20, detail: parts.join('　') }
}

function judgeStage(summary: Technical['summary'], series: Technical['series']) {
  const window = Math.min(60, series.close.length)
  if (window < 20) {
    return { label: '数据不足', tone: 'neutral' as Tone, posPct: null, high: null, low: null, window, detail: '不足 20 个交易日，区间位置不可算' }
  }
  const slice = series.close.slice(series.close.length - window)
  const high = Math.max(...slice)
  const low = Math.min(...slice)
  const last = summary.lastClose
  const posPct = high === low ? 50 : ((last - low) / (high - low)) * 100
  let label = '区间中位'
  let tone: Tone = 'neutral'
  if (posPct >= 75) {
    label = '接近区间上沿'
    tone = 'warn'
  } else if (posPct <= 25) {
    label = '接近区间下沿'
    tone = 'good'
  }
  return {
    label,
    tone,
    posPct: round(posPct, 1),
    high: round(high),
    low: round(low),
    window,
    detail: `近 ${window} 日区间 ${round(low)}–${round(high)}，现价处于 ${round(posPct, 1)}% 位置`,
  }
}

function judgeMomentum(summary: Technical['summary']) {
  const rsi = summary.rsi14
  let rsiLabel = '不可算'
  if (rsi !== null) {
    if (rsi >= 80) rsiLabel = '严重超买'
    else if (rsi >= 70) rsiLabel = '超买'
    else if (rsi <= 20) rsiLabel = '严重超卖'
    else if (rsi <= 30) rsiLabel = '超卖'
    else if (rsi >= 55) rsiLabel = '偏强'
    else if (rsi <= 45) rsiLabel = '偏弱'
    else rsiLabel = '中性'
  }
  const hist = summary.macdHist
  const macdLabel = hist === null
    ? '不可算'
    : hist > 0
      ? (summary.macdDiff !== null && summary.macdDea !== null && summary.macdDiff > summary.macdDea ? '多头动能' : '动能修复')
      : (summary.macdDiff !== null && summary.macdDea !== null && summary.macdDiff < summary.macdDea ? '空头动能' : '动能衰减')
  const parts = [
    rsi === null ? 'RSI 不可算' : `RSI14 ${round(rsi, 1)}（${rsiLabel}）`,
    hist === null ? 'MACD 不可算' : `MACD 柱 ${round(hist, 3)}（${macdLabel}）`,
    summary.changePct5d === null ? '5 日涨幅缺失' : `5 日 ${round(summary.changePct5d)}%`,
    summary.changePct20d === null ? '20 日涨幅缺失' : `20 日 ${round(summary.changePct20d)}%`,
  ]
  return {
    rsi14: rsi === null ? null : round(rsi, 1),
    rsiLabel,
    macdLabel,
    macdDiff: summary.macdDiff === null ? null : round(summary.macdDiff, 3),
    macdDea: summary.macdDea === null ? null : round(summary.macdDea, 3),
    macdHist: hist,
    chg5: summary.changePct5d,
    chg20: summary.changePct20d,
    detail: parts.join('　'),
  }
}

function judgeVolume(summary: Technical['summary']) {
  if (summary.latestVolume === null || summary.volumeMa20 === null) {
    return {
      available: false,
      ratio: null,
      ma20: summary.volumeMa20,
      label: '量能缺失',
      note: '这个数据源的日线不含成交量，量比与量价配合无法判断——不做推测',
    }
  }
  const ratio = summary.volumeRatioVs20d ?? (summary.volumeMa20 === 0 ? null : summary.latestVolume / summary.volumeMa20)
  return {
    available: true,
    ratio: ratio === null ? null : round(ratio, 2),
    ma20: summary.volumeMa20,
    label: ratio === null ? '不可算' : ratio >= 2 ? '显著放量' : ratio >= 1.3 ? '温和放量' : ratio <= 0.6 ? '明显缩量' : '量能平稳',
    note: ratio === null ? '20 日均量为 0，无法比较' : `量比 ${round(ratio, 2)}（对 20 日均量）`,
  }
}

function buildLevels(summary: Technical['summary'], stage: { high: number | null; low: number | null; window: number }, price: number | null, unit: string): ShortLevel[] {
  const out: ShortLevel[] = []
  const push = (label: string, value: number | null, kind: ShortLevel['kind'], from: ShortLevel['from']) => {
    if (value === null || !Number.isFinite(value) || value <= 0) return
    if (out.some(item => Math.abs(item.value - value) < 0.01 && item.kind === kind)) return
    out.push({ label, value: round(value), kind, from })
  }
  const ref = price ?? summary.lastClose
  const near = (value: number | null) => value !== null && Math.abs(value - ref) / ref < 0.12

  push('MA5', summary.ma5, summary.ma5 !== null && summary.ma5 <= ref ? 'support' : 'resistance', '均线')
  push('MA20', summary.ma20, summary.ma20 !== null && summary.ma20 <= ref ? 'support' : 'resistance', '均线')
  push('MA60', summary.ma60, summary.ma60 !== null && summary.ma60 <= ref ? 'support' : 'resistance', '均线')
  push(`${stage.window} 日高点`, stage.high, 'resistance', '区间')
  push(`${stage.window} 日低点`, stage.low, 'support', '区间')

  // 整数关口：按价格量级取 10 / 50 / 100 的台阶，只留离现价 5% 内的那两个。
  const step = ref >= 500 ? 50 : ref >= 100 ? 10 : ref >= 20 ? 5 : 1
  const lower = Math.floor(ref / step) * step
  const upper = Math.ceil(ref / step) * step
  if (lower > 0 && Math.abs(ref - lower) / ref <= 0.05) push(`${lower} ${unit}关口`, lower, 'support', '整数关口')
  if (Math.abs(upper - ref) / ref <= 0.05) push(`${upper} ${unit}关口`, upper, 'resistance', '整数关口')

  return out
    .filter(item => item.kind === 'reference' || near(item.value) || item.from === '整数关口')
    .sort((a, b) => b.value - a.value)
}

function buildPlan(input: {
  trend: ReturnType<typeof judgeTrend>
  stage: ReturnType<typeof judgeStage>
  momentum: ReturnType<typeof judgeMomentum>
  volume: ReturnType<typeof judgeVolume>
  levels: ShortLevel[]
  price: number | null
}): ShortPlanItem[] {
  const plan: ShortPlanItem[] = []
  const { trend, stage, momentum, volume, levels, price } = input
  const ma20 = levels.find(item => item.label === 'MA20')

  if (ma20 && price !== null) {
    plan.push({
      when: `回踩 MA20（约 ${ma20.value}）`,
      then: volume.available
        ? '看是否缩量止跌：缩量守住算正常回踩，放量跌破按结构走坏处理'
        : '看收盘能否站回 MA20 上方；这个源没有成交量，量价关系先不做判断',
      tone: 'neutral',
    })
  }
  if (stage.high !== null && price !== null) {
    plan.push({
      when: `向上试探区间高点（${stage.high}）`,
      then: volume.available
        ? '需要放量突破才算有效；缩量假突破常见于区间上沿，破位后回落概率高'
        : '只看收盘价是否站稳，量能无法验证，突破的可靠性要打折',
      tone: 'good',
    })
  }
  if (stage.low !== null) {
    plan.push({
      when: `跌破区间低点（${stage.low}）`,
      then: '短线结构转弱，先看反抽能否收回，再谈别的逻辑',
      tone: 'warn',
    })
  }
  if (momentum.rsi14 !== null) {
    if (momentum.rsi14 >= 70) {
      plan.push({ when: `RSI14 已在 ${momentum.rsi14}（${momentum.rsiLabel}）`, then: '追高的容错很低，等回踩或横盘消化更稳', tone: 'warn' })
    } else if (momentum.rsi14 <= 30) {
      plan.push({ when: `RSI14 降到 ${momentum.rsi14}（${momentum.rsiLabel}）`, then: '超卖只说明跌得急，不等于见底；等均线走平再看承接', tone: 'neutral' })
    }
  }
  if (trend.slope20 !== null) {
    plan.push({
      when: trend.slope20 > 0 ? `MA20 仍在上行（五日 +${round(trend.slope20)}）` : `MA20 已转下行（五日 ${round(trend.slope20)}）`,
      then: trend.slope20 > 0
        ? '趋势结构还在，回踩类机会优先于追涨'
        : '反抽当减仓窗口看待，别把反弹当趋势反转',
      tone: trend.slope20 > 0 ? 'good' : 'warn',
    })
  }
  return plan.slice(0, 5)
}

export function buildShortReport(data: StockData): ShortReport {
  const technical = data.technical
  const price = data.quote?.price ?? technical?.summary.lastClose ?? null
  const warnings = [...(data.warnings ?? [])]

  if (!technical) {
    return {
      code: data.code,
      name: data.name,
      asOf: data.quote?.fetchedAt ?? '',
      price,
      changePct: data.quote?.changePct ?? null,
      priceNote: data.quote?.priceNote ?? null,
      trend: { label: '无数据', tone: 'neutral', ma5: null, ma20: null, ma60: null, slope20: null, detail: '没有取到日线，短线判断无法进行' },
      stage: { label: '无数据', tone: 'neutral', posPct: null, high: null, low: null, window: 0, detail: '没有取到日线' },
      momentum: { rsi14: null, rsiLabel: '无数据', macdLabel: '无数据', macdDiff: null, macdDea: null, macdHist: null, chg5: null, chg20: null, detail: '没有取到日线' },
      volume: { available: false, ratio: null, ma20: null, label: '无数据', note: '没有取到日线' },
      levels: [],
      plan: [],
      warnings: [...warnings, '日线为空：短线诊股需要至少 20 个交易日的收盘价'],
      sources: data.sources ?? {},
      generatedAt: new Date().toISOString(),
    }
  }

  const summary = technical.summary
  const trend = judgeTrend(summary, technical.series)
  const stage = judgeStage(summary, technical.series)
  const momentum = judgeMomentum(summary)
  const volume = judgeVolume(summary)
  const unit = isHkCode(data.code) ? '港元' : '元'
  const levels = buildLevels(summary, stage, price, unit)
  const plan = buildPlan({ trend, stage, momentum, volume, levels, price })

  if (!volume.available && !warnings.some(item => item.includes('量能'))) {
    warnings.push('量能数据缺失：量比、量价配合未参与判断')
  }

  return {
    code: data.code,
    name: data.name,
    asOf: summary.lastDate,
    price,
    changePct: data.quote?.changePct ?? null,
    priceNote: data.quote?.priceNote ?? null,
    trend,
    stage,
    momentum,
    volume,
    levels,
    plan,
    warnings,
    sources: data.sources ?? {},
    generatedAt: new Date().toISOString(),
  }
}
