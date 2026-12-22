/**
 * 数据源注册表：按优先级逐项降级。
 *
 * 关键决定是**逐项降级而不是整体降级**。一只票的数据由行情、日线、财务、情绪、
 * 新闻五块组成，任何一块失败都不该让整张数据卡报废：
 *
 *   对每一块数据，按 sourceOrder 依次问 provider，第一个非空的结果胜出；
 *   某个 provider 抛错就记一条 warning 继续问下一个；
 *   全部失败则该块为空（null / []），并在数据卡里写明「这块没取到」。
 *
 * 这样 MCP 挂了还能用东财，东财的新闻挂了还能保留财务，模型看到的是
 * 「哪些数据是真的、哪些缺」，而不是一份看起来完整、实际掺了默认值的卡片。
 */
import type { ResolvedConfig, SourceId } from '../config.ts'
import { SOURCE_LABEL } from '../config.ts'
import { isHkCode } from '../symbol.ts'
import { CxProvider } from './cx.ts'
import { buildTechnical, EmProvider, isMarketSignal } from './em.ts'
import { McpProvider } from './mcp.ts'
import type {
  Bar, FinancePeriod, NewsItem, Provider, ProviderContext, Quote, Sentiment, StockData, SymbolHit, Technical,
} from './types.ts'

export type * from './types.ts'
export { buildTechnical, CxProvider, EmProvider, McpProvider }

/**
 * 标签若以英文/数字结尾，后面直接接中文会粘成「MCP日线」——补一个空格。
 * 现在是「MCP 工具」这种中文结尾，判不出来也不会粘。
 * 只判末尾字符，不去猜 label 的语言，省得为文案再维护一张表。
 */
function sepOf(label: string): string {
  return /[A-Za-z0-9]$/.test(label) ? ' ' : ''
}

const TTL = {
  quote: 60_000,
  bars: 30 * 60_000,
  finance: 6 * 60 * 60_000,
  sentiment: 6 * 60 * 60_000,
  news: 30 * 60_000,
}

export interface CollectOptions {
  /** 日线回溯交易日数，默认 120（与原项目一致） */
  days?: number
  /** 新闻条数，默认 10 */
  newsLimit?: number
  /** 超过这个时长就重新取（面板「刷新」按钮会传 0 强制刷新） */
  maxAgeMs?: number
  /**
   * 跳过某些数据块。短线诊股只要行情 + 日线，
   * 不跳的话每点一次都要顺带拉新闻、财务、千股千评，白等好几秒。
   */
  skip?: Array<'finance' | 'sentiment' | 'news'>
}

export class DataRegistry {
  private readonly cache = new Map<string, { value: unknown; expireAt: number }>()
  private readonly em: EmProvider
  private readonly mcp: McpProvider
  private readonly cx: CxProvider
  private readonly overlapCache = new Map<string, { value: OverlapResult; expireAt: number }>()

  constructor(
    private readonly config: ResolvedConfig,
    ctx: ProviderContext,
  ) {
    this.em = new EmProvider(ctx)
    this.mcp = new McpProvider(ctx, config.mcp.tools, config.mcp.enabled)
    this.cx = new CxProvider(ctx, config.cx)
  }

  /** 当前参与取数的 provider，按优先级排序。 */
  providers(): Provider[] {
    const map: Record<SourceId, Provider> = { em: this.em, mcp: this.mcp, cx: this.cx }
    const ordered = this.config.sourceOrder
      .map(id => map[id])
      .filter((provider): provider is Provider => provider !== undefined && provider.available())
    // 兜底：用户把 sourceOrder 配成只有 mcp、而 mcp 不可用时，东财必须还在，
    // 否则整个数据面静默变空——这是最难排查的一种失败。
    if (ordered.length === 0) return [this.em]
    if (!ordered.includes(this.em)) ordered.push(this.em)
    return ordered
  }

  /** 数据面现状，给面板和 huashan_status 用。 */
  describe(): Array<{ id: SourceId; label: string; active: boolean }> {
    const active = new Set(this.providers().map(provider => provider.id))
    return (['mcp', 'cx', 'em'] as SourceId[]).map(id => ({
      id,
      label: SOURCE_LABEL[id],
      active: active.has(id),
    }))
  }

  private cached<T>(key: string, ttlMs: number, maxAgeMs: number | undefined, factory: () => Promise<T>): Promise<T> {
    const now = Date.now()
    const hit = this.cache.get(key)
    const effectiveTtl = maxAgeMs === undefined ? ttlMs : Math.min(ttlMs, maxAgeMs)
    if (hit && hit.expireAt > now && effectiveTtl > 0) return Promise.resolve(hit.value as T)
    return factory().then(value => {
      const isEmpty = value === null || (Array.isArray(value) && value.length === 0)
      // 空结果只缓存很短时间：上游抖一下就长期判空的代价太大。
      const ttl = isEmpty ? Math.min(60_000, ttlMs) : ttlMs
      this.cache.set(key, { value, expireAt: now + ttl })
      return value
    })
  }

