/* 华山论股 · 客户端面板
 *
 * 只做一件事：把宿主侧已经算好的东西呈现出来。所有取数、模型调用、编排都在宿主进程里，
 * 这里不发一个业务请求给外部服务——所以它既不需要登录，也不需要 API key。
 *
 * 结构：
 *   sidebar.panellist 一个图标 + 名字「华山论股」，点了在主区打开面板
 *   main 插槽里的 <Workbench/>：论股 / 任务 / 大师 / 设置 四个 tab
 *
 * 依赖只有 react（由宿主的 client 加载器在 factory(require) 里给）。
 */
var import_react = require('react')

var PANEL_ID = 'huashan-lungu'

// 两条传输通道的基址，顺序即优先级：
//   0) connection.fetch 挂出来的 /api/dsh-huashan-lungu
//   1) webServer 前缀挂出来的 /hl/api/dsh-huashan-lungu
// 首次调用失败（404 / 返回 HTML / 网络错）就永久切到第二条，后续不再重试第一条。
var BASES = ['api/dsh-huashan-lungu', 'hl/api/dsh-huashan-lungu']
var baseIndex = 0

var h = import_react.createElement
var useState = import_react.useState
var useEffect = import_react.useEffect
var useRef = import_react.useRef
var useCallback = import_react.useCallback
var useMemo = import_react.useMemo

var MAX_MASTERS = 3

/* ── 样式 ─────────────────────────────────────────────────────────────── */

