/**
 * 面向模型的工具。
 *
 * 四个工具的存在理由各不相同：
 *   huashan_status   —— 装完之后第一个该调的。这套东西最容易失败的地方不是分析逻辑，
 *                      而是「数据源通不通、MCP 连没连、有没有可用模型」，这些失败
 *                      平时只留一条日志；做成工具后，用户问一句就能自查。
 *   huashan_analyze  —— 完整 7 步论股。会跑几分钟，所以设了较长的 timeoutMs，
 *                      并且超时也会把 runId 交回去（页面能接着看）。
 *   huashan_quote    —— 不跑模型的速览。用户只想知道「现在多少钱、财务怎么样」时，
 *                      不该为它烧掉十几次模型调用。
 *   huashan_masters  —— 让模型知道有哪些大师可选、各自方法论标签。
 *
 * 刻意不 import `@deepseek-ai/dsh-tools` 的 defineTool：宿主版本间该导出可能变化，
 * 而 tools.register 接受的就是普通对象（output 必须带 render + 标准 JSON Schema）。
 * 少一个运行时依赖，就少一种「插件起不来」的方式。
 */
import type { Context } from '@deepseek-ai/cordis'
import { SOURCE_LABEL } from './config.ts'
import { isValidCode, parseInput } from './parse.ts'
import type { RunRecord } from './pipeline.ts'
import { listMasters } from './prompts/masters.ts'
import { buildStatus } from './routes.ts'
import type { Runtime } from './runtime.ts'

interface ToolDefinition {
  name: string
  /** 客户端工具卡片上显示的中文名（可选） */
  label?: string
  description: string
  parameters: Record<string, unknown>
  output: {
    schema: Record<string, unknown>
    render: (args: Record<string, unknown>, value: unknown) => Array<{ type: 'text'; text: string }>
  }
  timeoutMs?: number
  execute: (args: Record<string, unknown>, exec?: unknown) => Promise<unknown>
}

interface ToolsLike {
  register(definition: unknown): () => void
}

const TAG = '[huashan-lungu]'

export function registerTools(ctx: Context, runtime: Runtime): void {
  const tools = (ctx as unknown as { tools?: ToolsLike }).tools
  if (!tools || typeof tools.register !== 'function') {
    console.warn(`${TAG} 宿主没有 tools 服务，模型无法直接调用华山论股（面板仍可用）`)
    return
  }

  const definitions: ToolDefinition[] = [
    statusTool(runtime),
    analyzeTool(runtime),
    quoteTool(runtime),
    mastersTool(),
  ]

  for (const definition of definitions) {
    try {
      ctx.effect(() => tools.register(definition))
    } catch (error) {
      console.warn(`${TAG} 注册工具 ${definition.name} 失败：${error instanceof Error ? error.message : String(error)}`)
    }
  }
  console.info(`${TAG} 工具：${definitions.map(item => item.name).join('、')}`)
}

/* ── huashan_status ──────────────────────────────────────────────────────── */

function statusTool(runtime: Runtime): ToolDefinition {
  return {
    name: 'huashan_status',
    description:
      '检查「华山论股」插件的接入状态：数据源（东财直连 / 自有 MCP）哪个在用、MCP 服务连上没有、密钥绑了没、宿主有没有可用大模型、以及待办项。'
      + '用户问「华山论股能用了么」「为什么取不到数据」「MCP 配好了吗」时先调这个，按它返回的待办项回答，不要猜。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ready: { type: 'boolean', description: '有可用模型且至少一个数据源可用' },
          sources: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                id: { type: 'string' },
                label: { type: 'string' },
                active: { type: 'boolean' },
              },
            },
          },
          mcp: {
            type: 'object',
            additionalProperties: false,
            properties: {
              enabled: { type: 'boolean' },
              managerAvailable: { type: 'boolean' },
              servers: {
                type: 'array',
                items: {
                  type: 'object',
                  additionalProperties: false,
                  properties: {
                    name: { type: 'string' },
                    url: { type: 'string' },
                    state: { type: 'string' },
                    detail: { type: 'string' },
                    toolCount: { type: 'number' },
                  },
                },
              },
              tools: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  quote: { type: 'string' },
                  financials: { type: 'string' },
                  news: { type: 'string' },
                  technical: { type: 'string' },
                  search: { type: 'string' },
                },
              },
            },
          },
          modelAvailable: { type: 'boolean' },
          todo: { type: 'array', items: { type: 'string' } },
        },
      },
      render: (_args, value) => [{ type: 'text', text: renderStatus(value as Record<string, unknown>) }],
    },
    async execute() {
      const status = await buildStatus(runtime)
      const mcp = status.mcp as { enabled: boolean; managerAvailable: boolean; servers: Array<{ name: string; url: string; state: string; detail: string; toolCount: number }>; tools: Record<string, string | undefined> }
      const sources = status.sources as Array<{ id: string; label: string; active: boolean }>
      const model = status.model as { available: boolean }
      return {
        ready: model.available && sources.some(item => item.active),
        sources,
        mcp: {
          enabled: mcp.enabled,
          managerAvailable: mcp.managerAvailable,
          servers: mcp.servers.map(server => ({
            name: server.name,
            url: server.url,
            state: server.state,
            detail: server.detail,
            toolCount: server.toolCount,
          })),
          tools: mcp.tools,
        },
        modelAvailable: model.available,
        todo: status.todo as string[],
      }
    },
  }
}

