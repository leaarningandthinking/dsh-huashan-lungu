/**
 * 系统提示词注入：让模型「知道有这个东西、知道怎么用、知道哪里不能越界」。
 *
 * 注入内容分三块，各自解决一个具体问题：
 *   1) 能力说明 —— 模型不注入就只看到四个工具名，不知道什么时候该用哪个；
 *   2) 数据口径 —— 取数通道变了（东财直连 / MCP），但口径没变：
 *      缺失不等于 0、新闻与资金流要分开、持仓与单股口径不同；
 *   3) 投顾合规 —— 不承诺收益、不预测点位、标注数据时间与「不构成投资建议」。
 *
 * 与 mcp 一样处理「服务晚到」：systemPrompt 可能在本插件 apply 之后才注册，
 * 直接 ctx.get() 会静默丢掉整段约束——失败时最危险的一点是插件看起来一切正常。
 */
import type { Context } from '@deepseek-ai/cordis'
import type { Runtime } from './runtime.ts'

export const SECTION_NAME = 'huashan-lungu:guide'

/**
 * 段的正文键是 `text`，不是 `content`。
 *
 * 曾经写成 `content`：section() 不校验额外键，于是这段「注册成功、正文 undefined」
 * 静默躺进了提示层，直到 agent 组装提示词时 `text.indexOf` 直接抛
 * `Cannot read properties of undefined (reading 'indexOf')` ——
 * 每个会话的第一轮都失败，而插件自己一切正常。契约测试只断言了段名，
 * 所以也没拦住。正文键写错，只有在真跑一轮时才会现形。
 */
interface SystemPromptLike {
  section?(input: { name: string; order: number; text: string }): unknown
  addSection?(input: { name: string; order: number; text: string }): unknown
}

export function mountPrompt(ctx: Context, runtime: Runtime): void {
  if (install(ctx, runtime)) return
  const inject = (ctx as unknown as { inject?: (deps: string[], cb: (inner: Context) => void) => unknown }).inject
  if (typeof inject === 'function') inject.call(ctx, ['systemPrompt'], (inner: Context) => { install(inner, runtime) })
}

function install(ctx: Context, runtime: Runtime): boolean {
  const holder = ctx as unknown as { get?: (name: string) => unknown }
  let systemPrompt: SystemPromptLike | undefined
  try {
    systemPrompt = holder.get?.('systemPrompt') as SystemPromptLike | undefined
  } catch {
    systemPrompt = undefined
  }
  if (!systemPrompt) return false
  const push = systemPrompt.section ?? systemPrompt.addSection
  if (typeof push !== 'function') return false

  const content = buildSection(runtime)
  try {
    push.call(systemPrompt, { name: SECTION_NAME, order: 880, text: content })
    return true
  } catch {
    return false
  }
}

function buildSection(runtime: Runtime): string {
  const sources = runtime.registry.describe().filter(item => item.active).map(item => item.label)
  const mcpOn = runtime.config.mcp.enabled && runtime.config.mcp.servers.length > 0

  return [
    '【华山论股】本机装了「华山论股」插件，它把一套多 Agent 投研流程接进了 DSH：',
    '· 四个工具（本插件注册，直接在对话里调）：',
    '　- `huashan_analyze(input, masters?)` 完整论股：四位分析师并行 → 研究经理 → 大师圆桌 2 轮 → 双派风控 → 投资经理 → 摘要。跑 1-5 分钟。',
    '　- `huashan_quote(code)` 单只票数据速览，不跑模型、不消耗额度。',
    '　- `huashan_masters()` 列出 16 位大师的 slug 与方法论标签，选大师前先调它。',
    '　- `huashan_status()` 接入自检：数据源 / MCP / 模型 / 待办。用户问「能用了么」先调这个。',
    `· 当前数据源优先级：${sources.length > 0 ? sources.join(' → ') : '（未启用任何数据源）'}${mcpOn ? '；自有 MCP 与东财直连互为降级' : '；仅东财直连'}`,
    '· 左侧栏「华山论股」面板可以输入代码/持仓、选大师、看进度与完整报告，效果与 huashan_analyze 一致；用户要找界面就指到那里（不是对话框）。',
    '',
    '【论股口径（照做，别自己发挥）】',
    '1. 输入写法：单股 `600519`；多只空格或逗号分隔；持仓每行一只，可带占比与浮盈亏（`600519 贵州茅台 30% +5.2%`）。一次最多 10 只。',
    '2. 大师最多选 3 位。不选则跳过圆桌——这时报告的投资经理结论依据会明显变薄，要在回答里说明。',
    '3. **缺失一律说缺失**。数据卡里 `—` 或「未取到」就是没取到，不得用 0、不得推测、不得写「约」「大概」。',
    '4. 新闻与资金流必须分开：龙虎榜、主力资金、融资融券、涨跌幅这类是**交易情绪**，不是公司经营事件，不得写成新闻。',
    '5. 单股（single）与持仓（portfolio）口径不同：单股是「候选标的研究」，不得假设用户已持有；持仓才谈增配减配。',
    '6. 财务看同比与现金流质量，不只看绝对值；PE/PB 只有个股口径时，不做行业溢折价的量化对比。',
    '7. 报告里的每个结论都应能追溯到数据卡的某一个字段或某一期报告；追不到就别写。',
    '',
    '【投顾合规】',
    '1. 不承诺收益、不预测点位、不写「必涨」「稳赚」「保证」。',
    '2. 引用个股观点时标注数据时间（行情是盘中还是收盘），并注明「不构成投资建议」。',
    '3. 模型输出的分歧要保留：多位大师结论相反时如实并列，不要替他们调和成一个声音。',
    '4. 制度性缺口（例如「本次未取到财务」「MCP 未连接」）要写进风险边界，不得只保留乐观结论。',
  ].join('\n')
}
