/**
 * 本地持久化：$DSH_HOME/huashan-lungu/。
 *
 * 三份文件，职责不重叠：
 *   settings.json  面板上改的配置（MCP 数据源、优先级、模型偏好）。与 cordis 配置层叠加，
 *                  面板改过的项优先——这样「装完在界面上填一下」就能用，不必去改 YAML。
 *   runs/<id>.json  每一次论股的完整快照（含进度、每一步产物、最终报告）。重装插件不丢。
 *   cache.json     取数缓存（行情类短 TTL），重启后仍可用，避免一开面板就全量重取。
 *
 * 为什么不用 storageDomain：它是可选的组合包，精简 profile 里可能没有；
 * 而这份数据是「插件自己的中间产物」，不是用户资料，落 JSON 更稳、更好排查
 * （出问题时用户能把 runs/ 里的文件直接发过来）。
 */
import { mkdir, readFile, readdir, rename, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

export function dshHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.DSH_HOME || join(homedir(), '.dsh')
}

export class Store {
  readonly root: string
  readonly runsDir: string
  private seq = 0
  private chains = new Map<string, Promise<void>>()

  constructor(root = join(dshHome(), 'huashan-lungu')) {
    this.root = root
    this.runsDir = join(root, 'runs')
  }

  async ensure(): Promise<void> {
    await mkdir(this.runsDir, { recursive: true })
  }

  private async readJson<T>(file: string): Promise<T | null> {
    try {
      const raw = await readFile(file, 'utf8')
      return JSON.parse(raw) as T
    } catch {
      // 文件不存在、被截断、JSON 坏了都走这里：当作「没有」，不阻塞启动。
      return null
    }
  }

  private async writeJson(file: string, value: unknown): Promise<void> {
    // 同一份文件的写入要排队：并发落盘不仅会踩临时文件名，
    // 还可能让「旧快照后落地」把新的覆盖掉（进度回跳）。按路径串成链，代价接近零。
    const previous = this.chains.get(file) ?? Promise.resolve()
    const next = previous
      .catch(() => {})
      .then(() => this.writeJsonAtomic(file, value))
    this.chains.set(file, next)
    void next.catch(() => {}).then(() => {
      if (this.chains.get(file) === next) this.chains.delete(file)
    })
    return next
  }

  private async writeJsonAtomic(file: string, value: unknown): Promise<void> {
    await this.ensure()
    // 临时文件名必须每次唯一：同一毫秒内对同一份 run 可能并发落盘（各阶段 end 不等上一笔写完），
    // 用 `${pid}.tmp` 会互相踩——后一个 rename 把前一个的临时文件搬走，前一个就报 ENOENT rename，
    // 看起来像「磁盘坏了」，其实只是自己把文件挪走了。
    this.seq += 1
    const tmp = `${file}.${process.pid}.${this.seq}.tmp`
    try {
      await writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
      // 先写临时文件再 rename：中途崩溃不会留下半个 JSON 把下次启动弄挂。
      await rename(tmp, file)
    } catch (error) {
      void unlink(tmp).catch(() => {})
      throw error
    }
  }

  async readSettings<T>(): Promise<T | null> {
    return this.readJson<T>(join(this.root, 'settings.json'))
  }

  async writeSettings(value: unknown): Promise<void> {
    await this.writeJson(join(this.root, 'settings.json'), value)
  }

  /**
   * 最近诊股的入口列表（recent.json）。
   *
   * 与 runs/ 分开：runs/ 是成果，这是入口。清空它不该影响任何一份报告，
   * 所以不塞进 settings，也不从 runs 推导——推导漏掉「只看规则」那一次。
   */
  async readRecent<T>(): Promise<T | null> {
    return this.readJson<T>(join(this.root, 'recent.json'))
  }

  async writeRecent(value: unknown): Promise<void> {
    await this.writeJson(join(this.root, 'recent.json'), value)
  }

