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

/** 区间带性质：成员同向则为支撑/压力；跨现价（同时含支撑与压力）或混入参考位时记为争夺区。 */
export type ZoneKind = ShortLevel['kind'] | 'contested'

/**
 * 关键价位区间带：把图上已经贴成一条线的相邻价位（相距 ≤ 现价 0.8%）收成一条带。
 * 单个价位也表达为 low === high 的带，前端只认 zones 一种结构，不再分两套。
 */
export interface ShortZone {
  low: number
  high: number
  kind: ZoneKind
  /** 单价位 = 原价位名称；合并 = 成员名称用 · 连接 */
  label: string
  /** 合并说明（含带宽）；单价位为 null */
  note: string | null
  /** 原始价位（按 value 降序），用于列表与复核 */
  members: ShortLevel[]
}

/** 某个图表窗口下的合并结果与口径（前端切窗口时按实际显示根数取对应这一份）。 */
export interface ShortZoneSet {
  /** 实际参与计算振幅的交易日数 */
  window: number
  /** 窗口振幅（原币值）：窗口最高 − 最低，口径与画图一致 */
  amplitude: number
  /** 振幅占现价比例 % */
  amplitudePct: number
  /** 相邻价位合并间距上限占现价比例 %（= 振幅 × 5%） */
  gapPct: number
  /** 整条带宽度上限占现价比例 %（= 振幅 × 15%） */
  spanPct: number
  zones: ShortZone[]
}

export interface ShortPlanItem {
  when: string
  then: string
  tone: Tone
}

/** 一根 K 线：OHLC 缺失的位置为 null；均线按收盘价序列计算，不足窗口为 null。 */
export interface KlineBar {
  date: string
  open: number | null
  high: number | null
  low: number | null
  close: number
  volume: number | null
  ma5: number | null
  ma20: number | null
  ma60: number | null
}

