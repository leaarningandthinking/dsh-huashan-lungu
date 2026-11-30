/**
 * 插件配置与默认值。
 *
 * 两条原则沿用自本项目前一个插件（dsh-research-workbench）踩出来的经验：
 *   1) 非法输入回落默认值、不抛错 —— 装完必须能启动，起不来就什么也诊断不了；
 *   2) 平台侧可变的东西（数据源、MCP 端点、工具名）一律走配置，不写死在代码里。
 *
 * 数据源有两类，靠 sourceOrder 决定先后、失败自动降级：
 *   · em  —— 东财/新浪直连（Node 原生 fetch，无任何依赖，装完即用）
 *   · mcp —— 用户自己的 MCP 服务（行情/财务/新闻各映射一个工具）
 *
 * akshare 的原口径（字段含义、指标算法、频次）已按 1:1 复刻进 em.ts，
 * 这样不装 Python 也能得到同一份数据卡；差异只在取数通道，不在口径。
 */

import { cleanValue, normalizeTransport, safeName as safeServerName } from './mcp-import.ts'

export type SourceId = 'mcp' | 'cx' | 'em'
/**
 * 这三个名字说的是「怎么接」，不是「哪家公司」。
 *
 * 原先 mcp 叫「自有 MCP」、cx 叫「财信证券」，看起来像两家供应商，
 * 但用户配的 MCP 往往就是财信自己的 ai-gateway——两条通道打到同一家后端，
 * 名字却让人以为数据互补。改成按传输方式命名，设置页再补一句「可能同源」。
 */
export const SOURCE_LABEL: Record<SourceId, string> = {
  mcp: 'MCP 工具',
  cx: '财信网关',
  em: '东财直连',
}

/**
 * 默认优先级：自有 MCP → 财信证券 → 东财直连。
 *
 * 财信排在东财前面，是因为它多给了研报、公告、资金分档和四张完整报表；
 * 但它的日线不含成交量，所以技术指标的量能项会是空的（registry 会标注），
 * 想要完整量能把东财拖到第一位即可。
 */
export const DEFAULT_SOURCE_ORDER: SourceId[] = ['mcp', 'cx', 'em']

/** 财信证券网关默认地址（官方 MCP 尚未上线，先用 Skill 的 common_bus）。 */
export const DEFAULT_CX_API_URL = 'https://lz.cfzq.com/technologyshare/client/api/skill/common_bus'

/** 财信证券：官方 MCP 尚未上线，先用它的 HTTP 网关（apiKey 鉴权）。 */
export interface CxUserConfig {
  enabled?: boolean
  apiUrl?: string
  /** 留空则回落到环境变量 CXZQ_API_KEY 或 ~/.config/caixin/config.json */
  apiKey?: string
}

export interface McpServerConfig {
  /** server 名，也是工具命名空间：mcp__<name>__<tool> */
  name: string
  /** 传输类型；宿主目前只按 streamable-http 连接，这里留痕用于排错 */
  transport?: string
  url: string
  /** 额外请求头；值支持 `${credential:REF}` 模板，由 mcp-manager 展开。 */
  headers?: Record<string, string>
  /** 鉴权头名 + 密钥引用名，配置面板上填这两项即可，不必手写 headers。 */
  authHeader?: string
  apiKeyRef?: string
  enabled?: boolean
}

/** 数据面工具映射：告诉插件「哪类数据该调哪个 MCP 工具」。 */
export interface McpToolMap {
  quote?: string
  financials?: string
  news?: string
  technical?: string
  search?: string
  /** 证券详情（估值/行业/市值）。实时行情接口通常不含 PE/PB，要它来补。 */
  detail?: string
  /** 现金流量表。财务指标接口已带经营现金流时可以不配。 */
  cashflow?: string
  /** 资产负债表。用来补总资产/总负债，算资产负债率。 */
  balance?: string
}

export interface McpConfig {
  enabled?: boolean
  servers?: McpServerConfig[]
  tools?: McpToolMap
}

export interface Config {
  sourceOrder?: SourceId[]
  mcp?: McpConfig
  cx?: CxUserConfig
  /** 分析链路并发上限（分析师并行数 + 辩论并发），默认 4。 */
  concurrency?: number
  /** 单次模型调用超时，默认 180000（3 分钟）。 */
  timeoutMs?: number
  /** 关掉启动时的系统提示词注入。 */
  disablePromptSection?: boolean
}

export interface ResolvedConfig {
  sourceOrder: SourceId[]
  mcp: {
    enabled: boolean
    servers: McpServerConfig[]
    tools: McpToolMap
  }
  cx: {
    enabled: boolean
    apiUrl: string
    apiKey: string
  }
  concurrency: number
  timeoutMs: number
  disablePromptSection: boolean
}

/** 工具名里认数据面的关键字——用户没填工具映射时用它猜。 */
const TOOL_HINTS: Record<keyof McpToolMap, RegExp> = {
  quote: /(realtime|quote|snapshot|price|行情)/i,
  detail: /(detail|profile|基本信息|详情|资料)/i,
  cashflow: /(cashflow|cash_flow|现金流)/i,
  balance: /(balance|资产负?债)/i,
  financials: /(financ|income|balance|cash|report|财务|财报)/i,
  news: /(news|announce|research|资讯|新闻|公告)/i,
  technical: /(kline|daily|history|technical|k线|日线)/i,
  search: /(search|suggest|symbol|代码|搜索)/i,
}

