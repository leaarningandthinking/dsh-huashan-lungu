/**
 * 把用户配置的 MCP 服务挂进当前 profile。
 *
 * 三件事在这里落地：
 *   1) **密钥不进代码**。headers 里只放 `${credential:REF}` 模板，mcp-manager 建连时
 *      用凭证缝展开；插件从不读取、不缓存、不打印密钥。
 *   2) **服务晚到也能挂**。mcpManager 自己 inject 了 credentials，激活是异步的，
 *      可能在插件 apply 之后才出现；所以先试一次，拿不到就 ctx.inject 订阅。
 *   3) **不写进 inject 硬依赖**。精简 profile 里可能没有 mcpManager，
 *      硬依赖会让整个插件（包括面板）都起不来。
 */
import type { Context } from '@deepseek-ai/cordis'
import type { McpServerConfig, ResolvedConfig } from './config.ts'

export interface McpStatus {
  state: string
  reason?: string
  lastError?: string
  attempt?: number
  maxAttempts?: number
}

export interface McpServerView {
  name: string
  configured: boolean
  status: McpStatus
}

export interface McpManagerLike {
  register(name: string, entry: { transport: 'streamable-http'; url: string; headers: Record<string, string> }): () => void
  list(): McpServerView[]
  restart?(name: string): Promise<void>
}

export interface MountState {
  managerAvailable: boolean
  mounted: Array<{ server: McpServerConfig; ok: boolean; message: string }>
}

/** 状态必须是活对象：启动后几百毫秒内它会从「无管理器」变成「已注册」。 */
export function createMountState(): MountState {
  return { managerAvailable: false, mounted: [] }
}

function managerOf(ctx: Context): McpManagerLike | undefined {
  const holder = ctx as unknown as { get?: (name: string) => unknown }
  try {
    return holder.get?.('mcpManager') as McpManagerLike | undefined
  } catch {
    return undefined
  }
}

function mountInto(ctx: Context, config: ResolvedConfig, state: MountState): void {
  const manager = managerOf(ctx)
  if (!manager) {
    state.managerAvailable = false
    state.mounted = []
    return
  }

  const mounted: MountState['mounted'] = []
  for (const server of config.mcp.servers) {
    try {
      ctx.effect(() => manager.register(server.name, {
        transport: 'streamable-http',
        url: server.url,
        headers: { ...(server.headers ?? {}) },
      }))
      mounted.push({ server, ok: true, message: `已注册 ${server.name}` })
    } catch (error) {
      mounted.push({
        server,
        ok: false,
        message: `注册 ${server.name} 失败：${error instanceof Error ? error.message : String(error)}`,
      })
    }
  }
  state.managerAvailable = true
  state.mounted = mounted
}

/**
 * 挂载并处理「服务晚到」。
 * 返回的 state 是引用，调用方（路由/工具）每次都读最新值。
 */
export function attachMcp(ctx: Context, config: ResolvedConfig, state: MountState): MountState {
  if (!config.mcp.enabled || config.mcp.servers.length === 0) {
    state.managerAvailable = false
    state.mounted = []
    return state
  }
  mountInto(ctx, config, state)

  if (!state.managerAvailable) {
    const inject = (ctx as unknown as {
      inject?: (deps: string[], callback: (inner: Context) => void) => unknown
    }).inject
    if (typeof inject === 'function') {
      inject.call(ctx, ['mcpManager'], (inner: Context) => {
        mountInto(inner, config, state)
      })
    }
  }
  return state
}

/** 读某个 server 的运行时状态。 */
export function readStatus(ctx: Context, name: string): McpStatus | undefined {
  const manager = managerOf(ctx)
  if (!manager) return undefined
  try {
    return manager.list().find(view => view.name === name)?.status
  } catch {
    return undefined
  }
}

/** 把状态翻成人话，启动日志与面板共用同一套措辞。 */
export function describeStatus(status: McpStatus | undefined): string {
  if (!status) return '未注册'
  if (status.state === 'ready' || status.state === 'connected') return '已连接'
  if (status.state === 'connecting') return '连接中'
  if (status.state === 'reconnecting') {
    const attempt = status.attempt === undefined ? '' : `（第 ${status.attempt}${status.maxAttempts === undefined ? '' : `/${status.maxAttempts}`} 次）`
    return `重连中${attempt}`
  }
  if (status.state === 'disabled') return '已禁用'
  if (status.state === 'waiting-credentials' || status.state === 'waiting-credential') return '等待密钥'
  if (status.state === 'failed') {
    const detail = status.lastError ?? status.reason ?? '未知原因'
    if (status.reason === 'gave-up') return `已停止重试：${detail}`
    if (/not configured|MissingTemplateValue/i.test(detail)) return '鉴权失败：密钥未绑定'
    if (/401|403|unauthor/i.test(detail)) return `鉴权被拒：${detail}`
    return `连接失败：${detail}`
  }
  return status.state
}

/** 凭证缝里能不能解析到这个引用（面板据此决定显示「填 key」还是「去改环境变量」）。 */
export async function probeCredential(
  ctx: Context,
  ref: string,
): Promise<{ configured: boolean; source: string; writable: boolean }> {
  const holder = ctx as unknown as { get?: (name: string) => unknown }
  let credentials: { resolve?(ref: string): Promise<{ value: string; source: string } | undefined>; describe?(ref: string): Promise<{ writable?: boolean }>; set?(ref: string, value: string): Promise<void> } | undefined
  try {
    credentials = holder.get?.('credentials') as typeof credentials
  } catch {
    credentials = undefined
  }
  if (!credentials) return { configured: false, source: 'credentials 服务未挂载', writable: false }

  let writable = typeof credentials.set === 'function'
  if (typeof credentials.describe === 'function') {
    try {
      writable = (await credentials.describe(ref))?.writable === true
    } catch { /* 保持上一步判断 */ }
  }
  try {
    const resolved = await credentials.resolve?.(ref)
    return resolved
      ? { configured: true, source: resolved.source, writable }
      : { configured: false, source: '未绑定', writable }
  } catch (error) {
    return { configured: false, source: error instanceof Error ? error.message : String(error), writable }
  }
}

/** 写入密钥：走凭证服务的 set()，不手改 .env（它带文件锁、原子写、权限 0600）。 */
export async function saveCredential(ctx: Context, ref: string, value: string): Promise<{ ok: boolean; error?: string }> {
  const holder = ctx as unknown as { get?: (name: string) => unknown }
  let credentials: { set?(ref: string, value: string): Promise<void>; unset?(ref: string): Promise<void> } | undefined
  try {
    credentials = holder.get?.('credentials') as typeof credentials
  } catch {
    credentials = undefined
  }
  if (!credentials) return { ok: false, error: '当前 profile 没有凭证服务，请把密钥写进环境变量' }
  try {
    if (value === '') {
      if (typeof credentials.unset !== 'function') return { ok: false, error: '凭证服务不支持清除' }
      await credentials.unset(ref)
    } else {
      if (typeof credentials.set !== 'function') return { ok: false, error: '凭证服务不支持写入' }
      await credentials.set(ref, value)
    }
    return { ok: true }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}

/** 让网关用新密钥重连。改完 key 不 restart 的话，旧连接仍是 failed。 */
export function restartServers(ctx: Context, config: ResolvedConfig): void {
  const manager = managerOf(ctx)
  if (!manager || typeof manager.restart !== 'function') return
  void (async () => {
    for (const server of config.mcp.servers) {
      try {
        await manager.restart?.(server.name)
      } catch { /* 单个失败不影响其余 */ }
    }
  })()
}
