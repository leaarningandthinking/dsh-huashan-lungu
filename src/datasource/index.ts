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
    const providers = this.providers()
    const warnings: string[] = []
    const sources: Record<string, SourceId> = {}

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
    for (const provider of skip.has('sentiment') ? [] : providers) {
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
    if (!sentiment && !skip.has('sentiment')) missing.push('情绪')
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
}

function msg(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