export interface ShortKline {
  /** ohlc = 有完整开高低，可画蜡烛；close = 只有收盘价，退化为折线 */
  mode: 'ohlc' | 'close'
  /** 最多 120 根，按时间升序 */
  bars: KlineBar[]
  /** 降级原因说明；正常为 null */
  note: string | null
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
  /** 合并相近价位后的区间带（默认窗口 = 近 60 日或全部可用；没有价位时为空数组） */
  zones: ShortZone[]
  /** 各图表窗口（30 / 60 / 120 日，键为实际根数）的区间带与阈值口径；数据不足则缺键 */
  zoneSets: Record<string, ShortZoneSet>
  /** 日 K 数据（给面板画图用）；日线为空时为 null */
  kline: ShortKline | null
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

/**
 * 相近价位合并成区间带。
 *
 * 为什么不逐个画：图上的纵向坐标是按「当前窗口的振幅」缩放的，两个价位离得近不近
 * 不取决于占现价的百分比，而取决于在这张图上它们隔了几像素。所以阈值挂在窗口振幅上：
 *   · 相邻价位间距 ≤ 窗口振幅的 5% → 并入同一条带（不同窗口、不同波动率的票，图上间距稳定在 ~9px）
 *   · 链式并入后整条带宽度 ≤ 窗口振幅的 15% → 防止一串相邻价位滚成一个大区间
 * 低波动窗口阈值自动收紧、高波动窗口自动放宽；没有可用振幅时退回占现价 0.8% / 2% 的保守口径。
 */
const ZONE_WINDOWS = [30, 60, 120]
const ZONE_GAP_RATIO = 0.05
const ZONE_SPAN_RATIO = 0.15
const DEFAULT_ZONE_WINDOW = 60
const FALLBACK_GAP_PCT = 0.008
const FALLBACK_SPAN_PCT = 0.02

export function buildZones(levels: ShortLevel[], ref: number | null, amplitude: number | null): ShortZone[] {
  if (levels.length === 0) return []
  const base = ref !== null && ref > 0 ? ref : levels[0]!.value
  const amp = amplitude !== null && Number.isFinite(amplitude) && amplitude > 0 ? amplitude : null
  const gapMax = amp !== null ? amp * ZONE_GAP_RATIO : base * FALLBACK_GAP_PCT
  const spanMax = amp !== null ? amp * ZONE_SPAN_RATIO : base * FALLBACK_SPAN_PCT

  const groups: ShortLevel[][] = []
  for (const level of levels) { // 入参已按 value 降序
    const last = groups[groups.length - 1]
    if (last) {
      const prev = last[last.length - 1]!
      if (prev.value - level.value <= gapMax && last[0]!.value - level.value <= spanMax) {
        last.push(level)
        continue
      }
    }
    groups.push([level])
  }

  return groups.map(group => {
    const high = group[0]!.value
    const low = group[group.length - 1]!.value
    const kinds = new Set(group.map(item => item.kind))
    const kind: ZoneKind = kinds.size === 1 ? group[0]!.kind : 'contested'
    if (group.length === 1) {
      const only = group[0]!
      return { low, high, kind, label: only.label, note: null, members: group }
    }
    const widthPct = round(((high - low) / base) * 100, 2)
    return {
      low,
      high,
      kind,
      label: group.map(item => item.label).join(' · '),
      note: `${group.length} 个价位相近合并 · 带宽 ${widthPct}%`,
      members: group,
    }
  })
}

/** 窗口振幅：与画图同口径——窗口内每根都有高/低就用高/低，否则整段退回收盘价。 */
function windowRange(series: Technical['series'], window: number): { high: number; low: number } | null {
  const n = series.close.length
  const count = Math.min(window, n)
  if (count < 2) return null
  const start = n - count
  const highs = series.high ?? []
  const lows = series.low ?? []
  let useOhlc = highs.length >= n && lows.length >= n
  if (useOhlc) {
    for (let i = start; i < n; i += 1) {
      const hi = highs[i]
      const lo = lows[i]
      if (typeof hi !== 'number' || typeof lo !== 'number' || !Number.isFinite(hi) || !Number.isFinite(lo) || hi <= 0 || lo <= 0) {
        useOhlc = false
        break
      }
    }
  }
  let high = -Infinity
  let low = Infinity
  for (let i = start; i < n; i += 1) {
    const hi = useOhlc ? highs[i]! : series.close[i]!
    const lo = useOhlc ? lows[i]! : series.close[i]!
    if (hi > high) high = hi
    if (lo < low) low = lo
  }
  return Number.isFinite(high) && Number.isFinite(low) ? { high, low } : null
}

/**
 * 按图表窗口分别算区间带：窗格切到 30 / 60 / 120 日时，振幅变了，合并阈值跟着变。
 * 键是实际参与计算的天数（数据不足 120 根时就是全部可用根数），前端按当前显示的根数取。
 */
function buildZoneSets(levels: ShortLevel[], series: Technical['series'], ref: number | null): { zones: ShortZone[]; zoneSets: Record<string, ShortZoneSet> } {
  const base = ref !== null && ref > 0 ? ref : levels[0]?.value ?? 0
  const n = series.close.length
  const sets: Record<string, ShortZoneSet> = {}
  for (const option of ZONE_WINDOWS) {
    const window = Math.min(option, n)
    if (window < 2 || sets[String(window)]) continue // 去重：数据不足时多个选项会落到同一个实际窗口
    const range = windowRange(series, window)
    const amplitude = range ? range.high - range.low : null
    if (amplitude === null || !(amplitude > 0)) continue
    sets[String(window)] = {
      window,
      amplitude: round(amplitude),
      amplitudePct: round((amplitude / base) * 100, 2),
      gapPct: round((amplitude * ZONE_GAP_RATIO / base) * 100, 2),
      spanPct: round((amplitude * ZONE_SPAN_RATIO / base) * 100, 2),
      zones: buildZones(levels, ref, amplitude),
    }
  }
  const keys = Object.keys(sets)
  const preferred = sets[String(Math.min(DEFAULT_ZONE_WINDOW, n))] ?? (keys.length > 0 ? sets[keys[keys.length - 1]] : undefined)
  const zones = preferred ? preferred.zones : buildZones(levels, ref, null)
  return { zones, zoneSets: sets }
}

/** 最多带出的日 K 根数：够 120 日窗口切换，又不至于把落盘记录撑大。 */
const KLINE_BARS = 120

function meanOf(closes: number[], end: number, window: number): number | null {
  if (end + 1 < window) return null
  let sum = 0
  for (let i = end - window + 1; i <= end; i += 1) {
    const value = closes[i]
    if (typeof value !== 'number' || !Number.isFinite(value)) return null
    sum += value
  }
  return sum / window
}

/**
 * 从日线序列裁出画图用的 K 线。
 *
 * 口径纪律：只有窗口内**每一根**都带开/高/低时才按蜡烛画；
 * 缺任何一根就整段退回收盘价折线并写明原因——不拿 close 冒充开盘价去拼蜡烛。
 */
function buildKline(series: Technical['series']): ShortKline | null {
  const closes = series.close
  const n = closes.length
  if (n === 0) return null
  const opens = series.open ?? []
  const highs = series.high ?? []
  const lows = series.low ?? []
  const start = Math.max(0, n - KLINE_BARS)

  let ohlc = opens.length >= n && highs.length >= n && lows.length >= n
  if (ohlc) {
    for (let i = start; i < n; i += 1) {
      const o = opens[i]
      const h = highs[i]
      const l = lows[i]
      if (typeof o !== 'number' || typeof h !== 'number' || typeof l !== 'number'
        || !Number.isFinite(o) || !Number.isFinite(h) || !Number.isFinite(l) || o <= 0 || h <= 0 || l <= 0) {
        ohlc = false
        break
      }
    }
  }

  const digits = 3
  const bars: KlineBar[] = []
  for (let i = start; i < n; i += 1) {
    const close = closes[i]!
    const volume = series.volume[i]
    const ma5 = meanOf(closes, i, 5)
    const ma20 = meanOf(closes, i, 20)
    const ma60 = meanOf(closes, i, 60)
    bars.push({
      date: series.date[i] ?? '',
      open: ohlc ? round(opens[i] as number, digits) : null,
      high: ohlc ? round(highs[i] as number, digits) : null,
      low: ohlc ? round(lows[i] as number, digits) : null,
      close: round(close, digits),
      volume: typeof volume === 'number' && Number.isFinite(volume) ? volume : null,
      ma5: ma5 === null ? null : round(ma5, digits),
      ma20: ma20 === null ? null : round(ma20, digits),
      ma60: ma60 === null ? null : round(ma60, digits),
    })
  }

  return {
    mode: ohlc ? 'ohlc' : 'close',
    bars,
    note: ohlc ? null : '该数据源日线不含开/高/低（或部分缺失），K 线按收盘价折线显示',
  }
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
      zones: [],
      zoneSets: {},
      kline: null,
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
  const ref = price ?? summary.lastClose
  const levels = buildLevels(summary, stage, price, unit)
  const { zones, zoneSets } = buildZoneSets(levels, technical.series, ref)
  const kline = buildKline(technical.series)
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
    zones,
    zoneSets,
    kline,
    plan,
    warnings,
    sources: data.sources ?? {},
    generatedAt: new Date().toISOString(),
  }
}