  /**
   * 逐块取数。返回的 sources 记录每一块真正来自哪个 provider，
   * warnings 记录降级原因——两者都会进数据卡，模型据此决定怎么写「资料置信度」。
   */
  async collect(code: string, options: CollectOptions = {}): Promise<StockData> {
    const days = options.days ?? 120
    const newsLimit = options.newsLimit ?? 10
    const maxAge = options.maxAgeMs
    const skip = new Set(options.skip ?? [])
    // 港股只走东财公开接口：财信网关与 MCP（通常是同一后端）目前只认 A 股 6 位代码，
    // 把 5 位港股代码丢过去要么查无此票、要么被当成别的标的，不如不让它们碰。
    const hk = isHkCode(code)
    const providers = hk ? [this.em] : this.providers()
    const warnings: string[] = []
    const sources: Record<string, SourceId> = {}
    if (hk) {
      warnings.push('港股口径：行情与市值单位为港元（HKD）；PE 由最新价 ÷ 最近报告期 EPS(TTM) 折算；财报金额按公司披露货币计价；港股无「销售收现」科目，现金流质量以「经营现金流 ÷ 营业收入」和「经营现金流 ÷ 净利润」两个口径替代收现比')
    }

    let quote: Quote | null = null
    for (const provider of providers) {
      try {
        const got = await this.cached(`quote:${provider.id}:${code}`, TTL.quote, maxAge, () => provider.quote(code))
        if (got) {
          quote = got
          sources.quote = provider.id
          break
        }
      } catch (error) {
        warnings.push(`${provider.label}行情失败：${msg(error)}`)
      }
    }

    let technical: Technical | null = null
    for (const provider of providers) {
      try {
        const bars = await this.cached<Bar[]>(`bars:${provider.id}:${code}:${days}`, TTL.bars, maxAge, () => provider.bars(code, days))
        if (bars.length === 0) continue
        const built = buildTechnical(code, bars, days)
        if (built) {
          technical = built
          sources.technical = provider.id
          // 有的数据源只给价格不给量（财信日线就是这样）。量能指标会算成空，
          // 必须说出来，否则模型会以为「量能平稳」——那是 0 冒充缺失。
          if (built.summary.latestVolume === null) {
            warnings.push(`${provider.label}${sepOf(provider.label)}日线不含成交量，量能指标为空（价格类指标不受影响）`)
          }
          break
        }
      } catch (error) {
        warnings.push(`${provider.label}${sepOf(provider.label)}日线失败：${msg(error)}`)
      }
    }

    let finance: FinancePeriod[] = []
    for (const provider of skip.has('finance') ? [] : providers) {
      try {
        const rows = await this.cached<FinancePeriod[]>(`finance:${provider.id}:${code}`, TTL.finance, maxAge, () => provider.finance(code))
        if (rows.length > 0) {
          finance = rows
          sources.finance = provider.id
          break
        }
      } catch (error) {
        warnings.push(`${provider.label}财务失败：${msg(error)}`)
      }
    }

    let sentiment: Sentiment | null = null
    if (hk && !skip.has('sentiment')) {
      warnings.push('港股无千股千评（情绪）数据；情绪分析仅基于交易情绪资讯')
    }
    for (const provider of skip.has('sentiment') || hk ? [] : providers) {
      try {
        const got = await this.cached(`sentiment:${provider.id}:${code}`, TTL.sentiment, maxAge, () => provider.sentiment(code))
        if (got) {
          sentiment = got
          sources.sentiment = provider.id
          break
        }
      } catch (error) {
        warnings.push(`${provider.label}情绪失败：${msg(error)}`)
      }
    }

    let news: NewsItem[] = []
    for (const provider of skip.has('news') ? [] : providers) {
      try {
        const rows = await this.cached<NewsItem[]>(`news:${provider.id}:${code}`, TTL.news, maxAge, () => provider.news(code, newsLimit))
        if (rows.length > 0) {
          news = rows.map(item => ({ ...item, marketSignal: item.marketSignal || isMarketSignal(`${item.title} ${item.content}`) }))
          sources.news = provider.id
          break
        }
      } catch (error) {
        warnings.push(`${provider.label}新闻失败：${msg(error)}`)
      }
    }

    const name = quote?.name ?? ''
    if (name === '') warnings.push('未能取得股票名称，请确认代码是否正确、是否停牌或已退市')

    const missing: string[] = []
    if (!quote) missing.push('行情')
    if (!technical) missing.push('日线/技术指标')
    if (finance.length === 0 && !skip.has('finance')) missing.push('财务')
    if (!sentiment && !skip.has('sentiment') && !hk) missing.push('情绪')
    if (news.length === 0 && !skip.has('news')) missing.push('新闻')
    if (missing.length > 0) warnings.push(`本次未取到：${missing.join('、')}（相关段落必须写明缺失，不得推测）`)

    return {
      code,
      name,
      quote,
      technical,
      finance,
      sentiment,
      news,
      sources,
      warnings,
    }
  }