var CSS = `
/* ── 主题令牌 ──────────────────────────────────────────────────────────────
   结构色（底色/描边/文字）直接用宿主的 --dsw-alias-*，它们在
   body[data-ds-dark-theme] 下另有取值，所以自动跟随深浅。
   但「状态色」（成功/警告/危险/涨跌）宿主那套语义命名不好猜、也不敢依赖，
   索性自己维护双套：浅色默认，深色在 body[data-ds-dark-theme] 与
   html[data-hl-theme="dark"] 两处同时覆盖（JS 会把后者同步到 html 上兜底）。
   深色下绝不能用浅底 —— 那会在深卡片上糊出一块块惨白的破洞。 */
.hl-root{
  --hl-ok-bg:#F1F7EF; --hl-ok-line:#C6D9C2; --hl-ok-fg:#3A6B36;
  --hl-bad-bg:#FCF1EF; --hl-bad-line:#E7C6C0; --hl-bad-fg:#A03A2F;
  --hl-warn-bg:#FDF6E7; --hl-warn-line:#E9D5A6; --hl-warn-fg:#7C5A1C;
  --hl-run-bg:#EAF1F7; --hl-run-line:#7FA0BC; --hl-run-fg:#26506F;
  --hl-inset:rgba(20,22,26,.055);
  --hl-track:#CBD4DB;
  --hl-sum-bg:linear-gradient(180deg,#F6FAF7 0%,#FFFFFF 100%);
  --hl-sum-line:#DAE5DE; --hl-sum-fg:#5A7566;
  --hl-up:#C0392B; --hl-down:#1F7A4D;
  --hl-mark-a:#2C3A45; --hl-mark-b:#43545F; --hl-mark-c:#5E7482;
  --hl-mark-shadow:0 10px 22px -14px rgba(44,58,69,.85);
  --hl-shadow:0 1px 2px rgba(16,24,40,.04), 0 10px 26px -22px rgba(16,24,40,.40);
  --hl-shadow-hover:0 1px 2px rgba(16,24,40,.05), 0 14px 30px -20px rgba(16,24,40,.45);
  --hl-focus:rgba(80,110,140,.26);
}
body[data-ds-dark-theme] .hl-root,
html[data-hl-theme="dark"] .hl-root{
  --hl-ok-bg:rgba(96,168,90,.14); --hl-ok-line:rgba(124,192,118,.30); --hl-ok-fg:#8FD28A;
  --hl-bad-bg:rgba(214,96,80,.15); --hl-bad-line:rgba(226,132,118,.30); --hl-bad-fg:#F09C90;
  --hl-warn-bg:rgba(214,164,72,.15); --hl-warn-line:rgba(228,186,110,.28); --hl-warn-fg:#E8C481;
  --hl-run-bg:rgba(96,148,196,.18); --hl-run-line:rgba(128,178,226,.42); --hl-run-fg:#A6CCEC;
  --hl-inset:rgba(255,255,255,.085);
  --hl-track:rgba(255,255,255,.28);
  --hl-sum-bg:linear-gradient(180deg,rgba(96,168,90,.10) 0%,rgba(96,168,90,.02) 100%);
  --hl-sum-line:rgba(124,192,118,.24); --hl-sum-fg:#9CC8A6;
  --hl-up:#F28176; --hl-down:#57C48E;
  --hl-mark-a:#384A56; --hl-mark-b:#4C6070; --hl-mark-c:#6E8493;
  --hl-mark-shadow:0 10px 22px -14px rgba(0,0,0,.85);
  --hl-shadow:0 1px 2px rgba(0,0,0,.30), 0 12px 30px -24px rgba(0,0,0,.9);
  --hl-shadow-hover:0 1px 2px rgba(0,0,0,.36), 0 16px 34px -22px rgba(0,0,0,.95);
  --hl-focus:rgba(150,180,205,.30);
}

/* ── 骨架 ───────────────────────────────────────────────────────────────── */
.hl-root{height:100%;overflow:auto;box-sizing:border-box;padding:22px 28px 72px;
  color:var(--dsw-alias-label-primary,#14161A);font-family:inherit;font-size:14px;line-height:1.62;
  text-align:left;font-variant-numeric:tabular-nums;-webkit-font-smoothing:antialiased;
  background:var(--dsw-alias-bg-base,transparent)}
.hl-shell{max-width:1080px;margin:0 auto}
.hl-shell *{box-sizing:border-box}
.hl-root::-webkit-scrollbar{width:9px;height:9px}
.hl-root::-webkit-scrollbar-thumb{background:var(--hl-track);border-radius:99px;
  border:2px solid transparent;background-clip:content-box}
.hl-root::-webkit-scrollbar-thumb:hover{background:var(--dsw-alias-label-tertiary,#8A929E);
  background-clip:content-box}
.hl-root::-webkit-scrollbar-track{background:transparent}
.hl-root :focus-visible{outline:2px solid var(--hl-focus);outline-offset:2px;border-radius:6px}

/* ── 顶栏 ───────────────────────────────────────────────────────────────── */
.hl-top{display:flex;align-items:center;gap:13px;margin-bottom:16px;flex-wrap:wrap}
.hl-mark{width:42px;height:42px;border-radius:13px;flex:0 0 auto;display:flex;align-items:center;justify-content:center;
  color:#fff;background:linear-gradient(150deg,var(--hl-mark-a),var(--hl-mark-b) 55%,var(--hl-mark-c));
  box-shadow:var(--hl-mark-shadow);transition:transform .2s ease}
.hl-mark:hover{transform:translateY(-1px)}
.hl-titlebox{min-width:0}
.hl-h1{margin:0;font-size:17px;font-weight:600;letter-spacing:-.01em;display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.hl-sub{margin:3px 0 0;font-size:12px;color:var(--dsw-alias-label-tertiary,#8A929E);line-height:1.5}
.hl-actions{display:flex;align-items:center;gap:8px;margin-left:auto;flex:0 0 auto}

/* ── 控件 ───────────────────────────────────────────────────────────────── */
.hl-btn{display:inline-flex;align-items:center;justify-content:center;gap:6px;height:32px;padding:0 13px;border-radius:9px;
  border:1px solid var(--dsw-alias-border-l,#DCE0E6);background:var(--dsw-alias-bg-layer-1,#fff);
  color:var(--dsw-alias-label-secondary,#5A6472);font-size:12.5px;font-family:inherit;cursor:pointer;
  white-space:nowrap;transition:background .16s,border-color .16s,color .16s,transform .12s}
.hl-btn:hover{background:var(--dsw-alias-bg-layer-2,#F2F4F7);color:var(--dsw-alias-label-primary,#14161A)}
.hl-btn:active{transform:translateY(.5px)}
.hl-btn:disabled{opacity:1;cursor:default;transform:none;
  background:var(--dsw-alias-bg-layer-1,#fff);border-color:var(--dsw-alias-border-l,#DCE0E6);
  color:var(--dsw-alias-label-tertiary,#8A929E);box-shadow:none;filter:none}
.hl-btn:disabled:hover{background:var(--dsw-alias-bg-layer-1,#fff);color:var(--dsw-alias-label-tertiary,#8A929E)}
.hl-btn.primary{border-color:transparent;color:#fff;
  background:linear-gradient(160deg,var(--hl-mark-b),var(--hl-mark-a));box-shadow:var(--hl-shadow)}
.hl-btn.primary:hover{filter:brightness(1.09)}
.hl-btn.primary:disabled{filter:none;box-shadow:none;
  background:var(--dsw-alias-bg-layer-2,#F2F4F7);color:var(--dsw-alias-label-tertiary,#8A929E);
  border-color:var(--dsw-alias-border-l,#DCE0E6)}
.hl-btn.sm{height:26px;padding:0 9px;font-size:12px;border-radius:7px}
.hl-btn.danger{color:var(--hl-bad-fg);border-color:var(--hl-bad-line)}
.hl-btn.danger:hover{background:var(--hl-bad-bg);color:var(--hl-bad-fg)}

.hl-chip{display:inline-flex;align-items:center;gap:5px;height:26px;padding:0 10px;border-radius:999px;
  border:1px solid var(--dsw-alias-border-l,#DCE0E6);font-size:12px;color:var(--dsw-alias-label-secondary,#5A6472);
  background:var(--dsw-alias-bg-layer-1,#fff);cursor:pointer;transition:.16s;user-select:none}
.hl-chip:hover{border-color:var(--dsw-alias-label-tertiary,#8A929E);color:var(--dsw-alias-label-primary,#14161A)}
.hl-chip.on{border-color:transparent;color:#fff;
  background:linear-gradient(160deg,var(--hl-mark-b),var(--hl-mark-a))}
.hl-chip.on .hl-dot{background:#E8C07A}
.hl-chip.off{opacity:.42;cursor:not-allowed}
.hl-dot{width:6px;height:6px;border-radius:50%;background:var(--dsw-alias-label-tertiary,#C3CCD4);flex:0 0 auto}

.hl-tabs{display:flex;gap:2px;border-bottom:1px solid var(--dsw-alias-border-l,#E4E8ED);margin-bottom:18px}
.hl-tab{padding:8px 14px;font-size:13px;color:var(--dsw-alias-label-tertiary,#8A929E);cursor:pointer;
  border-bottom:2px solid transparent;margin-bottom:-1px;background:none;border-top:0;border-left:0;border-right:0;
  font-family:inherit;transition:color .16s,border-color .16s;border-radius:6px 6px 0 0}
.hl-tab:hover{color:var(--dsw-alias-label-primary,#14161A);background:var(--dsw-alias-bg-layer-2,#F6F8FA)}
.hl-tab.on{color:var(--dsw-alias-label-primary,#14161A);border-bottom-color:var(--hl-mark-a);font-weight:600}
body[data-ds-dark-theme] .hl-tab.on,
html[data-hl-theme="dark"] .hl-tab.on{border-bottom-color:#9FB4C2}

/* ── 卡片 ───────────────────────────────────────────────────────────────── */
.hl-card{border:1px solid var(--dsw-alias-border-l,#E4E8ED);border-radius:14px;
  background:var(--dsw-alias-bg-layer-1,#fff);padding:15px 17px;margin-bottom:12px;
  box-shadow:var(--hl-shadow);transition:box-shadow .18s,border-color .18s}
.hl-card:hover{box-shadow:var(--hl-shadow-hover)}
.hl-card.tight{padding:11px 13px;border-radius:12px}
.hl-card-h{display:flex;align-items:center;gap:8px;margin-bottom:11px;flex-wrap:wrap}
.hl-card-t{margin:0;font-size:13.5px;font-weight:600;letter-spacing:-.005em}
.hl-card-sub{margin:0;font-size:12px;color:var(--dsw-alias-label-tertiary,#8A929E)}

.hl-input,.hl-area{width:100%;border:1px solid var(--dsw-alias-border-l,#DCE0E6);border-radius:9px;
  background:var(--dsw-alias-bg-layer-1,#fff);color:inherit;font-family:inherit;font-size:13px;padding:9px 11px;
  outline:none;transition:border-color .16s,box-shadow .16s}
.hl-input::placeholder,.hl-area::placeholder{color:var(--dsw-alias-label-tertiary,#8A929E)}
.hl-input:focus,.hl-area:focus{border-color:var(--hl-run-line);box-shadow:0 0 0 3px var(--hl-focus)}
.hl-area{min-height:92px;resize:vertical;line-height:1.6;font-variant-numeric:tabular-nums}
.hl-label{display:block;font-size:11.5px;color:var(--dsw-alias-label-tertiary,#8A929E);margin-bottom:5px}
.hl-row{display:flex;gap:10px;flex-wrap:wrap;align-items:flex-end}
.hl-col{flex:1 1 180px;min-width:0}

/* ── 进度：左侧状态色条比整块换底色稳得多 ──────────────────────────────── */
.hl-stages{display:flex;gap:6px;flex-wrap:wrap;margin:2px 0 6px}
.hl-stage{display:flex;align-items:center;gap:6px;padding:5px 11px 5px 9px;border-radius:8px;font-size:12px;
  border:1px solid var(--dsw-alias-border-l,#E4E8ED);color:var(--dsw-alias-label-tertiary,#8A929E);
  background:var(--dsw-alias-bg-layer-1,#fff);border-left:3px solid var(--dsw-alias-border-l,#E4E8ED);
  transition:background .2s,border-color .2s,color .2s}
.hl-stage.running{border-color:var(--hl-run-line);border-left-color:var(--hl-run-line);
  color:var(--hl-run-fg);background:var(--hl-run-bg)}
.hl-stage.done{border-color:var(--hl-ok-line);border-left-color:var(--hl-ok-line);
  color:var(--hl-ok-fg);background:var(--hl-ok-bg)}
.hl-stage.failed{border-color:var(--hl-bad-line);border-left-color:var(--hl-bad-line);
  color:var(--hl-bad-fg);background:var(--hl-bad-bg)}
.hl-stage.skipped{opacity:.55}
.hl-stage-n{width:16px;height:16px;border-radius:50%;display:flex;align-items:center;justify-content:center;
  font-size:10px;background:var(--hl-inset);flex:0 0 auto;font-variant-numeric:tabular-nums}
.hl-stage.running .hl-stage-n{animation:hl-pulse 1.6s ease-in-out infinite}
@keyframes hl-pulse{0%,100%{opacity:1}50%{opacity:.42}}

/* ── 报告正文 ───────────────────────────────────────────────────────────── */
.hl-md{font-size:13.5px;line-height:1.78}
.hl-md h2{font-size:14px;margin:18px 0 6px;font-weight:600;letter-spacing:-.005em}
.hl-md h2:first-child{margin-top:2px}
.hl-md h3{font-size:13px;margin:13px 0 4px;font-weight:600;color:var(--dsw-alias-label-secondary,#5A6472)}
.hl-md p{margin:6px 0}
.hl-md ul{margin:6px 0;padding-left:18px}
.hl-md li{margin:3px 0}
.hl-md li::marker{color:var(--dsw-alias-label-tertiary,#8A929E)}
.hl-md strong{font-weight:600;color:var(--dsw-alias-label-primary,#14161A)}
.hl-md code{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px;background:var(--hl-inset);
  padding:1px 5px;border-radius:4px}
.hl-quote{border-left:2px solid var(--hl-sum-line);padding-left:12px;color:var(--dsw-alias-label-secondary,#5A6472)}

.hl-summary{border:1px solid var(--hl-sum-line);background:var(--hl-sum-bg);border-radius:14px;
  padding:15px 17px;margin-bottom:12px;box-shadow:var(--hl-shadow)}
.hl-summary-t{font-size:11.5px;letter-spacing:.06em;text-transform:uppercase;color:var(--hl-sum-fg);
  margin-bottom:7px;font-weight:600;display:flex;align-items:center;gap:6px}
.hl-summary-t::before{content:"";width:5px;height:5px;border-radius:50%;background:var(--hl-sum-fg);flex:0 0 auto}

/* ── 折叠 ───────────────────────────────────────────────────────────────── */
.hl-fold{border:1px solid var(--dsw-alias-border-l,#E4E8ED);border-radius:11px;margin-bottom:8px;overflow:hidden;
  background:var(--dsw-alias-bg-layer-1,#fff);transition:border-color .16s}
.hl-fold:hover{border-color:var(--dsw-alias-label-tertiary,#8A929E)}
.hl-fold-h{display:flex;align-items:center;gap:8px;padding:10px 13px;cursor:pointer;font-size:13px;user-select:none;
  transition:background .16s}
.hl-fold-h:hover{background:var(--dsw-alias-bg-layer-2,#F6F8FA)}
.hl-fold-b{padding:2px 15px 13px;border-top:1px solid var(--dsw-alias-border-l,#EEF1F4);
  animation:hl-fade .2s ease}
.hl-fold-extra{margin-left:auto;font-size:11.5px;min-width:0;max-width:46%;
  overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:0 1 auto}
@keyframes hl-fade{from{opacity:0;transform:translateY(-2px)}to{opacity:1;transform:none}}

.hl-badge{font-size:11px;padding:1px 8px;border-radius:999px;background:var(--hl-inset);
  color:var(--dsw-alias-label-secondary,#5A6472);white-space:nowrap}
.hl-badge.ok{background:var(--hl-ok-bg);color:var(--hl-ok-fg);border:1px solid var(--hl-ok-line)}
.hl-badge.bad{background:var(--hl-bad-bg);color:var(--hl-bad-fg);border:1px solid var(--hl-bad-line)}
.hl-badge.warn{background:var(--hl-warn-bg);color:var(--hl-warn-fg);border:1px solid var(--hl-warn-line)}

/* ── 状态块 ─────────────────────────────────────────────────────────────── */
.hl-empty{padding:34px 16px;text-align:center;color:var(--dsw-alias-label-tertiary,#8A929E);font-size:13px}
.hl-empty-icon{width:34px;height:34px;margin:0 auto 10px;border-radius:11px;display:flex;
  align-items:center;justify-content:center;background:var(--hl-inset);
  color:var(--dsw-alias-label-tertiary,#8A929E)}
.hl-warn{border-radius:9px;background:var(--hl-warn-bg);color:var(--hl-warn-fg);font-size:12px;
  padding:9px 12px;margin:8px 0;border:1px solid var(--hl-warn-line)}
.hl-err{border-radius:9px;background:var(--hl-bad-bg);color:var(--hl-bad-fg);font-size:12px;
  padding:9px 12px;margin:8px 0;border:1px solid var(--hl-bad-line)}
.hl-mut{color:var(--dsw-alias-label-tertiary,#8A929E)}
.hl-mono{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px}

/* ── 列表 ───────────────────────────────────────────────────────────────── */
.hl-list{display:flex;flex-direction:column;gap:6px}
.hl-item{display:flex;align-items:center;gap:10px;padding:10px 12px;
  border:1px solid var(--dsw-alias-border-l,#E9EDF1);
  border-radius:10px;font-size:12.5px;cursor:pointer;background:var(--dsw-alias-bg-layer-1,#fff);
  transition:background .16s,border-color .16s}
.hl-item:hover{background:var(--dsw-alias-bg-layer-2,#F6F8FA)}
.hl-item.sel{border-color:var(--hl-run-line);background:var(--hl-run-bg)}

/* 涨红跌绿：A 股口径，别照搬欧美 */
.hl-up{color:var(--hl-up);font-weight:600}
.hl-down{color:var(--hl-down);font-weight:600}

.hl-school{font-size:11.5px;color:var(--dsw-alias-label-tertiary,#8A929E);margin:14px 0 7px;
  letter-spacing:.04em;font-weight:600}
.hl-masters{display:flex;gap:6px;flex-wrap:wrap}
.hl-toggle{display:inline-flex;align-items:center;gap:7px;font-size:12.5px;cursor:pointer;user-select:none}
.hl-toggle input{appearance:none;width:32px;height:18px;border-radius:999px;background:var(--hl-track);
  position:relative;cursor:pointer;transition:background .2s;margin:0;flex:0 0 auto}
.hl-toggle input:checked{background:var(--hl-mark-b)}
.hl-toggle input:after{content:"";position:absolute;top:2px;left:2px;width:14px;height:14px;border-radius:50%;
  background:#fff;transition:transform .2s;box-shadow:0 1px 2px rgba(0,0,0,.2)}
.hl-toggle input:checked:after{transform:translateX(14px)}
.hl-divider{height:1px;background:var(--dsw-alias-border-l,#EEF1F4);margin:15px 0}
.hl-grid2{display:grid;grid-template-columns:1fr 1fr;gap:10px}

@media (max-width:760px){
  .hl-grid2{grid-template-columns:1fr}
  .hl-root{padding:16px 16px 56px}
  .hl-top{gap:10px}
  .hl-sub{display:none}
}
@media (prefers-reduced-motion:reduce){
  .hl-root *,.hl-root *:before,.hl-root *:after{animation-duration:.001ms !important;
    animation-iteration-count:1 !important;transition-duration:.001ms !important}
}
`

