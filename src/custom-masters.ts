/**
 * 自定义大师的读写。
 *
 * 与内置 16 位同构，只是来源换成用户自己填的 JSON。放在
 * `$DSH_HOME/huashan-lungu/custom-masters.json`，与 settings.json 同级——
 * 卸载重装插件不丢，用户也能直接看/改/备份这个文件。
 *
 * 校验偏保守：字段长度都设上限，因为这段文本会进 system prompt，
 * 一份粘贴进来的长文能把上下文吃穿。
 */
import { mkdir, rename, unlink, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { customMastersPath, loadCustomMasters, type CustomMaster } from './prompts/masters.ts'

const MAX_ITEMS = 50
const LIMIT = {
  name: 24,
  tagline: 60,
  methodology: 2000,
  persona: 4000,
  keyword: 20,
  checkpoint: 120,
}

function clean(value: unknown, limit: number): string {
  if (typeof value !== 'string') return ''
  // 去掉控制字符与零宽字符：粘贴来源不可控，留着会把 prompt 弄乱。
  // eslint-disable-next-line no-control-regex
  return value.replace(/[\u0000-\u001f\u007f\u200b-\u200f\ufeff]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, limit)
}

function cleanList(value: unknown, limit: number, max: number): string[] {
  if (!Array.isArray(value)) return []
  const out: string[] = []
  for (const item of value) {
    const text = clean(item, limit)
    if (text !== '' && !out.includes(text)) out.push(text)
    if (out.length >= max) break
  }
  return out
}

export function normalizeMaster(input: unknown, existingSlug?: string): { ok: true; value: CustomMaster } | { ok: false; error: string } {
  const raw = (input ?? {}) as Record<string, unknown>
  const name = clean(raw.name, LIMIT.name)
  if (name === '') return { ok: false, error: '大师名称不能为空' }
  const methodology = clean(raw.methodology, LIMIT.methodology)
  const persona = clean(raw.persona, LIMIT.persona)
  if (methodology === '' && persona === '') {
    return { ok: false, error: '至少填一段方法论或人格描述，否则上台只能复述通用套话' }
  }
  const slug = existingSlug && existingSlug !== ''
    ? existingSlug
    // slug 只用于内部索引与选择传参，中文名也能用，但生成一个稳定的 ASCII 更好排查。
    : `c${Date.now().toString(36)}`
  return {
    ok: true,
    value: {
      slug,
      name,
      aliases: cleanList(raw.aliases, LIMIT.name, 6).filter(item => item !== name),
      tagline: clean(raw.tagline, LIMIT.tagline),
      keywords: cleanList(raw.keywords, LIMIT.keyword, 8),
      methodology,
      checkpoints: cleanList(raw.checkpoints, LIMIT.checkpoint, 10),
      persona,
      schoolLabel: clean(raw.schoolLabel, LIMIT.name),
    },
  }
}

async function writeAll(list: CustomMaster[]): Promise<void> {
  const file = customMastersPath()
  await mkdir(dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.tmp`
  await writeFile(tmp, `${JSON.stringify(list, null, 2)}\n`, 'utf8')
  await rename(tmp, file)
}

export async function saveCustomMaster(
  input: unknown,
  slug?: string,
): Promise<{ ok: true; value: CustomMaster; total: number } | { ok: false; error: string }> {
  const list = loadCustomMasters()
  const editing = slug && slug !== '' ? list.find(item => item.slug === slug) : undefined
  if (slug && slug !== '' && !editing) {
    // 内置 16 位不许改：它们在 assets/masters.md 里，改了下次启动就被覆盖。
    return { ok: false, error: '只能编辑自定义大师' }
  }
  if (!editing && list.length >= MAX_ITEMS) return { ok: false, error: `自定义大师最多 ${MAX_ITEMS} 位` }

  const normalized = normalizeMaster(input, editing?.slug)
  if (!normalized.ok) return { ok: false, error: normalized.error }

  const next = editing
    ? list.map(item => (item.slug === editing.slug ? normalized.value : item))
    : [...list, normalized.value]
  await writeAll(next)
  return { ok: true, value: normalized.value, total: next.length }
}

export async function deleteCustomMaster(slug: string): Promise<{ ok: boolean; total: number }> {
  const list = loadCustomMasters()
  const next = list.filter(item => item.slug !== slug)
  if (next.length === list.length) return { ok: false, total: list.length }
  if (next.length === 0) {
    // 删空了就把文件移走，免得留一个 [] 让人以为坏了。
    try {
      await unlink(customMastersPath())
    } catch { /* 文件本来就不在 */ }
    return { ok: true, total: 0 }
  }
  await writeAll(next)
  return { ok: true, total: next.length }
}

export { customMastersPath }
export function readCustomMasters(): CustomMaster[] {
  return loadCustomMasters()
}