  async search(keyword: string, limit = 8): Promise<SymbolHit[]> {
    for (const provider of this.providers()) {
      if (provider.search === undefined) continue
      try {
        const hits = await provider.search(keyword, limit)
        if (hits.length > 0) return hits
      } catch { /* 搜索失败换下一个，不要打断输入 */ }
    }
    return []
  }

  /**
   * 判定「MCP 工具」和「财信网关」是不是同一个后端。
   *
   * 光看配置判不出来：财信的 MCP 在 lzcsnew.stocktest.hnchasing.com，
   * HTTP 网关在 lz.cfzq.com，同一平台的两套接入地址、两把密钥都可能不同。
   * 所以直接让两边各取同一只票的行情，比对名称与最新价——
   * 同一个网关出来的价格一定对得上；不同源哪怕同一秒钟也可能差几档。
   *
   * 判不了就返回 null，绝不猜：面板据此保留两条并列展示（保守的默认）。
   * 猜错合并的代价是用户以为自己只有一个源，实际漏了一路兜底。
   */
  async probeOverlap(code = '600519'): Promise<OverlapResult> {
    const now = Date.now()
    const hit = this.overlapCache.get(code)
    if (hit && hit.expireAt > now) return hit.value

    const empty = (name: string, price: number | null) => ({ name, price })
    const mcpReady = this.mcp.available()
    const cxReady = this.cx.available()

    let mcpQuote: Quote | null = null
    let cxQuote: Quote | null = null
    let mcpError: string | null = null
    let cxError: string | null = null

    if (mcpReady) {
      try { mcpQuote = await this.mcp.quote(code) } catch (error) { mcpError = msg(error) }
    }
    if (cxReady) {
      try { cxQuote = await this.cx.quote(code) } catch (error) { cxError = msg(error) }
    }

    let same: boolean | null = null
    let evidence: string
    if (!mcpReady) {
      evidence = 'MCP 未启用或没配工具映射，无法比对'
    } else if (!cxReady) {
      evidence = '财信网关未启用（缺 apiKey），无法比对'
    } else if (mcpQuote === null || cxQuote === null) {
      evidence = `比对失败：${mcpQuote === null ? `MCP ${mcpError ?? '无数据'}` : ''}${
        mcpQuote === null && cxQuote === null ? '；' : ''}${cxQuote === null ? `财信 ${cxError ?? '无数据'}` : ''}`
    } else if (mcpQuote.name !== cxQuote.name) {
      same = false
      evidence = `名称不一致（MCP ${mcpQuote.name || '—'} / 财信 ${cxQuote.name || '—'}），是两个不同的上游`
    } else if (mcpQuote.price === null || cxQuote.price === null) {
      evidence = '两边都取到了名称但缺最新价，无法比对价格'
    } else {
      const base = Math.max(Math.abs(mcpQuote.price), 1e-9)
      const gap = Math.abs(mcpQuote.price - cxQuote.price) / base
      // 容差 0.5%：同一网关在不同时刻快照可能差一点，不同源通常差得更多。
      same = gap <= 0.005
      evidence = same
        ? `${code} 名称相同、最新价 ${mcpQuote.price} / ${cxQuote.price}（差 ${(gap * 100).toFixed(2)}%），判为同一后端`
        : `${code} 最新价差 ${(gap * 100).toFixed(2)}%（MCP ${mcpQuote.price} / 财信 ${cxQuote.price}），是两个不同的上游`
    }

    const value: OverlapResult = {
      same,
      code,
      evidence,
      mcp: mcpQuote ? empty(mcpQuote.name, mcpQuote.price) : null,
      cx: cxQuote ? empty(cxQuote.name, cxQuote.price) : null,
    }
    // 判不了的结论缓存短一点：把 MCP 配好后重开面板就能重新比对。
    this.overlapCache.set(code, { value, expireAt: now + (same === null ? 60_000 : 10 * 60_000) })
    return value
  }
}

export interface OverlapResult {
  /** true 同源；false 不同源；null 判不了 */
  same: boolean | null
  code: string
  evidence: string
  mcp: { name: string; price: number | null } | null
  cx: { name: string; price: number | null } | null
}

function msg(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
