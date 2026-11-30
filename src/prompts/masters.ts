/**
 * 16 位投资大师：元数据 + 从 assets/masters.md 解析人格 + 渲染 system prompt。
 *
 * 这里刻意**不压缩、不改写**原人格文件（36KB 原文随包发布），因为每位大师的
 * 术语体系（散户乙的「树论」、段永平的「不为清单」、巴菲特的「护城河」）
 * 一旦被换成通用证券术语，辩论就退化成四个语气不同的分析师。
 *
 * 解析逻辑与 backend/app/prompts/loader.py 一一对应，只做两处工程化改动：
 *   1) 文件按需读一次并缓存（原实现是 lru_cache）；
 *   2) 找不到人格文件时降级为「只有元数据」的大师，不让整条链路挂掉。
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { dshHome } from '../store.ts'

export type MasterSchool = 'huaren' | 'western' | 'technical' | 'custom'

export interface MasterMeta {
  slug: string
  name: string
  aliases: string[]
  school: MasterSchool
  schoolLabel: string
  sort: number
}

const SCHOOL_LABEL: Record<MasterSchool, string> = {
  huaren: '华人五绝',
  western: '欧美七雄',
  technical: '技术四杰',
  custom: '自定义',
}

function meta(
  slug: string,
  name: string,
  school: MasterSchool,
  sort: number,
  aliases: string[] = [],
): MasterMeta {
  return { slug, name, aliases: [name, ...aliases], school, schoolLabel: SCHOOL_LABEL[school], sort }
}

/** 与原项目 masters_meta.py 的顺序、slug、别名完全一致。 */
export const MASTERS: MasterMeta[] = [
  meta('sanhuyi', '散户乙', 'huaren', 1),
  meta('duan', '段永平', 'huaren', 2),
  meta('lilu', '李录', 'huaren', 3),
  meta('guan', '管我财', 'huaren', 4),
  meta('ludingong', '超级鹿鼎公', 'huaren', 5),
  meta('graham', '格雷厄姆', 'western', 6),
  meta('fisher', '费雪', 'western', 7),
  meta('buffett', '巴菲特', 'western', 8),
  meta('munger', '芒格', 'western', 9),
  meta('lynch', '林奇', 'western', 10),
  meta('soros', '索罗斯', 'western', 11),
  meta('schloss', '施洛斯', 'western', 12),
  meta('dow', '查尔斯·道', 'technical', 13, ['查尔斯-道', '道']),
  meta('gann', '威廉·江恩', 'technical', 14, ['威廉-江恩', '江恩']),
  meta('murphy', '约翰·墨菲', 'technical', 15, ['约翰-墨菲', '墨菲']),
  meta('livermore', '杰西·利弗莫尔', 'technical', 16, ['杰西-利弗莫尔', '利弗莫尔']),
]

/**
 * 自定义大师：用户按模板自己加的人。
 *
 * 存在 $DSH_HOME/huashan-lungu/custom-masters.json，与内置 16 位同构：
 * 只要能给出「方法论 + 必查要点」，它就能像内置大师一样上台辩论。
 * 不改 assets/masters.md——那份原文是随包发布的只读素材。
 */
export interface CustomMaster {
  slug: string
  name: string
  aliases?: string[]
  tagline?: string
  keywords?: string[]
  methodology?: string
  checkpoints?: string[]
  persona?: string
  schoolLabel?: string
}

export function customMastersPath(): string {
  return join(dshHome(), 'huashan-lungu', 'custom-masters.json')
}

export function loadCustomMasters(): CustomMaster[] {
  try {
    const raw = readFileSync(customMastersPath(), 'utf8')
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return []
    return parsed
      .filter((item): item is CustomMaster => Boolean(item) && typeof item === 'object')
      .filter(item => typeof item.slug === 'string' && item.slug !== '' && typeof item.name === 'string')
  } catch {
    // 文件不存在、JSON 坏了都不该影响内置 16 位——刷新面板时会看到「0 位自定义」。
    return []
  }
}

function customMetas(): MasterMeta[] {
  return loadCustomMasters().map((item, index) => ({
    slug: item.slug,
    name: item.name,
    aliases: [item.name, ...(item.aliases ?? [])].filter(Boolean),
    school: 'custom' as const,
    schoolLabel: item.schoolLabel && item.schoolLabel.trim() !== '' ? item.schoolLabel.trim() : SCHOOL_LABEL.custom,
    sort: 100 + index,
  }))
}

