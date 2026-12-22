/**
 * 面板的宿主侧接口。
 *
 * 面板是纯前端渲染，这些事只能在宿主进程里做，所以开这些路由：
 *   GET  /status         数据源现状、MCP 连接状态、模型可用性（与 huashan_status 同源）
 *   POST /analyze        提交一次论股（立刻返回 runId，页面轮询进度）
 *   GET  /run            读某次任务的进度与报告
 *   GET  /runs           任务列表
 *   POST /delete         删掉一条任务记录
 *   GET  /quote          单只票速览（不跑模型）
 *   GET  /search         代码/名称搜索
 *   GET  /masters        16 位大师名录
 *   GET  /overlap        比对 MCP 与财信网关是否同一个后端（同一只票各取一次行情）
 *   GET/POST /settings   读写面板设置（数据源优先级、MCP 配置、并发）
 *   POST /mcp/test       探测 MCP 服务是否连上、能列出哪些工具
 *   POST /key            把 MCP 密钥写进凭证库
 *   GET  /probe-key      查某引用名是否已绑定密钥
 *
 * 两条传输通道，优先用宿主推荐的 connection.fetch：
 *   A) connection.fetch.register —— 精确路径 + Fetch API，挂在 /api/dsh-huashan-lungu/*
 *   B) webServer.register        —— 前缀路由 + node req/res，挂在 /hl/api/*
 *
 * 为什么要两条：不同 profile 模板里 connection 的可见性不一样（有的被 group 包住，
 * 从插件上下文里 ctx.get('connection') 永远是 undefined）。只做 A 的话，
 * 在那些 profile 上面板显示「取不到数」，而工具本身却是好的——这种失败最难排查。
 * 客户端先试 A，异常或非 JSON 响应就自动切 B。
 */
import type { Context } from '@deepseek-ai/cordis'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { guessTool, SOURCE_LABEL, type McpToolMap, type SourceId } from './config.ts'
import { cleanValue, parseMcpConfig } from './mcp-import.ts'
import { describeStatus, probeCredential, readStatus, restartServers, saveCredential } from './mcp-mount.ts'
import { listMasters } from './prompts/masters.ts'
import { deleteCustomMaster, saveCustomMaster } from './custom-masters.ts'
import { buildShortReport } from './short.ts'
import { buildShortContext, buildShortPrompt, detectConflicts, fallbackShortText, subjectOf } from './short-ai.ts'
import { isValidCode, parseInput } from './parse.ts'
import { clearRecent, listRecent, removeRecent, touchRecent } from './recent.ts'
import type { Runtime } from './runtime.ts'
import type { ShortSubject } from './short-ai.ts'
import type { UserSettings } from './settings.ts'

export const BASE = '/api/dsh-huashan-lungu'
/** webServer 通道的前缀（客户端会自动回退到它）。 */
export const WS_BASE = '/hl/api'

interface FetchRoute {
  path: string
  methods: readonly string[]
  requestBody: string
  fetch: (request: Request) => Promise<Response>
}

interface ConnectionLike {
  fetch?: { register?: (route: FetchRoute) => () => void }
}

const NO_STORE = { 'cache-control': 'no-store' }
const TAG = '[huashan-lungu]'

function ok(value: unknown): Response {
  return Response.json({ ok: true, value }, { headers: NO_STORE })
}

function bad(error: string, status = 400): Response {
  return Response.json({ ok: false, error }, { status, headers: NO_STORE })
}

function fail(error: unknown, status = 500): Response {
  const message = error instanceof Error ? error.message : String(error)
  return Response.json({ ok: false, error: message }, { status, headers: NO_STORE })
}

async function readBody(request: Request): Promise<Record<string, unknown>> {
  try {
    const text = await request.text()
    if (text.trim() === '') return {}
    const parsed: unknown = JSON.parse(text)
    return typeof parsed === 'object' && parsed !== null ? parsed as Record<string, unknown> : {}
  } catch {
    return {}
  }
}

function query(request: Request, key: string): string | undefined {
  try {
    const value = new URL(request.url).searchParams.get(key)
    return value === null || value === '' ? undefined : value
  } catch {
    return undefined
  }
}

/* ── 传输通道 ───────────────────────────────────────────────────────────── */

/**
 * 挂载进度。为什么要记状态而不是「成功就 return」：
 *
 * 桌面包里 connection / webServer 都是**晚到**的——apply 跑完它们可能还没 compose 出来。
 * 这时一次性 `get()` 拿到的全是 undefined，原来的实现只在 connection 上挂了一个
 * 延迟回调就收工，webServer 永远不会再试；两条通道都没挂上，面板就整块 404，
 * 而工具是好的（工具在 routes 之前注册）——表现成「面板坏、对话正常」，最难查。
 *
 * 现在：两条通道都订阅、都重试，谁先到先挂；每条路由单独 try/catch，
 * 一条被宿主拒绝不会连累其它路由。
 */
interface MountState {
  fetch: number
  webServer: boolean
  mounted: Set<string>
  errors: string[]
}

