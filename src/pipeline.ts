/**
 * 论股编排：复刻 backend/app/services/orchestrator.py 的 7 步链路。
 *
 *   ① 取数 → ② 四位分析师（并行）→ ③ 研究经理 → ④ 大师圆桌（2 轮）
 *   → ⑤ 双派风控（并行）→ ⑥ 投资经理 → ⑦ 报告摘要
 *
 * 三处刻意的工程改动（都不是简化功能，而是让它能在客户端里跑得住）：
 *
 * 1) **不阻塞 HTTP 请求**。原项目用 SSE 长连接把 token 推给浏览器；这里 POST
 *    只负责建任务并立刻返回 runId，页面靠轮询看进度。理由：DSH 的宿主路由不是
 *    SSE 通道，硬做流式要自己发明一套协议，而轮询的代码量是它的十分之一。
 *
 * 2) **每一步都落盘**。run 在每次阶段切换时写进 runs/<id>.json，
 *    所以「关掉窗口 / 切走页面 / 重启客户端」之后还能看到上一次的结果。
 *
 * 3) **单点失败不终止链路**。分析师某一位失败 → 研究经理那一段写「该维度缺失」；
 *    大师某一位失败 → 圆桌少一位，其余照常；风控全失败 → 投资经理仍出结论，
 *    但摘要必须写明「风控未产出」。这与原项目的 safe_run 语义一致。
 */
import type { Context } from '@deepseek-ai/cordis'
import type { ResolvedConfig } from './config.ts'
import type { DataRegistry } from './datasource/index.ts'
import type { StockData } from './datasource/types.ts'
import type { LlmRunner } from './llm.ts'
import { ANALYST_LABELS, ANALYST_PROMPTS, ANALYST_ROLES, type AnalystRole, RISK_LABELS, RISK_ROLES, RISK_PROMPTS, type RiskRole } from './prompts/analysts.ts'
import { buildDataCard, buildDebateCard, buildManagerInput, buildRiskInput, buildSummaryInput, type Holding } from './prompts/card.ts'
import { RESEARCH_MANAGER_PROMPT, REPORT_SUMMARY_PROMPT, investmentManagerPrompt } from './prompts/managers.ts'
import { buildMasterSystemPrompt, getMeta } from './prompts/masters.ts'
import { MODE_LABEL, type Mode } from './parse.ts'
import type { Store } from './store.ts'

export interface StageState {
  step: number
  name: string
  status: 'pending' | 'running' | 'done' | 'failed' | 'skipped'
  detail?: string
  startedAt?: string
  endedAt?: string
}

export interface RoundTurn {
  slug: string
  master: string
  round: number
  text: string
  failed?: boolean
  error?: string
  /** 被 maxTokens 截断：有内容但不完整，面板与报告里要标出来。 */
  truncated?: boolean
}

export interface RunRecord {
  id: string
  status: 'running' | 'done' | 'failed'
  mode: Mode
  modeLabel: string
  raw: string
  holdings: Holding[]
  codes: string[]
  names: string[]
  masters: string[]
  stages: StageState[]
  createdAt: string
  updatedAt: string
  finishedAt?: string
  /** 每只票的数据卡原料（series 已裁到 60 日，避免 run 文件过大） */
  stocks: StockData[]
  analysts: Partial<Record<AnalystRole, { label: string; text: string; failed?: boolean; error?: string; model?: string }>>
  researchManager?: { text: string; failed?: boolean; error?: string }
  transcript: RoundTurn[]
  risk: Partial<Record<RiskRole, { label: string; text: string; failed?: boolean; error?: string }>>
  manager?: { text: string; failed?: boolean; error?: string }
  summary: string
  warnings: string[]
  /** 本次实际用到的数据源（喂给报告脚注） */
  sources: string[]
  error?: string
}

const STAGES: Array<{ step: number; name: string }> = [
  { step: 1, name: '数据取数' },
  { step: 2, name: '分析师团队' },
  { step: 3, name: '研究经理' },
  { step: 4, name: '大师圆桌' },
  { step: 5, name: '风控审核' },
  { step: 6, name: '投资经理' },
  { step: 7, name: '报告摘要' },
]

export interface PipelineDeps {
  ctx: Context
  config: ResolvedConfig
  registry: DataRegistry
  llm: LlmRunner
  store: Store
  log: (message: string) => void
}

export class Pipeline {
  /** 正在跑的 run 在内存里，避免每次轮询都读盘。 */
  private readonly live = new Map<string, RunRecord>()

  constructor(private readonly deps: PipelineDeps) {}

  private now(): string {
    return new Date().toISOString()
  }