function text(value: unknown, fallback: string): string {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : fallback
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  const n = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, Math.round(n)))
}

function normalizeOrder(input: unknown): SourceId[] {
  const all: SourceId[] = ['mcp', 'cx', 'em']
  const valid: SourceId[] = []
  if (Array.isArray(input)) {
    for (const raw of input) {
      const id = String(raw).trim().toLowerCase() as SourceId
      if (all.includes(id) && !valid.includes(id)) valid.push(id)
    }
  }
  // 空数组也补默认：数据面不能为空，否则什么也取不到。
  return valid.length > 0 ? valid : [...DEFAULT_SOURCE_ORDER]
}

/**
 * server 名会进工具命名空间，必须收敛成安全字符。
 * 实现放在 mcp-import.ts：面板粘贴导入与 cordis 配置走同一套清洗，
 * 避免「配置文件里能用的名字，面板里填同样的名字却被改写」。
 */
function safeName(raw: string, index: number): string {
  return safeServerName(raw, index)
}

function normalizeServers(input: unknown): McpServerConfig[] {
  if (!Array.isArray(input)) return []
  const out: McpServerConfig[] = []
  const seen = new Set<string>()
  input.forEach((raw, index) => {
    if (typeof raw !== 'object' || raw === null) return
    const row = raw as Record<string, unknown>
    // 先洗掉 BOM/CRLF/零宽字符：Windows 粘贴最常见的三种「看着一样但连不上」。
    const url = cleanValue(row.url)
    if (url === '') return
    const kind = normalizeTransport(row.type ?? row.transport, url !== '', cleanValue(row.command) !== '')
    let name = safeName(cleanValue(row.name), index)
    while (seen.has(name)) name = `${name}-${index + 1}`
    seen.add(name)

    const headers: Record<string, string> = {}
    if (typeof row.headers === 'object' && row.headers !== null) {
      for (const [key, value] of Object.entries(row.headers as Record<string, unknown>)) {
        const headerName = cleanValue(key)
        const headerValue = cleanValue(value)
        // 空值直接丢：`Authorization: ''` 会让服务端 401，比不带头更难查。
        if (headerName !== '' && headerValue !== '') headers[headerName] = headerValue
      }
    }

    const authHeader = cleanValue(row.authHeader)
    const apiKeyRef = cleanValue(row.apiKeyRef)
    // 面板上只填了「鉴权头 + 引用名」时，替用户拼出 headers 模板，
    // 免得手写 `${credential:...}` 写错一个字符就 401。
    if (authHeader !== '' && apiKeyRef !== '' && headers[authHeader] === undefined) {
      headers[authHeader] = `\${credential:${apiKeyRef}}`
    }

    out.push({
      name,
      transport: kind === 'unknown' ? undefined : kind,
      url,
      headers,
      authHeader: authHeader || undefined,
      apiKeyRef: apiKeyRef || undefined,
      enabled: row.enabled !== false,
    })
  })
  return out
}

function normalizeTools(input: unknown): McpToolMap {
  const out: McpToolMap = {}
  if (typeof input !== 'object' || input === null) return out
  const row = input as Record<string, unknown>
  for (const key of Object.keys(TOOL_HINTS) as (keyof McpToolMap)[]) {
    const value = row[key]
    if (typeof value === 'string' && value.trim() !== '') out[key] = value.trim()
  }
  return out
}

/** 补齐配置；非法输入回落默认值，不抛错。 */
export function resolveConfig(config: Config | undefined): ResolvedConfig {
  const servers = normalizeServers(config?.mcp?.servers)
  const cxApiKey = text(config?.cx?.apiKey, '')
  const cxApiUrl = text(config?.cx?.apiUrl, DEFAULT_CX_API_URL)
  return {
    sourceOrder: normalizeOrder(config?.sourceOrder),
    mcp: {
      // 配了 server 就算想用；显式 enabled=false 才关。
      enabled: typeof config?.mcp?.enabled === 'boolean' ? config.mcp.enabled : servers.length > 0,
      servers: servers.filter(server => server.enabled !== false),
      tools: normalizeTools(config?.mcp?.tools),
    },
    cx: {
      // 显式写了 key 就算启用；否则交给 provider 去读环境变量与本地配置，
      // 读到了再算可用（available() 会二次判断）。
      enabled: typeof config?.cx?.enabled === 'boolean' ? config.cx.enabled : cxApiKey !== '',
      apiUrl: cxApiUrl,
      apiKey: cxApiKey,
    },
    concurrency: clampInt(config?.concurrency, 4, 1, 8),
    timeoutMs: clampInt(config?.timeoutMs, 180_000, 10_000, 600_000),
    disablePromptSection: config?.disablePromptSection === true,
  }
}

/**
 * 用户没配工具映射时，按关键字从已注册工具里猜。
 * 返回的是完整工具名（形如 `mcp__xxx__get_stock_realtime`）。
 */
export function guessTool(all: readonly string[], kind: keyof McpToolMap): string | undefined {
  const hint = TOOL_HINTS[kind]
  const candidates = all.filter(name => name.startsWith('mcp__') && hint.test(name))
  // 同一个关键字可能命中多个（get_stock_news / get_market_news），取最短的那个：
  // 名字短的通常参数更少，误判代价更低。
  return candidates.sort((a, b) => a.length - b.length)[0]
}