export function mountRoutes(ctx: Context, runtime: Runtime): void {
  const routes = collapseRoutes(buildRoutes(runtime))
  const state: MountState = { fetch: 0, webServer: false, mounted: new Set(), errors: [] }
  let reported = false

  const tryAll = (inner: Context): void => {
    if (state.fetch === 0) state.fetch = tryFetchTransport(inner, routes, state)
    // connection.fetch 走宿主鉴权（只有 owner peer 能读），webServer 前缀没有这层。
    // 所以能用前者就不用后者，避免把面板接口暴露给本机任意进程。
    if (state.fetch === 0 && !state.webServer) state.webServer = tryWebServerTransport(inner, routes, state)
    if (reported || (state.fetch === 0 && !state.webServer)) return
    reported = true
    const via = [
      state.fetch > 0 ? `connection.fetch ${state.fetch} 条` : '',
      state.webServer ? `webServer ${WS_BASE}/*` : '',
    ].filter(Boolean).join(' + ')
    console.info(`${TAG} 面板接口已就绪（${via}）`)
    bootLog(runtime, `ready: ${via}`)
  }

  tryAll(ctx)

  // 服务晚到是最常见的情况：两个依赖各订阅一次，出现即挂载。
  const inject = (ctx as unknown as {
    inject?: (deps: string[], callback: (inner: Context) => void) => unknown
  }).inject
  for (const dep of ['connection', 'webServer']) {
    if (typeof inject !== 'function') break
    try {
      inject.call(ctx, [dep], (inner: Context) => {
        try {
          tryAll(inner)
        } catch (error) {
          bootLog(runtime, `inject(${dep}) 挂载失败: ${messageOf(error)}`)
        }
      })
    } catch (error) {
      state.errors.push(`inject(${dep}): ${messageOf(error)}`)
    }
  }

  if (state.errors.length > 0) bootLog(runtime, `route-errors: ${state.errors.slice(0, 6).join(' | ')}`)
  if (!reported) {
    console.warn(`${TAG} 宿主的 connection / webServer 都还没就绪，面板接口等它们出现后自动挂载（对话与工具不受影响）`)
    bootLog(runtime, 'pending: connection/webServer 尚未就绪，已订阅等待')
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** 挂载过程落一行到数据目录：客户端不保留 stdout，出问题只能靠这个文件复盘。 */
function bootLog(runtime: Runtime, line: string): void {
  try {
    const file = join(runtime.store.root, 'boot.log')
    const stamp = new Date().toISOString()
    const existing = existsSync(file) ? readFileSync(file, 'utf8') : ''
    const kept = existing.split('\n').filter(Boolean).slice(-40).join('\n')
    writeFileSync(file, `${kept}${kept ? '\n' : ''}${stamp} ${line}\n`, 'utf8')
  } catch {
    // 日志写不进去不该影响插件
  }
}

function tryFetchTransport(ctx: Context, routes: FetchRoute[], state: MountState): number {
  const connection = (ctx as unknown as { get(key: string): ConnectionLike | undefined }).get('connection')
  const fetchObj = connection?.fetch
  const register = fetchObj?.register?.bind(fetchObj)
  if (typeof register !== 'function') return 0

  let count = 0
  for (const route of routes) {
    if (state.mounted.has(route.path)) continue
    // 宿主会拒绝重复 method；并集后再注册，别把严格实现惹毛。
    const methods = [...new Set(route.methods)]
    try {
      ctx.effect(() => {
        const dispose = register({ ...route, methods, requestBody: 'buffered' })
        state.mounted.add(route.path)
        return () => {
          state.mounted.delete(route.path)
          if (typeof dispose === 'function') dispose()
        }
      }, `huashan-lungu: route ${route.path} ${methods.join(',')}`)
      count += 1
    } catch (error) {
      // 一条路由被拒不该让整个面板消失：记下来，继续挂下一条。
      state.errors.push(`${route.path}: ${messageOf(error)}`)
      console.warn(`${TAG} 路由 ${route.path} 注册被拒：${messageOf(error)}`)
    }
  }
  return count
}

/**
 * 同一个 path 只能注册一次。
 *
 * 桌面客户端的 connection 是严格实现：第二次注册同一路径直接抛
 * `exact Fetch route "…/settings" is already registered`，而这条错误是抛在
 * 循环里的——插件 apply 整体失败，面板上所有接口一起消失，表现成「设置加载中…」
 * 永远转圈。web profile 曾经宽松，所以本地验不出来。
 *
 * 现在按 path 合并：methods 取并集，fetch 里按方法分发，一条路由带多个方法。
 */
function collapseRoutes(routes: FetchRoute[]): FetchRoute[] {
  const byPath = new Map<string, FetchRoute[]>()
  for (const route of routes) {
    const list = byPath.get(route.path)
    if (list) list.push(route)
    else byPath.set(route.path, [route])
  }
  const out: FetchRoute[] = []
  for (const [path, group] of byPath) {
    if (group.length === 1) {
      out.push(group[0])
      continue
    }
    const methods = [...new Set(group.flatMap(route => route.methods))]
    out.push({
      path,
      methods,
      requestBody: group.map(route => route.requestBody).join(' | '),
      fetch: async (request) => {
        const method = request.method.toUpperCase()
        const hit = group.find(route => route.methods.includes(method))
        if (!hit) {
          return Response.json(
            { ok: false, error: `方法不允许：${method} ${path}` },
            { status: 405, headers: { ...NO_STORE, allow: methods.join(', ') } },
          )
        }
        return hit.fetch(request)
      },
    })
  }
  return out
}

interface NodeRequest {
  method?: string
  url?: string
  headers?: Record<string, string | string[] | undefined>
  on(event: 'data' | 'end' | 'error', cb: (chunk?: unknown) => void): void
}

interface NodeResponse {
  statusCode: number
  setHeader(name: string, value: string): void
  end(body?: unknown): void
}

interface WebServerLike {
  register(route: {
    kind: 'exact' | 'prefix'
    path: string
    handler: (req: NodeRequest, res: NodeResponse) => Promise<void> | void
  }): () => void
}

/** 一个前缀入口把 /hl/api/* 分发到各条路由，不必给每条路由都建 handler。 */
function tryWebServerTransport(ctx: Context, routes: FetchRoute[], state: MountState): boolean {
  const webServer = (ctx as unknown as { get(key: string): WebServerLike | undefined }).get('webServer')
  if (!webServer || typeof webServer.register !== 'function') return false

  // 同一个 path 上可能挂多条（/settings 既有 GET 读、又有 POST 写），
  // 所以表里存数组；用 path 当唯一键会让后插入的那条把前面的顶掉，
  // 表现就是「读设置」永远返回「方法不允许」。
  const table = new Map<string, FetchRoute[]>()
  for (const route of routes) {
    const list = table.get(route.path)
    if (list) list.push(route)
    else table.set(route.path, [route])
  }

  /**
   * 客户端走 /hl/api/xxx，表里存的是 /api/dsh-huashan-lungu/xxx。
   * 前缀路由的实现各家不同：有的把整条 url 原样给你，有的已经剥掉前缀只留 /xxx。
   * 所以按候选顺序匹配，最后再用末段兜底——宁可多试几次，也不要让面板莫名其妙 404。
   */
  const resolveRoutes = (pathname: string): FetchRoute[] => {
    const tail = `/${pathname.split('/').filter(Boolean).pop() ?? ''}`
    const candidates = [
      pathname,
      pathname.startsWith(WS_BASE) ? `${BASE}${pathname.slice(WS_BASE.length)}` : '',
      `${BASE}${tail}`,
    ]
    for (const key of candidates) {
      if (!key) continue
      const hit = table.get(key)
      if (hit && hit.length > 0) return hit
    }
    for (const list of table.values()) {
      if (list.some(route => route.path.endsWith(tail))) return list
    }
    return []
  }

  let loggedFirst = false

  const handler = async (req: NodeRequest, res: NodeResponse): Promise<void> => {
    try {
      const rawUrl = req.url ?? '/'
      const parsed = new URL(rawUrl.startsWith('http') ? rawUrl : `http://127.0.0.1${rawUrl}`)
      const method = req.method ?? 'GET'
      const matched = resolveRoutes(parsed.pathname)
      if (!loggedFirst) {
        loggedFirst = true
        console.info(`${TAG} 面板首个请求 ${method} ${parsed.pathname} → ${matched[0]?.path ?? '未匹配'}`)
      }
      if (matched.length === 0) {
        res.statusCode = 404
        res.setHeader('content-type', 'application/json; charset=utf-8')
        res.end(JSON.stringify({ ok: false, error: '接口不存在' }))
        return
      }
      const route = matched.find(item => item.methods.includes(method))
      if (!route) {
        res.statusCode = 405
        res.setHeader('content-type', 'application/json; charset=utf-8')
        res.setHeader('allow', matched.flatMap(item => item.methods).join(', '))
        res.end(JSON.stringify({ ok: false, error: '方法不允许' }))
        return
      }

      const headers = new Headers()
      for (const [key, value] of Object.entries(req.headers ?? {})) {
        if (typeof value === 'string') headers.set(key, value)
        else if (Array.isArray(value)) headers.set(key, value.join(','))
      }
      const bodyText = method === 'POST' ? await readNodeBody(req) : undefined
      const request = new Request(parsed.toString(), {
        method,
        headers,
        ...(bodyText === undefined ? {} : { body: bodyText }),
      })
      const response = await route.fetch(request)
      res.statusCode = response.status
      response.headers.forEach((value, key) => res.setHeader(key, value))
      res.end(await response.text())
    } catch (error) {
      res.statusCode = 500
      res.setHeader('content-type', 'application/json; charset=utf-8')
      res.end(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) }))
    }
  }

  try {
    ctx.effect(() => webServer.register({ kind: 'prefix', path: WS_BASE, handler }), 'huashan-lungu: webserver prefix')
  } catch (error) {
    // 已被别处注册过 / 宿主要求不同形状：记下来，等下一次注入重试。
    state.errors.push(`webServer ${WS_BASE}: ${messageOf(error)}`)
    console.warn(`${TAG} webServer 前缀 ${WS_BASE} 注册被拒：${messageOf(error)}`)
    return false
  }
  return true
}

