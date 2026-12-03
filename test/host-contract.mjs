/**
 * 用宿主的真实 cordis + 真实 ToolsService 装载插件，验证注册契约。
 *
 * 为什么值得单独做这一层：`tools.register` 会对 JSON Schema 做 `assertSupportedJsonSchema`，
 * 一旦用了宿主不支持的 schema 关键字（如 oneOf、$ref），注册就会抛错——而我的代码里
 * 是 try/catch 兜住的，真实客户端上只会看到「工具没注册进来」，很难定位。
 *
 * 运行：node test/host-contract.mjs
 */
import assert from 'node:assert/strict'

const HOST_MODULES = '/opt/homebrew/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai'

const cordis = await import(`${HOST_MODULES}/cordis/lib/index.js`)
const toolsPkg = await import(`${HOST_MODULES}/dsh-tools/lib/index.js`)

const { Context, Service } = cordis
const { ToolsService } = toolsPkg

const results = []
async function check(name, fn) {
  try {
    await fn()
    results.push({ name, ok: true })
  } catch (error) {
    results.push({ name, ok: false, error: error.message })
  }
}

/** systemPrompt 是 ToolsService 的静态依赖，给一个最小实现。 */
class FakeSystemPrompt extends Service {
  constructor(ctx) {
    super(ctx, 'systemPrompt')
    this.sections = []
  }

  section(input) {
    this.sections.push(input)
    return () => {}
  }

  tools() {
    return { name: 'tools', description: '', parameters: {} }
  }

  build() {
    return ''
  }
}

const plugin = await import('../dist/index.js')

await check('真实 ToolsService 接受四个工具的 schema', async () => {
  const app = new Context()
  app.plugin(FakeSystemPrompt)
  app.plugin(ToolsService)
  await app.plugin(plugin, { sourceOrder: ['em'] })
  // 等异步 apply（读设置 + 建数据面）落地
  await new Promise(resolve => setTimeout(resolve, 400))

  const tools = app.get('tools')
  assert.ok(tools, 'tools 服务未就绪')
  const defs = tools.definitions()
  const names = defs.map(item => item.name)
  for (const expected of ['huashan_status', 'huashan_quote', 'huashan_masters', 'huashan_analyze']) {
    assert.ok(names.includes(expected), `真实注册器里没有 ${expected}；实际 ${names.join(',')}`)
  }
  console.log(`    已注册：${defs.filter(item => item.name.startsWith('huashan_')).map(item => item.name).join('、')}`)
})

await check('工具参数 schema 能被真实校验器校验', async () => {
  const app = new Context()
  app.plugin(FakeSystemPrompt)
  app.plugin(ToolsService)
  await app.plugin(plugin, { sourceOrder: ['em'] })
  await new Promise(resolve => setTimeout(resolve, 400))

  const tools = app.get('tools')
  const analyze = tools.definitions().find(item => item.name === 'huashan_analyze')
  assert.ok(analyze, '缺少 huashan_analyze')
  // parameters 是直接面向模型的 JSON Schema（projectToolSchema 原样透出），
  // 所以用 validateJsonSchemaValue 校验，而不是 validateArgs（后者吃的是属性表 spec）。
  const okViolations = toolsPkg.validateJsonSchemaValue(analyze.parameters, { input: '600519' }, 'args')
  assert.equal(okViolations.length, 0, `合法参数被拒：${JSON.stringify(okViolations)}`)
  const badViolations = toolsPkg.validateJsonSchemaValue(analyze.parameters, { input: 123 }, 'args')
  assert.ok(badViolations.length > 0, '非法参数应被拒')
})

await check('systemPrompt 分区被真实子系统接受', async () => {
  const app = new Context()
  app.plugin(FakeSystemPrompt)
  app.plugin(ToolsService)
  await app.plugin(plugin, { sourceOrder: ['em'] })
  await new Promise(resolve => setTimeout(resolve, 400))

  const prompt = app.systemPrompt
  const sections = prompt.sections.map(item => item.name)
  assert.ok(sections.includes('huashan-lungu:guide'), `分区未注入，实际 ${sections.join(',')}`)

  // 只断言段名不够：正文键写错（content 而不是 text）时，段照样注册成功，
  // 正文却是 undefined，真跑一轮会在 dsh-system-prompt 的 interpolate 里抛
  // "Cannot read properties of undefined (reading 'indexOf')"。
  const guide = prompt.sections.find(item => item.name === 'huashan-lungu:guide')
  assert.equal(typeof guide.text, 'string', `分区正文必须是 text 字符串，实际 ${typeof guide.text}`)
  assert.ok(guide.text.length > 0, '分区正文不能为空')
})

/**
 * 桌面客户端的 connection 是严格实现：同一个精确路径注册第二次直接抛错，
 * 而错误抛在注册循环里，会把整块面板接口一起带下去——面板上就永远「加载中」。
 * web profile 里 connection 不可见（插件走 webServer 前缀），所以本地跑起来是好的，
 * 只有这条测试能替代真机复现这个约束。
 */
await check('严格 connection 下同一路径不会重复注册', async () => {
  const seen = new Set()
  class StrictConnection extends Service {
    constructor(ctx) {
      super(ctx, 'connection')
      this.fetch = {
        register: route => {
          if (seen.has(route.path)) throw new Error(`exact Fetch route "${route.path}" is already registered`)
          seen.add(route.path)
          return () => seen.delete(route.path)
        },
      }
    }
  }

  const app = new Context()
  app.plugin(FakeSystemPrompt)
  app.plugin(ToolsService)
  app.plugin(StrictConnection)
  await app.plugin(plugin, { sourceOrder: ['em'] })
  await new Promise(resolve => setTimeout(resolve, 400))

  assert.ok(seen.has('/api/dsh-huashan-lungu/settings'), `设置路由未注册，已注册 ${seen.size} 条`)
  assert.ok(seen.has('/api/dsh-huashan-lungu/masters'), '大师路由未注册')
  const settings = [...seen].filter(path => path.endsWith('/settings'))
  assert.equal(settings.length, 1, `同一路径只应注册一次，实际 ${settings.length}`)
})

const failed = results.filter(item => !item.ok)
for (const item of results) {
  console.log(`${item.ok ? '✓' : '✗'} ${item.name}${item.ok ? '' : `\n    ${item.error}`}`)
}
console.log(`\n${results.length - failed.length}/${results.length} 通过`)
if (failed.length > 0) process.exitCode = 1