function renderStatus(value: Record<string, unknown>): string {
  const sources = (value.sources as Array<{ id: string; label: string; active: boolean }> | undefined) ?? []
  const mcp = (value.mcp ?? {}) as {
    enabled?: boolean
    servers?: Array<{ name: string; state: string; detail: string; toolCount: number }>
    tools?: Record<string, string | undefined>
  }
  const todo = (value.todo as string[] | undefined) ?? []
  const lines: string[] = [
    `华山论股：${value.ready === true ? '✅ 就绪' : '⚠️ 未就绪'}`,
    `数据源　${sources.map(item => `${item.label}${item.active ? '（在用）' : '（未启用）'}`).join(' → ')}`,
    `模型　　${value.modelAvailable === true ? '宿主内置大模型可用' : '不可用（请先在客户端接入模型）'}`,
  ]
  if (mcp.enabled === true) {
    lines.push(`MCP　　${mcp.servers?.length ?? 0} 个服务：`)
    for (const server of mcp.servers ?? []) {
      lines.push(`　${server.state === 'ready' || server.state === 'connected' ? '✓' : '✗'} ${server.name}　${server.detail}　${server.toolCount} 个工具`)
    }
    const tools = Object.entries(mcp.tools ?? {}).filter(([, value]) => typeof value === 'string' && value !== '')
    lines.push(`工具映射　${tools.length > 0 ? tools.map(([kind, name]) => `${kind}=${name}`).join('、') : '未匹配到数据工具'}`)
  } else {
    lines.push('MCP　　未启用（只用东财直连）')
  }
  if (todo.length > 0) {
    lines.push('', '需要处理：')
    todo.forEach((item, index) => lines.push(`${index + 1}. ${item}`))
  }
  return lines.join('\n')
}

/* ── huashan_analyze ─────────────────────────────────────────────────────── */

function analyzeTool(runtime: Runtime): ToolDefinition {
  return {
    name: 'huashan_analyze',
    label: '华山论股',
    description:
      '对一只股票、一批股票或一个持仓组合跑完整的「华山论股」流程：四位分析师（基本面/情绪/新闻/技术）并行 → 研究经理出分歧地图 → '
      + '投资大师圆桌辩论 2 轮 → 激进/保守双派风控审核 → 投资经理决策 → 报告摘要。'
      + '输入可以是单个代码（600519）、多个代码（600519 000858）或带仓位的持仓（每行「代码 名称 占比% 浮盈亏%」）。'
      + '支持 A 股 6 位代码与港股 5 位代码（如 00700）；港股仅走东财公开接口，无千股千评数据。'
      + '会跑 1-5 分钟。用户说「论股」「诊断一下」「帮我看看这几只」时用它。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        input: {
          type: 'string',
          description: '股票代码或持仓文本。单股用 600519（港股 5 位如 00700）；多只用空格/逗号分隔；持仓每行一只，可带占比与浮盈亏（如「600519 贵州茅台 30% +5.2%」）',
        },
        masters: {
          type: 'array',
          items: { type: 'string' },
          description: '可选大师 slug（最多 3 位）。可用值由 huashan_masters 返回；不填则跳过大师圆桌。',
        },
      },
      required: ['input'],
    },
    // 7 步链路 + 多只标的，给足 10 分钟；超时也会把 runId 交回去。
    timeoutMs: 600_000,
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          runId: { type: 'string' },
          status: { type: 'string', description: 'done / failed / running（超时未完成）' },
          mode: { type: 'string' },
          codes: { type: 'array', items: { type: 'string' } },
          summary: { type: 'string', description: '报告摘要（投顾视角）' },
          manager: { type: 'string', description: '投资经理决策原文' },
          stages: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                step: { type: 'number' },
                name: { type: 'string' },
                status: { type: 'string' },
                detail: { type: 'string' },
              },
            },
          },
          warnings: { type: 'array', items: { type: 'string' } },
          error: { type: 'string' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: renderRun(value as Record<string, unknown>) }],
    },
    async execute(args) {
      const input = typeof args.input === 'string' ? args.input : ''
      const masters = Array.isArray(args.masters)
        ? args.masters.filter((item): item is string => typeof item === 'string').slice(0, 3)
        : []
      const parsed = parseInput(input)
      if (parsed.holdings.length === 0) {
        return { runId: '', status: 'failed', mode: parsed.mode, codes: [], summary: '', manager: '', stages: [], warnings: parsed.warnings, error: parsed.warnings[0] ?? '没有识别到股票代码' }
      }
      const run = runtime.pipeline.start({ ...parsed, raw: input }, masters)
      const finished = await waitFor(run, 540_000)
      return {
        runId: run.id,
        status: run.status === 'running' ? 'running' : run.status,
        mode: run.modeLabel,
        codes: run.codes,
        summary: run.summary,
        manager: run.manager?.text ?? '',
        stages: run.stages.map(stage => ({ step: stage.step, name: stage.name, status: stage.status, detail: stage.detail })),
        warnings: run.warnings,
        error: run.error,
      }
    },
  }
}

