/**
 * 输入解析：把面板里粘的一段文字，解析成 {mode, holdings}。
 *
 * 原项目有三个入口（手动 / 粘贴 / OCR）各自的解析器。插件里只留「粘贴」这一条——
 * 因为 DSH 面板天然是一个输入框，OCR 该由用户在别处做完再粘进来。
 *
 * 支持的写法（越随意越容易用）：
 *   600519                       → 单股
 *   600519 贵州茅台               → 单股带名字
 *   600519 30% +5.2%             → 持仓：占比 + 浮盈亏
 *   600519,贵州茅台,30%,5.2%      → 同上，逗号分隔
 *   600519 000858 601318         → 批量（多个代码）
 *   600519 贵州茅台 30%
 *   000858 五粮液 20%
 *                                → 持仓（多行）
 */
import type { Holding } from './prompts/card.ts'

export type Mode = 'single' | 'batch' | 'portfolio'

export interface ParsedInput {
  mode: Mode
  holdings: Holding[]
  /** 被丢弃的行与原因，面板上如实显示 */
  warnings: string[]
}

const CODE_RE = /^\d{6}$/

/** 沪 6/9、深 0/3、北 4/8。 */
export function exchangeOf(code: string): 'sh' | 'sz' | 'bj' | null {
  const head = code[0]
  if (head === '6' || head === '9') return 'sh'
  if (head === '0' || head === '3') return 'sz'
  if (head === '4' || head === '8') return 'bj'
  return null
}

export function isValidCode(code: string): boolean {
  return CODE_RE.test(code) && exchangeOf(code) !== null
}

/** 从任意文本里抠出 6 位代码（含「茅台600519」这种没空格的写法）。 */
function findCode(text: string): string | null {
  const matches = text.match(/(?:^|[^\d])(\d{6})(?:[^\d]|$)/g)
  if (!matches) return null
  for (const raw of matches) {
    const code = raw.replace(/\D/g, '')
    if (isValidCode(code)) return code
  }
  return null
}

function parseRatio(text: string): number | null {
  const match = /([+-]?\d+(?:\.\d+)?)\s*%/.exec(text)
  if (!match) return null
  const value = Number(match[1])
  if (!Number.isFinite(value)) return null
  return value / 100
}

export function parseInput(raw: string): ParsedInput {
  const warnings: string[] = []
  const text = raw.replace(/\r/g, '').trim()
  if (text === '') return { mode: 'single', holdings: [], warnings: ['请输入股票代码或持仓'] }

  const lines = text.split('\n').map(line => line.trim()).filter(line => line !== '')
  const holdings: Holding[] = []
  const seen = new Set<string>()

  /** 单行解析：返回 {code, name, weight, pnl}，拿不到代码返回 null。 */
  const parseLine = (line: string): Holding | null => {
    const code = findCode(line)
    if (!code) return null

    // 去掉代码、百分数、标点，剩下的中文/英文当名字
    const percents = [...line.matchAll(/([+-]?\d+(?:\.\d+)?)\s*%/g)].map(m => ({
      raw: m[0]!,
      value: Number(m[1]),
      signed: m[0]!.trim().startsWith('+') || m[0]!.trim().startsWith('-'),
    }))
    const rest = line
      .replace(code, ' ')
      .replace(/[+-]?\d+(?:\.\d+)?\s*%/g, ' ')
      .replace(/[,，、|;；\t]+/g, ' ')
      .replace(/\b(元|股|手|份)\b/g, ' ')
      .trim()
    const name = rest.split(/\s+/).filter(token => /[\u4e00-\u9fa5A-Za-z]/.test(token)).join(' ').slice(0, 20)

    // 占比优先取「带 + / - 之外的第一个百分数」：+5.2% 通常写浮盈亏，
    // 30% 通常写占比；两者都有时，带符号的算浮盈亏。
    let weight: number | null = null
    let pnl: number | null = null
    const signedFirst = percents.find(item => item.signed)
    const unsignedFirst = percents.find(item => !item.signed)
    if (signedFirst) {
      pnl = signedFirst.value / 100
      weight = unsignedFirst ? unsignedFirst.value / 100 : null
    } else if (percents.length === 1) {
      weight = percents[0]!.value / 100
    } else if (percents.length >= 2) {
      weight = percents[0]!.value / 100
      pnl = percents[1]!.value / 100
    }

    return { code, name: name || code, weight, pnl }
  }

  for (const line of lines) {
    // 一行里塞多个代码（"600519 000858"）时按 batch 处理，逐个拆开。
    const codes = [...line.matchAll(/\d{6}/g)]
      .map(m => m[0])
      .filter(isValidCode)
    if (codes.length >= 2) {
      for (const code of codes) {
        if (seen.has(code)) continue
        seen.add(code)
        holdings.push({ code, name: code, weight: null, pnl: null })
      }
      continue
    }

    const holding = parseLine(line)
    if (!holding) {
      warnings.push(`无法识别这一行：${line.slice(0, 40)}`)
      continue
    }
    if (seen.has(holding.code)) {
      warnings.push(`重复代码已忽略：${holding.code}`)
      continue
    }
    seen.add(holding.code)
    holdings.push(holding)
  }

  if (holdings.length === 0) {
    return { mode: 'single', holdings: [], warnings: warnings.length > 0 ? warnings : ['没有找到有效的 6 位股票代码'] }
  }

  const hasPosition = holdings.some(h => h.weight !== null && h.weight !== undefined)
  const mode: Mode = holdings.length === 1 ? 'single' : hasPosition ? 'portfolio' : 'batch'
  if (mode === 'portfolio') {
    const sum = holdings.reduce((acc, h) => acc + (h.weight ?? 0), 0)
    if (sum > 1.05) warnings.push(`仓位占比合计 ${(sum * 100).toFixed(1)}%，超过 100%，请确认是否填错`)
  }
  return { mode, holdings, warnings }
}

export const MODE_LABEL: Record<Mode, string> = {
  single: '单股论股',
  batch: '批量分析',
  portfolio: '持仓诊断',
}