  async readRun<T>(id: string): Promise<T | null> {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) return null
    return this.readJson<T>(join(this.runsDir, `${id}.json`))
  }

  async writeRun(id: string, value: unknown): Promise<void> {
    await this.writeJson(join(this.runsDir, `${id}.json`), value)
  }

  async deleteRun(id: string): Promise<boolean> {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) return false
    try {
      await unlink(join(this.runsDir, `${id}.json`))
      return true
    } catch {
      return false
    }
  }

  /** 最近的任务列表：按文件修改时间倒序，只回摘要，不回整份报告。 */
  async listRuns(limit = 30): Promise<Array<Record<string, unknown>>> {
    await this.ensure()
    let names: string[] = []
    try {
      names = (await readdir(this.runsDir)).filter(name => name.endsWith('.json'))
    } catch {
      return []
    }
    const sorted = await Promise.all(
      names.map(async name => {
        try {
          const { stat } = await import('node:fs/promises')
          const info = await stat(join(this.runsDir, name))
          return { name, mtime: info.mtimeMs }
        } catch {
          return { name, mtime: 0 }
        }
      }),
    )
    sorted.sort((a, b) => b.mtime - a.mtime)
    const out: Array<Record<string, unknown>> = []
    for (const item of sorted.slice(0, limit)) {
      const run = await this.readJson<Record<string, unknown>>(join(this.runsDir, item.name))
      if (!run) continue
      out.push({
        id: run.id,
        kind: kindOf(run),
        status: run.status,
        mode: run.mode,
        modeLabel: run.modeLabel,
        createdAt: run.createdAt,
        updatedAt: run.updatedAt,
        codes: run.codes,
        names: displayNames(run),
        masters: run.masters,
        summary: run.summary,
        stage: run.stage,
      })
    }
    return out
  }
}

/**
 * 任务分类。
 *
 * 短线与圆桌是两种产物：短线几分钟出结果、可以一天跑十次；圆桌要跑四位分析师加圆桌，
 * 一单就是几分钟到十几分钟。混在一张列表里，短线会把圆桌挤得看不见。
 */
export function kindOf(run: Record<string, unknown>): 'short' | 'roundtable' {
  if (run.kind === 'short' || run.kind === 'roundtable') return run.kind
  return run.mode === 'short' ? 'short' : 'roundtable'
}

/**
 * 名称补齐。
 *
 * 用户只输入代码时，任务建立那一刻 name 就是代码本身（本地没有名称库，不联网猜），
 * 要等取回行情才知道叫什么。于是列表里会出现一半「北新建材」一半「000786」的样子。
 * 这里按 stocks[].name 回填；回填不到就留空，交给前端只显示代码——宁可不显示，
 * 也不拿代码当名字重复两遍。
 */
export function displayNames(run: Record<string, unknown>): string[] {
  const codes = Array.isArray(run.codes) ? (run.codes as string[]) : []
  const names = Array.isArray(run.names) ? (run.names as string[]) : []
  const stocks = Array.isArray(run.stocks) ? (run.stocks as Array<Record<string, unknown>>) : []
  return codes.map((code, index) => {
    const raw = String(names[index] ?? '').trim()
    if (raw !== '' && raw !== code) return raw
    const fromStock = String(stocks[index]?.name ?? '').trim()
    if (fromStock !== '' && fromStock !== code) return fromStock
    return ''
  })
}

/** 进程内的带 TTL 缓存。行情类数据盘中会变，缓存只为省重复请求，不追求新鲜。 */
export class TtlCache<V> {
  private readonly map = new Map<string, { value: V; expireAt: number }>()

  constructor(private readonly now: () => number = Date.now) {}

  get(key: string): V | undefined {
    const hit = this.map.get(key)
    if (!hit) return undefined
    if (hit.expireAt <= this.now()) {
      this.map.delete(key)
      return undefined
    }
    return hit.value
  }

  set(key: string, value: V, ttlMs: number): void {
    // 简单容量控制：超过 500 条就清掉已过期的，避免长时间运行内存无界增长。
    if (this.map.size > 500) {
      const now = this.now()
      for (const [k, v] of this.map) if (v.expireAt <= now) this.map.delete(k)
      if (this.map.size > 500) this.map.clear()
    }
    this.map.set(key, { value, expireAt: this.now() + ttlMs })
  }

  async wrap<T>(key: string, ttlMs: number, factory: () => Promise<T>): Promise<T> {
    const hit = this.get(key)
    if (hit !== undefined) return hit as unknown as T
    const value = await factory()
    this.set(key, value as unknown as V, ttlMs)
    return value
  }
}
