/**
 * 宿主大模型通道。
 *
 * 与原项目的区别只有一处、但很关键：**不再要 API key**。
 * 原项目让用户在浏览器里填 Provider + Key，再走后端 OpenAI 兼容客户端；在 DSH 里
 * 模型是宿主自带的能力，插件应当复用「新建对话默认模型」，这样：
 *   · 不用教用户再填一次 key；
 *   · 计费、路由、重试、超时都归宿主管；
 *   · 用户在对话框里换模型，插件跟着换。
 *
 * 实现上有三个坑，都在这里处理掉：
 *   1) `ctx.llm` 属性访问要求插件声明 inject，否则抛错 —— 主路径走 `ctx.get('llm')`；
 *   2) 部分适配器不发 text-delta，只在 block-end 给全文 —— 两条都收，delta 优先；
 *   3) 并发太高会把网关打成 429 —— 用信号量串行化到 concurrency 个并发。
 */
import type { Context } from '@deepseek-ai/cordis'

export interface StreamChunk {
  type: string
  text?: string
  block?: { type?: string; text?: string }
  reason?: { kind?: string; failure?: { message?: string; code?: string } }
}

export interface LlmService {
  stream(options: Record<string, unknown>): AsyncIterable<StreamChunk>
  listProviders?(): Promise<unknown>
  listModels?(provider: string): Promise<unknown>
}

export interface Pick {
  provider: string
  model: string
  reasoningEffort?: string
}

export interface ChatOptions {
  system: string
  user: string
  temperature?: number
  maxTokens?: number
  /** 打日志与进度用，例如「基本面分析师 · 600519」 */
  label?: string
}

export interface ChatResult {
  ok: boolean
  text: string
  error?: string
  model?: string
  /** 有内容但被 maxTokens 截断：这段要标出来，不能当完整发言。 */
  truncated?: boolean
}

/** 从宿主拿 llm 服务：先 reflect 层 get，再属性兜底（属性访问在未 inject 时会抛）。 */
export function getHostLlm(ctx: Context): LlmService | undefined {
  const holder = ctx as unknown as { get?: (name: string) => unknown; llm?: LlmService }
  try {
    const got = holder.get?.('llm') as LlmService | undefined
    if (got && typeof got.stream === 'function') return got
  } catch { /* 反射层不可用，继续兜底 */ }
  try {
    const direct = holder.llm
    if (direct && typeof direct.stream === 'function') return direct
  } catch { /* 未声明 inject 时属性访问会抛，忽略 */ }
  return undefined
}

/** 「新建对话默认模型」——与客户端新增对话框一致。 */
export function getDefaultPick(ctx: Context): Pick | null {
  const holder = ctx as unknown as { get?: (name: string) => unknown }
  let svc: unknown
  try {
    svc = holder.get?.('agentDefaultModel')
  } catch {
    return null
  }
  if (!svc || typeof (svc as { currentSelection?: unknown }).currentSelection !== 'function') {
    // 有些版本的服务名是 agentDefaultModelSelection，两个都试一次。
    try {
      svc = holder.get?.('agentDefaultModelSelection')
    } catch {
      return null
    }
  }
  try {
    const sel = (svc as { currentSelection?: () => unknown } | undefined)?.currentSelection?.() as
      | { provider?: unknown; model?: unknown; reasoningEffort?: unknown }
      | undefined
    if (sel && typeof sel.provider === 'string' && typeof sel.model === 'string' && sel.provider && sel.model) {
      return {
        provider: sel.provider,
        model: sel.model,
        reasoningEffort: typeof sel.reasoningEffort === 'string' && sel.reasoningEffort ? sel.reasoningEffort : undefined,
      }
    }
  } catch { /* 读不到就当没配 */ }
  return null
}