function readNodeBody(req: NodeRequest): Promise<string> {
  return new Promise(resolve => {
    const chunks: string[] = []
    let settled = false
    const finish = (): void => {
      if (settled) return
      settled = true
      resolve(chunks.join(''))
    }
    // data 块默认是 Buffer（只有设了 encoding 才是 string），两种都要收，
    // 否则 POST 一直读到空体，报「请输入股票代码或持仓」这种莫名其妙的错。
    req.on('data', chunk => {
      if (typeof chunk === 'string') chunks.push(chunk)
      else if (chunk) chunks.push(String(chunk))
    })
    req.on('end', finish)
    req.on('error', finish)
    setTimeout(finish, 5000)
  })
}

/* ── 路由表 ─────────────────────────────────────────────────────────────── */

/**
 * 短线解读的缓存：模型一次十几秒，切换 tab 会重复要。
 * 键带上 asOf（日线日期）——盘后数据不变，同一交易日不必重复问模型。
 */
const shortAiCache = new Map<string, { at: number; value: ShortAiResult }>()
const SHORT_AI_TTL_MS = 10 * 60 * 1000

export interface ShortAiResult {
  ok: boolean
  source: 'ai' | 'rule'
  text: string
  model?: string
  ms: number
  error?: string
  truncated?: boolean
}