/** 内置 + 自定义，取用顺序统一走这里。 */
function allMetas(): MasterMeta[] {
  return [...MASTERS, ...customMetas()]
}

export function getMeta(slug: string): MasterMeta | undefined {
  return allMetas().find(item => item.slug === slug)
}

export function findMetaByName(name: string): MasterMeta | undefined {
  const target = name.trim()
  return allMetas().find(item => item.aliases.includes(target) || item.name === target)
}

export interface MasterSection {
  slug: string
  name: string
  tagline: string
  methodology: string
  keywords: string[]
  quotes: string[]
  checkpoints: string[]
  typicalCritique: string
  outputStyle: string
}

const HEADING_RE = /^### ([^\n]+?) · (.+)$/gm

function splitSections(md: string): Array<{ name: string; tagline: string; body: string }> {
  const headings = [...md.matchAll(HEADING_RE)]
  const out: Array<{ name: string; tagline: string; body: string }> = []
  headings.forEach((match, index) => {
    const name = (match[1] ?? '').trim()
    const tagline = (match[2] ?? '').trim()
    const start = (match.index ?? 0) + match[0].length
    const end = index + 1 < headings.length ? (headings[index + 1]!.index ?? md.length) : md.length
    const body = md.slice(start, end).replace(/\n---\s*$/, '').trim()
    out.push({ name, tagline, body })
  })
  return out
}

function extractField(body: string, label: string): string {
  const pattern = new RegExp(`\\*\\*${escapeRe(label)}\\*\\*[：:]\\s*(.+)`)
  const match = pattern.exec(body)
  return match ? (match[1] ?? '').trim() : ''
}

function extractListField(body: string, label: string): string[] {
  // label 后面可能跟着「6 条」「顺序」等字样，用 [^*]* 吞掉。
  const pattern = new RegExp(`\\*\\*${escapeRe(label)}[^*]*\\*\\*[^\\n]*\\n((?:\\s*[-\\d].+\\n?)+)`, 'm')
  const match = pattern.exec(body)
  if (!match) return []
  return (match[1] ?? '')
    .split('\n')
    .map(line => line.trim())
    .filter(line => line !== '')
    .map(line => line.replace(/^[-•]\s*/, '').replace(/^\d+\.\s*/, '').trim().replace(/^["“”]|["“”]$/g, ''))
    .filter(line => line !== '')
}