var STYLE_ID = 'hl-style'
/* 样式版本取自 CSS 内容本身，不手写数字。宿主热更新插件时旧 <style> 还在 DOM 里，
   只靠 id 判重会让新样式永远不生效——而「改了没反应」这种坑，靠自觉递增版本号
   迟早会忘，所以直接算个哈希。 */
var STYLE_VERSION = (function (text) {
  var hash = 0
  for (var i = 0; i < text.length; i += 1) hash = (hash * 31 + text.charCodeAt(i)) | 0
  return String(hash)
})(CSS)

function injectStyles() {
  if (typeof document === 'undefined') return
  var existing = document.getElementById(STYLE_ID)
  if (existing && existing.getAttribute('data-v') === String(STYLE_VERSION)) return
  if (existing) existing.remove()
  var tag = document.createElement('style')
  tag.id = STYLE_ID
  tag.setAttribute('data-v', String(STYLE_VERSION))
  tag.textContent = CSS
  document.head.appendChild(tag)
}

/* ── 深浅主题 ───────────────────────────────────────────────────────────────
   宿主切深色靠的是 body[data-ds-dark-theme]，CSS 已经直接盯那个选择器，
   理论上不需要 JS。但万一宿主以后改属性名，面板会静默停在浅色——
   所以这里再同步一份 html[data-hl-theme]，CSS 两个选择器并列，
   任意一路成立就生效。观察器只盯属性变化，价格极低。 */
var themeObserver = null

function readTheme() {
  if (typeof document === 'undefined' || !document.body) return 'light'
  var body = document.body
  if (body.hasAttribute('data-ds-dark-theme')) return 'dark'
  if (document.documentElement.getAttribute('data-ds-dark-theme') === 'true') return 'dark'
  // 宿主若把主题只写成 CSS 变量，就看底色亮度兜底判一次
  try {
    var bg = getComputedStyle(body).backgroundColor || ''
    var m = bg.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/)
    if (m) {
      var luminance = (Number(m[1]) * 299 + Number(m[2]) * 587 + Number(m[3]) * 114) / 1000
      return luminance < 128 ? 'dark' : 'light'
    }
  } catch (error) { /* 拿不到样式就按浅色，不影响使用 */ }
  return 'light'
}

function syncTheme() {
  if (typeof document === 'undefined' || !document.documentElement) return
  document.documentElement.setAttribute('data-hl-theme', readTheme())
}

function watchTheme() {
  syncTheme()
  if (themeObserver || typeof MutationObserver === 'undefined' || !document.body) return
  themeObserver = new MutationObserver(syncTheme)
  themeObserver.observe(document.body, { attributes: true, attributeFilter: ['data-ds-dark-theme', 'class', 'style'] })
  themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['data-ds-dark-theme', 'class', 'style'] })
}

/* ── 小工具 ───────────────────────────────────────────────────────────── */

function request(base, path, opts) {
  return fetch(base + path, {
    method: opts.method || 'GET',
    headers: opts.body === undefined ? undefined : { 'content-type': 'application/json' },
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    cache: 'no-store',
  }).then(function (res) {
    return res.text().then(function (text) {
      var json
      try {
        json = JSON.parse(text)
      } catch (e) {
        // 不是 JSON：说明这条通道根本没挂上（多半返回了前端的 index.html），
        // 交给上层切换通道，而不是把这坨 HTML 当错误弹给用户。
        var error = new Error('接口未挂载')
        error.retryOtherBase = true
        throw error
      }
      if (!res.ok || json.ok === false) {
        var failure = new Error(json.error || ('HTTP ' + res.status))
        // 404 也视为「这条通道没有这个路由」，可以换通道再试一次。
        if (res.status === 404) failure.retryOtherBase = true
        throw failure
      }
      return json.value
    })
  })
}

function api(path, options) {
  var opts = options || {}
  return request(BASES[baseIndex], path, opts).catch(function (error) {
    if (error && error.retryOtherBase && baseIndex < BASES.length - 1) {
      baseIndex += 1
      return request(BASES[baseIndex], path, opts)
    }
    throw error
  })
}

