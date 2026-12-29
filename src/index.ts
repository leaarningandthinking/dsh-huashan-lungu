/**
 * dsh-huashan-lungu —— 「华山论股」的 DSH 插件入口。
 *
 * 相对原 Web 项目（huashan-lungu-web）去掉的东西，以及为什么：
 *   · 登录 / 注册 / 匿名 cookie —— DSH 本身就是单机客户端，用户就是用户，不需要账号体系；
 *   · 首页「连接 API」/ Provider 配置 / API Key 输入 —— 模型是宿主能力，走「新建对话默认模型」，
 *     插件不该再要一次 key；
 *   · PostgreSQL / Redis / SSE / Docker —— 中间产物落 JSON，进度用轮询，进程内缓存代替 Redis；
 *   · 分享链接 / PDF 导出 / 任务列表页 —— 报告留在本机，导出交给 Markdown 复制。
 *
 * 保留的东西：四位分析师的提示词、研究经理→大师圆桌→双派风控→投资经理→摘要的 7 步链路、
 * 16 位大师的人格文件、数据卡片的组织方式，以及「缺失就说缺失」的口径。
 *
 * 新增的东西：自有 MCP 作为第二数据源（面板可配），与东财直连互为降级。
 */
import type { Context } from '@deepseek-ai/cordis'
import type { Config } from './config.ts'
import { mountPrompt } from './prompt.ts'
import { mountRoutes } from './routes.ts'
import { Runtime } from './runtime.ts'
import { registerTools } from './tools.ts'

export const name = 'huashan-lungu'

/** tools 是硬依赖：没有工具注册表，模型就调不到论股。其余服务一律订阅式注入。 */
export const inject = ['tools']

export type { Config }
// 供测试直接验证纯规则计算，不必起服务
export { buildShortReport, buildZones } from './short.ts'
export { Store, displayNames, kindOf } from './store.ts'

const TAG = '[huashan-lungu]'

export async function apply(ctx: Context, config: Config = {}): Promise<void> {
  const log = (message: string): void => console.info(`${TAG} ${message}`)

  const runtime = new Runtime(ctx, config, log)
  try {
    await runtime.init()
  } catch (error) {
    // 设置文件损坏 / 目录不可写：退回 cordis 配置继续跑，不阻塞插件加载。
    console.warn(`${TAG} 读取本地设置失败，改用 cordis 配置：${error instanceof Error ? error.message : String(error)}`)
  }

  registerTools(ctx, runtime)
  mountRoutes(ctx, runtime)
  if (!runtime.config.disablePromptSection) mountPrompt(ctx, runtime)

  const sources = runtime.registry.describe().filter(item => item.active).map(item => item.label)
  log(`已加载：数据源 ${sources.join(' → ')}；并发 ${runtime.config.concurrency}；数据目录 ${runtime.store.root}`)
  if (runtime.config.mcp.enabled && runtime.config.mcp.servers.length > 0) {
    log(`MCP ${runtime.config.mcp.servers.length} 个服务已登记（${runtime.config.mcp.servers.map(item => item.name).join('、')}），连上后会作为高优先级数据源`)
  } else {
    log('MCP 数据源未启用；要接自己的数据源，在面板「设置 → 数据源」里填，或改 cordis.patch.yml')
  }
  log('对模型说「华山论股 600519」或打开左侧栏「华山论股」面板即可开始')
}

export default { name, inject, apply }