function renderRun(value: Record<string, unknown>): string {
  const stages = (value.stages as Array<{ step: number; name: string; status: string; detail?: string }> | undefined) ?? []
  const warnings = (value.warnings as string[] | undefined) ?? []
  const lines: string[] = []
  const statusText = value.status === 'done' ? '✅ 已完成' : value.status === 'running' ? '⏳ 仍在运行' : '❌ 失败'
  lines.push(`华山论股 · ${String(value.mode ?? '')} · ${(value.codes as string[] | undefined)?.join('、') ?? ''} —— ${statusText}`)
  if (value.error) lines.push(`原因：${String(value.error)}`)
  lines.push('')
  lines.push('流程：' + stages.map(stage => `${stage.step}.${stage.name}${stage.status === 'done' ? ' ✓' : stage.status === 'failed' ? ' ✗' : stage.status === 'skipped' ? ' –' : ' …'}`).join('  '))
  if (value.summary) {
    lines.push('')
    lines.push('## 摘要')
    lines.push(String(value.summary))
  }
  if (value.manager) {
    lines.push('')
    lines.push('## 投资经理决策')
    lines.push(String(value.manager))
  }
  if (warnings.length > 0) {
    lines.push('')
    lines.push('## 数据与流程提示')
    for (const warning of warnings.slice(0, 8)) lines.push(`- ${warning}`)
  }
  lines.push('')
  lines.push(`完整报告在客户端左侧「华山论股」面板（任务 ${String(value.runId ?? '')}）。`)
  return lines.join('\n')
}

async function waitFor(run: RunRecord, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (run.status === 'running' && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 1500))
  }
}

/* ── huashan_quote ───────────────────────────────────────────────────────── */

