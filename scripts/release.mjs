/**
 * 一条命令发版：版本号只认 package.json 这一处（package-lock 与 dist 由工具/构建同步）。
 *
 *   npm run release -- patch --note "短线 K 线图与区间带"
 *   npm run release -- minor --note "…"
 *   npm run release -- 1.2.0 --note "…"        # 显式指定版本
 *
 * 步骤（任一步失败即中止，不继续往下走）：
 *   1. 工作区必须干净、主干分支；npm 登录必须有效（发布前先把关，免得提交推上去却发不了）
 *   2. npm 上不能已存在目标版本
 *   3. npm version <new> --no-git-tag-version  → 同步 package.json 与 package-lock.json
 *   4. npm run build → dist 横幅里的版本号随之更新
 *   5. npm test    → 冒烟 + 宿主契约，不过不许发布
 *   6. 防漂移检查  → README 里不许再写死版本号（如 `dsh-huashan-lungu@1.2.3`）
 *   7. git commit  → chore(发布): <版本>（<说明>） → git push
 *   8. npm publish → 发布到 npm registry
 *
 * 何时改用「检查漂移」而不是「自动改 README」：版本号只该有一个源头，
 * 文档里写死一个数字，迟早会出现 README 写 0.1.6、包里却是 0.1.7 的情况；
 * 所以文档只写取版本的命令，脚本负责在发现写死的数字时拦住发版。
 *
 * 参数：
 *   <patch|minor|major|x.y.z>  递增方式或显式版本，默认 patch
 *   --note "…"                 发布说明，写进提交信息
 *   --dry-run                  只打印计划，不改文件、不提交、不发布
 *   --no-push                  只提交，不推送
 *   --no-publish              提交并推送，但不发 npm
 *   --otp <code>               发布时透传 npm 2FA 一次性验证码
 *   --publish-only            只发布 package.json 当前版本（用于 2FA 失败后重跑，不再升版本/提交）
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const PKG_NAME = JSON.parse(await readFile(join(ROOT, 'package.json'), 'utf8')).name
const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/

// ── 参数 ──────────────────────────────────────────────────────────────────
const argv = process.argv.slice(2)
let kind = 'patch'
let note = ''
let dryRun = false
let push = true
let publish = true
let publishOnly = false
let otp = ''
for (let i = 0; i < argv.length; i += 1) {
  const arg = argv[i]
  if (arg === '--dry-run') dryRun = true
  else if (arg === '--no-push') push = false
  else if (arg === '--no-publish') publish = false
  else if (arg === '--publish-only') publishOnly = true
  else if (arg === '--otp') { otp = argv[i + 1] ?? ''; i += 1 }
  else if (arg.startsWith('--otp=')) otp = arg.slice('--otp='.length)
  else if (arg === '--note') { note = argv[i + 1] ?? ''; i += 1 }
  else if (arg.startsWith('--note=')) note = arg.slice('--note='.length)
  else if (arg.startsWith('-')) fail(`未知参数：${arg}`)
  else kind = arg
}

function fail(message) {
  console.error(`\n✗ ${message}`)
  process.exit(1)
}

function run(cmd, args, capture = false) {
  try {
    return execFileSync(cmd, args, {
      cwd: ROOT,
      encoding: 'utf8',
      stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'inherit',
    })
  } catch (error) {
    const detail = capture ? String(error.stderr || error.stdout || '').trim() : ''
    if (capture && detail) console.error(detail)
    const shown = args.map((a, i) => (i > 0 && args[i - 1] === '--otp' ? '***' : a)).join(' ')
    fail(`${cmd} ${shown} 失败${cmd === 'npm' && args[0] === 'publish' ? '\n  若提示 EOTP：该账号在发布环节要求 2FA 授权，需先在 npm 网页端完成授权或配置可发布的 granular token，再重跑 npm run release -- --publish-only' : ''}`)
  }
}

function tryRun(cmd, args) {
  const res = spawnSync(cmd, args, { cwd: ROOT, encoding: 'utf8' })
  return { ok: res.status === 0, out: (res.stdout || '').trim(), err: (res.stderr || '').trim() }
}

function bump(version, step) {
  if (SEMVER.test(step)) return step
  if (!['patch', 'minor', 'major'].includes(step)) fail(`版本参数只能是 patch / minor / major 或 x.y.z，收到：${step}`)
  const m = /^(\d+)\.(\d+)\.(\d+)(.*)$/.exec(version)
  if (!m) fail(`package.json 里的版本号不是合法 semver：${version}`)
  const major = Number(m[1])
  const minor = Number(m[2])
  const patch = Number(m[3])
  const suffix = m[4]
  if (step === 'major') return `${major + 1}.0.0`
  if (step === 'minor') return `${major}.${minor + 1}.0`
  // patch 只提升数字部分，预发布后缀（如 -rc.1）下直接去掉后缀升正式号
  return suffix ? `${major}.${minor}.${patch}` : `${major}.${minor}.${patch + 1}`
}

// ── 前置检查 ──────────────────────────────────────────────────────────────
if (!publishOnly) {
  const branch = tryRun('git', ['rev-parse', '--abbrev-ref', 'HEAD']).out
  if (branch !== 'main') fail(`当前分支是 ${branch}，发布只在 main 上进行`)

  const dirty = tryRun('git', ['status', '--porcelain']).out
  if (dirty) fail(`工作区有未提交改动，先提交或还原再发版：\n${dirty}`)
}

const currentVersion = JSON.parse(await readFile(join(ROOT, 'package.json'), 'utf8')).version
const nextVersion = publishOnly ? currentVersion : bump(currentVersion, kind)
if (!publishOnly && nextVersion === currentVersion) fail(`目标版本与当前版本相同：${currentVersion}`)

if (!dryRun) {
  if (publish) {
    const auth = tryRun('npm', ['whoami'])
    if (!auth.ok) {
      fail(
        'npm 未登录或登录已失效，先执行 `npm login`（或更新 ~/.npmrc 的 token）再发版。\n' +
        '  如果只是想把版本号与提交先做掉，加 --no-publish 跳过发布。',
      )
    }
    console.log(`npm 登录用户：${auth.out}`)
    const exists = tryRun('npm', ['view', `${PKG_NAME}@${nextVersion}`, 'version'])
    if (exists.ok && exists.out.trim() === nextVersion) {
      fail(`npm 上已存在 ${PKG_NAME}@${nextVersion}，换个版本号或先撤回`)
    }
  }
}

console.log(`\n${PKG_NAME}  ${currentVersion} → ${nextVersion}`)
if (dryRun) {
  console.log('（dry-run：只打印计划，不改文件、不提交、不发布）')
  if (publishOnly) {
    console.log('  1. npm publish（仅发布 package.json 当前版本 ' + nextVersion + '）')
  } else {
    console.log('  1. npm version ' + nextVersion + ' --no-git-tag-version')
    console.log('  2. npm run build')
    console.log('  3. npm test')
    console.log('  4. 检查 README 没有写死版本号')
    console.log('  5. git commit -m "' + commitMessage(nextVersion, note) + '"')
    if (push) console.log('  6. git push origin main')
    if (publish) console.log('  7. npm publish')
  }
  process.exit(0)
}

function commitMessage(version, text) {
  return `chore(发布): ${version}${text ? `（${text}）` : ''}`
}

// ── 执行 ──────────────────────────────────────────────────────────────────
if (!publishOnly) {
  run('npm', ['version', nextVersion, '--no-git-tag-version'])
  run('npm', ['run', 'build'])
  run('npm', ['test'])

  // 防漂移：文档里写死 `包名@x.y.z` 会让 README 与 package.json 各说各话，直接拦住
  const readme = await readFile(join(ROOT, 'README.md'), 'utf8')
  const pinned = readme.match(new RegExp(`${PKG_NAME}@\\d+\\.\\d+\\.\\d+`, 'g'))
  if (pinned) {
    fail(`README.md 里写死了版本号（${pinned.join('、')}）；请改成「先查再装」的写法，版本号只在 package.json 维护`)
  }

  run('git', ['add', '-A'])
  const staged = tryRun('git', ['diff', '--cached', '--name-only']).out
  if (!staged) fail('没有可提交的改动（版本号与构建产物都没变？）')
  run('git', ['commit', '-m', commitMessage(nextVersion, note)])
  console.log(`\n✓ 已提交：${commitMessage(nextVersion, note)}`)

  if (push) {
    run('git', ['push', 'origin', 'main'])
    console.log('✓ 已推送到 origin/main')
  }
}

if (publish) {
  const args = ['publish']
  if (otp) args.push('--otp', otp)
  run('npm', args)
  console.log(`✓ 已发布 ${PKG_NAME}@${nextVersion}`)
} else {
  console.log('（--no-publish：跳过 npm publish；需要时手动 npm publish）')
}