function idsOf(value: unknown): string[] {
  if (!Array.isArray(value)) {
    if (value && typeof value === 'object') {
      const row = value as Record<string, unknown>
      for (const key of ['models', 'providers', 'items', 'data']) {
        if (Array.isArray(row[key])) return idsOf(row[key])
      }
    }
    return []
  }
  return value
    .map(item => {
      if (typeof item === 'string') return item
      if (item && typeof item === 'object') {
        const row = item as Record<string, unknown>
        for (const key of ['id', 'model', 'name', 'modelId']) {
          if (typeof row[key] === 'string') return row[key] as string
        }
      }
      return ''
    })
    .filter((id): id is string => id !== '')
}

/** 便宜优先：插件一次论股要发十几次调用，用最贵的模型跑完既慢又费钱。 */
function pickModel(ids: string[]): string {
  const cheap = ids.find(id => /(flash|lite|mini|small|turbo|chat)/i.test(id) && !/(reason|think)/i.test(id))
  return cheap ?? ids.find(id => !/(reason|think|o1|o3)/i.test(id)) ?? ids[0]!
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export class LlmRunner {
  private active = 0
  private readonly waiters: Array<() => void> = []

  constructor(
    private readonly ctx: Context,
    private readonly options: { concurrency: number; timeoutMs: number; log?: (msg: string) => void },
  ) {}

  /** 当前是否可用（模型服务在 + 至少能列出一个候选）。 */
  available(): boolean {
    return getHostLlm(this.ctx) !== undefined
  }

  private async acquire(): Promise<void> {
    if (this.active < this.options.concurrency) {
      this.active += 1
      return
    }
    // 排队：等一个释放名额的调用把名额直接转交过来（不先自增，避免超卖）。
    await new Promise<void>(resolve => this.waiters.push(resolve))
    this.active += 1
  }

  private release(): void {
    this.active -= 1
    const next = this.waiters.shift()
    if (next) next()
  }

  private async candidates(llm: LlmService): Promise<Pick[]> {
    const list: Pick[] = []
    const seen = new Set<string>()
    const push = (pick: Pick) => {
      const key = `${pick.provider}/${pick.model}`
      if (!seen.has(key)) {
        seen.add(key)
        list.push(pick)
      }
    }

    const def = getDefaultPick(this.ctx)
    if (def) push(def)

    let providers: unknown
    try {
      providers = (await llm.listProviders?.()) ?? []
    } catch (error) {
      this.options.log?.(`列出模型服务商失败：${message(error)}`)
      providers = []
    }
    const providerIds = idsOf(providers)
    const ordered = [
      ...providerIds.filter(id => /deepseek/i.test(id)),
      ...providerIds.filter(id => !/deepseek/i.test(id)),
    ]
    for (const provider of ordered) {
      try {
        const models = idsOf((await llm.listModels?.(provider)) ?? [])
        if (models.length > 0) push({ provider, model: pickModel(models) })
      } catch { /* 单个服务商失败不影响其它候选 */ }
    }
    return list
  }

  private async streamOnce(llm: LlmService, pick: Pick, options: ChatOptions): Promise<ChatResult> {
    const request: Record<string, unknown> = {
      provider: pick.provider,
      model: pick.model,
      system: options.system,
      messages: [{ role: 'user', content: [{ type: 'text', text: options.user }] }],
      temperature: options.temperature ?? 0.4,
      maxTokens: options.maxTokens ?? 2000,
      ...(pick.reasoningEffort ? { reasoningEffort: pick.reasoningEffort } : {}),
    }
    try {
      request.signal = AbortSignal.timeout(this.options.timeoutMs)
    } catch { /* 运行时没有 AbortSignal.timeout 就不带超时 */ }

    let delta = ''
    let blocked = ''
    let sawReasoning = false
    let finish = ''
    try {
      for await (const chunk of llm.stream(request)) {
        if (chunk.type === 'text-delta' && typeof chunk.text === 'string') delta += chunk.text
        else if (chunk.type === 'reasoning-delta') sawReasoning = true
        else if (chunk.type === 'block-end' && chunk.block?.type === 'text' && typeof chunk.block.text === 'string') blocked += chunk.block.text
        else if (chunk.type === 'finish') {
          const kind = chunk.reason?.kind ?? ''
          finish = kind
          if (kind === 'error' || kind === 'aborted') {
            const detail = chunk.reason?.failure?.message || chunk.reason?.failure?.code || kind
            return { ok: false, text: '', error: `模型流式中断（${detail}）`, model: `${pick.provider}/${pick.model}` }
          }
        }
      }
    } catch (error) {
      return { ok: false, text: '', error: `模型调用异常（${message(error)}）`, model: `${pick.provider}/${pick.model}` }
    }

    // 两条来源可能只有一条是完整的（有的适配器只发 delta，有的只在 block-end 给全量），
    // 所以取更长的那个，而不是「delta 非空就用 delta」——后者会把完整文本换成半截。
    const full = delta.length >= blocked.length ? delta : blocked
    const text = full.trim()
    // 留痕：流到底给了多少、结束原因是什么。少说话（或说一半停住）时，
    // 这行日志是唯一能区分「模型自己停」和「我们只拿到一半」的证据。
    this.options.log?.(
      `流结束（${pick.provider}/${pick.model}）：delta ${delta.length} 字 / block ${blocked.length} 字，finish=${finish || '未给'}`,
    )
    if (text !== '') {
      if (finish === 'max-tokens') {
        return { ok: true, text, truncated: true, model: `${pick.provider}/${pick.model}` }
      }
      return { ok: true, text, model: `${pick.provider}/${pick.model}` }
    }
    if (sawReasoning) return { ok: false, text: '', error: '模型只输出了思考内容，正文为空', model: `${pick.provider}/${pick.model}` }
    if (finish === 'max-tokens') {
      return {
        ok: false,
        text: '',
        error: sawReasoning ? '模型的思考耗尽了 maxTokens，没留下正文' : '输出被 maxTokens 截断，正文为空',
        model: `${pick.provider}/${pick.model}`,
      }
    }
    return { ok: false, text: '', error: '模型返回空文本', model: `${pick.provider}/${pick.model}` }
  }

  /**
   * 调用一次，按候选顺序重试。**失败不抛错**：整条链路里任何一环失败都应该
   * 变成「这一段标注失败」并继续往下走，而不是让整次论股报废。
   */
  async chat(options: ChatOptions): Promise<ChatResult> {
    const llm = getHostLlm(this.ctx)
    if (!llm) return { ok: false, text: '', error: '宿主内置大模型不可用（当前 profile 没有 llm 服务）' }

    await this.acquire()
    try {
      const picks = await this.candidates(llm)
      if (picks.length === 0) return { ok: false, text: '', error: '宿主大模型没有可用模型（请先在客户端里接入一个模型）' }

      const failures: string[] = []
      for (const pick of picks) {
        const started = Date.now()
        let result = await this.streamOnce(llm, pick, options)
        // 撞到 maxTokens：推理型模型的思考也算在额度里，正文往往被压成半截甚至 0 字。
        // 同模型把额度翻倍再要一次，比换模型重写更省事，也更可能接上原来的思路。
        if (result.ok && result.truncated) {
          const base = options.maxTokens ?? 2000
          const retry = await this.streamOnce(llm, pick, { ...options, maxTokens: Math.min(base * 2, 8000) })
          if (retry.ok && retry.text.length > result.text.length) result = retry
        }
        const cost = Date.now() - started
        if (result.ok) {
          if (options.label) {
            const mark = result.truncated ? '，仍被截断' : ''
            this.options.log?.(`${options.label} 完成（${result.model}，${cost}ms，${result.text.length} 字${mark}）`)
          }
          return result
        }
        failures.push(`${pick.provider}/${pick.model}：${result.error}`)
      }
      const error = failures.join('；')
      if (options.label) this.options.log?.(`${options.label} 失败：${error}`)
      return { ok: false, text: '', error }
    } finally {
      this.release()
    }
  }
}