function quoteTool(runtime: Runtime): ToolDefinition {
  return {
    name: 'huashan_quote',
    label: '行情速览',
    description:
      '取一只 A 股或港股的数据速览（不跑模型、不消耗模型额度）：最新价与涨跌幅、估值、近四期财务摘要、近 60 日技术指标、情绪（港股无千股千评）、最近新闻标题。'
      + '用户只想「看一眼数据」而不是要完整论股时用它；要完整研判用 huashan_analyze。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        code: { type: 'string', description: 'A 股 6 位代码（如 600519）或港股 5 位代码（如 00700）' },
      },
      required: ['code'],
    },
    timeoutMs: 90_000,
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          code: { type: 'string' },
          name: { type: 'string' },
          price: { type: 'string' },
          changePct: { type: 'string' },
          valuation: { type: 'string' },
          finance: { type: 'string' },
          technical: { type: 'string' },
          sentiment: { type: 'string' },
          news: { type: 'array', items: { type: 'string' } },
          sources: { type: 'array', items: { type: 'string' } },
          warnings: { type: 'array', items: { type: 'string' } },
        },
      },
      render: (_args, value) => [{ type: 'text', text: renderQuote(value as Record<string, unknown>) }],
    },
    async execute(args) {
      const code = typeof args.code === 'string' ? args.code.trim() : ''
      if (!isValidCode(code)) throw new Error('code 必须是 A 股 6 位（如 600519）或港股 5 位（如 00700）代码')
      const data = await runtime.registry.collect(code, { days: 60, newsLimit: 8 })
      const quote = data.quote
      const latest = data.finance[0]
      const tech = data.technical?.summary
      const sentiment = data.sentiment
      const fmt = (value: number | null | undefined, digits = 2, suffix = '') =>
        value === null || value === undefined || !Number.isFinite(value) ? '—' : `${value.toFixed(digits)}${suffix}`
      return {
        code,
        name: data.name || code,
        price: quote ? `${fmt(quote.price)} ${quote.currency === 'HKD' ? '港元' : '元'}（${quote.changePct === null ? '—' : `${quote.changePct >= 0 ? '+' : ''}${quote.changePct.toFixed(2)}%`}）` : '未取到',
        changePct: fmt(quote?.changePct, 2, '%'),
        valuation: quote
          ? `PE ${fmt(quote.pe)} / PB ${fmt(quote.pb)} / 市值 ${quote.marketCap === null ? '—' : `${(quote.marketCap / 1e8).toFixed(0)} 亿${quote.currency === 'HKD' ? '港元' : ''}`}${quote.industry ? ` / 行业 ${quote.industry}` : ''}`
          : '未取到',
        finance: latest
          ? `${latest.periodName || latest.period}：营收 ${fmt((latest.revenue ?? 0) / 1e8)} 亿（同比 ${fmt(latest.revenueYoy, 1, '%')}）、归母净利 ${fmt((latest.netProfit ?? 0) / 1e8)} 亿（同比 ${fmt(latest.netProfitYoy, 1, '%')}）、ROE ${fmt(latest.roe, 1, '%')}、资产负债率 ${fmt(latest.debtRatio, 1, '%')}`
          : '未取到',
        technical: tech
          ? `${tech.lastDate} 收 ${fmt(tech.lastClose)}，趋势 ${tech.trend}，MA20 ${fmt(tech.ma20)}，RSI14 ${fmt(tech.rsi14, 1)}，近 20 日 ${fmt(tech.changePct20d, 1, '%')}`
          : '未取到',
        sentiment: sentiment
          ? `机构参与度 ${sentiment.institutionParticipation === null ? '—' : `${(sentiment.institutionParticipation * 100).toFixed(1)}%`}、关注指数 ${fmt(sentiment.attentionIndex, 1)}、主力成本 ${fmt(sentiment.mainCost)}、主力净流入 ${sentiment.mainNetInflow === null ? '—' : `${(sentiment.mainNetInflow / 1e4).toFixed(0)} 万`}`
          : '未取到',
        news: data.news.slice(0, 6).map(item => `[${item.date.slice(0, 10)}] ${item.title}${item.marketSignal ? '（资金/行情类）' : ''}`),
        sources: [...new Set(Object.values(data.sources))].map(id => SOURCE_LABEL[id] ?? id),
        warnings: data.warnings,
      }
    },
  }
}

function renderQuote(value: Record<string, unknown>): string {
  const lines = [
    `${String(value.name ?? '')}（${String(value.code ?? '')}）　${String(value.price ?? '')}`,
    `估值　${String(value.valuation ?? '')}`,
    `财务　${String(value.finance ?? '')}`,
    `技术　${String(value.technical ?? '')}`,
    `情绪　${String(value.sentiment ?? '')}`,
  ]
  const news = (value.news as string[] | undefined) ?? []
  if (news.length > 0) {
    lines.push('新闻')
    for (const item of news) lines.push(`　${item}`)
  }
  const warnings = (value.warnings as string[] | undefined) ?? []
  if (warnings.length > 0) {
    lines.push('')
    lines.push(`数据提示：${warnings.join('；')}`)
  }
  lines.push('', '以上为数据陈述，不构成投资建议。')
  return lines.join('\n')
}

/* ── huashan_masters ─────────────────────────────────────────────────────── */

function mastersTool(): ToolDefinition {
  return {
    name: 'huashan_masters',
    label: '大师名录',
    description: '列出「华山论股」可选的 16 位投资大师（华人五绝 / 欧美七雄 / 技术四杰），返回 slug、姓名、方法论标签与关键术语。要选大师跑论股时先调这个拿 slug。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          masters: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                slug: { type: 'string' },
                name: { type: 'string' },
                school: { type: 'string' },
                tagline: { type: 'string' },
                keywords: { type: 'array', items: { type: 'string' } },
              },
            },
          },
        },
      },
      render: (_args, value) => {
        const masters = ((value as { masters?: Array<{ slug: string; name: string; school: string; tagline: string }> }).masters) ?? []
        const bySchool = new Map<string, string[]>()
        for (const master of masters) {
          const list = bySchool.get(master.school) ?? []
          list.push(`${master.name}（${master.slug}）${master.tagline ? ` · ${master.tagline}` : ''}`)
          bySchool.set(master.school, list)
        }
        const lines: string[] = ['可选大师：']
        for (const [school, items] of bySchool) {
          lines.push(`【${school}】`)
          for (const item of items) lines.push(`　${item}`)
        }
        lines.push('', '调用 huashan_analyze 时把 slug 放进 masters 数组，最多 3 位。')
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    async execute() {
      return {
        masters: listMasters().map(master => ({
          slug: master.slug,
          name: master.name,
          school: master.schoolLabel,
          tagline: master.tagline,
          keywords: master.keywords,
        })),
      }
    },
  }
}
