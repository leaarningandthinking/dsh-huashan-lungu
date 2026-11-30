/**
 * 运行时装配：一处持有所有长生命周期对象，设置变更时只重建该重建的。
 *
 * 持有关系：Runtime → (SettingsStore, DataRegistry, LlmRunner, Pipeline, MountState)
 * 重建策略：
 *   · 改数据源 / MCP 工具映射 → 重建 DataRegistry（下一次取数即生效）；
 *   · 改并发 / 超时 → 重建 LlmRunner 与 Pipeline；
 *   · 改 cordis 配置（profile 层）→ 需重启客户端，这与 DSH 其它插件一致。
 */
import type { Context } from '@deepseek-ai/cordis'
import type { Config, ResolvedConfig } from './config.ts'
import { resolveConfig } from './config.ts'
import { DataRegistry } from './datasource/index.ts'
import { LlmRunner } from './llm.ts'
import { attachMcp, createMountState, type MountState } from './mcp-mount.ts'
import { Pipeline } from './pipeline.ts'
import { SettingsStore, mergeConfig, type UserSettings } from './settings.ts'
import { Store } from './store.ts'

export class Runtime {
  readonly store: Store
  readonly settings: SettingsStore
  readonly baseConfig: ResolvedConfig
  readonly mountState: MountState = createMountState()

  config: ResolvedConfig
  registry: DataRegistry
  llm: LlmRunner
  pipeline: Pipeline
  user: UserSettings | null = null

  /** 路由与工具都需要拿宿主服务（mcpManager / credentials），对外暴露同一份 ctx。 */
  readonly ctx: Context

  constructor(
    ctx: Context,
    baseConfig: Config | undefined,
    private readonly log: (message: string) => void,
  ) {
    this.ctx = ctx
    this.store = new Store()
    this.settings = new SettingsStore(this.store)
    this.baseConfig = resolveConfig(baseConfig)
    this.config = this.baseConfig
    this.registry = this.createRegistry()
    this.llm = this.createLlm()
    this.pipeline = new Pipeline({
      ctx,
      config: this.config,
      registry: this.registry,
      llm: this.llm,
      store: this.store,
      log,
    })
  }

  /** 读面板设置并重建数据面；没有设置文件时就用 cordis 配置。 */
  async init(): Promise<void> {
    try {
      this.user = await this.settings.read()
    } catch {
      this.user = null
    }
    this.config = mergeConfig(this.baseConfig, this.user)
    this.registry = this.createRegistry()
    this.llm = this.createLlm()
    this.pipeline = new Pipeline({
      ctx: this.ctx,
      config: this.config,
      registry: this.registry,
      llm: this.llm,
      store: this.store,
      log: this.log,
    })
    attachMcp(this.ctx, this.config, this.mountState)
  }

  private createRegistry(): DataRegistry {
    return new DataRegistry(this.config, {
      timeoutMs: this.config.timeoutMs,
      callMcp: (tool, args) => this.callMcp(tool, args),
      mcpTools: () => this.mcpToolNames(),
      log: this.log,
    })
  }

  private createLlm(): LlmRunner {
    return new LlmRunner(this.ctx, {
      concurrency: this.config.concurrency,
      timeoutMs: this.config.timeoutMs,
      log: this.log,
    })
  }

  /** 走宿主 tools.execute 调一个 MCP 工具；密钥在 mcp-client 那边，插件不碰。 */
  private async callMcp(tool: string, args: Record<string, unknown>): Promise<unknown> {
    const holder = this.ctx as unknown as {
      tools?: {
        execute?(input: {
          calls: Array<{ type: 'tool-call'; id: string; name: string; arguments: string }>
          signal: AbortSignal
        }): Promise<{ results: Array<{ result: { isError?: boolean; value?: unknown } }> }>
      }
    }
    const tools = holder.tools
    if (!tools || typeof tools.execute !== 'function') throw new Error('宿主没有 tools.execute，MCP 数据源不可用')

    const batch = await tools.execute({
      calls: [{
        type: 'tool-call',
        id: `huashan-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        name: tool,
        arguments: JSON.stringify(args),
      }],
      signal: AbortSignal.timeout(this.config.timeoutMs),
    })
    const first = batch.results[0]
    if (!first) throw new Error(`MCP 工具 ${tool} 没有返回结果`)
    if (first.result.isError === true) throw new Error(`MCP 工具 ${tool} 返回错误`)
    return first.result.value
  }

  /** 已注册的 mcp__* 工具名（用于工具映射的自动匹配）。 */
  mcpToolNames(): string[] {
    const holder = this.ctx as unknown as {
      tools?: { definitions?(): ReadonlyArray<{ name?: string }> }
    }
    try {
      const defs = holder.tools?.definitions?.() ?? []
      return defs
        .map(def => (typeof def.name === 'string' ? def.name : ''))
        .filter(name => name.startsWith('mcp__'))
    } catch {
      return []
    }
  }

  /** 保存面板设置并重建数据面。返回重建后的生效配置。 */
  async saveUser(patch: UserSettings): Promise<ResolvedConfig> {
    this.user = await this.settings.patch(patch)
    this.config = mergeConfig(this.baseConfig, this.user)
    this.registry = this.createRegistry()
    const concurrencyChanged = patch.concurrency !== undefined
    if (concurrencyChanged) {
      this.llm = this.createLlm()
      this.pipeline = new Pipeline({
        ctx: this.ctx,
        config: this.config,
        registry: this.registry,
        llm: this.llm,
        store: this.store,
        log: this.log,
      })
    } else {
      this.pipeline = new Pipeline({
        ctx: this.ctx,
        config: this.config,
        registry: this.registry,
        llm: this.llm,
        store: this.store,
        log: this.log,
      })
    }
    return this.config
  }
}