function fmtTime(iso) {
  if (!iso) return '—'
  try {
    return new Date(iso).toLocaleString('zh-CN', { hour12: false, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
  } catch (e) {
    return iso
  }
}

var STAGE_LABEL = { pending: '待开始', running: '进行中', done: '完成', failed: '失败', skipped: '跳过' }

/* ── Markdown 渲染（只支持报告里实际会用到的子集） ──────────────────────── */

function inline(text, keyPrefix) {
  // **粗体** / `代码`
  var nodes = []
  var rest = String(text)
  var guard = 0
  while (rest.length > 0 && guard < 200) {
    guard += 1
    var bold = rest.match(/\*\*([^*]+)\*\*/)
    var code = rest.match(/`([^`]+)`/)
    var first = null
    if (bold && code) first = bold.index <= code.index ? { type: 'bold', m: bold } : { type: 'code', m: code }
    else if (bold) first = { type: 'bold', m: bold }
    else if (code) first = { type: 'code', m: code }
    if (!first) {
      nodes.push(rest)
      break
    }
    if (first.m.index > 0) nodes.push(rest.slice(0, first.m.index))
    if (first.type === 'bold') nodes.push(h('strong', { key: keyPrefix + '-' + guard }, first.m[1]))
    else nodes.push(h('code', { key: keyPrefix + '-' + guard }, first.m[1]))
    rest = rest.slice(first.m.index + first.m[0].length)
  }
  return nodes
}

function Markdown(props) {
  var text = props.text || ''
  var blocks = useMemo(function () {
    var out = []
    var lines = String(text).split('\n')
    var list = null
    for (var i = 0; i < lines.length; i += 1) {
      var line = lines[i]
      var trimmed = line.trim()
      if (trimmed === '') {
        list = null
        continue
      }
      var heading = trimmed.match(/^(#{1,4})\s+(.*)$/)
      if (heading) {
        list = null
        var level = heading[1].length
        out.push({ type: 'h', level: Math.min(3, Math.max(2, level)), text: heading[2] })
        continue
      }
      var bullet = trimmed.match(/^[-*]\s+(.*)$/) || trimmed.match(/^\d+\.\s+(.*)$/)
      if (bullet) {
        if (!list) {
          list = { type: 'ul', items: [] }
          out.push(list)
        }
        list.items.push(bullet[1])
        continue
      }
      if (trimmed.indexOf('>') === 0) {
        list = null
        out.push({ type: 'quote', text: trimmed.replace(/^>\s?/, '') })
        continue
      }
      list = null
      out.push({ type: 'p', text: trimmed })
    }
    return out
  }, [text])

  return h('div', { className: 'hl-md' }, blocks.map(function (block, index) {
    var key = 'b' + index
    if (block.type === 'h') {
      return h(block.level === 2 ? 'h2' : 'h3', { key: key }, block.text)
    }
    if (block.type === 'ul') {
      return h('ul', { key: key }, block.items.map(function (item, itemIndex) {
        return h('li', { key: key + '-' + itemIndex }, inline(item, key + '-' + itemIndex))
      }))
    }
    if (block.type === 'quote') {
      return h('p', { key: key, className: 'hl-quote' }, inline(block.text, key))
    }
    return h('p', { key: key }, inline(block.text, key))
  }))
}

/* ── 折叠块 ───────────────────────────────────────────────────────────── */

function Fold(props) {
  var openState = useState(props.defaultOpen === true)
  var open = openState[0]
  var setOpen = openState[1]
  return h('div', { className: 'hl-fold' },
    h('div', { className: 'hl-fold-h', onClick: function () { setOpen(!open) } },
      h('span', { className: 'hl-mut', style: { fontSize: 11 } }, open ? '▾' : '▸'),
      h('span', { style: { fontWeight: 600 } }, props.title),
      props.badge ? h('span', { className: 'hl-badge ' + (props.badgeKind || '') }, props.badge) : null,
      // 右侧附件可能是很长的模型名（deepseek-account/deepseek-flash），
      // 不限制宽度会把标题挤走，所以给个省略号上限。
      props.extra ? h('span', { className: 'hl-mut hl-fold-extra' }, props.extra) : null,
    ),
    open ? h('div', { className: 'hl-fold-b' }, props.children) : null,
  )
}

/* ── 空状态 ───────────────────────────────────────────────────────────── */

function Empty(props) {
  return h('div', { className: 'hl-empty' },
    props.plain === true ? null : h('div', { className: 'hl-empty-icon' },
      h(props.icon || WorkbenchIcon, { size: 17 })),
    h('div', { style: props.title ? { fontWeight: 600, color: 'var(--dsw-alias-label-secondary)' } : null },
      props.title || props.text),
    props.hint ? h('div', { className: 'hl-mut', style: { fontSize: 12, marginTop: 4 } }, props.hint) : null,
    props.children,
  )
}

/* ── 论股 tab ─────────────────────────────────────────────────────────── */

function StageBar(props) {
  var stages = props.stages || []
  return h('div', { className: 'hl-stages' }, stages.map(function (stage) {
    return h('div', { key: 'stage-' + stage.step, className: 'hl-stage ' + stage.status, title: stage.detail || '' },
      h('span', { className: 'hl-stage-n' }, String(stage.step)),
      h('span', null, stage.name),
      // 细节文字跟状态色走，不要用全局灰：灰字压在暗绿/暗红底上会显脏。
      stage.detail ? h('span', { style: { fontSize: 11, opacity: .72 } }, stage.detail.slice(0, 16)) : null,
    )
  }))
}

function ReportView(props) {
  var run = props.run
  if (!run) return h(Empty, { title: '还没有报告', hint: '输入代码开始论股，或在「任务」里选一条历史记录' })

  var analysts = run.analysts || {}
  var transcript = run.transcript || []
  var risk = run.risk || {}

  return h('div', null,
    run.summary
      ? h('div', { className: 'hl-summary' },
          h('div', { className: 'hl-summary-t' }, '综合摘要'),
          h(Markdown, { text: run.summary }),
        )
      : null,

    run.error ? h('div', { className: 'hl-err' }, run.error) : null,
    (run.warnings || []).length > 0
      ? h('div', { className: 'hl-warn' }, (run.warnings || []).slice(0, 6).join('；'))
      : null,

    h('div', { className: 'hl-card-h', style: { marginTop: 12 } },
      h('h3', { className: 'hl-card-t' }, '分阶段产物'),
      h('p', { className: 'hl-card-sub' }, (run.modeLabel || '') + ' · ' + (run.codes || []).join('、') + ' · ' + fmtTime(run.createdAt)),
    ),

    ['fundamental', 'sentiment', 'news', 'technical'].map(function (role) {
      var item = analysts[role]
      if (!item) return null
      return h(Fold, {
        key: 'an-' + role,
        title: item.label || role,
        badge: item.failed ? '未产出' : (String(item.text || '').length + ' 字'),
        badgeKind: item.failed ? 'bad' : 'ok',
        extra: item.model || '',
      }, h(Markdown, { text: item.text || '（该维度未产出）' }))
    }),

    run.researchManager
      ? h(Fold, {
          key: 'rm',
          title: '研究经理 · 分歧地图',
          badge: run.researchManager.failed ? '未产出' : '已产出',
          badgeKind: run.researchManager.failed ? 'bad' : 'ok',
        }, h(Markdown, { text: run.researchManager.text || '（未产出）' }))
      : null,

    transcript.length > 0
      ? h(Fold, {
          key: 'debate',
          title: '大师圆桌 · ' + transcript.length + ' 段发言',
          badge: String(new Set(transcript.map(function (t) { return t.master })).size) + ' 位',
        }, h('div', null, transcript.map(function (turn, index) {
          return h('div', { key: 'turn-' + index, style: { marginBottom: 12 } },
            h('div', { style: { fontWeight: 600, fontSize: 12.5, marginBottom: 4 } },
              turn.master + ' · 第 ' + turn.round + ' 轮',
              turn.failed ? h('span', { className: 'hl-badge bad', style: { marginLeft: 6 } }, '失败') : null,
            ),
            turn.failed
              ? h('div', { className: 'hl-mut', style: { fontSize: 12 } }, turn.error || '未产出')
              : h(Markdown, { text: turn.text }),
          )
        })))
      : null,

    Object.keys(risk).length > 0
      ? h(Fold, { key: 'risk', title: '风控审核 · ' + Object.keys(risk).length + ' 派' },
          Object.keys(risk).map(function (role) {
            var item = risk[role]
            return h('div', { key: 'risk-' + role, style: { marginBottom: 12 } },
              h('div', { style: { fontWeight: 600, fontSize: 12.5, marginBottom: 4 } }, (item && item.label) || role),
              h(Markdown, { text: (item && item.text) || '（未产出）' }),
            )
          }))
      : null,

    run.manager
      ? h(Fold, {
          key: 'mgr',
          title: '投资经理决策',
          badge: run.manager.failed ? '未产出' : '已产出',
          badgeKind: run.manager.failed ? 'bad' : 'ok',
          defaultOpen: true,
        }, h(Markdown, { text: run.manager.text || '（未产出）' }))
      : null,

    h('div', { style: { display: 'flex', gap: 8, marginTop: 4 } },
      h('button', {
        className: 'hl-btn sm',
        onClick: function () { props.onExport(run) },
      }, '复制 Markdown 报告'),
      props.onRefresh ? h('button', { className: 'hl-btn sm', onClick: props.onRefresh }, '刷新进度') : null,
    ),
  )
}

function DebateTab(props) {
  var status = props.status
  var form = props.form
  var setForm = props.setForm
  var masters = props.masters
  var onStart = props.onStart
  var submitting = props.submitting
  var error = props.error
  var activeRun = props.activeRun
  var onExport = props.onExport
  var onRefresh = props.onRefresh

  var selected = form.masters
  var running = activeRun && activeRun.status === 'running'

  var bySchool = useMemo(function () {
    var map = {}
    var order = []
    ;(masters || []).forEach(function (master) {
      if (!map[master.schoolLabel]) {
        map[master.schoolLabel] = []
        order.push(master.schoolLabel)
      }
      map[master.schoolLabel].push(master)
    })
    return { map: map, order: order }
  }, [masters])

  function toggleMaster(slug) {
    if (selected.indexOf(slug) >= 0) {
      setForm(Object.assign({}, form, { masters: selected.filter(function (item) { return item !== slug }) }))
      return
    }
    if (selected.length >= MAX_MASTERS) return
    setForm(Object.assign({}, form, { masters: selected.concat([slug]) }))
  }

  return h('div', null,
    h('div', { className: 'hl-card' },
      h('div', { className: 'hl-card-h' },
        h('h3', { className: 'hl-card-t' }, '输入标的'),
        h('p', { className: 'hl-card-sub' }, '单股写 600519；多只空格分隔；持仓每行一只，可带占比与浮盈亏'),
      ),
      h('textarea', {
        className: 'hl-area',
        value: form.input,
        placeholder: '600519 贵州茅台 30% +5.2%\n000858 五粮液 20%',
        onChange: function (event) { setForm(Object.assign({}, form, { input: event.target.value })) },
        spellCheck: false,
      }),
      h('div', { style: { display: 'flex', gap: 8, marginTop: 10, alignItems: 'center', flexWrap: 'wrap' } },
        h('button', {
          className: 'hl-btn primary',
          disabled: submitting || running || form.input.trim() === '',
          onClick: onStart,
        }, running ? '正在论股…' : submitting ? '提交中…' : '开始论股'),
        h('span', { className: 'hl-mut', style: { fontSize: 12 } },
          '选 ' + selected.length + '/' + MAX_MASTERS + ' 位大师' + (selected.length === 0 ? '（不选则跳过圆桌）' : '')),
        error ? h('span', { className: 'hl-err', style: { margin: 0, flex: '1 1 100%' } }, error) : null,
      ),

      h('div', { className: 'hl-divider' }),
      h('span', { className: 'hl-label' }, '大师圆桌（最多 3 位）'),
      bySchool.order.map(function (school) {
        return h('div', { key: 'school-' + school },
          h('div', { className: 'hl-school' }, school),
          h('div', { className: 'hl-masters' }, bySchool.map[school].map(function (master) {
            var on = selected.indexOf(master.slug) >= 0
            var disabled = !on && selected.length >= MAX_MASTERS
            return h('div', {
              key: 'master-' + master.slug,
              className: 'hl-chip' + (on ? ' on' : '') + (disabled ? ' off' : ''),
              title: master.tagline || '',
              onClick: function () { if (!disabled) toggleMaster(master.slug) },
            }, master.name)
          })),
        )
      }),
    ),

    activeRun
      ? h('div', { className: 'hl-card' },
          h('div', { className: 'hl-card-h' },
            h('h3', { className: 'hl-card-t' }, activeRun.status === 'running' ? '论股进行中' : activeRun.status === 'done' ? '论股完成' : '论股失败'),
            h('span', { className: 'hl-badge ' + (activeRun.status === 'done' ? 'ok' : activeRun.status === 'failed' ? 'bad' : 'warn') },
              activeRun.modeLabel || ''),
            h('span', { className: 'hl-mut', style: { marginLeft: 'auto', fontSize: 11.5 } }, '任务 ' + activeRun.id),
          ),
          h(StageBar, { stages: activeRun.stages }),
          activeRun.status === 'running'
            ? h('p', { className: 'hl-card-sub', style: { marginTop: 8 } },
                '一次完整论股约 1-5 分钟（' + (activeRun.codes || []).length + ' 只 × 十余次模型调用）。可以切到别的页面，进度会保留。')
            : null,
        )
      : null,

    h('div', { style: { marginTop: 4 } },
      h(ReportView, { run: activeRun, onExport: onExport, onRefresh: onRefresh }),
    ),
  )
}

/* ── 任务 tab ─────────────────────────────────────────────────────────── */

function TasksTab(props) {
  var runs = props.runs
  var loading = props.loading
  var currentId = props.currentId
  var onOpen = props.onOpen
  var onDelete = props.onDelete
  var onReload = props.onReload

  if (loading) return h('div', { className: 'hl-empty' }, '加载中…')
  return h('div', null,
    h('div', { className: 'hl-card-h' },
      h('h3', { className: 'hl-card-t' }, '历史任务'),
      h('span', { className: 'hl-card-sub' }, (runs || []).length + ' 条'),
      h('button', { className: 'hl-btn sm', style: { marginLeft: 'auto' }, onClick: onReload }, '刷新'),
    ),
    (runs || []).length === 0
      ? h(Empty, { title: '还没有任务记录', hint: '去「论股」跑一次，结果会存在本机' })
      : h('div', { className: 'hl-list' }, runs.map(function (run) {
          return h('div', {
            key: 'run-' + run.id,
            className: 'hl-item' + (run.id === currentId ? ' sel' : ''),
            onClick: function () { onOpen(run.id) },
          },
            h('span', { className: 'hl-badge ' + (run.status === 'done' ? 'ok' : run.status === 'failed' ? 'bad' : 'warn') },
              run.status === 'done' ? '完成' : run.status === 'failed' ? '失败' : '进行中'),
            h('span', { style: { fontWeight: 500 } }, (run.names || run.codes || []).slice(0, 3).join('、')),
            h('span', { className: 'hl-mut' }, run.mode || ''),
            h('span', { className: 'hl-mut', style: { marginLeft: 'auto', fontSize: 11.5 } }, fmtTime(run.createdAt)),
            h('button', {
              className: 'hl-btn sm danger',
              onClick: function (event) { event.stopPropagation(); onDelete(run.id) },
            }, '删除'),
          )
        })),
  )
}

/* ── 大师 tab ─────────────────────────────────────────────────────────── */

function MastersTab(props) {
  var masters = props.masters || []
  var bySchool = useMemo(function () {
    var map = {}
    var order = []
    masters.forEach(function (master) {
      if (!map[master.schoolLabel]) {
        map[master.schoolLabel] = []
        order.push(master.schoolLabel)
      }
      map[master.schoolLabel].push(master)
    })
    return { map: map, order: order }
  }, [masters])

  if (masters.length === 0) return h('div', { className: 'hl-empty' }, '大师名录加载中…')
  return h('div', null,
    h('p', { className: 'hl-card-sub', style: { marginBottom: 12 } },
      '每位大师的方法论、术语与必查要点都来自项目内的 masters.md 原文，不做改写——改成通用术语，辩论就退化成四个语气不同的分析师。'),
    bySchool.order.map(function (school) {
      return h('div', { key: 'm-school-' + school, style: { marginBottom: 14 } },
        h('div', { className: 'hl-school' }, school),
        h('div', { className: 'hl-grid2' }, bySchool.map[school].map(function (master) {
          return h('div', { key: 'm-' + master.slug, className: 'hl-card tight' },
            h('div', { style: { display: 'flex', alignItems: 'baseline', gap: 6 } },
              h('span', { style: { fontWeight: 600, fontSize: 13 } }, master.name),
              h('span', { className: 'hl-mono hl-mut' }, master.slug),
            ),
            master.tagline ? h('div', { className: 'hl-mut', style: { fontSize: 12, marginTop: 2 } }, master.tagline) : null,
            (master.keywords || []).length > 0
              ? h('div', { style: { display: 'flex', gap: 4, flexWrap: 'wrap', marginTop: 6 } },
                  master.keywords.map(function (keyword) {
                    return h('span', { key: master.slug + '-' + keyword, className: 'hl-badge' }, keyword)
                  }))
              : null,
          )
        })),
      )
    }),
  )
}

/* ── 设置 tab ─────────────────────────────────────────────────────────── */

var SOURCE_TEXT = {
  mcp: { label: '自有 MCP', hint: '你配置的行情 / 财务 / 新闻 / 资讯 MCP 工具' },
  cx: { label: '财信证券', hint: '财信网关：四张财报 + 研报公告 + 资金分档（日线不含成交量）' },
  em: { label: '东财直连', hint: 'push2 / F10 / 千股千评 / 站内搜索（内置兜底）' },
}

function SettingsTab(props) {
  var status = props.status
  var settings = props.settings
  var reload = props.onReload
  var saving = props.saving
  var save = props.onSave
  var saveKey = props.onSaveKey
  var testMcp = props.onTestMcp
  var mcpTest = props.mcpTest

  var draftState = useState(null)
  var draft = draftState[0]
  var setDraft = draftState[1]

  var importTextState = useState('')
  var importText = importTextState[0]
  var setImportText = importTextState[1]
  var importMsgState = useState('')
  var importMsg = importMsgState[0]
  var setImportMsg = importMsgState[1]

  useEffect(function () {
    if (!settings || draft !== null) return
    var user = settings.user || {}
    var effective = settings.effective || {}
    setDraft({
      sourceOrder: (user.sourceOrder || effective.sourceOrder || ['mcp', 'cx', 'em']).slice(),
      concurrency: user.concurrency || effective.concurrency || 4,
      mcpEnabled: user.mcp && typeof user.mcp.enabled === 'boolean' ? user.mcp.enabled : !!(effective.mcp && effective.mcp.enabled),
      servers: ((user.mcp && user.mcp.servers) || (effective.mcp && effective.mcp.servers) || []).map(function (server) {
        return {
          name: server.name || '',
          url: server.url || '',
          transport: server.transport || 'streamable-http',
          headers: Object.assign({}, server.headers || {}),
          authHeader: server.authHeader || 'apiKey',
          apiKeyRef: server.apiKeyRef || '',
        }
      }),
      cxEnabled: user.cx && typeof user.cx.enabled === 'boolean' ? user.cx.enabled : !!(user.cx && user.cx.apiKey),
      cxUrl: (user.cx && user.cx.apiUrl) || 'https://lz.cfzq.com/technologyshare/client/api/skill/common_bus',
      cxKey: (user.cx && user.cx.apiKey) || '',
      tools: Object.assign(
        { quote: '', financials: '', news: '', technical: '', search: '', detail: '', cashflow: '', balance: '' },
        (user.mcp && user.mcp.tools) || (effective.mcp && effective.mcp.tools) || {},
      ),
    })
  }, [settings, draft])

  if (!settings) return h('div', { className: 'hl-empty' }, '设置加载中…')
  if (!draft) return h('div', { className: 'hl-empty' }, '设置加载中…')

  var resolved = settings.resolvedTools || {}

  function update(patch) {
    setDraft(Object.assign({}, draft, patch))
  }

  function updateServer(index, patch) {
    var next = draft.servers.slice()
    next[index] = Object.assign({}, next[index], patch)
    update({ servers: next })
  }

  function addServer() {
    update({
      servers: draft.servers.concat([{ name: 'mcp-' + (draft.servers.length + 1), url: '', transport: 'streamable-http', headers: {}, authHeader: 'apiKey', apiKeyRef: 'HUASHAN_MCP_KEY' }]),
    })
  }

  function removeServer(index) {
    update({ servers: draft.servers.filter(function (_, i) { return i !== index }) })
  }

  function doImport() {
    if (importText.trim() === '') { setImportMsg('先粘贴一段 mcpServers 配置'); return }
    setImportMsg('导入中…')
    api('/mcp/import', { method: 'POST', body: { text: importText } })
      .then(function (res) {
        var value = res.value || res
        var parts = ['已导入 ' + (value.imported || 0) + ' 个服务']
        ;(value.warnings || []).forEach(function (item) { parts.push(item) })
        if (value.note) parts.push(value.note)
        setImportMsg(parts.join('；'))
        setImportText('')
        if (reload) reload()
      })
      .catch(function (error) { setImportMsg(error.message || '导入失败') })
  }

  function move(index, delta) {
    var next = draft.sourceOrder.slice()
    var target = index + delta
    if (target < 0 || target >= next.length) return
    var tmp = next[index]
    next[index] = next[target]
    next[target] = tmp
    update({ sourceOrder: next })
  }

  return h('div', null,
    h('div', { className: 'hl-card' },
      h('div', { className: 'hl-card-h' },
        h('h3', { className: 'hl-card-t' }, '数据源优先级'),
        h('p', { className: 'hl-card-sub' }, '靠前的先用，取不到自动降级到下一个。东财直连是内置兜底，不会被关掉。'),
      ),
      h('div', { className: 'hl-list' }, draft.sourceOrder.map(function (id, index) {
        var info = (status && status.sources || []).filter(function (item) { return item.id === id })[0]
        return h('div', { key: 'src-' + id, className: 'hl-item', style: { cursor: 'default' } },
          h('span', { className: 'hl-dot', style: { background: info && info.active ? '#4C8C5A' : '#C3CCD4' } }),
          h('span', { style: { fontWeight: 500, minWidth: 90 } }, SOURCE_TEXT[id].label),
          h('span', { className: 'hl-mut', style: { fontSize: 12 } }, SOURCE_TEXT[id].hint),
          h('span', { className: 'hl-badge ' + (info && info.active ? 'ok' : ''), style: { marginLeft: 'auto' } },
            info && info.active ? '在用' : '未启用'),
          h('button', { className: 'hl-btn sm', onClick: function () { move(index, -1) }, disabled: index === 0 }, '↑'),
          h('button', { className: 'hl-btn sm', onClick: function () { move(index, 1) }, disabled: index === draft.sourceOrder.length - 1 }, '↓'),
        )
      })),
    ),

    h('div', { className: 'hl-card' },
      h('div', { className: 'hl-card-h' },
        h('h3', { className: 'hl-card-t' }, 'MCP 数据源'),
        h('label', { className: 'hl-toggle', style: { marginLeft: 'auto' } },
          h('input', {
            type: 'checkbox',
            checked: draft.mcpEnabled,
            onChange: function (event) { update({ mcpEnabled: event.target.checked }) },
          }),
          h('span', null, draft.mcpEnabled ? '已启用' : '未启用'),
        ),
      ),
      h('p', { className: 'hl-card-sub', style: { marginBottom: 10 } },
        '填服务端点与鉴权头即可；密钥在下面单独填，写进 DSH 凭证库，不会存进插件配置。'),

      draft.servers.length === 0
        ? h('div', { className: 'hl-empty', style: { padding: '14px 0' } }, '还没有配置 MCP 服务。')
        : draft.servers.map(function (server, index) {
            var probe = (status && status.mcp && status.mcp.servers || []).filter(function (item) { return item.name === server.name })[0]
            return h('div', { key: 'srv-' + index, className: 'hl-card tight', style: { background: 'transparent', marginBottom: 10 } },
              h('div', { className: 'hl-card-h', style: { marginBottom: 8 } },
                h('span', { style: { fontWeight: 600, fontSize: 12.5 } }, server.name || ('服务 ' + (index + 1))),
                probe
                  ? h('span', { className: 'hl-badge ' + (probe.state === 'ready' || probe.state === 'connected' ? 'ok' : 'warn') }, probe.detail)
                  : null,
                probe && probe.toolCount > 0
                  ? h('span', { className: 'hl-badge' }, probe.toolCount + ' 个工具')
                  : null,
                h('button', { className: 'hl-btn sm danger', style: { marginLeft: 'auto' }, onClick: function () { removeServer(index) } }, '移除'),
              ),
              h('div', { className: 'hl-grid2' },
                h('div', { className: 'hl-col' },
                  h('span', { className: 'hl-label' }, '服务名（会进工具命名空间）'),
                  h('input', { className: 'hl-input hl-mono', value: server.name, onChange: function (event) { updateServer(index, { name: event.target.value }) } }),
                ),
                h('div', { className: 'hl-col' },
                  h('span', { className: 'hl-label' }, '端点 URL（streamable-http）'),
                  h('input', { className: 'hl-input hl-mono', value: server.url, placeholder: 'https://example.com/mcp/market', onChange: function (event) { updateServer(index, { url: event.target.value }) } }),
                ),
                h('div', { className: 'hl-col' },
                  h('span', { className: 'hl-label' }, '鉴权头名'),
                  h('input', { className: 'hl-input hl-mono', value: server.authHeader, placeholder: 'apiKey', onChange: function (event) { updateServer(index, { authHeader: event.target.value }) } }),
                ),
                h('div', { className: 'hl-col' },
                  h('span', { className: 'hl-label' }, '密钥引用名'),
                  h('input', { className: 'hl-input hl-mono', value: server.apiKeyRef, placeholder: 'HUASHAN_MCP_KEY', onChange: function (event) { updateServer(index, { apiKeyRef: event.target.value }) } }),
                ),
              ),
              server.apiKeyRef
                ? h('div', { style: { display: 'flex', gap: 8, marginTop: 8, alignItems: 'center' } },
                    h('input', {
                      className: 'hl-input hl-mono',
                      type: 'password',
                      placeholder: '填密钥后点「保存密钥」',
                      onKeyDown: function (event) {
                        if (event.key === 'Enter') saveKey(server.apiKeyRef, event.target.value, event.target)
                      },
                    }),
                    h('button', {
                      className: 'hl-btn sm',
                      onClick: function (event) {
                        var input = event.currentTarget.parentNode.querySelector('input')
                        saveKey(server.apiKeyRef, input.value, input)
                      },
                    }, '保存密钥'),
                  )
                : null,
            )
          }),

      h('div', { style: { display: 'flex', gap: 8, marginTop: 8, flexWrap: 'wrap' } },
        h('button', { className: 'hl-btn sm', onClick: addServer }, '+ 添加服务'),
        h('button', { className: 'hl-btn sm', onClick: testMcp }, '测试连接'),
        mcpTest ? h('span', { className: 'hl-mut', style: { fontSize: 12, alignSelf: 'center' } }, mcpTest) : null,
      ),

      h('div', { className: 'hl-divider' }),
      h('span', { className: 'hl-label' }, '从其它客户端粘贴配置（支持 { "mcpServers": { … } }）'),
      h('textarea', {
        className: 'hl-input hl-mono',
        rows: 5,
        style: { resize: 'vertical', lineHeight: 1.5, marginTop: 6 },
        placeholder: '{"mcpServers":{"lz-market-mcp":{"type":"streamableHttp","url":"https://…/mcp/market","headers":{"apiKey":"CXZQ_…"}}}}',
        value: importText,
        onChange: function (event) { setImportText(event.target.value) },
      }),
      h('div', { style: { display: 'flex', gap: 8, marginTop: 8, alignItems: 'center', flexWrap: 'wrap' } },
        h('button', { className: 'hl-btn sm primary', onClick: doImport }, '解析并导入'),
        importMsg ? h('span', { className: 'hl-mut', style: { fontSize: 11.5 } }, importMsg) : null,
      ),
      h('p', { className: 'hl-mut', style: { fontSize: 11.5, margin: '6px 0 0' } },
        '会把 BOM、回车、中文引号一并清掉；type 的 streamableHttp / http / streamable-http 视为同一种。本地进程（stdio）服务不支持。'),

      h('div', { className: 'hl-divider' }),
      h('span', { className: 'hl-label' }, '数据工具映射（留空则按工具名关键字自动匹配）'),
      h('div', { className: 'hl-grid2' },
        [['quote', '行情'], ['detail', '详情/估值'], ['financials', '财务'], ['cashflow', '现金流量表'],
          ['balance', '资产负债表'], ['news', '新闻'], ['technical', '日线'], ['search', '搜索']].map(function (pair) {
          var kind = pair[0]
          return h('div', { key: 'tool-' + kind, className: 'hl-col' },
            h('span', { className: 'hl-label' }, pair[1] + (resolved[kind] && draft.tools[kind] === '' ? '（自动：' + resolved[kind] + '）' : '')),
            h('input', {
              className: 'hl-input hl-mono',
              value: draft.tools[kind] || '',
              placeholder: resolved[kind] || 'mcp__server__tool',
              onChange: function (event) {
                var tools = Object.assign({}, draft.tools)
                tools[kind] = event.target.value
                update({ tools: tools })
              },
            }),
          )
        }),
      ),
    ),

    h('div', { className: 'hl-card' },
      h('div', { className: 'hl-card-h' },
        h('h3', { className: 'hl-card-t' }, '财信证券网关'),
        h('label', { className: 'hl-toggle', style: { marginLeft: 'auto' } },
          h('input', {
            type: 'checkbox',
            checked: draft.cxEnabled,
            onChange: function (event) { update({ cxEnabled: event.target.checked }) },
          }),
          h('span', null, draft.cxEnabled ? '已启用' : '未启用'),
        ),
      ),
      h('p', { className: 'hl-card-sub', style: { marginBottom: 10 } },
        '财信官方 MCP 未上线前的 HTTP 通道（apiKey 鉴权）。它与 MCP 走同一套后端，多出研报与公告；不填也能用，只是少一路数据源。'),
      h('div', { className: 'hl-grid2' },
        h('div', { className: 'hl-col' },
          h('span', { className: 'hl-label' }, '网关地址'),
          h('input', {
            className: 'hl-input hl-mono',
            value: draft.cxUrl,
            onChange: function (event) { update({ cxUrl: event.target.value }) },
          }),
        ),
        h('div', { className: 'hl-col' },
          h('span', { className: 'hl-label' }, 'API Key（CXZQ_ 开头）'),
          h('input', {
            className: 'hl-input hl-mono',
            type: 'password',
            value: draft.cxKey,
            placeholder: '留空则读取环境变量 CXZQ_API_KEY 或 ~/.config/caixin/config.json',
            onChange: function (event) { update({ cxKey: event.target.value }) },
          }),
        ),
      ),
    ),

    h('div', { className: 'hl-card' },
      h('div', { className: 'hl-card-h' },
        h('h3', { className: 'hl-card-t' }, '分析链路'),
        h('p', { className: 'hl-card-sub' }, '并发越大越快，但更容易撞到模型网关的限流'),
      ),
      h('div', { className: 'hl-row' },
        h('div', { className: 'hl-col' },
          h('span', { className: 'hl-label' }, '并发上限（1-8）'),
          h('input', {
            className: 'hl-input',
            type: 'number',
            min: 1,
            max: 8,
            value: draft.concurrency,
            onChange: function (event) { update({ concurrency: Number(event.target.value) || 4 }) },
          }),
        ),
        h('div', { className: 'hl-col', style: { flex: '2 1 320px' } },
          h('span', { className: 'hl-label' }, '模型'),
          h('div', { className: 'hl-mut', style: { fontSize: 12.5, paddingTop: 8 } },
            status && status.model && status.model.available
              ? '跟随客户端「新建对话默认模型」，在对话框里换模型即生效'
              : '宿主没有可用模型，请先在客户端接入一个'),
        ),
      ),
    ),

    h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' } },
      h('button', {
        className: 'hl-btn primary',
        disabled: saving,
        onClick: function () {
          save({
            sourceOrder: draft.sourceOrder,
            concurrency: draft.concurrency,
            mcp: {
              enabled: draft.mcpEnabled,
              servers: draft.servers.filter(function (server) { return server.url.trim() !== '' }),
              tools: draft.tools,
            },
            cx: { enabled: draft.cxEnabled, apiUrl: draft.cxUrl, apiKey: draft.cxKey },
          })
        },
      }, saving ? '保存中…' : '保存设置'),
      h('button', { className: 'hl-btn', onClick: reload }, '放弃修改'),
      h('span', { className: 'hl-mut', style: { fontSize: 11.5 } }, '数据目录 ' + (settings.storeRoot || '')),
    ),

    h('div', { className: 'hl-divider' }),
    h('span', { className: 'hl-label' }, '接入自检'),
    status && (status.todo || []).length > 0
      ? h('div', { className: 'hl-warn' },
          h('div', { style: { fontWeight: 600, marginBottom: 4 } }, '需要处理'),
          h('ul', { style: { margin: 0, paddingLeft: 18 } }, (status.todo || []).map(function (item, index) {
            return h('li', { key: 'todo-' + index }, item)
          })),
        )
      : h('div', { className: 'hl-mut', style: { fontSize: 12.5 } }, '一切正常。'),
  )
}

/* ── 主面板 ───────────────────────────────────────────────────────────── */

function Workbench() {
  var tabState = useState('debate')
  var tab = tabState[0]
  var setTab = tabState[1]

  var statusState = useState(null)
  var status = statusState[0]
  var setStatus = statusState[1]

  var mastersState = useState([])
  var masters = mastersState[0]
  var setMasters = mastersState[1]

  var formState = useState({ input: '', masters: [] })
  var form = formState[0]
  var setForm = formState[1]

  var runState = useState(null)
  var activeRun = runState[0]
  var setActiveRun = runState[1]

  var runsState = useState([])
  var runs = runsState[0]
  var setRuns = runsState[1]

  var submittingState = useState(false)
  var submitting = submittingState[0]
  var setSubmitting = submittingState[1]

  var errorState = useState('')
  var error = errorState[0]
  var setError = errorState[1]

  var settingsState = useState(null)
  var settings = settingsState[0]
  var setSettings = settingsState[1]

  var savingState = useState(false)
  var saving = savingState[0]
  var setSaving = savingState[1]

  var mcpTestState = useState('')
  var mcpTest = mcpTestState[0]
  var setMcpTest = mcpTestState[1]

  var tasksState = useState({ loading: false })
  var tasksLoading = tasksState[0].loading
  var setTasksLoading = tasksState[1]

  var timerRef = useRef(null)

  var loadStatus = useCallback(function () {
    api('/status').then(setStatus).catch(function (err) { setError(err.message) })
  }, [])

  var loadSettings = useCallback(function () {
    api('/settings').then(setSettings).catch(function () {})
  }, [])

  var loadRuns = useCallback(function () {
    setTasksLoading({ loading: true })
    api('/runs')
      .then(function (value) { setRuns(value || []) })
      .catch(function () {})
      .then(function () { setTasksLoading({ loading: false }) })
  }, [])

  useEffect(function () {
    injectStyles()
    watchTheme()
    loadStatus()
    loadSettings()
    api('/masters').then(function (value) { setMasters(value || []) }).catch(function () {})
    loadRuns()
  }, [])

  // 轮询：只在有进行中的任务时跑，避免面板开着就一直在请求。
  useEffect(function () {
    if (!activeRun || activeRun.status !== 'running') {
      if (timerRef.current) {
        clearInterval(timerRef.current)
        timerRef.current = null
      }
      return
    }
    if (timerRef.current) return
    timerRef.current = setInterval(function () {
      api('/run?id=' + encodeURIComponent(activeRun.id))
        .then(function (next) {
          setActiveRun(next)
          if (next.status !== 'running') loadRuns()
        })
        .catch(function () {})
    }, 1500)
    return function () {
      if (timerRef.current) {
        clearInterval(timerRef.current)
        timerRef.current = null
      }
    }
  }, [activeRun && activeRun.id, activeRun && activeRun.status])

  function start() {
    setError('')
    setSubmitting(true)
    api('/analyze', { method: 'POST', body: { input: form.input, masters: form.masters } })
      .then(function (value) {
        setSubmitting(false)
        if (value.warnings && value.warnings.length > 0) setError(value.warnings.join('；'))
        setTab('debate')
        return api('/run?id=' + encodeURIComponent(value.runId))
      })
      .then(function (run) { setActiveRun(run) })
      .catch(function (err) {
        setSubmitting(false)
        setError(err.message)
      })
  }

  function openRun(id) {
    setTab('debate')
    api('/run?id=' + encodeURIComponent(id))
      .then(function (run) { setActiveRun(run) })
      .catch(function (err) { setError(err.message) })
  }

  function deleteRun(id) {
    api('/delete', { method: 'POST', body: { id: id } })
      .then(function () {
        setRuns(runs.filter(function (run) { return run.id !== id }))
        if (activeRun && activeRun.id === id) setActiveRun(null)
      })
      .catch(function (err) { setError(err.message) })
  }

  function exportRun(run) {
    var lines = ['# 华山论股 · ' + (run.modeLabel || '') + ' · ' + (run.codes || []).join('、'), '', '生成时间：' + fmtTime(run.createdAt), '']
    if (run.summary) lines.push('## 综合摘要', '', run.summary, '')
    var analysts = run.analysts || {}
    ;['fundamental', 'sentiment', 'news', 'technical'].forEach(function (role) {
      var item = analysts[role]
      if (item && item.text) lines.push('## ' + (item.label || role), '', item.text, '')
    })
    if (run.researchManager && run.researchManager.text) lines.push('## 研究经理 · 分歧地图', '', run.researchManager.text, '')
    if ((run.transcript || []).length > 0) {
      lines.push('## 大师圆桌')
      ;(run.transcript || []).forEach(function (turn) {
        if (turn.text) lines.push('### ' + turn.master + ' · 第 ' + turn.round + ' 轮', '', turn.text, '')
      })
    }
    Object.keys(run.risk || {}).forEach(function (role) {
      var item = run.risk[role]
      if (item && item.text) lines.push('## 风控 · ' + (item.label || role), '', item.text, '')
    })
    if (run.manager && run.manager.text) lines.push('## 投资经理决策', '', run.manager.text, '')
    lines.push('', '---', '数据源：' + ((run.sources || []).join('、') || '—') + '；本报告由模型生成，不构成投资建议。')
    var text = lines.join('\n')
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(function () { setError('') }).catch(function () {})
      setMcpTest('报告已复制到剪贴板（' + text.length + ' 字）')
      return
    }
    var blob = new Blob([text], { type: 'text/markdown;charset=utf-8' })
    var url = URL.createObjectURL(blob)
    var anchor = document.createElement('a')
    anchor.href = url
    anchor.download = '华山论股-' + (run.codes || []).join('-') + '.md'
    anchor.click()
    URL.revokeObjectURL(url)
  }

  function refresh() {
    loadStatus()
    loadSettings()
    if (activeRun) {
      api('/run?id=' + encodeURIComponent(activeRun.id)).then(setActiveRun).catch(function () {})
    }
  }

  function saveSettings(patch) {
    setSaving(true)
    api('/settings', { method: 'POST', body: patch })
      .then(function (value) {
        setSaving(false)
        setSettings(Object.assign({}, settings, { effective: value.effective, user: value.user, resolvedTools: value.resolvedTools }))
        setMcpTest(value.note || '已保存')
        loadStatus()
      })
      .catch(function (err) {
        setSaving(false)
        setMcpTest('保存失败：' + err.message)
      })
  }

  function saveKey(ref, value) {
    api('/key', { method: 'POST', body: { ref: ref, value: value } })
      .then(function () {
        setMcpTest('密钥已' + (value ? '保存' : '清除') + '：' + ref)
        loadStatus()
      })
      .catch(function (err) { setMcpTest('保存密钥失败：' + err.message) })
  }

  function testMcp() {
    setMcpTest('测试中…')
    api('/mcp/test', { method: 'POST', body: {} })
      .then(function (value) {
        if (!value.enabled) {
          setMcpTest('MCP 未启用')
          return
        }
        if (!value.managerAvailable) {
          setMcpTest('宿主没有 mcp-manager，MCP 数据源不可用')
          return
        }
        var summary = (value.servers || []).map(function (server) {
          return server.name + '：' + server.detail + (server.tools.length > 0 ? '（' + server.tools.length + ' 个工具）' : '')
        }).join('；')
        setMcpTest(summary || '没有配置服务')
      })
      .catch(function (err) { setMcpTest('测试失败：' + err.message) })
  }

  var counts = (status && status.sources || []).filter(function (item) { return item.active }).length
  var statusPill = status
    ? (status.todo || []).length === 0
      ? { text: '就绪 · ' + counts + ' 个数据源', kind: 'ok' }
      : { text: (status.todo || []).length + ' 项待处理', kind: 'warn' }
    : { text: '检查中…', kind: '' }

  return h('div', { className: 'hl-root' },
    h('div', { className: 'hl-shell' },
      h('div', { className: 'hl-top' },
        h('div', { className: 'hl-mark' }, h(WorkbenchIcon, { size: 22 })),
        h('div', { className: 'hl-titlebox' },
          h('h1', { className: 'hl-h1' }, '华山论股'),
          h('p', { className: 'hl-sub' }, '四位分析师 → 大师圆桌 → 双派风控 → 投资经理，本机跑，数据不出机器'),
        ),
        h('div', { className: 'hl-actions' },
          h('span', { className: 'hl-badge ' + statusPill.kind, style: { display: 'inline-flex', alignItems: 'center', gap: 5 } },
            h('span', { className: 'hl-dot', style: { background: 'currentColor', opacity: .75 } }),
            statusPill.text),
          h('button', { className: 'hl-btn sm', onClick: refresh }, '刷新'),
        ),
      ),

      h('div', { className: 'hl-tabs' }, [
        ['debate', '论股'],
        ['tasks', '任务'],
        ['masters', '大师'],
        ['settings', '设置'],
      ].map(function (pair) {
        return h('button', {
          key: 'tab-' + pair[0],
          className: 'hl-tab' + (tab === pair[0] ? ' on' : ''),
          onClick: function () { setTab(pair[0]) },
        }, pair[1])
      })),

      tab === 'debate'
        ? h(DebateTab, {
            status: status,
            form: form,
            setForm: setForm,
            masters: masters,
            onStart: start,
            submitting: submitting,
            error: error,
            activeRun: activeRun,
            onExport: exportRun,
            onRefresh: refresh,
          })
        : null,

      tab === 'tasks'
        ? h(TasksTab, {
            runs: runs,
            loading: tasksLoading,
            currentId: activeRun && activeRun.id,
            onOpen: openRun,
            onDelete: deleteRun,
            onReload: loadRuns,
          })
        : null,

      tab === 'masters' ? h(MastersTab, { masters: masters }) : null,

      tab === 'settings'
        ? h(SettingsTab, {
            status: status,
            settings: settings,
            saving: saving,
            onReload: loadSettings,
            onSave: saveSettings,
            onSaveKey: saveKey,
            onTestMcp: testMcp,
            mcpTest: mcpTest,
          })
        : null,
    ),
  )
}

/* ── 侧栏图标 ─────────────────────────────────────────────────────────── */

function Glyph(props) {
  return h('svg', {
    width: props.size || 16,
    height: props.size || 16,
    viewBox: '0 0 16 16',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.4,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    'aria-hidden': 'true',
  }, props.children)
}

function WorkbenchIcon(props) {
  var size = typeof props.size === 'number' ? props.size : 16
  return h(Glyph, { size: size },
    h('path', { d: 'M1.6 13.4h12.8' }),
    h('path', { d: 'M2.8 13.4 5.6 7.4l1.7 2.2' }),
    h('path', { d: 'M6.3 13.4 8.8 3.6l2.4 9.8' }),
    h('path', { d: 'M10.4 13.4l1.5-4 1.5 4' }),
    h('circle', { cx: 8.8, cy: 2.3, r: 0.9, fill: 'currentColor', stroke: 'none' }),
  )
}

/* ── 插件入口 ─────────────────────────────────────────────────────────── */

var name = PANEL_ID
var inject = ['slots']

function PanelBoundary(props) {
  var state = useState(null)
  var failed = state[0]
  var setFailed = state[1]
  if (failed) {
    return h('div', { className: 'hl-root' },
      h('div', { className: 'hl-shell' },
        h('div', { className: 'hl-empty' },
          h('div', { style: { fontWeight: 600, marginBottom: 6 } }, '华山论股面板渲染出错'),
          h('div', { className: 'hl-mut', style: { fontSize: 12 } }, String(failed && failed.message ? failed.message : failed)),
          h('button', {
            className: 'hl-btn sm',
            style: { marginTop: 10 },
            onClick: function () { setFailed(null) },
          }, '重试'),
        ),
      ),
    )
  }
  try {
    return props.children
  } catch (error) {
    setFailed(error)
    return null
  }
}

function apply(ctx) {
  injectStyles()
  watchTheme()
  ctx.slots.inject('main', function () {
    return ctx.slots.register({ name: 'main', key: PANEL_ID }, function () {
      return h(PanelBoundary, null, h(Workbench, null))
    })
  })
  ctx.slots.inject('sidebar.panellist', function () {
    return ctx.slots.register(
      { name: 'sidebar.panellist', id: PANEL_ID, order: 32, label: function () { return '华山论股' } },
      function (props) { return h(WorkbenchIcon, { size: props && props.size }) },
    )
  })
}

var index_default = { name: name, inject: inject, apply: apply }

module.exports = index_default
module.exports.default = index_default
module.exports.name = name
module.exports.inject = inject
module.exports.apply = apply
module.exports.WorkbenchIcon = WorkbenchIcon
module.exports.Workbench = Workbench