async function shortAiOf(
  runtime: Runtime,
  subject: ShortSubject,
  report: ReturnType<typeof buildShortReport>,
  context: ReturnType<typeof buildShortContext>,
  enabled: boolean,
): Promise<ShortAiResult> {
  const started = Date.now()
  const conflicts = detectConflicts(report, context)
  const ruleText = fallbackShortText({ subject, report, context, conflicts })
  if (!enabled) {
    return { ok: false, source: 'rule', text: ruleText, ms: 0, error: '未启用 AI 解读' }
  }

  // 提示词版本进缓存键：改了提示词/节数，旧缓存自动失效，不必让用户重开宿主。
  // v3：五节复述 → 四节裁决；并禁止 Markdown 小节标题。
  const key = `v3:${subject.code}:${report.asOf}`
  const hit = shortAiCache.get(key)
  if (hit && Date.now() - hit.at < SHORT_AI_TTL_MS) return hit.value

  const prompt = buildShortPrompt({ subject, report, context, conflicts })
  const result = await runtime.llm.chat({
    system: prompt.system,
    user: prompt.user,
    temperature: 0.25,
    // 四节裁决篇幅更短，2200 足够；仍留余量给推理型模型的思考。
    maxTokens: 2200,
    label: `短线解读 · ${subject.code}`,
  })
  const value: ShortAiResult = result.ok && result.text.trim() !== ''
    ? { ok: true, source: 'ai', text: result.text.trim(), model: result.model, ms: Date.now() - started, truncated: result.truncated }
    : { ok: false, source: 'rule', text: ruleText, ms: Date.now() - started, error: result.error ?? '模型返回为空' }
  if (value.ok) shortAiCache.set(key, { at: Date.now(), value })
  return value
}

/**
 * 短线结论压成一句，给任务列表用。
 *
 * 优先取模型那段「结论：」——它是最像人话的一句；模型没跑起来就退回规则口径
 * （趋势 + 位置），至少让用户知道这张卡是「多头排列 / 接近上沿」而不是空着一行。
 */
function shortSummary(report: ReturnType<typeof buildShortReport>, ai: ShortAiResult): string {
  const matched = String(ai.text ?? '').match(/结论[:：]\s*([^\n]+)/)
  if (matched && matched[1].trim() !== '') return matched[1].trim().slice(0, 180)
  return `规则结论：趋势${report.trend.label} · 位置${report.stage.label}`
}

/**
 * 短线成果落盘。
 *
 * 短线原来只活在内存里：切走 tab 就没了，关掉面板更没影。用户跑完想问「昨天那只怎么看」，
 * 只能重算一遍（还未必同一套日线）。既然圆桌能存，短线更应该存——它便宜。
 * 存整份 report + ai，回看时不再取数、不再问模型，点开就是当时那张卡。
 */
async function recordShortRun(
  runtime: Runtime,
  report: ReturnType<typeof buildShortReport>,
  ai: ShortAiResult,
): Promise<string> {
  const now = new Date().toISOString()
  const stamp = now.replace(/[-:TZ.]/g, '').slice(0, 14)
  const id = `st-${stamp}-${Math.random().toString(36).slice(2, 8)}`
  const name = report.name && report.name !== report.code ? report.name : ''
  await runtime.store.writeRun(id, {
    id,
    kind: 'short',
    status: 'done',
    mode: 'short',
    modeLabel: '短线诊股',
    codes: [report.code],
    // 名称未知就留空：列表只显示代码，不把代码当名字显示两遍。
    names: [name],
    code: report.code,
    name,
    createdAt: now,
    updatedAt: now,
    summary: shortSummary(report, ai),
    short: report,
    ai,
    sources: report.sources,
  })
  return id
}

