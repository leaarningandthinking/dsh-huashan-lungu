/**
 * 「最近诊股」列表。
 *
 * 为什么单独存一份，而不是从 runs/ 里推导：
 *   runs/ 只收「带 AI 的短线」和「圆桌」，而用户常常只是「只看规则」瞄一眼——
 *   那一下也说明他关心这只票，应该被记住。单独一份轻量列表，读写都快，也好删。
 *
 * 与任务页的分工：任务存成果（能回看完整报告），这里只存入口（代码 + 上次看到的状态）。
 * 清空这里的列表不会删掉任何报告，删报告也不影响这里的入口。
 *
 * 并发：读-改-写整体串行。宿主上多条请求可能同时落盘（诊股刚结束、切 tab 又刷新），
 * 只靠 store 的「同文件写入排队」不够——两个请求各自读到旧列表，后写的会把先写的吃掉。
 */
import type { Store } from './store.ts'
import { isValidCode } from './symbol.ts'

/** 上限：12 只。再多一屏放不下，也会把「最近」变成「历史」。 */
export const RECENT_LIMIT = 12

export type RecentKind = 'short' | 'roundtable'

export interface RecentItem {
  code: string
  name: string
  /** 最近一次看它的时间（ISO），列表按这个倒序 */
  at: string
  /** 在哪些页面看过：短线 / 论股。两种都看过就都留着 */
  kinds: RecentKind[]
  /** 最近一次诊股时的价格与涨跌幅。是当时的值，不是现价 */
  price: number | null
  changePct: number | null
  /** 上面那两个数对应的交易日；卡片上要标出来，否则容易被当成实时行情 */
  asOf: string
}

interface RecentFile {
  version: number
  items: RecentItem[]
}

/** 按 store 根目录分队列：同一份文件的操作必须排队，不同 profile 之间互不阻塞。 */
const queues = new Map<string, Promise<unknown>>()

function withLock<T>(key: string, task: () => Promise<T>): Promise<T> {
  const previous = queues.get(key) ?? Promise.resolve()
  const next = previous.catch(() => {}).then(task)
  queues.set(key, next.catch(() => {}))
  return next
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function num(value: unknown): number | null {
  return typeof value === 'number' && isFinite(value) ? value : null
}

function kindList(value: unknown): RecentKind[] {
  if (!Array.isArray(value)) return []
  const out: RecentKind[] = []
  for (const item of value) {
    if ((item === 'short' || item === 'roundtable') && out.indexOf(item) < 0) out.push(item)
  }
  return out
}

/**
 * 读出来的东西不一定可信：文件可能是手改的、可能来自旧版本。
 * 逐条校验，坏的直接丢掉——宁可少一张卡片，也不要让整个面板因为一条脏数据起不来。
 */
function normalize(file: RecentFile | null): RecentItem[] {
  if (!file || !Array.isArray(file.items)) return []
  const seen = new Set<string>()
  const out: RecentItem[] = []
  for (const raw of file.items) {
    if (!raw || typeof raw !== 'object') continue
    const item = raw as Partial<RecentItem>
    const code = text(item.code)
    if (!isValidCode(code) || seen.has(code)) continue
    seen.add(code)
    const name = text(item.name)
    out.push({
      code,
      // 名称未知就留空：前端只显示代码，不把代码当名字显示两遍。
      name: name === code ? '' : name,
      at: text(item.at) || new Date(0).toISOString(),
      kinds: kindList(item.kinds),
      price: num(item.price),
      changePct: num(item.changePct),
      asOf: text(item.asOf),
    })
  }
  return out.slice(0, RECENT_LIMIT)
}

function sortByAt(items: RecentItem[]): RecentItem[] {
  // 时间串是 ISO，字典序即时间序；相同时保持插入顺序（新加的本来就在前面）。
  return items.slice().sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0))
}

export async function listRecent(store: Store, limit = RECENT_LIMIT): Promise<RecentItem[]> {
  const file = await store.readRecent<RecentFile>()
  return normalize(file).slice(0, Math.max(1, limit))
}

/**
 * 记录「看过这几只」。
 *
 * 只看代码去重：同一只票反复看，只更新时间和那一次的状态，不新增条目。
 * 名称、价格这类字段允许「这次没拿到」——没拿到就沿用上一次的值，不要把已有信息擦掉。
 */
export async function touchRecent(
  store: Store,
  incoming: Array<{ code: string; name?: string; kinds?: RecentKind[]; price?: number | null; changePct?: number | null; asOf?: string }>,
): Promise<RecentItem[]> {
  return withLock(store.root, async () => {
    const current = normalize(await store.readRecent<RecentFile>())
    const byCode = new Map<string, RecentItem>()
    for (const item of current) byCode.set(item.code, item)

    const now = new Date().toISOString()
    for (const raw of incoming) {
      const code = text(raw.code)
      if (!isValidCode(code)) continue
      const prev = byCode.get(code)
      const kinds = new Set<RecentKind>(prev?.kinds ?? [])
      for (const kind of raw.kinds ?? []) {
        if (kind === 'short' || kind === 'roundtable') kinds.add(kind)
      }
      const name = text(raw.name)
      byCode.set(code, {
        code,
        name: name !== '' && name !== code ? name : (prev?.name ?? ''),
        at: now,
        kinds: [...kinds],
        price: num(raw.price) ?? prev?.price ?? null,
        changePct: num(raw.changePct) ?? prev?.changePct ?? null,
        asOf: text(raw.asOf) || prev?.asOf || '',
      })
    }

    const items = sortByAt([...byCode.values()]).slice(0, RECENT_LIMIT)
    await store.writeRecent({ version: 1, items } satisfies RecentFile)
    return items
  })
}

export async function removeRecent(store: Store, code: string): Promise<RecentItem[]> {
  return withLock(store.root, async () => {
    const current = normalize(await store.readRecent<RecentFile>())
    const items = current.filter(item => item.code !== code)
    await store.writeRecent({ version: 1, items } satisfies RecentFile)
    return items
  })
}

export async function clearRecent(store: Store): Promise<void> {
  return withLock(store.root, async () => {
    await store.writeRecent({ version: 1, items: [] } satisfies RecentFile)
  })
}