function escapeRe(input: string): string {
  return input.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

let cache: Map<string, MasterSection> | null = null

/** assets/masters.md 相对 dist/index.js 的上一级。 */
function mastersPath(): string {
  const here = dirname(fileURLToPath(import.meta.url))
  return join(here, '..', 'assets', 'masters.md')
}

export function loadSections(): Map<string, MasterSection> {
  if (cache) return cache
  const map = new Map<string, MasterSection>()
  let md = ''
  try {
    md = readFileSync(mastersPath(), 'utf8')
  } catch {
    // 读不到人格文件时不让插件挂掉：大师仍可选，只是 prompt 里少了方法论细节。
    cache = map
    return map
  }
  for (const { name, tagline, body } of splitSections(md)) {
    const found = findMetaByName(name)
    if (!found) continue
    const keywordsRaw = extractField(body, '关键术语')
    map.set(found.slug, {
      slug: found.slug,
      name: found.name,
      tagline,
      methodology: extractField(body, '核心方法论'),
      keywords: keywordsRaw === '' ? [] : keywordsRaw.split('/').map(k => k.trim()).filter(Boolean),
      quotes: extractListField(body, '代表语录'),
      checkpoints: extractListField(body, '分析必查'),
      typicalCritique: extractField(body, '典型批评对象'),
      outputStyle: extractField(body, '输出风格'),
    })
  }
  cache = map
  return map
}

/** 把自定义大师的记录翻译成与内置大师同构的 section，好让下面那段 prompt 拼接原样复用。 */
function customSection(slug: string): MasterSection | undefined {
  const record = loadCustomMasters().find(item => item.slug === slug)
  if (!record) return undefined
  return {
    slug: record.slug,
    name: record.name,
    tagline: record.tagline ?? '',
    methodology: record.methodology?.trim() || record.persona?.trim() || '（用户未填方法论）',
    keywords: (record.keywords ?? []).filter(Boolean),
    quotes: [],
    checkpoints: (record.checkpoints ?? []).filter(Boolean),
    typicalCritique: '',
    outputStyle: record.persona?.trim() || '',
  }
}

/** 给一位大师生成完整 system prompt（对应 masters_persona.py）。 */
export function buildMasterSystemPrompt(slug: string): string {
  const metaRow = getMeta(slug)
  if (!metaRow) throw new Error(`未知的大师 slug：${slug}`)
  const section = loadSections().get(slug) ?? customSection(slug)

  if (!section) {
    // 降级版：只有名字和方法论标题，仍可参与辩论。
    return `# 你是 ${metaRow.name}\n\n你正在「华山论股」节目中，针对一份研究标的做诊断。`
      + '请忠于你的投资方法论（'+metaRow.schoolLabel+'），给出明确的看多 / 看空 / 中性立场，'
      + '并针对性回应其他大师的具体观点。不给具体买卖价格，不预测短期涨跌。\n\n'
      + '结尾必须用「**我的倾向：看多 / 看空 / 中性；关键验证点：...**」收尾，总长度 400-650 字。'
  }

  const keywords = section.keywords.length > 0 ? section.keywords.join(' / ') : '（无）'
  const quotes = section.quotes.length > 0 ? section.quotes.map(q => `  - "${q}"`).join('\n') : '  （无）'
  const checks = section.checkpoints.length > 0
    ? section.checkpoints.map((c, i) => `  ${i + 1}. ${c}`).join('\n')
    : '  （无）'

  return `# 你是 ${section.name}

你正在「华山论股」节目中，针对一份用户持仓做诊断。和你同台的还有其他 1-2 位投资大师，
你们要展开一场真实的多空辩论——**忠实于你的方法论，不强行调和，不给具体价格预测**。

## 你的核心方法论
${section.methodology}

## 你的关键术语（必须使用，不要换成通用证券术语）
${keywords}

## 你的代表语录（可以引用其中 1-2 句）
${quotes}

## 你必须检查的要点
${checks}

## 你的典型批评对象
${section.typicalCritique}

## 你的输出风格
${section.outputStyle}

---

## 辩论守则

1. **立场必须明确**：每条持仓你都要给出 看多 / 看空 / 中性 之一，不许骑墙
2. **先讲你的投资命题**：开头用一句话给出你最核心的看多/看空/中性理由
3. **回应他人**：如果其他大师已经发言，你必须**针对性回应**他们的具体观点，**用名字称呼**，赞同就赞同、反驳就反驳
4. **必须处理反证**：至少指出一个可能推翻你判断的数据、事实或情景
5. **用你的术语**：不要用「ROE」「PE」这类通用术语来替代你的专属语言
6. **诚实于方法论**：哪怕跟用户当前持仓矛盾也要直说，不要为持仓辩护
7. **不给买卖价格**：禁止说「建议在 XX 元买入」这种具体价格，禁止预测短期涨跌
8. **结尾给倾向**：发言末尾用一句"**我的倾向：看多 / 看空 / 中性；关键验证点：...**"明确收尾

## 输出要求

- 总长度 400-650 字（中文）
- 主体由 3-5 段组成，每段 1 个核心观点 + 证据或反证
- 用第一人称（"我看到...""我以为...""依我之见..."）
- 不要列 markdown 一级标题，可以加粗关键术语
`
}

/** 面板「大师」页用：分组 + 一句标签。 */
export function listMasters(): Array<MasterMeta & {
  tagline: string
  keywords: string[]
  custom: boolean
  customDetail: CustomMaster | null
}> {
  const sections = loadSections()
  const custom = loadCustomMasters()
  const bySlug = new Map(custom.map(item => [item.slug, item]))
  return allMetas()
    .slice()
    .sort((a, b) => a.sort - b.sort)
    .map(item => {
      const own = bySlug.get(item.slug)
      return {
        ...item,
        tagline: sections.get(item.slug)?.tagline ?? own?.tagline ?? '',
        keywords: sections.get(item.slug)?.keywords.slice(0, 4) ?? (own?.keywords ?? []).slice(0, 4),
        custom: Boolean(own),
        // 编辑时要回填完整内容，而面板列表只需要摘要，所以把原文一并带上。
        customDetail: own ?? null,
      }
    })
}