  private newId(): string {
    const stamp = new Date().toISOString().replace(/[-:TZ.]/g, '').slice(0, 14)
    const rand = Math.random().toString(36).slice(2, 8)
    return `hs-${stamp}-${rand}`
  }

  /** 建任务并立刻返回；实际执行在后台跑。 */
  start(parsed: { mode: Mode; holdings: Holding[]; raw: string; warnings: string[] }, masters: string[]): RunRecord {
    const id = this.newId()
    const stamp = this.now()
    const run: RunRecord = {
      id,
      status: 'running',
      mode: parsed.mode,
      modeLabel: MODE_LABEL[parsed.mode],
      raw: parsed.raw.slice(0, 4000),
      holdings: parsed.holdings,
      codes: parsed.holdings.map(h => h.code),
      names: parsed.holdings.map(h => h.name),
      masters,
      stages: STAGES.map(stage => ({ ...stage, status: 'pending' })),
      createdAt: stamp,
      updatedAt: stamp,
      stocks: [],
      analysts: {},
      transcript: [],
      risk: {},
      summary: '',
      warnings: [...parsed.warnings],
      sources: [],
    }
    this.live.set(id, run)
    void this.execute(run).catch(error => {
      run.status = 'failed'
      run.error = error instanceof Error ? error.message : String(error)
      run.updatedAt = this.now()
      this.persist(run)
      this.deps.log(`论股任务 ${id} 异常：${run.error}`)
    })
    return run
  }

  async get(id: string): Promise<RunRecord | null> {
    const live = this.live.get(id)
    if (live) return live
    return this.deps.store.readRun<RunRecord>(id)
  }

  private persist(run: RunRecord): void {
    run.updatedAt = this.now()
    // 落盘失败不该打断分析（比如磁盘满），只记一行日志。
    void this.deps.store.writeRun(run.id, run).catch(error => {
      this.deps.log(`任务 ${run.id} 落盘失败：${error instanceof Error ? error.message : String(error)}`)
    })
  }

  private begin(run: RunRecord, step: number, detail?: string): void {
    const stage = run.stages.find(item => item.step === step)
    if (stage) {
      stage.status = 'running'
      stage.startedAt = this.now()
      if (detail !== undefined) stage.detail = detail
    }
    this.persist(run)
  }

  private end(run: RunRecord, step: number, status: StageState['status'], detail?: string): void {
    const stage = run.stages.find(item => item.step === step)
    if (stage) {
      stage.status = status
      stage.endedAt = this.now()
      if (detail !== undefined) stage.detail = detail
    }
    this.persist(run)
  }