function buildRoutes(runtime: Runtime): FetchRoute[] {
  // 同一 path 的多个方法在这里就合并掉：宿主只允许一条路由占一个路径，
  // 分成两条会在注册第二条时抛错，进而把整块接口一起带下去。
  return collapseRoutes([
    {
      path: `${BASE}/status`,
      methods: ['GET'],
      requestBody: 'buffered',
      fetch: async () => {
        try {
          return ok(await buildStatus(runtime))
        } catch (error) {
          return fail(error)
        }
      },
    },
    {
      path: `${BASE}/overlap`,
      methods: ['GET'],
      requestBody: 'buffered',
      fetch: async (request) => {
        try {
          const code = query(request, 'code') ?? '600519'
          return ok(await runtime.registry.probeOverlap(code))
        } catch (error) {
          return fail(error)
        }
      },
    },
    {
      path: `${BASE}/analyze`,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async (request) => {
        try {
          const payload = await readBody(request)
          const input = typeof payload.input === 'string' ? payload.input : ''
          const masters = Array.isArray(payload.masters)
            ? payload.masters.filter((item): item is string => typeof item === 'string').slice(0, 3)
            : []
          const parsed = parseInput(input)
          if (parsed.holdings.length === 0) {
            return Response.json(
              { ok: false, error: parsed.warnings[0] ?? '没有识别到股票代码', warnings: parsed.warnings },
              { status: 400, headers: NO_STORE },
            )
          }
          // 一次最多 10 只：再多一次论股要跑十分钟以上，数据源也容易被限流。
          if (parsed.holdings.length > 10) {
            return bad(`一次最多 10 只，当前 ${parsed.holdings.length} 只`)
          }
          const run = runtime.pipeline.start({ ...parsed, raw: input }, masters)
          // 论股也进「最近诊股」：下次想在短线里复核同一只，直接从卡片点进去。
          // 此刻名称多半还是代码（要等取回行情才知道叫什么），传空串让上次记下的名称留着。
          await touchRecent(runtime.store, parsed.holdings.map(h => ({
            code: h.code,
            name: h.name !== h.code ? h.name : '',
            kinds: ['roundtable' as const],
          }))).catch(() => {})
          return ok({ runId: run.id, mode: run.mode, holdings: run.holdings, warnings: run.warnings })
        } catch (error) {
          return fail(error)
        }
      },
    },
    {
      path: `${BASE}/run`,
      methods: ['GET'],
      requestBody: 'buffered',
      fetch: async (request) => {
        try {
          const id = query(request, 'id')
          if (id === undefined) return bad('缺少 id')
          const run = await runtime.pipeline.get(id)
          if (!run) return bad('任务不存在', 404)
          return ok(run)
        } catch (error) {
          return fail(error)
        }
      },
    },
    {
      path: `${BASE}/runs`,
      methods: ['GET'],
      requestBody: 'buffered',
      fetch: async () => {
        try {
          // 短线一天能跑很多次，条数给宽一点，否则圆桌会被挤出去；
          // 短线文件小（几 KB），多读几十份的代价可以忽略。
          return ok(await runtime.store.listRuns(60))
        } catch (error) {
          return fail(error)
        }
      },
    },
    {
      path: `${BASE}/delete`,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async (request) => {
        try {
          const payload = await readBody(request)
          const id = typeof payload.id === 'string' ? payload.id : ''
          if (id === '') return bad('缺少 id')
          return ok({ deleted: await runtime.store.deleteRun(id) })
        } catch (error) {
          return fail(error)
        }
      },
    },
    {
      // 最近诊股：读列表。故意不返回报告——这里只是入口，完整成果在 /runs。
      path: `${BASE}/recent`,
      methods: ['GET'],
      requestBody: 'buffered',
      fetch: async () => {
        try {
          return ok({ items: await listRecent(runtime.store) })
        } catch (error) {
          return fail(error)
        }
      },
    },
    {
      // 同路径的写操作：{ remove: '000786' } 删一条，{ clear: true } 清空。
      // 与 GET 同路径，collapseRoutes 会并成一条，宿主不接受同路径注册两次。
      path: `${BASE}/recent`,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async (request) => {
        try {
          const payload = await readBody(request)
          if (payload.clear === true) {
            await clearRecent(runtime.store)
            return ok({ items: [] })
          }
          const code = typeof payload.remove === 'string' ? payload.remove.trim() : ''
          if (!isValidCode(code)) return bad('需要 clear=true 或 remove=<股票代码>')
          return ok({ items: await removeRecent(runtime.store, code) })
        } catch (error) {
          return fail(error)
        }
      },
    },
    {
      path: `${BASE}/quote`,
      methods: ['GET'],
      requestBody: 'buffered',
      fetch: async (request) => {
        try {
          const code = query(request, 'code')
          if (code === undefined) return bad('缺少 code')
          if (!isValidCode(code)) return bad('code 必须是 A 股 6 位或港股 5 位代码')
          return ok(await runtime.registry.collect(code, { days: 60, newsLimit: 6 }))
        } catch (error) {
          return fail(error)
        }
      },
    },
    {
      path: `${BASE}/short`,
      methods: ['GET'],
      requestBody: 'buffered',
      fetch: async (request) => {
        try {
          const code = query(request, 'code')
          if (code === undefined) return bad('缺少 code')
          if (!isValidCode(code)) return bad('code 必须是 A 股 6 位或港股 5 位代码')
          // 短线只需要行情 + 日线：不取新闻与财务，别为了一张观察卡去拉四块数据。
          // 320 根日线 ≈ 15 个月：够算 MA120、120 日区间，以及约 65 根周线（周 MA60 不至于缺）。
          const data = await runtime.registry.collect(code, { days: 320, newsLimit: 0, skip: ['finance', 'news', 'sentiment'] })
          const report = buildShortReport(data)
          const context = buildShortContext(data, report)
          const withAi = query(request, 'ai') !== '0'
          const ai = await shortAiOf(runtime, subjectOf(data), report, context, withAi)
          // 「只看规则」是临时瞄一眼，不落盘；带 AI 的才算一份成果，进任务列表。
          const runId = withAi ? await recordShortRun(runtime, report, ai) : null
          // 但「最近诊股」两种都记：用户瞄过一眼的票，下次想复核时最该出现在手边。
          // 写失败不影响这张卡——少一个入口，不该让一次诊股变成报错。
          await touchRecent(runtime.store, [{
            code: report.code,
            name: report.name,
            kinds: ['short'],
            price: report.price,
            changePct: report.changePct,
            asOf: report.asOf,
          }]).catch(() => {})
          return ok({ ...report, ai, runId })
        } catch (error) {
          return fail(error)
        }
      },
    },
    {
      path: `${BASE}/search`,
      methods: ['GET'],
      requestBody: 'buffered',
      fetch: async (request) => {
        try {
          const keyword = query(request, 'q') ?? ''
          if (keyword.trim() === '') return ok([])
          return ok(await runtime.registry.search(keyword.trim(), 8))
        } catch (error) {
          return fail(error)
        }
      },
    },
    {
      path: `${BASE}/masters`,
      methods: ['GET'],
      requestBody: 'buffered',
      fetch: async () => {
        try {
          return ok(listMasters())
        } catch (error) {
          return fail(error)
        }
      },
    },
    {
      // 与 GET /masters 同路径，collapseRoutes 会把方法并成一条；
      // 宿主拒绝「同路径注册两次」，拆开写会把整块接口一起带下去。
      path: `${BASE}/masters`,
      methods: ['POST', 'DELETE'],
      requestBody: 'buffered',
      fetch: async (request) => {
        try {
          if (request.method === 'DELETE') {
            const slug = query(request, 'slug') ?? ''
            if (slug === '') return bad('缺少 slug')
            const result = await deleteCustomMaster(slug)
            if (!result.ok) return bad('没找到这位大师（内置的不能删）', 404)
            return ok({ deleted: slug, total: result.total })
          }
          const payload = await readBody(request)
          const slug = typeof payload.slug === 'string' ? payload.slug.trim() : ''
          const result = await saveCustomMaster(payload, slug)
          if (!result.ok) return bad(result.error)
          console.info(`${TAG} 自定义大师已保存：${result.value.name}（共 ${result.total} 位）`)
          return ok(result.value)
        } catch (error) {
          return fail(error)
        }
      },
    },
    {
      path: `${BASE}/settings`,
      methods: ['GET'],
      requestBody: 'buffered',
      fetch: async () => {
        try {
          return ok({
            effective: runtime.config,
            user: runtime.user,
            mcpTools: runtime.mcpToolNames(),
            resolvedTools: resolveToolMap(runtime),
            storeRoot: runtime.store.root,
          })
        } catch (error) {
          return fail(error)
        }
      },
    },
    {
      path: `${BASE}/settings`,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async (request) => {
        try {
          const payload = await readBody(request)
          const patch = sanitizeSettings(payload)
          const config = await runtime.saveUser(patch)
          console.info(`${TAG} 设置已更新：数据源 ${config.sourceOrder.join(' → ')}，MCP ${config.mcp.enabled ? `${config.mcp.servers.length} 个服务` : '关闭'}`)
          return ok({
            effective: config,
            user: runtime.user,
            resolvedTools: resolveToolMap(runtime),
            // 新增/删除 MCP 服务要重启客户端才会真正建连，如实告诉面板
            note: config.mcp.servers.length > 0 ? '新增或删除 MCP 服务需重启客户端生效；只改密钥会自动重连。' : undefined,
          })
        } catch (error) {
          return fail(error)
        }
      },
    },
    {
      /**
       * 生成可直接粘进 profile 的 cordis.patch.yml 片段。
       *
       * 为什么需要它：这个版本的宿主没有 mcpManager 服务，MCP 服务只能靠
       * cordis 配置层加载 `@deepseek-ai/dsh-mcp-client` 实例。插件运行时
       * 无法凭空创建一个插件实例，所以面板配好之后必须落到配置层才真正建连。
       * 与其让用户自己拼 YAML（缩进一错就静默不生效），不如生成好给他复制。
       */
      path: `${BASE}/mcp/snippet`,
      methods: ['GET'],
      // 宿主只认 'buffered'：这是它 bridge 里的读取模式枚举，写 'none' 时
      // 请求体读取器会拿到未知值。路由本身不读 body，用 'buffered' 更安全。
      requestBody: 'buffered',
      fetch: async () => {
        try {
          const servers = runtime.config.mcp.servers
          const lines: string[] = ['- insert:']
          for (const server of servers) {
            lines.push(`    - id: ${server.name}`)
            lines.push("      name: '@deepseek-ai/dsh-mcp-client'")
            lines.push('      config:')
            lines.push(`        serverName: ${server.name}`)
            lines.push('        transport: streamable-http')
            lines.push(`        url: ${server.url}`)
            const headers = Object.entries(server.headers ?? {})
            if (headers.length > 0) {
              lines.push('        headers:')
              for (const [key, value] of headers) lines.push(`          ${key}: ${value}`)
            }
            // 单个服务连不上不该拖垮整棵树，默认不因启动失败而中止。
            lines.push('        failOnStartupError: false')
          }
          return ok({
            servers: servers.length,
            yaml: servers.length === 0 ? '' : lines.join('\n'),
            target: '~/.dsh/profiles/<你的 profile>/cordis.patch.yml',
          })
        } catch (error) {
          return fail(error)
        }
      },
    },
    {
      path: `${BASE}/mcp/import`,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async (request) => {
        try {
          const payload = await readBody(request)
          const text = typeof payload.text === 'string' ? payload.text : ''
          const result = parseMcpConfig(text)
          if (result.servers.length === 0) {
            return ok({ imported: 0, servers: [], warnings: result.warnings.length > 0 ? result.warnings : ['没有可导入的服务'] })
          }
          // 合并进现有设置：同名覆盖，不同名追加。用户粘的就是完整配置，
          // 不做「只加不删」——但也不会删掉他没提到的服务。
          const current = runtime.user?.mcp?.servers ?? runtime.config.mcp.servers
          const byName = new Map(current.map(server => [server.name, server]))
          for (const server of result.servers) {
            byName.set(server.name, {
              name: server.name,
              transport: server.type,
              url: server.url,
              headers: server.headers,
              apiKeyRef: server.apiKeyRef,
              enabled: true,
            })
          }
          const config = await runtime.saveUser({
            mcp: { enabled: true, servers: [...byName.values()] },
          })
          console.info(`${TAG} 导入 MCP 配置：${result.servers.map(item => item.name).join('、')}`)
          return ok({
            imported: result.servers.length,
            servers: config.mcp.servers.map(server => ({
              name: server.name,
              url: server.url,
              transport: server.transport,
              hasHeaders: Object.keys(server.headers ?? {}).length > 0,
            })),
            warnings: result.warnings,
            note: '新增 MCP 服务需重启客户端才会建连；重启后在「接入自检」里能看到连接状态。',
          })
        } catch (error) {
          return fail(error)
        }
      },
    },
    {
      path: `${BASE}/mcp/test`,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async () => {
        try {
          const servers = runtime.config.mcp.servers.map(server => {
            const status = readStatus(runtime.ctx, server.name)
            const prefix = `mcp__${server.name}__`
            const tools = runtime.mcpToolNames().filter(name => name.startsWith(prefix))
            return {
              name: server.name,
              url: server.url,
              state: status?.state ?? 'unregistered',
              detail: describeStatus(status),
              tools: tools.map(name => name.slice(prefix.length)),
            }
          })
          return ok({
            enabled: runtime.config.mcp.enabled,
            managerAvailable: runtime.mountState.managerAvailable,
            servers,
          })
        } catch (error) {
          return fail(error)
        }
      },
    },
    {
      path: `${BASE}/key`,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async (request) => {
        try {
          const payload = await readBody(request)
          const ref = typeof payload.ref === 'string' ? payload.ref.trim() : ''
          const value = typeof payload.value === 'string' ? payload.value : ''
          if (ref === '') return bad('缺少 ref（密钥引用名）')
          // eslint-disable-next-line no-control-regex
          if (/[\u0000-\u001f\u007f]/.test(value)) return bad('密钥里不能有换行或控制字符')
          const result = await saveCredential(runtime.ctx, ref, value.trim())
          if (!result.ok) {
            return Response.json({ ok: false, error: result.error }, { status: 501, headers: NO_STORE })
          }
          // 密钥变了必须重连：旧连接不会重新读凭证。
          restartServers(runtime.ctx, runtime.config)
          console.info(`${TAG} 已${value.trim() === '' ? '清除' : '保存'}密钥 ${ref}`)
          return ok({ ref, saved: value.trim() !== '', restarted: runtime.config.mcp.servers.length > 0 })
        } catch (error) {
          return fail(error)
        }
      },
    },
    {
      path: `${BASE}/probe-key`,
      methods: ['GET'],
      requestBody: 'buffered',
      fetch: async (request) => {
        try {
          const ref = query(request, 'ref') ?? ''
          if (ref === '') return bad('缺少 ref')
          return ok(await probeCredential(runtime.ctx, ref))
        } catch (error) {
          return fail(error)
        }
      },
    },
  ])
}

