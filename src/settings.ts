/**
 * 运行时设置：cordis 配置层 + 面板写入层的合并。
 *
 * 为什么要有两层：
 *   · cordis.patch.yml 那层是「随安装分发」的默认值，改它要动 profile，普通用户不会；
 *   · 面板「设置 → 数据源」这层是「装完之后当场能改」的，落在
 *     $DSH_HOME/huashan-lungu/settings.json。
 *
 * 合并规则只有一条：**面板显式改过的字段优先，没改过的跟随 cordis 配置**。
 * 这样升级插件时 cordis 默认值能生效，又不会覆盖用户自己填的 MCP 端点。
 */
import type { CxUserConfig, McpServerConfig, McpToolMap, ResolvedConfig, SourceId } from './config.ts'
import { resolveConfig } from './config.ts'
import type { Store } from './store.ts'

export interface UserSettings {
  /** 数据源优先级 */
  sourceOrder?: SourceId[]
  /** MCP 配置（面板可完整编辑） */
  mcp?: {
    enabled?: boolean
    servers?: McpServerConfig[]
    tools?: McpToolMap
  }
  /** 财信证券网关（官方 MCP 未上线前的 HTTP 通道） */
  cx?: CxUserConfig
  /** 模型偏好：留空 = 跟随「新建对话默认模型」 */
  model?: {
    provider?: string
    model?: string
  }
  concurrency?: number
  /** 保存时间，仅用于面板显示「上次修改」 */
  updatedAt?: string
}

/** 把面板设置叠到 cordis 配置上。 */
export function mergeConfig(base: ResolvedConfig, user: UserSettings | null): ResolvedConfig {
  if (!user) return base
  const merged = {
    // 以 base 的原始字段为底，再用 user 覆盖
    sourceOrder: user.sourceOrder ?? base.sourceOrder,
    mcp: {
      enabled: user.mcp?.enabled ?? base.mcp.enabled,
      servers: user.mcp?.servers ?? base.mcp.servers,
      tools: user.mcp?.tools ?? base.mcp.tools,
    },
    cx: {
      enabled: user.cx?.enabled ?? base.cx.enabled,
      apiUrl: user.cx?.apiUrl ?? base.cx.apiUrl,
      apiKey: user.cx?.apiKey ?? base.cx.apiKey,
    },
    concurrency: user.concurrency ?? base.concurrency,
    timeoutMs: base.timeoutMs,
    disablePromptSection: base.disablePromptSection,
  }
  // 再过一遍 resolveConfig：面板写进来的东西同样要校验（名称收敛、header 模板补齐）
  return resolveConfig(merged)
}

export class SettingsStore {
  constructor(private readonly store: Store) {}

  async read(): Promise<UserSettings | null> {
    return this.store.readSettings<UserSettings>()
  }

  async write(next: UserSettings): Promise<UserSettings> {
    const value: UserSettings = { ...next, updatedAt: new Date().toISOString() }
    await this.store.writeSettings(value)
    return value
  }

  /**
   * 合并式更新：面板每次只提交改动的字段，其余保留。
   * 注意 mcp.servers 是**整组替换**（用户删掉一个 server 就是删掉），
   * 不做按 name 合并——那样删不掉。
   */
  async patch(patch: UserSettings): Promise<UserSettings> {
    const current = (await this.read()) ?? {}
    const next: UserSettings = {
      ...current,
      ...patch,
      mcp: patch.mcp === undefined
        ? current.mcp
        : { ...current.mcp, ...patch.mcp },
      cx: patch.cx === undefined ? current.cx : { ...current.cx, ...patch.cx },
      model: patch.model === undefined ? current.model : { ...current.model, ...patch.model },
    }
    return this.write(next)
  }
}
