/**
 * MCP 配置导入：把用户从各家客户端复制来的 JSON 嚼成插件能用的结构。
 *
 * 这个文件存在的唯一理由是**粘贴来的文本不干净**。Windows 上尤其明显：
 *   · UTF-8 BOM（\uFEFF）— 记事本另存为 UTF-8 会加，`JSON.parse` 直接抛错；
 *   · CRLF（\r\n）—— 混进 header 值里时，Node 的 fetch 抛
 *     `Invalid header value`，而报错信息完全指不到「是你粘贴时带了个回车」；
 *   · 全角引号 / 中文引号 —— 从 Word、微信里转一手就变成 “ ” ；
 *   · 行尾多余空白 —— 粘进 URL 会让 DNS 查询失败，看起来像「服务器连不上」。
 *
 * 另外 `type` 字段各家写法不一（streamableHttp / streamable-http / http），
 * 大小写敏感的实现会直接拒掉。这里统一收敛。
 */

/** 抹掉粘贴带来的隐形字符：BOM、零宽、各种换行与首尾空白。 */
export function cleanValue(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  return raw
    .replace(/^\uFEFF/, '')
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/[\r\n\t]+/g, ' ')
    .trim()
}

/** 从 Markdown 代码块、前后说明文字里把 JSON 抠出来。 */
export function extractJson(text: string): string {
  let body = cleanValue(text) === '' ? text : text
  body = body.replace(/^\uFEFF/, '')
  // 全角引号 / 中文引号 → 半角，只处理引号，不动内容里的中文
  body = body.replace(/[\u201C\u201D\uFF02]/g, '"').replace(/[\u2018\u2019]/g, "'")
  if (body.trim().startsWith('{') || body.trim().startsWith('[')) return body.trim()
  const fence = body.match(/```(?:json)?\s*([\s\S]*?)```/)
  if (fence) return fence[1].trim()
  const first = body.indexOf('{')
  const last = body.lastIndexOf('}')
  if (first >= 0 && last > first) return body.slice(first, last + 1)
  return body.trim()
}

export type TransportKind = 'streamable-http' | 'sse' | 'stdio' | 'unknown'

/**
 * `type` 收敛。注意大小写：`streamableHttp` 与 `streamable-http` 是同一个东西，
 * 但有些实现只认其中一种写法，于是「配置看着没问题、就是不连」。
 */
export function normalizeTransport(raw: unknown, hasUrl: boolean, hasCommand: boolean): TransportKind {
  const value = cleanValue(raw).toLowerCase().replace(/[\s_-]/g, '')
  if (value === '') {
    if (hasCommand) return 'stdio'
    return hasUrl ? 'streamable-http' : 'unknown'
  }
  if (value === 'streamablehttp' || value === 'http' || value === 'streamable') return 'streamable-http'
  if (value === 'sse') return 'sse'
  if (value === 'stdio' || value === 'process') return 'stdio'
  return 'unknown'
}

export interface ImportedServer {
  name: string
  type: TransportKind
  url: string
  headers: Record<string, string>
  apiKeyRef?: string
  /** 导入时的提示，会原样显示给用户 */
  note?: string
}

export interface ImportResult {
  servers: ImportedServer[]
  /** 丢弃/降级的说明，面板逐条显示 */
  warnings: string[]
}

interface RawEntry {
  name: string
  type?: unknown
  url?: unknown
  headers?: unknown
  command?: unknown
  args?: unknown
  env?: unknown
  disabled?: unknown
  enabled?: unknown
}