  private async execute(run: RunRecord): Promise<void> {
    const { registry, llm, config, log } = this.deps
    const holdings = run.holdings
    log(`开始论股 ${run.id}：${run.modeLabel}，${holdings.map(h => h.code).join('、')}，大师 ${run.masters.length} 位`)

    /* ① 取数 ---------------------------------------------------------------- */
    this.begin(run, 1, `${holdings.length} 只标的`)
    const stocks: StockData[] = []
    // 并发 3：东财对单 IP 有频次限制，4 只以上并发容易整批 403。
    const queue = [...holdings]
    const workers = Array.from({ length: Math.min(3, queue.length) }, async () => {
      for (;;) {
        const next = queue.shift()
        if (!next) return
        try {
          const data = await registry.collect(next.code, { days: 120, newsLimit: 12 })
          // 数据卡里补上用户填的仓位/浮盈亏，让分析师能看到「持仓视角」
          stocks.push(data)
        } catch (error) {
          run.warnings.push(`${next.code} 取数失败：${error instanceof Error ? error.message : String(error)}`)
        }
      }
    })
    await Promise.all(workers)
    // 按用户输入顺序排列，避免并发完成顺序导致报告里标点乱序
    stocks.sort((a, b) => run.codes.indexOf(a.code) - run.codes.indexOf(b.code))
    const slim = stocks.map(item => ({
      ...item,
      technical: item.technical
        ? {
            summary: item.technical.summary,
            series: {
              date: item.technical.series.date.slice(-60),
              close: item.technical.series.close.slice(-60),
              volume: item.technical.series.volume.slice(-60),
            },
          }
        : null,
    }))
    run.stocks = slim
    // 用户只输入代码时，start() 那一刻的 names 就是代码本身。行情回来了才拿到真名，
    // 这里回填一次，否则任务列表里同一批任务会一半显示名字、一半显示代码。
    // 拿不到真名仍留代码：下游（报告标题、告警行）要一个非空名字，列表那边再判重。
    run.names = run.codes.map((code) => {
      const found = stocks.find(item => item.code === code)
      const name = String(found?.name ?? '').trim()
      return name !== '' && name !== code ? name : code
    })
    run.sources = [...new Set(stocks.flatMap(item => Object.values(item.sources)))]
    run.warnings.push(...stocks.flatMap(item => item.warnings.map(w => `${item.name || item.code}：${w}`)))

    const usable = stocks.filter(item => item.quote !== null || item.finance.length > 0 || item.technical !== null)
    if (usable.length === 0) {
      this.end(run, 1, 'failed', '所有标的取数失败')
      run.status = 'failed'
      run.error = '所有标的都取不到数据。请检查网络，或在「设置 → 数据源」里换一个数据源。'
      this.finish(run)
      return
    }
    this.end(run, 1, 'done', `${usable.length}/${holdings.length} 只取到数据`)

    const debateHoldings: Holding[] = holdings.map(h => ({
      ...h,
      name: stocks.find(s => s.code === h.code)?.name || h.name,
    }))

    /* ② 四位分析师并行 ----------------------------------------------------- */
    this.begin(run, 2, '四位分析师并行')
    const analystResults: Partial<Record<AnalystRole, { label: string; text: string; failed?: boolean; error?: string; model?: string }>> = {}
    // 每一位分析师内部按标的串行（与原项目一致：一位分析师对多只票依次发言）
    await Promise.all(ANALYST_ROLES.map(async role => {
      const label = ANALYST_LABELS[role]
      const chunks: string[] = []
      let failure: string | undefined
      let model: string | undefined
      for (const stock of stocks) {
        const card = buildDataCard(role, stock)
        const multi = stocks.length > 1
        if (multi) chunks.push(`\n\n## ${stock.name || stock.code}（${stock.code}）\n`)
        const result = await llm.chat({
          system: ANALYST_PROMPTS[role],
          user: card,
          temperature: 0.4,
          maxTokens: 2200,
          label: `${label} · ${stock.code}`,
        })
        if (result.ok) {
          chunks.push(result.text)
          model = result.model
        } else {
          failure = result.error
          chunks.push(`⚠️ 该维度模型调用失败：${result.error ?? '未知原因'}`)
        }
      }
      const text = chunks.join('\n').trim()
      analystResults[role] = {
        label,
        text,
        failed: text === '' || (failure !== undefined && text === `⚠️ 该维度模型调用失败：${failure}`),
        error: failure,
        model,
      }
    }))
    run.analysts = analystResults
    const okRoles = ANALYST_ROLES.filter(role => analystResults[role]?.failed !== true && (analystResults[role]?.text ?? '') !== '')
    if (okRoles.length === 0) {
      this.end(run, 2, 'failed', '四位分析师全部失败')
      run.status = 'failed'
      run.error = '四位分析师全部失败。常见原因：宿主没有可用模型，或模型调用全部超时。请到客户端确认模型可用后重试。'
      this.finish(run)
      return
    }
    this.end(run, 2, okRoles.length === 4 ? 'done' : 'done', `${okRoles.length}/4 位产出`)

    const debateCard = buildDebateCard(debateHoldings, analystResults, run.mode)

    /* ③ 研究经理 ----------------------------------------------------------- */
    this.begin(run, 3)
    const rm = await llm.chat({
      system: RESEARCH_MANAGER_PROMPT,
      user: debateCard,
      temperature: 0.3,
      maxTokens: 2600,
      label: '研究经理',
    })
    run.researchManager = rm.ok
      ? { text: rm.text }
      : { text: '', failed: true, error: rm.error }
    this.end(run, 3, rm.ok ? 'done' : 'failed', rm.ok ? undefined : rm.error)

    /* ④ 大师圆桌（2 轮，串行：后发言者要能看到前面的观点） ------------------ */
    if (run.masters.length === 0) {
      this.end(run, 4, 'skipped', '未选大师')
    } else {
      this.begin(run, 4, `${run.masters.length} 位大师 · 2 轮`)
      const rounds = 2
      for (let round = 1; round <= rounds; round += 1) {
        for (const slug of run.masters) {
          const meta = getMeta(slug)
          if (!meta) continue
          const previous = run.transcript
            .filter(turn => turn.text !== '')
            .map(turn => `### ${turn.master}（第 ${turn.round} 轮）\n${turn.text}`)
            .join('\n\n')
          const user = [
            debateCard,
            '',
            run.researchManager?.text ? `## 研究经理的分歧地图\n${run.researchManager.text}\n` : '',
            round === 1 ? '## 本轮要求\n你是第 1 轮发言。请直接给出你对上述标的的判断，不必回应他人。' : '',
            previous !== '' ? `## 已发言的观点\n${previous}\n` : '',
            round === 2 ? '## 本轮要求\n这是第 2 轮。请针对性回应其他大师的具体观点（用名字称呼），并明确你是否修正自己的立场。' : '',
          ].filter(Boolean).join('\n')

          const result = await llm.chat({
            system: buildMasterSystemPrompt(slug),
            user,
            temperature: 0.6,
            maxTokens: 3000,
            label: `${meta.name} 第 ${round} 轮`,
          })
          run.transcript.push({
            slug,
            master: meta.name,
            round,
            text: result.ok ? result.text : '',
            failed: !result.ok,
            error: result.ok ? undefined : result.error,
            ...(result.truncated ? { truncated: true } : {}),
          })
          this.persist(run)
        }
      }
      const okTurns = run.transcript.filter(turn => !turn.failed).length
      const cut = run.transcript.filter(turn => turn.truncated).length
      this.end(run, 4, okTurns > 0 ? 'done' : 'failed', `${okTurns}/${run.transcript.length} 段发言${cut > 0 ? `（${cut} 段被截断）` : ''}`)
    }

    /* ⑤ 双派风控并行 ------------------------------------------------------- */
    this.begin(run, 5)
    const riskInput = buildRiskInput(debateCard, run.researchManager?.text ?? '', run.transcript, role => RISK_LABELS[role])
    const riskEntries = await Promise.all(RISK_ROLES.map(async role => {
      const result = await llm.chat({
        system: RISK_PROMPTS[role],
        user: riskInput,
        temperature: 0.3,
        maxTokens: 2200,
        label: `${RISK_LABELS[role]}风控`,
      })
      return [role, result] as const
    }))
    for (const [role, result] of riskEntries) {
      run.risk[role] = {
        label: RISK_LABELS[role],
        text: result.ok ? result.text : '',
        failed: !result.ok,
        error: result.ok ? undefined : result.error,
      }
    }
    const okRisk = RISK_ROLES.filter(role => run.risk[role]?.failed !== true).length
    this.end(run, 5, okRisk > 0 ? 'done' : 'failed', `${okRisk}/2 派产出`)

    /* ⑥ 投资经理 ----------------------------------------------------------- */
    this.begin(run, 6)
    const managerInput = buildManagerInput(
      debateCard,
      run.researchManager?.text ?? '',
      run.transcript,
      Object.fromEntries(Object.entries(run.risk).map(([role, value]) => [role, value?.text ?? ''])),
    )
    const manager = await llm.chat({
      system: investmentManagerPrompt(run.mode),
      user: managerInput,
      temperature: 0.3,
      maxTokens: 2600,
      label: '投资经理',
    })
    run.manager = manager.ok ? { text: manager.text } : { text: '', failed: true, error: manager.error }
    this.end(run, 6, manager.ok ? 'done' : 'failed', manager.ok ? undefined : manager.error)

    /* ⑦ 报告摘要 ----------------------------------------------------------- */
    this.begin(run, 7)
    const summaryInput = buildSummaryInput(
      debateCard,
      run.researchManager?.text ?? '',
      run.transcript,
      Object.fromEntries(Object.entries(run.risk).map(([role, value]) => [role, value?.text ?? ''])),
      run.manager?.text ?? '',
    )
    const summary = await llm.chat({
      system: REPORT_SUMMARY_PROMPT,
      user: summaryInput,
      temperature: 0.3,
      maxTokens: 2600,
      label: '报告摘要',
    })
    run.summary = summary.ok ? summary.text : ''
    this.end(run, 7, summary.ok ? 'done' : 'failed', summary.ok ? undefined : summary.error)

    // 摘要失败时不让首页空着：用投资经理结论兜底，并注明来源。
    if (run.summary === '') {
      run.summary = run.manager?.text
        ? `（摘要生成失败，以下为投资经理决策原文）\n\n${run.manager.text}`
        : '（摘要与投资经理决策均未产出，请查看各阶段详情）'
      run.warnings.push(`报告摘要未产出：${summary.error ?? '未知原因'}`)
    }

    run.status = run.manager?.failed === true && run.summary === '' ? 'failed' : 'done'
    this.finish(run)
  }

  private finish(run: RunRecord): void {
    run.finishedAt = this.now()
    this.persist(run)
    this.deps.log(`论股任务 ${run.id} 结束：${run.status}`)
    // 内存里再留 10 分钟，方便面板拿到最后一次进度；之后只从磁盘读。
    setTimeout(() => this.live.delete(run.id), 10 * 60_000).unref?.()
  }
}