/* ── 状态汇总 ───────────────────────────────────────────────────────────── */

/** 数据源、MCP、模型、设置来源，一次说清。工具与面板共用这一份。 */
export async function buildStatus(runtime: Runtime): Promise<Record<string, unknown>> {
  const sources = runtime.registry.describe().map(item => ({
    id: item.id,
    active: item.active,
    label: SOURCE_LABEL[item.id as SourceId] ?? item.label,
  }))

  const toolMap = resolveToolMap(runtime)
  const mappedTools = Object.values(toolMap).filter((name): name is string => typeof name === 'string' && name !== '')
  const servers = runtime.config.mcp.servers.map(server => {
    const status = readStatus(runtime.ctx, server.name)
    const prefix = `mcp__${server.name}__`
    // visible 是「宿主当前能列出来的工具」；mapped 是「配置里指定要用的工具」。
    // 这一版宿主没有 mcpManager，MCP 由 cordis 配置层直接加载，
    // 工具可能不在 definitions() 的可见范围里，但按名字调用是好的。
    // 只看 visible 会把「正在正常供数」误报成「未注册」——那是最误导人的一种状态。
    const visible = runtime.mcpToolNames().filter(name => name.startsWith(prefix))
    const mapped = mappedTools.filter(name => name.startsWith(prefix))
    const toolCount = Math.max(visible.length, mapped.length)
    const state = status?.state ?? (toolCount > 0 ? 'configured' : 'unregistered')
    const hasHeaders = Object.keys(server.headers ?? {}).length > 0
    const detail = status
      ? describeStatus(status)
      : toolCount > 0
        ? `已配置 ${toolCount} 个工具`
        // 「配了但宿主没加载」和「根本没配」是两件事，混成一句「未注册」用户无从下手。
        : hasHeaders
          ? '配置已就绪，但宿主未把它加入加载列表'
          : '未注册'
    return {
      name: server.name,
      url: server.url,
      state,
      detail,
      toolCount,
      authHeader: server.authHeader ?? null,
      apiKeyRef: server.apiKeyRef ?? null,
      hasHeaders,
    }
  })

  // 密钥有两种来源：插件自己的密钥库，或随 MCP 配置直接写进 headers。
  // 从其它客户端整段粘进来的配置都是后者，只看密钥库会把「数据明明在正常取」
  // 显示成「未绑定」，那是在骗人。这里把 headers 里带了非空鉴权值的也算已配置。
  const headerCarried = new Set<string>()
  for (const server of runtime.config.mcp.servers) {
    if (!server.apiKeyRef) continue
    const values = Object.values(server.headers ?? {}).map(value => `${value ?? ''}`.trim())
    if (values.some(value => value !== '')) headerCarried.add(server.apiKeyRef)
  }

  const keys: Array<{ ref: string; configured: boolean; source: string; writable: boolean }> = []
  const refs = new Set(
    runtime.config.mcp.servers
      .map(server => server.apiKeyRef)
      .filter((ref): ref is string => typeof ref === 'string' && ref !== ''),
  )
  for (const ref of refs) {
    const probe = await probeCredential(runtime.ctx, ref)
    if (!probe.configured && headerCarried.has(ref)) {
      keys.push({ ref, configured: true, source: '随配置头注入', writable: true })
      continue
    }
    keys.push({ ref, ...probe })
  }

  const resolved = resolveToolMap(runtime)
  const todo: string[] = []
  if (!runtime.llm.available()) todo.push('宿主没有可用大模型：请先在客户端里接入一个模型')
  if (runtime.config.mcp.enabled && servers.length === 0) todo.push('已启用 MCP 数据源但没有配置任何服务')
  const anyLive = servers.some(server => server.state === 'ready' || server.state === 'connected' || server.state === 'configured')
  if (runtime.config.mcp.enabled && servers.length > 0 && !anyLive) {
    todo.push('MCP 数据源尚未连接成功：检查端点、鉴权头与密钥；当前会自动降级到财信/东财')
  }
  if (runtime.config.mcp.enabled && servers.length > 0 && anyLive && servers.every(server => server.state === 'configured')) {
    todo.push('MCP 服务由 cordis 配置加载：面板改了服务地址或密钥后，需要同步到 profile 的 cordis.patch.yml 并重启客户端')
  }
  if (runtime.config.mcp.enabled && servers.length > 0 && Object.values(resolved).every(value => value === undefined)) {
    todo.push('MCP 已连接但没有匹配到数据工具：请在「设置 → 数据源」里手动指定工具名')
  }

  return {
    sources,
    mcp: {
      enabled: runtime.config.mcp.enabled,
      managerAvailable: runtime.mountState.managerAvailable,
      servers,
      keys,
      tools: resolved,
      available: runtime.mcpToolNames(),
    },
    model: { available: runtime.llm.available() },
    concurrency: runtime.config.concurrency,
    timeoutMs: runtime.config.timeoutMs,
    storeRoot: runtime.store.root,
    settingsUpdatedAt: runtime.user?.updatedAt ?? null,
    todo,
  }
}