function entriesOf(parsed: unknown): RawEntry[] {
  if (Array.isArray(parsed)) {
    return parsed
      .filter((item): item is Record<string, unknown> => typeof item === 'object' && item !== null)
      .map((item, index) => ({ ...(item as unknown as RawEntry), name: cleanValue(item.name) || `mcp-${index + 1}` }))
  }
  if (typeof parsed !== 'object' || parsed === null) return []
  const root = parsed as Record<string, unknown>
  // 标准形状：{ mcpServers: {...} }；也接受直接一层 map。
  const bucket = (typeof root.mcpServers === 'object' && root.mcpServers !== null)
    ? root.mcpServers as Record<string, unknown>
    : (typeof root.servers === 'object' && root.servers !== null)
      ? root.servers as Record<string, unknown>
      : root
  const out: RawEntry[] = []
  for (const [name, value] of Object.entries(bucket)) {
    if (typeof value !== 'object' || value === null) continue
    out.push({ ...(value as unknown as RawEntry), name })
  }
  return out
}

/** server 名会进工具命名空间（`mcp__<name>__<tool>`），必须收敛成安全字符。 */
export function safeName(raw: string, index: number): string {
  const cleaned = cleanValue(raw).replace(/[^A-Za-z0-9_-]/g, '-').replace(/-+/g, '-').slice(0, 32)
  return cleaned === '' ? `mcp-${index + 1}` : cleaned
}

/**
 * 解析粘贴的 MCP 配置。
 *
 * 只接 HTTP 类传输（streamable-http / sse）。stdio 服务**不做静默降级**：
 * Windows 上 stdio 要 `npx.cmd`、参数里常带反斜杠路径，跨平台差异大，
 * 与其半支持不如明确告诉用户「这个插件只接 HTTP 类」。
 */
export function parseMcpConfig(text: string): ImportResult {
  const warnings: string[] = []
  const servers: ImportedServer[] = []
  const json = extractJson(text)
  if (json === '') return { servers, warnings: ['没有读到内容'] }

  let parsed: unknown
  try {
    parsed = JSON.parse(json)
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    // 常见于：粘漏了花括号、用了单引号、留了行尾逗号。
    return { servers, warnings: [`JSON 解析失败：${detail}`] }
  }

  const entries = entriesOf(parsed)
  if (entries.length === 0) return { servers, warnings: ['没找到 mcpServers 条目'] }

  const seen = new Set<string>()
  entries.forEach((entry, index) => {
    const rawName = cleanValue(entry.name)
    const url = cleanValue(entry.url)
    const hasCommand = cleanValue(entry.command) !== ''
    const type = normalizeTransport(entry.type, url !== '', hasCommand)

    if (entry.disabled === true || entry.enabled === false) {
      warnings.push(`${rawName || `mcp-${index + 1}`}：配置里标为禁用，已跳过`)
      return
    }
    if (type === 'stdio' || hasCommand) {
      warnings.push(`${rawName}：本地进程（stdio）服务暂不支持，请改用 HTTP 类地址`)
      return
    }
    if (type === 'sse') {
      warnings.push(`${rawName}：sse 传输，宿主按 streamable-http 连接，可能失败`)
    }
    if (url === '') {
      warnings.push(`${rawName}：缺少 url，已跳过`)
      return
    }
    if (!/^https?:\/\//i.test(url)) {
      warnings.push(`${rawName}：url 不是 http(s) 开头，已跳过`)
      return
    }

    const headers: Record<string, string> = {}
    if (typeof entry.headers === 'object' && entry.headers !== null) {
      for (const [key, value] of Object.entries(entry.headers as Record<string, unknown>)) {
        const headerName = cleanValue(key)
        const headerValue = cleanValue(value)
        if (headerName === '' || headerValue === '') continue
        headers[headerName] = headerValue
      }
    }
    // 密钥单独留痕，面板才能显示「已带鉴权头」而不是一片空白。
    const authKey = Object.keys(headers).find(key => /^(api[-_]?key|authorization|x-api-key|token)$/i.test(key))

    let name = safeName(rawName, index)
    while (seen.has(name)) name = `${name}-${index + 1}`
    seen.add(name)

    servers.push({
      name,
      type,
      url,
      headers,
      apiKeyRef: authKey === undefined ? undefined : `${name}-api-key`,
      note: authKey === undefined ? undefined : `鉴权头：${authKey}`,
    })
  })

  return { servers, warnings }
}