/** 数据面实际会用到的工具名（面板直接显示，省得用户猜自己填得对不对）。 */
export function resolveToolMap(runtime: Runtime): McpToolMap {
  const all = runtime.mcpToolNames()
  const explicit = runtime.config.mcp.tools
  const out: McpToolMap = {}
  for (const kind of ['quote', 'financials', 'news', 'technical', 'search'] as (keyof McpToolMap)[]) {
    out[kind] = explicit[kind] ?? guessTool(all, kind)
  }
  return out
}

/** 面板提交的设置只接受认识字段，且做范围收敛——不信任前端。 */
/** 把任意形状的 headers 收敛成 string→string，顺手洗掉粘贴带来的 CRLF。 */
function headersOf(raw: unknown): Record<string, string> {
  const out: Record<string, string> = {}
  if (typeof raw !== 'object' || raw === null) return out
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    const name = cleanValue(key)
    const val = cleanValue(value)
    if (name !== '' && val !== '') out[name] = val
  }
  return out
}

function sanitizeSettings(payload: Record<string, unknown>): UserSettings {
  const out: UserSettings = {}

  if (Array.isArray(payload.sourceOrder)) {
    const order = payload.sourceOrder
      .filter((item): item is string => typeof item === 'string')
      .map(item => item.trim().toLowerCase())
      .filter((item): item is SourceId => item === 'mcp' || item === 'cx' || item === 'em')
    if (order.length > 0) out.sourceOrder = [...new Set(order)]
  }

  if (typeof payload.concurrency === 'number' && Number.isFinite(payload.concurrency)) {
    out.concurrency = Math.min(8, Math.max(1, Math.round(payload.concurrency)))
  }

  if (typeof payload.mcp === 'object' && payload.mcp !== null) {
    const raw = payload.mcp as Record<string, unknown>
    const mcp: NonNullable<UserSettings['mcp']> = {}
    if (typeof raw.enabled === 'boolean') mcp.enabled = raw.enabled
    if (Array.isArray(raw.servers)) {
      mcp.servers = raw.servers
        .filter((item): item is Record<string, unknown> => typeof item === 'object' && item !== null)
        .map((server, index) => ({
          name: cleanValue(server.name) !== '' ? cleanValue(server.name) : `mcp-${index + 1}`,
          transport: cleanValue(server.transport) !== '' ? cleanValue(server.transport) : undefined,
          url: cleanValue(server.url),
          // headers 必须原样留住：粘贴导入的配置全靠它带鉴权头，
          // 之前这里只透传 authHeader/apiKeyRef，等于把用户填的 key 静默丢掉。
          headers: headersOf(server.headers),
          authHeader: cleanValue(server.authHeader) !== '' ? cleanValue(server.authHeader) : undefined,
          apiKeyRef: cleanValue(server.apiKeyRef) !== '' ? cleanValue(server.apiKeyRef) : undefined,
          enabled: server.enabled !== false,
        }))
        .filter(server => server.url !== '')
    }
    if (typeof raw.tools === 'object' && raw.tools !== null) {
      const tools: McpToolMap = {}
      for (const kind of ['quote', 'financials', 'news', 'technical', 'search', 'detail', 'cashflow', 'balance'] as (keyof McpToolMap)[]) {
        const value = (raw.tools as Record<string, unknown>)[kind]
        if (typeof value === 'string' && value.trim() !== '') tools[kind] = value.trim()
      }
      mcp.tools = tools
    }
    out.mcp = mcp
  }

  if (typeof payload.cx === 'object' && payload.cx !== null) {
    const raw = payload.cx as Record<string, unknown>
    const cx: NonNullable<UserSettings['cx']> = {}
    if (typeof raw.enabled === 'boolean') cx.enabled = raw.enabled
    if (typeof raw.apiUrl === 'string' && cleanValue(raw.apiUrl) !== '') cx.apiUrl = cleanValue(raw.apiUrl)
    // 密钥可能来自 Windows 剪贴板，带 \r\n 时会让 header 非法，统一洗过再存。
    if (typeof raw.apiKey === 'string') cx.apiKey = cleanValue(raw.apiKey)
    out.cx = cx
  }

  return out
}
