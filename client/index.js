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
//
// 必须带前导斜杠：宿主新版会在 index.html 里注入 <base>（面板可能挂在 /peer/xxx/
// 这类子路径下），相对路径会被解析成 /peer/xxx/api/...，落到 SPA 回落拿到 HTML，
// 表现就是「接口未挂载」。这两个前缀都是根相对的，写死绝对路径反而稳。
var BASES = ['/api/dsh-huashan-lungu', '/hl/api/dsh-huashan-lungu']
var baseIndex = 0

var h = import_react.createElement
var useState = import_react.useState
var useEffect = import_react.useEffect
var useRef = import_react.useRef
var useCallback = import_react.useCallback
var useMemo = import_react.useMemo

var MAX_MASTERS = 3

/**
 * 富时中国A50 成分股（2026-11 审核后 50 只）。
 *
 * 只用于输入框示例：随机抽几只填进 placeholder，让用户知道「写代码 + 名字」是什么样。
 * 不参与取数，也不承诺长期有效——指数每季调仓，这份名单迟早要跟着改。
 */
var A50 = [
  ['600519', '贵州茅台'], ['300750', '宁德时代'], ['600036', '招商银行'],
  ['601318', '中国平安'], ['000858', '五粮液'], ['600900', '长江电力'],
  ['002594', '比亚迪'], ['601398', '工商银行'], ['600030', '中信证券'],
  ['600276', '恒瑞医药'], ['601899', '紫金矿业'],
  ['601088', '中国神华'], ['603993', '洛阳钼业'], ['002475', '立讯精密'],
  ['000651', '格力电器'], ['600028', '中国石化'], ['601857', '中国石油'],
  ['601288', '农业银行'], ['601988', '中国银行'], ['601939', '建设银行'],
  ['601658', '邮储银行'], ['600000', '浦发银行'], ['601166', '兴业银行'],
  ['601998', '中信银行'], ['601328', '交通银行'], ['601601', '中国太保'],
  ['601319', '中国人保'], ['601211', '国泰海通'], ['601816', '京沪高铁'],
  ['601919', '中远海控'], ['600150', '中国船舶'], ['601225', '陕西煤业'],
  ['000338', '潍柴动力'], ['601138', '工业富联'], ['688256', '寒武纪'],
  ['688041', '海光信息'], ['688012', '中微公司'], ['688008', '澜起科技'],
  ['603986', '兆易创新'], ['002371', '北方华创'], ['300308', '中际旭创'],
  ['300502', '新易盛'], ['300394', '天孚通信'], ['002384', '东山精密'],
  ['300476', '胜宏科技'], ['600183', '生益科技'], ['300274', '阳光电源'],
  ['300059', '东方财富'], ['603259', '药明康德'], ['688235', '百济神州'],
]

/** 随机抽 n 只，抽完不放回——同一个面板里不会出现重复示例。 */
function sampleA50(n) {
  var pool = A50.slice()
  var out = []
  while (out.length < n && pool.length > 0) {
    var index = Math.floor(Math.random() * pool.length)
    var item = pool.splice(index, 1)[0]
    out.push(item[0] + ' ' + item[1])
  }
  return out
}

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
  /* 关键价位色板：每个价位一个独立颜色（浅色套）；深色在下方整体覆盖 */
  --hl-lv-0:#D1495B; --hl-lv-1:#D97706; --hl-lv-2:#0E9384; --hl-lv-3:#8B5CF6;
  --hl-lv-4:#2563EB; --hl-lv-5:#DB2777; --hl-lv-6:#64748B; --hl-lv-7:#A16207;
  /* K 线均线与网格；收盘价折线用中性墨色/亮白，与三条均线（尤其蓝色的 MA20）区分开 */
  --hl-close:#1B2430;
  --hl-ma5:#C98A12; --hl-ma20:#2F6FEB; --hl-ma60:#7C7F93;
  --hl-grid:rgba(20,22,26,.07);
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
  --hl-lv-0:#FF8A8A; --hl-lv-1:#FFB05C; --hl-lv-2:#4FD1C5; --hl-lv-3:#C4A8FF;
  --hl-lv-4:#7FB2FF; --hl-lv-5:#FF8FC7; --hl-lv-6:#A3B4C8; --hl-lv-7:#E6C15A;
  --hl-close:#F4F7FB;
  --hl-ma5:#E8B65C; --hl-ma20:#7FA9FF; --hl-ma60:#A9ADC4;
  --hl-grid:rgba(255,255,255,.075);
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
/* 选人区：挪到「开始论股」之前，默认展开，靠紧凑排版换首屏可见 */
.hl-picker{margin-top:12px;padding:10px 12px;border-radius:10px;
  background:var(--hl-inset);border:1px solid var(--dsw-alias-border-l,#DCE0E6)}
.hl-picker-h{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.hl-picker-t{font-size:12.5px;font-weight:600;color:var(--dsw-alias-label-primary,#14161A)}
.hl-picker-grp{display:flex;gap:8px;align-items:flex-start;margin-top:8px}
.hl-picker-grp>.hl-school{flex:0 0 58px;margin:3px 0 0;text-align:right;line-height:1.2;
  font-size:11px;color:var(--dsw-alias-label-tertiary,#8A929E)}
.hl-picker-grp>.hl-masters{flex:1 1 auto;min-width:0;gap:5px}
.hl-picker .hl-chip{height:24px;padding:0 9px;font-size:11.5px;border-radius:7px}
/* AI 解读正文：模板固定，只做层级，不做富文本 */
.hl-ai-body{margin-top:4px}
.hl-ai-h{margin:14px 0 6px;font-size:12.5px;font-weight:600;color:var(--dsw-alias-label-primary,#14161A);
  display:flex;align-items:center;gap:6px}
.hl-ai-h::before{content:'';width:3px;height:11px;border-radius:2px;background:var(--hl-mark-a,#3A6EA5)}
.hl-ai-body>.hl-ai-h:first-child{margin-top:2px}
.hl-ai-p{margin:0 0 6px;font-size:13px;line-height:1.72;color:var(--dsw-alias-label-secondary,#5A6472)}
.hl-ai-list{margin:0 0 8px;padding-left:16px;list-style:disc}
.hl-ai-list>li{font-size:12.5px;line-height:1.7;color:var(--dsw-alias-label-secondary,#5A6472);margin-bottom:3px}
.hl-ai-list>li::marker{color:var(--dsw-alias-label-tertiary,#8A929E)}
.hl-btn.ghost{background:transparent;border-color:transparent;
  color:var(--dsw-alias-label-tertiary,#8A929E);height:24px;padding:0 7px;font-size:11.5px}
.hl-btn.ghost:hover{background:var(--dsw-alias-bg-layer-2,#F2F4F7);
  color:var(--dsw-alias-label-primary,#14161A)}
/* 引导型按钮：任务列表里的「查看成果 →」。要显眼但不能抢过主按钮，
   所以用品牌色的浅底 + 同色系描边，而不是实心。 */
.hl-btn.cta{border-color:var(--hl-run-line);background:var(--hl-run-bg);
  color:var(--hl-run-fg);font-weight:500}
.hl-btn.cta:hover{background:var(--hl-run-line);color:#fff;border-color:var(--hl-run-line)}
/* 标的搜索：输入框 + 下拉候选 + 已选标签 */
.hl-search{position:relative;margin-bottom:8px}
.hl-suggest{position:absolute;z-index:20;left:0;right:0;top:calc(100% + 4px);max-height:246px;overflow:auto;
  border-radius:10px;border:1px solid var(--dsw-alias-border-l,#DCE0E6);
  background:var(--dsw-alias-bg-layer-1,#fff);box-shadow:var(--hl-shadow-hover);padding:4px}
.hl-suggest-item{display:flex;align-items:center;gap:9px;padding:7px 9px;border-radius:7px;cursor:pointer;
  font-size:13px;color:var(--dsw-alias-label-primary,#14161A)}
.hl-suggest-item:hover,.hl-suggest-item.on{background:var(--hl-inset)}
.hl-suggest-code{font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-tertiary,#8A929E);
  font-size:12px;min-width:48px}
.hl-suggest-mkt{margin-left:auto;font-size:11px;color:var(--dsw-alias-label-tertiary,#8A929E)}
.hl-suggest-empty{padding:9px;text-align:center;font-size:12.5px;
  color:var(--dsw-alias-label-tertiary,#8A929E)}
.hl-picked{display:flex;flex-wrap:wrap;gap:6px;margin-top:9px}
.hl-picked-item{display:inline-flex;align-items:center;gap:6px;height:26px;padding:0 6px 0 10px;
  border-radius:8px;background:var(--hl-inset);font-size:12.5px;
  color:var(--dsw-alias-label-primary,#14161A)}
.hl-picked-item .sub{color:var(--dsw-alias-label-tertiary,#8A929E);font-size:11.5px}
.hl-picked-item button{border:0;background:transparent;cursor:pointer;padding:0 2px;line-height:1;
  font-size:14px;color:var(--dsw-alias-label-tertiary,#8A929E)}
.hl-picked-item button:hover{color:var(--hl-bad-fg)}
.hl-dot{width:6px;height:6px;border-radius:50%;background:var(--dsw-alias-label-tertiary,#C3CCD4);flex:0 0 auto}

.hl-tabs{display:flex;gap:2px;border-bottom:1px solid var(--dsw-alias-border-l,#E4E8ED);margin-bottom:18px}
.hl-tab{padding:8px 14px;font-size:13px;color:var(--dsw-alias-label-tertiary,#8A929E);cursor:pointer;
  border-bottom:2px solid transparent;margin-bottom:-1px;background:none;border-top:0;border-left:0;border-right:0;
  font-family:inherit;transition:color .16s,border-color .16s;border-radius:6px 6px 0 0;
  /* 面板可窄到 300px 出头：不给 nowrap，「短线」会被拆成上下两个字。 */
  white-space:nowrap;flex:0 0 auto}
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
.hl-note{display:flex;flex-wrap:wrap;gap:6px;align-items:center;margin-top:10px;padding:8px 10px;
  border-radius:9px;background:var(--hl-inset);font-size:12px}
/* 短线诊股：信号行 / 价位 / 观察计划 */
.hl-sig{display:flex;flex-direction:column;gap:1px;margin-top:4px}
.hl-sig-row{display:flex;align-items:baseline;gap:9px;padding:7px 0;border-bottom:1px solid var(--hl-inset)}
.hl-sig-row:last-child{border-bottom:0}
.hl-sig-k{min-width:34px;font-size:12px;color:var(--dsw-alias-label-tertiary,#8A929E)}
.hl-sig-v{font-size:12.5px;line-height:1.6;color:var(--dsw-alias-label-primary,#14161A);font-variant-numeric:tabular-nums}
/* 结论条：一句话裁决放在价格下面，展开才是「为什么」 */
.hl-lead{margin-top:10px;padding:10px 12px;border-radius:10px;background:var(--hl-inset);
  border-left:3px solid var(--hl-run-line)}
.hl-lead-row{display:flex;gap:8px;align-items:baseline;flex-wrap:wrap}
.hl-lead-tag{font-size:11px;padding:1px 7px;border-radius:999px;flex:0 0 auto;white-space:nowrap;
  background:rgba(80,110,140,.12);color:var(--hl-run-fg);border:1px solid var(--hl-run-line)}
.hl-lead-tag.warn{background:var(--hl-warn-bg);color:var(--hl-warn-fg);border-color:var(--hl-warn-line)}
.hl-lead-text{font-size:13px;line-height:1.65;font-weight:500}
.hl-lead-why{margin:6px 0 0;font-size:12.5px;line-height:1.7;
  color:var(--dsw-alias-label-secondary,#5A6672)}
.hl-lead-wrong{margin-top:4px;color:var(--hl-warn-fg)}
/* 最近诊股：一排可点的代码，只有代码+名称+上次的价格，不放报告 */
.hl-recent{margin-top:10px}
.hl-recent-h{display:flex;align-items:baseline;gap:8px;margin-bottom:6px}
.hl-recent-t{font-size:11.5px;font-weight:600;color:var(--dsw-alias-label-tertiary,#8A929E)}
.hl-recent-list{display:flex;flex-wrap:wrap;gap:6px}
.hl-recent-item{display:inline-flex;align-items:center;gap:6px;height:28px;padding:0 3px 0 9px;
  border-radius:8px;border:1px solid var(--dsw-alias-border-l,#E4E8ED);cursor:pointer;
  font-size:12px;color:var(--dsw-alias-label-primary,#14161A)}
.hl-recent-item:hover{background:var(--hl-inset);border-color:var(--dsw-alias-label-tertiary,#8A929E)}
.hl-recent-code{font-weight:600;font-variant-numeric:tabular-nums}
.hl-recent-name{max-width:84px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;
  color:var(--dsw-alias-label-secondary,#5A6672)}
.hl-recent-kind{font-size:10px;padding:0 4px;border-radius:4px;line-height:15px;white-space:nowrap;
  background:rgba(80,110,140,.12);color:var(--hl-run-fg)}
.hl-recent-pct{font-size:11.5px;font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-tertiary,#8A929E)}
.hl-recent-pct.up{color:var(--hl-up)}
.hl-recent-pct.down{color:var(--hl-down)}
/* × 平时透明，hover 才显：12 个 × 一直亮着太吵，也容易误点 */
.hl-recent-x{width:18px;height:18px;padding:0;border:0;border-radius:4px;background:none;
  color:var(--dsw-alias-label-tertiary,#8A929E);opacity:0;cursor:pointer;
  font-size:13px;line-height:1;font-family:inherit}
.hl-recent-item:hover .hl-recent-x{opacity:.75}
.hl-recent-x:hover{opacity:1;background:var(--hl-bad-bg);color:var(--hl-bad-fg)}
.hl-recent.compact .hl-recent-list{gap:5px}
.hl-recent.compact .hl-recent-item{height:26px;font-size:11.5px}
.hl-recent.compact .hl-recent-name{max-width:68px}
.hl-levels-head{display:flex;align-items:baseline;gap:8px;flex-wrap:wrap;margin-bottom:5px}
.hl-levels-head .hl-label{margin-bottom:0}
.hl-levels-hint{font-size:11px;color:var(--dsw-alias-label-tertiary,#8A929E)}
.hl-levels{display:flex;flex-wrap:wrap;gap:6px;margin-top:8px}
.hl-level{display:grid;grid-template-columns:auto minmax(0,1fr) auto auto;align-items:center;column-gap:6px;
  flex:1 1 220px;padding:6px 9px;border-radius:8px;min-width:0;
  background:var(--hl-inset);border-left:3px solid var(--lvc,var(--hl-track));font-size:12px;white-space:nowrap}
/* 区间带独占一行：成员名 + 低价–高价 + 合并说明都放得下 */
.hl-level.band{flex-basis:100%}
.hl-level-kind{font-size:11px;color:var(--dsw-alias-label-tertiary,#8A929E);white-space:nowrap}
.hl-level-name{font-weight:500;color:var(--dsw-alias-label-secondary,#5A6672);white-space:nowrap;
  overflow:hidden;text-overflow:ellipsis;min-width:0}
.hl-level-val{font-weight:600;color:var(--lvc,var(--dsw-alias-label-primary,#14161A));font-variant-numeric:tabular-nums}
.hl-level-gap{font-size:11px;color:var(--dsw-alias-label-tertiary,#8A929E);min-width:44px;text-align:right}
.hl-level-note{grid-column:1/-1;font-size:10.5px;line-height:1.35;white-space:normal;
  color:var(--dsw-alias-label-tertiary,#8A929E)}
/* 价位色板：.lv-N 同时挂在图上的水平线与列表卡上，保证同价位同颜色 */
.hl-root .lv-0{--lvc:var(--hl-lv-0)}
.hl-root .lv-1{--lvc:var(--hl-lv-1)}
.hl-root .lv-2{--lvc:var(--hl-lv-2)}
.hl-root .lv-3{--lvc:var(--hl-lv-3)}
.hl-root .lv-4{--lvc:var(--hl-lv-4)}
.hl-root .lv-5{--lvc:var(--hl-lv-5)}
.hl-root .lv-6{--lvc:var(--hl-lv-6)}
.hl-root .lv-7{--lvc:var(--hl-lv-7)}
/* ── 短线 K 线图 ───────────────────────────────────────────────────────── */
.hl-kline{margin-top:12px;border:1px solid var(--dsw-alias-border-l,#E4E8ED);border-radius:12px;
  background:var(--dsw-alias-bg-layer-1,#fff);padding:9px 11px 6px;min-width:0}
.hl-kline-h{display:flex;align-items:center;gap:8px 12px;flex-wrap:wrap;margin-bottom:2px}
.hl-kline-t{font-size:12px;font-weight:600;color:var(--dsw-alias-label-secondary,#5A6472);white-space:nowrap}
.hl-kline-note{font-size:10.5px;color:var(--dsw-alias-label-tertiary,#8A929E)}
.hl-klegend{display:flex;align-items:center;gap:9px;flex-wrap:wrap;margin-left:auto}
.hl-klegend-item{display:inline-flex;align-items:center;gap:4px;font-size:10.5px;white-space:nowrap;
  color:var(--dsw-alias-label-tertiary,#8A929E)}
.hl-klegend-item i{display:inline-block;width:11px;height:2px;border-radius:1px;background:currentColor;flex:0 0 auto}
.hl-klegend-item.ma5{color:var(--hl-ma5)}
.hl-klegend-item.ma20{color:var(--hl-ma20)}
.hl-klegend-item.ma60{color:var(--hl-ma60)}
.hl-klegend-item.close{color:var(--hl-close)}
.hl-klegend-item.ma5 em,.hl-klegend-item.ma20 em,.hl-klegend-item.ma60 em{color:var(--dsw-alias-label-tertiary,#8A929E);font-style:normal;margin-left:3px}
.hl-kwin{display:inline-flex;gap:1px;padding:2px;border-radius:7px;background:var(--hl-inset);flex:0 0 auto}
.hl-kwin button{height:20px;padding:0 7px;border:0;border-radius:5px;background:transparent;cursor:pointer;
  font-family:inherit;font-size:10.5px;line-height:20px;color:var(--dsw-alias-label-tertiary,#8A929E);
  font-variant-numeric:tabular-nums;transition:background .14s,color .14s}
.hl-kwin button:hover{color:var(--dsw-alias-label-primary,#14161A)}
.hl-kwin button.on{background:var(--dsw-alias-bg-layer-1,#fff);color:var(--dsw-alias-label-primary,#14161A);
  font-weight:600;box-shadow:0 1px 2px rgba(16,24,40,.14)}
.hl-kline-svg{display:block;width:100%;height:auto;margin-top:2px;user-select:none}
.hl-kline-svg text{font-family:inherit;font-variant-numeric:tabular-nums}
.hl-k-grid{stroke:var(--hl-grid);stroke-width:1}
.hl-k-axis{fill:var(--dsw-alias-label-tertiary,#8A929E);font-size:9.5px}
.hl-k-date{fill:var(--dsw-alias-label-tertiary,#8A929E);font-size:9.5px}
.hl-k-up{stroke:var(--hl-up);fill:var(--hl-up)}
.hl-k-down{stroke:var(--hl-down);fill:var(--hl-down)}
.hl-k-body-close{stroke:var(--hl-up);fill:var(--hl-up)}
.hl-k-wick-close{stroke:var(--hl-up);fill:none}
.hl-k-down-line{stroke:var(--hl-down);fill:none}
.hl-k-close-line{stroke:var(--hl-close);fill:none;stroke-width:1.6;stroke-linejoin:round;stroke-linecap:round}
.hl-k-close-area{fill:var(--hl-close);opacity:.10}
.hl-k-ma{fill:none;stroke-width:1.25;stroke-linejoin:round;stroke-linecap:round;opacity:.92}
.hl-k-ma.ma5{stroke:var(--hl-ma5)}
.hl-k-ma.ma20{stroke:var(--hl-ma20)}
.hl-k-ma.ma60{stroke:var(--hl-ma60)}
.hl-k-vol{opacity:.5}
.hl-k-lv-line{stroke:var(--lvc);stroke-width:1;stroke-dasharray:3 3;opacity:.85}
.hl-k-lv-band{fill:var(--lvc);opacity:.12}
.hl-k-lv-edge{stroke:var(--lvc);stroke-width:1;opacity:.72}
.hl-k-lv-conn{stroke:var(--lvc);stroke-width:1;opacity:.48}
.hl-k-lv-tag-bg{fill:var(--lvc);opacity:.13}
.hl-k-lv-dot{fill:var(--lvc)}
.hl-k-lv-tag-t{fill:var(--lvc);font-size:9.5px;font-weight:600}
.hl-k-lv-tag-v{fill:var(--dsw-alias-label-primary,#14161A);font-size:10px;font-weight:600}
.hl-k-price{stroke:var(--dsw-alias-label-tertiary,#8A929E);stroke-width:1;stroke-dasharray:2 3;opacity:.7}
.hl-k-price-dot{fill:var(--dsw-alias-label-tertiary,#8A929E)}
.hl-k-hover{stroke:var(--dsw-alias-label-tertiary,#8A929E);stroke-width:1;stroke-dasharray:3 3;opacity:.6}
.hl-k-tip-bg{fill:var(--dsw-alias-bg-layer-2,#F2F4F7);stroke:var(--dsw-alias-border-l,#DCE0E6);stroke-width:1}
.hl-k-tip-t{fill:var(--dsw-alias-label-primary,#14161A);font-size:10px;font-weight:600}
.hl-k-tip-m{fill:var(--dsw-alias-label-secondary,#5A6472);font-size:9.5px}
.hl-k-tip-up{fill:var(--hl-up);font-size:10px;font-weight:600}
.hl-k-tip-down{fill:var(--hl-down);font-size:10px;font-weight:600}
.hl-k-hit{fill:transparent;cursor:crosshair}
.hl-plans{display:flex;flex-direction:column;gap:7px;margin-top:8px}
.hl-plan{padding:9px 11px;border-radius:9px;background:var(--hl-inset);
  border-left:3px solid var(--hl-track);font-size:12.5px}
.hl-plan.good{border-left-color:var(--hl-up)}
.hl-plan.warn{border-left-color:var(--hl-warn-line)}
.hl-plan-when{font-weight:600;margin-bottom:3px;color:var(--dsw-alias-label-primary,#14161A)}
.hl-plan-then{line-height:1.62;color:var(--dsw-alias-label-secondary,#5A6672)}
.hl-warn-line{margin-top:10px;padding:8px 11px;border-radius:8px;font-size:12px;line-height:1.6;
  background:var(--hl-warn-bg);border:1px solid var(--hl-warn-line);color:var(--hl-warn-fg)}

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
.hl-badge.up{background:rgba(192,57,43,.10);color:var(--hl-up);border:1px solid rgba(192,57,43,.22)}
.hl-badge.down{background:rgba(31,122,77,.10);color:var(--hl-down);border:1px solid rgba(31,122,77,.22)}

/* ── 状态块 ─────────────────────────────────────────────────────────────── */
.hl-empty{padding:34px 16px;text-align:center;color:var(--dsw-alias-label-tertiary,#8A929E);font-size:13px}
.hl-fail{margin:22px auto;max-width:520px;padding:16px 18px;border-radius:12px;
  background:var(--hl-bad-bg);border:1px solid var(--hl-bad-line);color:var(--hl-bad-fg)}
.hl-fail-title{font-size:13.5px;font-weight:600;margin-bottom:6px}
.hl-fail-body{font-size:12.5px;line-height:1.6;font-family:var(--hl-mono,ui-monospace,monospace);
  word-break:break-all;opacity:.92}
.hl-fail-hint{font-size:12px;line-height:1.6;margin-top:8px;opacity:.75}
.hl-fail .hl-btn{margin-top:12px}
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

/* ── 任务列表 ───────────────────────────────────────────────────────────────
   进行中与已完成分两段：上段答「刚才那单跑到哪了」，下段答「上次结论是什么」。
   两段的行高、按钮文案都不同，所以不复用 .hl-item。 */
.hl-sec{margin-top:14px}
.hl-sec-h{display:flex;align-items:center;gap:8px;margin-bottom:7px}
.hl-sec-t{font-size:11.5px;letter-spacing:.06em;font-weight:600;
  color:var(--dsw-alias-label-secondary,#5A6472)}
.hl-task{display:flex;align-items:center;gap:10px;padding:10px 12px;cursor:pointer;
  border:1px solid var(--dsw-alias-border-l,#E9EDF1);border-radius:11px;
  background:var(--dsw-alias-bg-layer-1,#fff);transition:background .16s,border-color .16s}
.hl-task:hover{background:var(--dsw-alias-bg-layer-2,#F6F8FA);border-color:var(--dsw-alias-label-tertiary,#8A929E)}
.hl-task.sel{border-color:var(--hl-run-line);background:var(--hl-run-bg)}
.hl-task-dot{width:7px;height:7px;border-radius:50%;flex:0 0 auto;background:var(--hl-ok-fg)}
.hl-task-dot.run{background:var(--hl-run-line);animation:hl-pulse 1.6s ease-in-out infinite}
.hl-task-dot.bad{background:var(--hl-bad-fg)}
.hl-task-main{min-width:0;flex:1 1 auto}
.hl-task-t{display:flex;align-items:center;gap:7px;font-size:12.5px;min-width:0}
.hl-task-code{font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;
  max-width:52%;font-variant-numeric:tabular-nums}
.hl-task-sub{font-size:11.5px;color:var(--dsw-alias-label-tertiary,#8A929E);
  margin-top:3px;line-height:1.5;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.hl-task-time{font-size:11.5px;flex:0 0 auto;font-variant-numeric:tabular-nums}
.hl-task-actions{display:flex;gap:8px;align-items:center;flex:0 0 auto}
/* 窄面板：一行放不下「代码 + 徽标 + 时间 + 两个按钮」。让主体占满第一行，
   按钮换到第二行靠右，比把它们压在代码上可读得多。 */
@media (max-width:640px){
  .hl-task{flex-wrap:wrap;row-gap:8px}
  .hl-task-main{flex:1 1 auto}
  .hl-task-t{flex-wrap:wrap}
  .hl-task-names{flex-wrap:wrap;max-width:100%}
  .hl-task-time{display:none}
  .hl-task-actions{flex:1 1 100%;justify-content:flex-end}
}

/* 分段切换：圆桌 / 短线。两类的节奏差得远（圆桌几分钟一单，短线一天十几单），
   混在一列里短线会把圆桌挤到看不见，所以先分类再看列表。 */
.hl-seg{display:inline-flex;gap:2px;padding:2px;border-radius:9px;margin-left:6px;
  background:var(--hl-inset);border:1px solid var(--dsw-alias-border-l,#E9EDF1)}
.hl-seg-btn{font-family:inherit;font-size:12px;line-height:1;padding:7px 11px;border-radius:7px;
  border:0;background:none;color:var(--dsw-alias-label-secondary,#5A6472);cursor:pointer;
  display:inline-flex;align-items:center;gap:6px;transition:background .16s,color .16s}
.hl-seg-btn:hover{color:var(--dsw-alias-label-primary,#14161A)}
.hl-seg-btn.on{background:var(--dsw-alias-bg-layer-1,#fff);color:var(--dsw-alias-label-primary,#14161A);
  font-weight:600;box-shadow:0 1px 2px rgba(20,22,26,.12)}
.hl-seg-n{font-size:10.5px;font-variant-numeric:tabular-nums;opacity:.6;font-weight:400}
/* 深色下 bg-layer-1 比轨道更暗，选中项会「陷下去」。换成一层浅色高光才像被选中。 */
body[data-ds-dark-theme] .hl-seg-btn.on,
html[data-hl-theme="dark"] .hl-seg-btn.on{background:rgba(255,255,255,.15)}
.hl-task-names{display:flex;align-items:baseline;gap:9px;min-width:0;overflow:hidden}
.hl-task-sym{display:inline-flex;align-items:baseline;gap:5px;min-width:0}
.hl-task-name{font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-width:0}
.hl-task-num{font-size:11.5px;font-variant-numeric:tabular-nums;flex:0 0 auto;
  color:var(--dsw-alias-label-tertiary,#8A929E)}
.hl-task-kind{font-size:10.5px;padding:1px 6px;border-radius:5px;flex:0 0 auto;
  background:var(--hl-inset);color:var(--dsw-alias-label-secondary,#5A6472)}

/* 当前标的 chip：原来只是「当前：000786」一行灰字，紧挨着按钮，看起来像输入框的残留。
   做成带 × 的 chip，才看得出「这是已选中的标的，能换掉」。 */
.hl-pick-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-top:9px}
.hl-codechip{display:inline-flex;align-items:center;gap:7px;padding:4px 5px 4px 10px;border-radius:8px;
  background:var(--hl-inset);border:1px solid var(--dsw-alias-border-l,#E9EDF1);
  font-size:12.5px;line-height:1.5}
.hl-codechip b{font-variant-numeric:tabular-nums;letter-spacing:.02em}
.hl-codechip em{font-style:normal;color:var(--dsw-alias-label-secondary,#5A6472)}
.hl-codechip-empty{padding:5px 10px;border-radius:8px;font-size:12px;
  border:1px dashed var(--dsw-alias-border-l,#E9EDF1);color:var(--dsw-alias-label-tertiary,#8A929E)}
.hl-chip-x{width:18px;height:18px;border-radius:5px;border:0;background:none;cursor:pointer;
  color:var(--dsw-alias-label-tertiary,#8A929E);font-size:13px;line-height:1;font-family:inherit;
  display:inline-flex;align-items:center;justify-content:center}
.hl-chip-x:hover{background:var(--dsw-alias-bg-layer-2,#F2F4F7);color:var(--dsw-alias-label-primary,#14161A)}

/* 分析中的占位：原来只有一句居中的灰字，下面一大片空白，像页面坏了。
   给一条进度条 + 三步说明 + 真实计时，用户才知道在等什么、还要等多久。 */
.hl-spinner{width:12px;height:12px;border-radius:50%;flex:0 0 auto;
  border:2px solid var(--hl-run-fg);border-top-color:transparent;animation:hl-spin .8s linear infinite}
@keyframes hl-spin{to{transform:rotate(360deg)}}
.hl-pending-h{display:flex;align-items:center;gap:9px}
.hl-pending-h h3{font-size:13.5px;font-weight:600;margin:0}
.hl-pending-bar{position:relative;height:3px;border-radius:2px;overflow:hidden;margin:13px 0 14px;
  background:var(--hl-inset)}
.hl-pending-bar i{position:absolute;top:0;left:-38%;width:38%;height:100%;border-radius:2px;
  background:var(--hl-run-fg);opacity:.75;animation:hl-slide 1.4s ease-in-out infinite}
@keyframes hl-slide{0%{left:-38%}100%{left:100%}}
.hl-pending-steps{display:flex;flex-direction:column;gap:7px}
.hl-pending-step{display:flex;align-items:flex-start;gap:8px;font-size:12px;line-height:1.5;
  color:var(--dsw-alias-label-secondary,#5A6472)}
.hl-pending-step i{width:5px;height:5px;border-radius:50%;margin-top:6px;flex:0 0 auto;
  background:var(--hl-run-fg);opacity:.35;animation:hl-dot 1.6s ease-in-out infinite}
.hl-pending-step:nth-child(2) i{animation-delay:.25s}
.hl-pending-step:nth-child(3) i{animation-delay:.5s}
@keyframes hl-dot{0%,100%{opacity:.28}50%{opacity:.85}}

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
        // 把真实地址和响应开头带上：不同失败（401 纯文本 / SPA 的 HTML / 代理页）
        // 只看「不是 JSON」是分不出来的。
        var error = new Error('接口未挂载（' + (opts.method || 'GET') + ' ' + base + path + ' 返回的不是 JSON：' + String(text).replace(/\s+/g, ' ').slice(0, 80) + '）')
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

/**
 * 面板接口的可用时机比前端的挂载晚一步：宿主先把界面渲染出来，
 * 插件的路由是随后异步注册的。首次打开时抢在注册前请求，拿回来的是前端的
 * index.html（不是 JSON）→ 报「接口未挂载」。等注册完再点一次重试就好——
 * 所以这里是时序问题，不该让用户去点重试。
 *
 * 只对 GET 重试：POST /analyze 这类重放一次就是重复提交。
 */
var API_RETRY_MAX = 8

function isTransient(error) {
  if (!error) return false
  if (error.retryOtherBase) return true
  return /Failed to fetch|NetworkError|Load failed|fetch/i.test(String(error.message || ''))
}

function api(path, options) {
  var opts = options || {}
  var budget = (opts.method || 'GET') === 'GET' ? API_RETRY_MAX : 0
  var attempt = 0

  function once() {
    return request(BASES[baseIndex], path, opts).catch(function (error) {
      if (error && error.retryOtherBase && baseIndex < BASES.length - 1) {
        baseIndex += 1
        return request(BASES[baseIndex], path, opts)
      }
      throw error
    })
  }

  function loop() {
    return once().catch(function (error) {
      if (attempt >= budget || !isTransient(error)) throw error
      attempt += 1
      // 100 → 200 → 400 → 800 → 1000 封顶，8 次累计约 6.3 秒，够覆盖插件激活的窗口
      var delay = Math.min(100 * Math.pow(2, attempt - 1), 1000)
      return new Promise(function (resolve) { setTimeout(resolve, delay) }).then(function () {
        // 通道可能刚挂上：退回第一条通道重新问，别把「上次只有第二条活着」记一辈子
        baseIndex = 0
        return loop()
      })
    })
  }

  return loop()
}

/**
 * 数字格式化：接口给的是原始浮点（-0.46591899999999997），直接拼进界面会露出浮点尾巴。
 * 统一按位数截断并去掉无意义的尾零——1500.00 显示成 1500，1.20 显示成 1.2。
 */
function fmtNum(value, digits) {
  if (value === null || value === undefined || !isFinite(value)) return '—'
  var d = digits === undefined ? 2 : digits
  return Number(value).toFixed(d).replace(/\.0+$/, '').replace(/(\.\d*?)0+$/, '$1')
}

function fmtPct(value, digits) {
  if (value === null || value === undefined || !isFinite(value)) return '—'
  var text = fmtNum(value, digits === undefined ? 2 : digits)
  return (value > 0 ? '+' : '') + text + '%'
}

function fmtTime(iso) {  if (!iso) return '—'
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

/* ── 标的输入：搜索联想 + 已选标签 ─────────────────────────────────── */

/**
 * 从输入框文本里认出标的。持仓模式是一行一只（`600519 茅台 30% +5.2`），
 * 也允许一行写多只（`600519 000858`），所以先按行认领头的代码，再补一遍纯代码 token。
 */
function parseSymbols(text) {
  var out = []
  var seen = {}
  function push(code, rest) {
    if (seen[code]) return
    seen[code] = true
    out.push({ code: code, rest: rest || '' })
  }
  String(text || '').split(/\n/).forEach(function (line) {
    var head = line.match(/^\s*(\d{5,6})\b\s*(.*)$/)
    if (head) {
      push(head[1], head[2].trim())
      line = line.replace(head[0], '')
    }
    line.trim().split(/\s+/).forEach(function (token) {
      if (/^\d{5,6}$/.test(token)) push(token, '')
    })
  })
  return out
}

function removeSymbol(text, code) {
  return String(text || '')
    .split(/\n/)
    .filter(function (line) { return line.indexOf(code) < 0 })
    .join('\n')
}

function SymbolSearch(props) {
  var qState = useState('')
  var q = qState[0]
  var setQ = qState[1]
  var hitsState = useState([])
  var hits = hitsState[0]
  var setHits = hitsState[1]
  var openState = useState(false)
  var open = openState[0]
  var setOpen = openState[1]
  var cursorState = useState(0)
  var cursor = cursorState[0]
  var setCursor = cursorState[1]
  var busyState = useState(false)
  var busy = busyState[0]
  var setBusy = busyState[1]

  // 输入防抖 220ms：一边打字一边打接口，宿主那边搜索是要走远端的。
  useEffect(function () {
    var kw = q.trim()
    if (kw === '') {
      setHits([])
      setBusy(false)
      return undefined
    }
    var alive = true
    setBusy(true)
    var timer = setTimeout(function () {
      api('/search?q=' + encodeURIComponent(kw))
        .then(function (value) {
          if (!alive) return
          setHits(value || [])
          setCursor(0)
          setBusy(false)
        })
        .catch(function () {
          if (!alive) return
          setHits([])
          setBusy(false)
        })
    }, 220)
    return function () {
      alive = false
      clearTimeout(timer)
    }
  }, [q])

  function pick(hit) {
    props.onPick(hit)
    setQ('')
    setHits([])
    setOpen(false)
  }

  return h('div', { className: 'hl-search' },
    h('input', {
      className: 'hl-input',
      value: q,
      placeholder: '搜代码或名称：600519 / 00700 / 茅台（↑↓ 选，回车确认）',
      spellCheck: false,
      onFocus: function () { setOpen(true) },
      onBlur: function () { setTimeout(function () { setOpen(false) }, 120) },
      onChange: function (event) { setQ(event.target.value); setOpen(true) },
      onKeyDown: function (event) {
        if (event.key === 'ArrowDown') {
          event.preventDefault()
          setCursor(Math.min(cursor + 1, Math.max(hits.length - 1, 0)))
        } else if (event.key === 'ArrowUp') {
          event.preventDefault()
          setCursor(Math.max(cursor - 1, 0))
        } else if (event.key === 'Enter') {
          if (hits[cursor]) {
            event.preventDefault()
            pick(hits[cursor])
          }
        } else if (event.key === 'Escape') {
          setOpen(false)
        }
      },
    }),
    open && q.trim() !== ''
      ? h('div', { className: 'hl-suggest' },
          hits.length === 0
            ? h('div', { className: 'hl-suggest-empty' }, busy ? '搜索中…' : '没有匹配，A 股 6 位 / 港股 5 位代码')
            : hits.map(function (hit, index) {
                return h('div', {
                  key: 'hit-' + hit.code,
                  className: 'hl-suggest-item' + (index === cursor ? ' on' : ''),
                  onMouseDown: function (event) { event.preventDefault(); pick(hit) },
                  onMouseEnter: function () { setCursor(index) },
                },
                h('span', { className: 'hl-suggest-code' }, hit.code),
                h('span', null, hit.name),
                h('span', { className: 'hl-suggest-mkt' }, hit.market || ''))
              }))
      : null,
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
  var focus = props.focus
  var recent = props.recent || []
  var onRemoveRecent = props.onRemoveRecent

  var selected = form.masters
  var running = activeRun && activeRun.status === 'running'

  /**
   * 从「任务」页点进来时，把对应报告滚到视野里。
   *
   * 论股页顶部是输入卡，报告在下面——只切 tab 不滚动，用户看到的还是输入框，
   * 等于「跳转了但没看到成果」。等 activeRun 落到位（异步取回）再滚，
   * 否则锚点还不存在。同一个 id 只滚一次，跑完刷新不打断阅读。
   */
  useEffect(function () {
    if (!focus) return
    if (!activeRun || activeRun.id !== focus.id) return
    var node = document.getElementById('hl-run-anchor')
    if (node && node.scrollIntoView) node.scrollIntoView({ block: 'start', behavior: 'smooth' })
  }, [focus && focus.at, activeRun && activeRun.id])

  // 选人区默认展开：它原本排在「开始论股」之后，用户点完按钮才发现有得选。
  // 现在挪到按钮前面并默认展开，展开态用紧凑排版，不至于把按钮顶出首屏。
  var openState = useState(true)
  var open = openState[0]
  var setOpen = openState[1]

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

  var mastersCount = (masters || []).length

  /**
   * 用函数式 setForm：连点两位大师时，两次 click 拿到的是同一份旧 form，
   * 后一次会把前一次的选择盖掉——表现成「点了没反应 / 只能选一位」。
   */
  function toggleMaster(slug) {
    setForm(function (prev) {
      var current = prev.masters || []
      if (current.indexOf(slug) >= 0) {
        return Object.assign({}, prev, { masters: current.filter(function (item) { return item !== slug }) })
      }
      if (current.length >= MAX_MASTERS) return prev
      return Object.assign({}, prev, { masters: current.concat([slug]) })
    })
  }

  var picked = useMemo(function () { return parseSymbols(form.input) }, [form.input])

  // 示例只抽一次：每敲一个字都重抽会让 placeholder 抖动（虽然它只在空输入时可见）。
  var sample = useMemo(function () { return sampleA50(3).join('\n') }, [])

  function addSymbol(hit) {
    var line = hit.code + ' ' + hit.name
    setForm(function (prev) {
      var current = String(prev.input || '').replace(/\s+$/, '')
      return Object.assign({}, prev, { input: current === '' ? line : current + '\n' + line })
    })
  }

  function removeCode(code) {
    setForm(function (prev) {
      return Object.assign({}, prev, { input: removeSymbol(prev.input, code) })
    })
  }

  return h('div', null,
    h('div', { className: 'hl-card' },
      h('div', { className: 'hl-card-h' },
        h('h3', { className: 'hl-card-t' }, '输入标的'),
        h('p', { className: 'hl-card-sub' }, '单股写 600519；多只空格分隔；持仓每行一只，可带占比与浮盈亏（如 600519 30% +5.2%）'),
      ),
      h(SymbolSearch, { onPick: addSymbol }),
      // 最近诊股放在搜索框下、输入框上：这是「先想好要论哪只」的位置，
      // 点一下等于手写一行 000786 北新建材，不用再打字。已在输入里的不重复加。
      h(RecentStocks, {
        items: recent,
        compact: true,
        onUse: function (item) {
          var exists = parseSymbols(form.input).some(function (picked) { return picked.code === item.code })
          if (!exists) addSymbol({ code: item.code, name: item.name || item.code })
        },
        onRemove: onRemoveRecent,
      }),
      h('textarea', {
        className: 'hl-area',
        value: form.input,
        placeholder: sample,
        onChange: function (event) { setForm(Object.assign({}, form, { input: event.target.value })) },
        spellCheck: false,
      }),
      picked.length > 0
        ? h('div', { className: 'hl-picked' },
            picked.map(function (item) {
              return h('span', { key: 'pick-' + item.code, className: 'hl-picked-item' },
                h('span', null, item.code),
                item.rest ? h('span', { className: 'sub' }, item.rest) : null,
                h('button', {
                  title: '移除',
                  onClick: function () { removeCode(item.code) },
                }, '×'))
            }),
            h('span', { className: 'hl-mut', style: { fontSize: 11.5, alignSelf: 'center' } },
              '共 ' + picked.length + ' 只'))
        : null,
      h('div', { className: 'hl-picker' },
        h('div', { className: 'hl-picker-h' },
          h('span', { className: 'hl-picker-t' }, '选大师'),
          h('span', { className: 'hl-mut', style: { fontSize: 11.5 } },
            selected.length + '/' + MAX_MASTERS +
            (selected.length === 0 ? ' 不选则跳过圆桌，由研究经理按分歧点挑' : ' 已选，再点一次取消')),
          h('button', {
            className: 'hl-btn sm ghost',
            style: { marginLeft: 'auto' },
            onClick: function () { setOpen(!open) },
          }, open ? '收起' : '展开 ' + mastersCount + ' 位'),
        ),

        selected.length > 0 && !open
          ? h('div', { className: 'hl-masters', style: { marginTop: 6 } },
              selected.map(function (slug) {
                var meta = null
                ;(masters || []).forEach(function (item) { if (item.slug === slug) meta = item })
                return h('div', {
                  key: 'sel-' + slug,
                  className: 'hl-chip on',
                  title: '点一下移除',
                  onClick: function () { toggleMaster(slug) },
                }, h('span', { className: 'hl-dot' }), meta ? meta.name : slug)
              }))
          : null,

        open
          ? bySchool.order.map(function (school) {
              return h('div', { key: 'school-' + school, className: 'hl-picker-grp' },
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
            })
          : null,
      ),

      h('div', { style: { display: 'flex', gap: 8, marginTop: 12, alignItems: 'center', flexWrap: 'wrap' } },
        h('button', {
          className: 'hl-btn primary',
          disabled: submitting || running || form.input.trim() === '',
          onClick: onStart,
        }, running ? '正在论股…' : submitting ? '提交中…' : '开始论股'),
        h('span', { className: 'hl-mut', style: { fontSize: 12 } },
          selected.length === 0 ? '跳过圆桌，只跑分析师与风控' : '圆桌 ' + selected.length + ' 位，约 1–5 分钟'),
        error ? h('span', { className: 'hl-err', style: { margin: 0, flex: '1 1 100%' } }, error) : null,
      ),

    ),

    activeRun
      ? h('div', {
          id: 'hl-run-anchor',
          className: 'hl-card',
          // 吸顶留白：滚到锚点时卡片标题不要贴着面板顶边。
          style: { scrollMarginTop: 8 },
        },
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

/** 任务分类。老记录没有 kind 字段，按 mode 推断——短线是 mode:'short'。 */
function runKind(run) {
  if (run && (run.kind === 'short' || run.kind === 'roundtable')) return run.kind
  return run && run.mode === 'short' ? 'short' : 'roundtable'
}

function TasksTab(props) {
  var runs = props.runs
  var loading = props.loading
  var currentId = props.currentId
  var onOpen = props.onOpen
  var onDelete = props.onDelete
  var onReload = props.onReload

  // null 表示「跟随最近一条」：刚跑完短线进来，第一眼就该看见短线的成果，
  // 而不是先看到半个月前的圆桌、再去想「我刚跑的那条呢」。
  var picked = useState(null)
  var pickedKind = picked[0]
  var setPickedKind = picked[1]

  if (loading) return h('div', { className: 'hl-empty' }, '加载中…')

  var all = runs || []
  var round = all.filter(function (run) { return runKind(run) === 'roundtable' })
  var short = all.filter(function (run) { return runKind(run) === 'short' })
  var kind = pickedKind || (all.length > 0 ? runKind(all[0]) : 'roundtable')
  var current = kind === 'short' ? short : round

  var live = current.filter(function (run) {
    return run.status === 'running' || run.status === 'pending'
  })
  var finished = current.filter(function (run) {
    return run.status !== 'running' && run.status !== 'pending'
  })

  function segBtn(id, text, count) {
    return h('button', {
      key: 'seg-' + id,
      className: 'hl-seg-btn' + (kind === id ? ' on' : ''),
      onClick: function () { setPickedKind(id) },
    }, text, h('span', { className: 'hl-seg-n' }, String(count)))
  }

  function rows(list) {
    return h('div', { className: 'hl-list' }, list.map(function (run) {
      return h(RunItem, {
        key: 'run-' + run.id,
        run: run,
        current: run.id === currentId,
        onOpen: onOpen,
        onDelete: onDelete,
      })
    }))
  }

  var hint = kind === 'short'
    ? '短线每跑一次都会存一份当时的报告，点开就是那天那张卡，不会重新取数。'
    : '进行中的任务每 3 秒自动刷新；切到别的页面也不会中断，跑完会自动落到下面。'

  return h('div', null,
    h('div', { className: 'hl-card-h' },
      h('h3', { className: 'hl-card-t' }, '任务'),
      h('div', { className: 'hl-seg' },
        segBtn('roundtable', '圆桌', round.length),
        segBtn('short', '短线', short.length),
      ),
      h('button', { className: 'hl-btn sm', style: { marginLeft: 'auto' }, onClick: onReload }, '刷新'),
    ),

    current.length === 0
      ? h(Empty, {
          title: kind === 'short' ? '还没有短线记录' : '还没有圆桌记录',
          hint: kind === 'short'
            ? '去「短线」搜一只票，带 AI 解读跑完会自动存一条'
            : '去「论股」跑一次，结果会存在本机',
        })
      : h('div', null,
          // 进行中永远排在本类最上面：点开任务页第一个想知道的就是「刚才那单跑到哪了」。
          live.length > 0
            ? h('div', { className: 'hl-sec' },
                h('div', { className: 'hl-sec-h' },
                  h('span', { className: 'hl-sec-t' }, '正在跑'),
                  h('span', { className: 'hl-badge warn' }, live.length + ' 条'),
                ),
                rows(live),
              )
            : null,
          finished.length > 0
            ? h('div', { className: 'hl-sec' },
                live.length > 0
                  ? h('div', { className: 'hl-sec-h' },
                      h('span', { className: 'hl-sec-t' }, '已完成'),
                      h('span', { className: 'hl-badge' }, finished.length + ' 条'),
                    )
                  : null,
                rows(finished),
              )
            : null,
          h('p', { className: 'hl-card-sub', style: { marginTop: 12 } }, hint),
        ),
  )
}

/**
 * 一条任务。
 *
 * 进行中和已完成是两种不同的东西，外观就要分开：进行中给进度（当前阶段），
 * 已完成给结论摘要 + 「查看成果」——点一下直接跳到论股页对应报告，
 * 而不是把用户丢在列表里自己找。
 */
function RunItem(props) {
  var run = props.run
  var running = run.status === 'running' || run.status === 'pending'
  var failed = run.status === 'failed'
  // 名称与代码都要露出来：只给名字认不出是哪只票，只给代码又等于没有名字。
  // 历史记录里 names 存的就是代码本身（那时还没取到行情），这种情况只显示一次代码。
  var isShort = runKind(run) === 'short'
  var codes = run.codes || []
  var names = run.names || []
  var shown = codes.slice(0, 2)
  var targets = shown.map(function (code, index) {
    var name = String(names[index] || '').trim()
    var known = name !== '' && name !== code
    return h('span', { key: 'sym-' + code, className: 'hl-task-sym' },
      known ? h('span', { className: 'hl-task-name' }, name) : null,
      h('span', { className: 'hl-task-num' }, code),
    )
  })
  if (codes.length > shown.length) {
    targets.push(h('span', { key: 'sym-more', className: 'hl-task-num' }, '等 ' + codes.length + ' 只'))
  }

  // 摘要里带 markdown 记号（#、**、- ），列表里只留一句话，去掉符号。
  var brief = String(run.summary || '')
    .replace(/[#*_>`|]/g, '')
    .replace(/\s+/g, ' ')
    .trim()

  var sub = running
    ? (run.stage ? '正在进行：' + run.stage : '排队中，还没开始调用模型')
    : failed
      ? '中途失败，点开看在哪个阶段停住'
      : (brief !== '' ? brief.slice(0, 76) : '已完成，点开看完整报告')

  return h('div', {
    className: 'hl-task' + (run.id === props.current ? ' sel' : ''),
    onClick: function () { props.onOpen(run.id) },
  },
    h('span', { className: 'hl-task-dot ' + (running ? 'run' : failed ? 'bad' : 'ok') }),
    h('div', { className: 'hl-task-main' },
      h('div', { className: 'hl-task-t' },
        h('span', { className: 'hl-task-names' }, targets.length > 0 ? targets : '—'),
        h('span', { className: 'hl-task-kind' }, isShort ? '短线' : '圆桌'),
        h('span', { className: 'hl-badge ' + (running ? 'warn' : failed ? 'bad' : 'ok') },
          running ? '进行中' : failed ? '失败' : '已完成'),
      ),
      h('div', { className: 'hl-task-sub' }, sub),
    ),
    h('span', { className: 'hl-mut hl-task-time' }, fmtTime(run.createdAt)),
    h('div', { className: 'hl-task-actions' },
      h('button', {
        className: 'hl-btn sm cta',
        onClick: function (event) { event.stopPropagation(); props.onOpen(run.id) },
      }, running ? '查看进度 →' : failed ? '看失败原因 →' : isShort ? '查看报告 →' : '查看成果 →'),
      h('button', {
        className: 'hl-btn sm danger',
        onClick: function (event) { event.stopPropagation(); props.onDelete(run.id) },
      }, '删除'),
    ),
  )
}

/**
 * AI 解读卡片。
 *
 * 文本来自模型的固定模板（结论 / 为什么不按另一条看 / 周期谁说了算 / 什么情况算我错），
 * 这里只做轻排版：把 `xx：` 开头的行提成小标题，`- ` 开头的行排成列表。
 * 不做 markdown 解析器——模板是我们自己定的，多引入一层解析只会多一种出错方式。
 */
var AI_SECTIONS = ['结论', '为什么不按另一条看', '周期谁说了算', '什么情况算我错']
// 旧版本存下来的解读是五节复述，任务里回看时仍要能提标题，否则整段落成一坨纯文本。
var AI_LEGACY_SECTIONS = ['事实数据', '规则判断', '关键价位', '后续触发', '规则口径']
var AI_RENDER_SECTIONS = AI_SECTIONS.concat(AI_LEGACY_SECTIONS)

/**
 * 小节标题归一化。
 *
 * 提示词已经禁止 Markdown，但模型仍可能写成 `**结论**`、`## 结论`、`结论:`。
 * 一旦格式漂了，分节识别整段失效——标题渲染不出来、结论条也取不到，
 * 用户看到的就是一坨没有结构的文字。这里在解析前先统一成「名称：正文」，
 * 让排版层只面对一种格式。
 */
function normalizeAiText(text) {
  return String(text || '')
    .split('\n')
    .map(function (raw) {
      var line = String(raw).trim()
      if (line === '') return ''
      var stripped = line.replace(/^(?:#{1,6}\s*|[\*_]{2}\s*)/, '')
      for (var i = 0; i < AI_RENDER_SECTIONS.length; i += 1) {
        var name = AI_RENDER_SECTIONS[i]
        if (stripped.indexOf(name) !== 0) continue
        var rest = stripped.slice(name.length).replace(/^[\*_\s]*[:：]?[\s\*_]*/, '')
        return name + '：' + rest
      }
      return stripped
    })
    .join('\n')
}

function renderAiText(rawText) {
  var text = normalizeAiText(rawText)
  var blocks = []
  var list = []
  var key = 0
  function flush() {
    if (list.length === 0) return
    blocks.push(h('ul', { key: 'ul-' + key, className: 'hl-ai-list' }, list.slice()))
    list = []
    key += 1
  }
  String(text || '').split('\n').forEach(function (raw) {
    var line = raw.trim()
    if (line === '') { flush(); return }
    var isSection = AI_RENDER_SECTIONS.some(function (name) {
      return line.indexOf(name + '：') === 0 || line === name + '：'
    })
    if (isSection) {
      flush()
      var name = line.slice(0, line.indexOf('：'))
      var rest = line.slice(line.indexOf('：') + 1).trim()
      blocks.push(h('div', { key: 'h-' + key, className: 'hl-ai-h' }, name))
      key += 1
      if (rest !== '') blocks.push(h('p', { key: 'p-' + key, className: 'hl-ai-p' }, rest))
      key += 1
      return
    }
    if (line.indexOf('- ') === 0 || line.indexOf('· ') === 0) {
      list.push(h('li', { key: 'li-' + key }, line.slice(2)))
      key += 1
      return
    }
    flush()
    blocks.push(h('p', { key: 'p-' + key, className: 'hl-ai-p' }, line))
    key += 1
  })
  flush()
  return blocks
}

function AiCard(props) {
  var ai = props.ai
  var isAi = ai.source === 'ai'
  var title = isAi ? 'AI 解读' : '规则解读'
  var badge = isAi ? '模型生成' : '模型不可用，规则兜底'
  return h('div', { className: 'hl-card' },
    h('div', { className: 'hl-card-h' },
      h('h3', { className: 'hl-card-t' }, title),
      h('span', { className: 'hl-badge ' + (isAi ? 'ok' : 'warn') }, badge),
      ai.model ? h('span', { className: 'hl-mono hl-mut', style: { fontSize: 11.5 } }, ai.model) : null,
      ai.ms ? h('span', { className: 'hl-mut', style: { marginLeft: 'auto', fontSize: 11.5 } }, '耗时 ' + Math.round(ai.ms / 1000) + ' 秒') : null,
    ),
    isAi ? null : h('p', { className: 'hl-card-sub' },
      (ai.error || '宿主没有可用模型') + '——下面是按同一套四节口径用规则推的裁决，不含推测。'),
    ai.truncated ? h('div', { className: 'hl-warn-line' }, '模型输出被长度上限截断，末尾可能不完整') : null,
    h('div', { className: 'hl-ai-body' }, renderAiText(ai.text)),
  )
}

/** 取某一节的正文：支持「结论：内容」同行，也支持正文另起一行。 */
function aiSectionText(rawText, name) {
  var lines = normalizeAiText(rawText).split('\n')
  for (var i = 0; i < lines.length; i += 1) {
    var line = lines[i].trim()
    if (line.indexOf(name + '：') === 0) {
      var rest = line.slice(name.length + 1).trim()
      if (rest !== '') return rest
      var next = []
      for (var j = i + 1; j < lines.length; j += 1) {
        var item = lines[j].trim()
        if (item === '') break
        next.push(item)
      }
      return next.join(' ')
    }
    if (line.indexOf(name + ':') === 0) {
      var rest2 = line.slice(name.length + 1).trim()
      if (rest2 !== '') return rest2
    }
  }
  return ''
}

/**
 * 结论条。
 *
 * 为什么要有：规则卡四行 badge 是并列的，互相打架时（位置显示绿、趋势显示红）用户不知道该信谁。
 * 把裁决过的那一句提到价格下面，让「现在该按什么假设看」在第一屏就能读到。
 *
 * 默认全展开、不做收起：这段一共两三行，收起后省下的高度还不如多出的那次点击。
 * 用户来这里就是为了知道「为什么」，藏起来等于让它退化成第二张规则卡。
 */
function AiLead(props) {
  var ai = props.ai || {}
  var isAi = ai.source === 'ai'
  var conclusion = aiSectionText(ai.text, '结论')
  if (conclusion === '') return null
  var why = aiSectionText(ai.text, '为什么不按另一条看')
  var wrong = aiSectionText(ai.text, '什么情况算我错')
  return h('div', { className: 'hl-lead' },
    h('div', { className: 'hl-lead-row' },
      h('span', { className: 'hl-lead-tag' + (isAi ? '' : ' warn') }, isAi ? 'AI 结论' : '规则结论'),
      h('span', { className: 'hl-lead-text' }, conclusion),
    ),
    why ? h('p', { className: 'hl-lead-why' }, why) : null,
    wrong ? h('p', { className: 'hl-lead-why hl-lead-wrong' }, '失效条件：' + wrong) : null,
  )
}

/* ── 短线 tab ─────────────────────────────────────────────────────────── */

/**
 * 「最近诊股」。
 *
 * 记的是入口，不是成果：只留代码、名称和上次看到的价格，完整报告在「任务」页。
 * 空列表整块不渲染——新用户不该先看到一个空盒子，那只会让人怀疑是不是坏了。
 *
 * 两处共用同一个组件，点击行为由父级决定：
 *   短线 tab：直接按这只票重跑（含 AI）
 *   论股 tab：往输入框追加一行「000786 北新建材」，已在输入里就不重复加
 */
function RecentStocks(props) {
  var items = props.items || []
  if (items.length === 0) return null
  var compact = props.compact === true
  return h('div', { className: 'hl-recent' + (compact ? ' compact' : '') },
    h('div', { className: 'hl-recent-h' },
      h('span', { className: 'hl-recent-t' }, '最近诊股'),
      h('span', { className: 'hl-mut', style: { fontSize: 11 } },
        compact ? '点一下加到输入框' : '点一下重新分析'),
    ),
    h('div', { className: 'hl-recent-list' },
      items.map(function (item) {
        var pctClass = item.changePct === null || item.changePct === undefined ? '' : item.changePct >= 0 ? 'up' : 'down'
        return h('div', {
          key: 'recent-' + item.code,
          className: 'hl-recent-item',
          title: (item.asOf ? '数据截至 ' + item.asOf : '') + (item.at ? '　最近查看 ' + fmtTime(item.at) : ''),
          onClick: function () { props.onUse && props.onUse(item) },
        },
        h('span', { className: 'hl-recent-code' }, item.code),
        item.name ? h('span', { className: 'hl-recent-name' }, item.name) : null,
        (item.kinds || []).map(function (kind) {
          return h('span', { key: 'k-' + kind, className: 'hl-recent-kind' }, kind === 'short' ? '短线' : '论股')
        }),
        item.price === null || item.price === undefined
          ? null
          : h('span', { className: 'hl-recent-pct ' + pctClass }, fmtNum(item.price, item.price >= 100 ? 2 : 2)),
        item.changePct === null || item.changePct === undefined
          ? null
          : h('span', { className: 'hl-recent-pct ' + pctClass }, fmtPct(item.changePct)),
        h('button', {
          className: 'hl-recent-x',
          title: '从列表里移除',
          onClick: function (event) {
            event.stopPropagation()
            props.onRemove && props.onRemove(item.code)
          },
        }, '×'),
        )
      }),
    ),
  )
}

var TONE_CLASS = { good: 'ok', warn: 'warn', neutral: '' }

/* ── 短线 K 线图 ─────────────────────────────────────────────────────────
   一张图把「趋势 / 位置 / 关键价位」放到同一个价格坐标里：
     · 主图：蜡烛（缺 OHLC 时退回收盘价折线并标注）/ MA5·20·60 / 现价虚线
     · 副图：成交量柱（数据源不含量就不画，不猜）
     · 关键价位：按后端算好的区间带（zones）画——单个价位是一条虚线 + 标签；
       相距 ≤ 当前窗口振幅 5% 的多个价位收成一条「密集区」带（半透明色带 + 上下沿实线 + 两行标签：
       方向/密集区 + 低价–高价），颜色与下方「关键价位」卡一一对应（第 i 个区间用 .lv-(i % 8)）；
       窗口切换时 zones 由 ShortTab 按当前窗口从 zoneSets 里换成对应那份
   标签列仍做纵向避让（不同高度的标签按自身高度排），带子被挤开时用细引线连回带心。
   宽度用 ResizeObserver 实测，窄面板按实际像素重排，文字不会被整体缩小。 */

var LV_COLORS = 8
var K_WINDOWS = [30, 60, 120]

/** 统一区间带结构：新报告直接用 zones；旧记录只有 levels 时一个价位一个区，照旧能看。 */
function zoneList(zones, levels) {
  if (Array.isArray(zones) && zones.length > 0) {
    return zones.filter(function (zone) { return zone && typeof zone.low === 'number' && typeof zone.high === 'number' })
  }
  return (levels || []).filter(function (item) { return item && typeof item.value === 'number' }).map(function (item) {
    return { low: item.value, high: item.value, kind: item.kind, label: item.label, note: null, members: [item] }
  })
}

/** 取当前窗口的区间带与合并口径：后端按窗口振幅分别算好 zoneSets，旧记录没有时退回 zones/levels。 */
function zonePick(data, count) {
  var sets = data && data.zoneSets
  if (sets && typeof sets === 'object') {
    var set = sets[String(count)]
    if (set && Array.isArray(set.zones) && set.zones.length > 0) {
      return { zones: zoneList(set.zones, null), meta: set }
    }
  }
  return { zones: zoneList(data && data.zones, data && data.levels), meta: null }
}

function zoneIsBand(zone) {
  return !!(zone.members && zone.members.length > 1) || zone.high - zone.low > 1e-9
}

/** 距现价百分比：带在现价上方取低沿、下方取高沿（最近的那条边）；带内返回 inside。 */
function zoneGap(zone, price) {
  if (typeof price !== 'number' || !isFinite(price) || price <= 0) return null
  if (price < zone.low) return { pct: ((zone.low - price) / price) * 100, inside: false }
  if (price > zone.high) return { pct: ((zone.high - price) / price) * 100, inside: false }
  return { pct: 0, inside: true }
}

var ZONE_KIND_TEXT = { support: '支撑', resistance: '压力', contested: '争夺', reference: '参考' }

function kTextPx(text, size) {
  var width = 0
  for (var i = 0; i < text.length; i += 1) {
    width += text.charCodeAt(i) > 255 ? size : size * 0.58
  }
  return width
}

function kClip(text, maxPx, size) {
  if (kTextPx(text, size) <= maxPx) return text
  var out = text
  while (out.length > 1 && kTextPx(out + '…', size) > maxPx) out = out.slice(0, -1)
  return out + '…'
}

/** 价格格式化：固定小数位（轴刻度与标签对齐用），缺值给破折号。 */
function kFmt(value, digits) {
  if (value === null || value === undefined || !isFinite(value)) return '—'
  return Number(value).toFixed(digits)
}

function KlineChart(props) {
  var kline = props.kline || {}
  var bars = kline.bars || []
  var mode = kline.mode === 'ohlc' ? 'ohlc' : 'close'
  var zones = zoneList(props.zones, props.levels)
  var price = typeof props.price === 'number' ? props.price : null
  var digits = props.code && /^\d{5}$/.test(String(props.code)) ? 3 : 2
  var avail = bars.length

  var boxRef = useRef(null)
  var widthPair = useState(680)
  var width = widthPair[0]
  var setWidth = widthPair[1]
  // 窗口可由外层控制（ShortTab 要让下方价位列表跟着同一个窗口走）；单独用组件时自己管状态
  var winPair = useState(60)
  var win = typeof props.win === 'number' ? props.win : winPair[0]
  var setWin = typeof props.onWinChange === 'function' ? props.onWinChange : winPair[1]
  var hoverPair = useState(-1)
  var hover = hoverPair[0]
  var setHover = hoverPair[1]

  useEffect(function () {
    var node = boxRef.current
    if (!node || typeof ResizeObserver === 'undefined') return undefined
    var observer = new ResizeObserver(function (entries) {
      var entry = entries && entries[0]
      var next = entry ? Math.round(entry.contentRect.width) : 0
      if (next < 240) return
      setWidth(function (prev) { return Math.abs(prev - next) > 3 ? next : prev })
    })
    observer.observe(node)
    return function () { observer.disconnect() }
  }, [])

  if (avail === 0) return null

  var count = Math.max(1, Math.min(win, avail))
  var slice = bars.slice(avail - count)
  var W = Math.max(260, Math.min(1080, width))
  var compact = W < 440
  var mainH = compact ? 176 : 208
  var padT = 6
  var hasVol = false
  var vi = 0
  for (vi = 0; vi < slice.length; vi += 1) {
    if (typeof slice[vi].volume === 'number' && slice[vi].volume > 0) { hasVol = true; break }
  }
  var volH = hasVol ? (compact ? 38 : 46) : 0
  var volGap = hasVol ? 8 : 0
  var dateH = 17
  // 标签列宽度按窗口分档：宽屏给「密集区 + 低价–高价」两行留足位置，极窄只留数值
  var tagW = W >= 600 ? 146 : W >= 470 ? 132 : 88
  var plotX0 = compact ? 46 : 50
  var plotX1 = W - tagW - 4
  var plotW = Math.max(40, plotX1 - plotX0)
  var mainBottom = padT + mainH
  var volTop = mainBottom + volGap
  var volBottom = volTop + volH
  var bottom = hasVol ? volBottom : mainBottom
  var H = bottom + dateH
  var step = plotW / count
  var bodyW = Math.max(1, Math.min(14, step * 0.62))

  function xOf(index) { return plotX0 + step * (index + 0.5) }

  // 价格范围：把可见 K 线、全部关键价位与现价都包进去，保证每条压力/支撑线都在图内
  var lo = Infinity
  var hi = -Infinity
  slice.forEach(function (bar) {
    var top = typeof bar.high === 'number' ? bar.high : bar.close
    var bot = typeof bar.low === 'number' ? bar.low : bar.close
    if (typeof top === 'number' && isFinite(top)) hi = Math.max(hi, top)
    if (typeof bot === 'number' && isFinite(bot)) lo = Math.min(lo, bot)
  })
  zones.forEach(function (zone) { hi = Math.max(hi, zone.high); lo = Math.min(lo, zone.low) })
  if (price !== null) { hi = Math.max(hi, price); lo = Math.min(lo, price) }
  if (!isFinite(lo) || !isFinite(hi) || hi <= lo) {
    var base = isFinite(hi) && hi > 0 ? hi : 1
    lo = base * 0.96
    hi = base * 1.04
  }
  var padY = (hi - lo) * 0.055
  lo -= padY
  hi += padY
  function yOf(value) { return padT + ((hi - value) / (hi - lo)) * mainH }

  // 横向网格 + 左侧价格刻度
  var gridNodes = []
  for (var gi = 0; gi < 4; gi += 1) {
    var gy = padT + mainH * ((gi + 0.5) / 4)
    var gv = hi - ((gy - padT) / mainH) * (hi - lo)
    gridNodes.push(h('line', { key: 'grid-l' + gi, className: 'hl-k-grid', x1: plotX0, x2: plotX1, y1: gy, y2: gy }))
    gridNodes.push(h('text', { key: 'grid-t' + gi, className: 'hl-k-axis', x: plotX0 - 4, y: gy + 3.2, textAnchor: 'end' }, kFmt(gv, digits)))
  }

  // 成交量柱（按涨跌着色；无量的源不画，也不补 0）
  var volNodes = []
  if (hasVol) {
    var maxVol = 0
    slice.forEach(function (bar) { if (typeof bar.volume === 'number' && bar.volume > maxVol) maxVol = bar.volume })
    slice.forEach(function (bar, i) {
      if (typeof bar.volume !== 'number' || bar.volume <= 0 || maxVol <= 0) return
      var hgt = Math.max(1, (bar.volume / maxVol) * volH)
      var rise = i > 0 ? bar.close >= slice[i - 1].close : true
      volNodes.push(h('rect', {
        key: 'vol-' + i,
        className: 'hl-k-vol ' + (rise ? 'hl-k-up' : 'hl-k-down'),
        x: xOf(i) - bodyW / 2,
        y: volBottom - hgt,
        width: bodyW,
        height: hgt,
        stroke: 'none',
      }))
    })
  }

  // 主图：蜡烛 或 收盘价折线
  var priceNodes = []
  if (mode === 'ohlc') {
    slice.forEach(function (bar, i) {
      var open = typeof bar.open === 'number' ? bar.open : bar.close
      var high = typeof bar.high === 'number' ? bar.high : Math.max(open, bar.close)
      var low = typeof bar.low === 'number' ? bar.low : Math.min(open, bar.close)
      var cls = bar.close >= open ? 'hl-k-up' : 'hl-k-down'
      var x = xOf(i)
      var yOpen = yOf(open)
      var yClose = yOf(bar.close)
      var bodyTop = Math.min(yOpen, yClose)
      var bodyH = Math.max(1, Math.abs(yClose - yOpen))
      priceNodes.push(h('g', { key: 'candle-' + i },
        h('line', { className: cls, x1: x, x2: x, y1: yOf(high), y2: yOf(low), strokeWidth: 1 }),
        h('rect', { className: cls, x: x - bodyW / 2, y: bodyTop, width: bodyW, height: bodyH, stroke: 'none' }),
      ))
    })
  } else {
    var lineD = ''
    slice.forEach(function (bar, i) {
      lineD += (i === 0 ? 'M' : 'L') + xOf(i).toFixed(1) + ' ' + yOf(bar.close).toFixed(1)
    })
    var areaD = lineD
      + 'L' + xOf(slice.length - 1).toFixed(1) + ' ' + mainBottom.toFixed(1)
      + 'L' + xOf(0).toFixed(1) + ' ' + mainBottom.toFixed(1) + 'Z'
    priceNodes.push(h('path', { key: 'close-area', className: 'hl-k-close-area', d: areaD }))
    priceNodes.push(h('path', { key: 'close-line', className: 'hl-k-close-line', d: lineD }))
  }

  // 均线
  var maNodes = [['ma5'], ['ma20'], ['ma60']].map(function (pair) {
    var key = pair[0]
    var d = ''
    slice.forEach(function (bar, i) {
      var v = bar[key]
      if (typeof v !== 'number' || !isFinite(v)) return
      d += (d === '' ? 'M' : 'L') + xOf(i).toFixed(1) + ' ' + yOf(v).toFixed(1)
    })
    return d === '' ? null : h('path', { key: 'ma-' + key, className: 'hl-k-ma ' + key, d: d })
  })

  // 现价线（盘中价与最后收盘可能不同，单独标出）
  var liveNodes = []
  if (price !== null) {
    var py = yOf(price)
    if (py >= padT && py <= mainBottom) {
      liveNodes.push(h('line', { key: 'price-line', className: 'hl-k-price', x1: plotX0, x2: plotX1, y1: py, y2: py }))
      liveNodes.push(h('circle', { key: 'price-dot', className: 'hl-k-price-dot', cx: plotX1, cy: py, r: 2.4 }))
    }
  }

  // 关键价位线 / 区间带 + 右侧标签（按各自的标签高度做纵向避让）
  var tagH = 15
  var tagBandH = 28
  var tagGap = 2
  var tagBoxX = plotX1 + 4
  var tagBoxW = tagW - 6
  // 标签列够宽才写「两行文字」；不够宽时单价位只留数值、区间带退化成上下两行的价格阶梯
  var tagWide = tagBoxW >= 112
  var tagItems = zones.map(function (zone, index) {
    var band = zoneIsBand(zone)
    var yTop = yOf(zone.high)
    var yBot = yOf(zone.low)
    var mid = (yTop + yBot) / 2
    return {
      zone: zone,
      index: index,
      band: band,
      yTop: yTop,
      yBot: yBot,
      yLine: mid,
      h: band ? tagBandH : tagH,
      yTag: mid,
    }
  }).sort(function (a, b) { return a.yLine - b.yLine })

  // 先从上往下排，放不下再自下而上回推；每项按自身高度占位
  var minTop = padT + 1
  var maxBottom = mainBottom - 1
  var cursorTop = minTop
  tagItems.forEach(function (entry) {
    var top = Math.max(entry.yLine - entry.h / 2, cursorTop)
    entry.yTag = top + entry.h / 2
    cursorTop = top + entry.h + tagGap
  })
  if (tagItems.length > 0) {
    var lastEntry = tagItems[tagItems.length - 1]
    if (lastEntry.yTag + lastEntry.h / 2 > maxBottom) {
      var limitBottom = maxBottom
      for (var ti = tagItems.length - 1; ti >= 0; ti -= 1) {
        var cur = tagItems[ti]
        var bottom = Math.min(cur.yTag + cur.h / 2, limitBottom)
        cur.yTag = bottom - cur.h / 2
        limitBottom = cur.yTag - cur.h / 2 - tagGap
      }
      // 回推后顶端可能被顶出主图，再整体下压一次
      var overflow = minTop - (tagItems[0].yTag - tagItems[0].h / 2)
      if (overflow > 0) {
        tagItems.forEach(function (entry) {
          entry.yTag = Math.min(maxBottom - entry.h / 2, entry.yTag + overflow)
        })
      }
    }
  }

  var levelNodes = tagItems.map(function (entry) {
    var zone = entry.zone
    var lvClass = 'lv-' + (entry.index % LV_COLORS)
    var prefix = zone.kind === 'resistance' ? '▲ ' : zone.kind === 'support' ? '▼ ' : '◆ '
    var top = entry.yTag - entry.h / 2
    var displaced = Math.abs(entry.yTag - entry.yLine) > 0.5
    var parts = []

    if (entry.band) {
      var bandTop = Math.min(entry.yTop, entry.yBot)
      var bandH = Math.max(2, Math.abs(entry.yBot - entry.yTop))
      parts.push(h('rect', { key: 'band', className: 'hl-k-lv-band', x: plotX0, y: bandTop, width: plotW, height: bandH }))
      parts.push(h('line', { key: 'edge-t', className: 'hl-k-lv-edge', x1: plotX0, x2: plotX1, y1: entry.yTop, y2: entry.yTop }))
      parts.push(h('line', { key: 'edge-b', className: 'hl-k-lv-edge', x1: plotX0, x2: plotX1, y1: entry.yBot, y2: entry.yBot }))
    } else {
      parts.push(h('line', { key: 'line', className: 'hl-k-lv-line', x1: plotX0, x2: plotX1, y1: entry.yLine, y2: entry.yLine }))
    }
    if (displaced) {
      parts.push(h('line', { key: 'conn', className: 'hl-k-lv-conn', x1: plotX1, x2: tagBoxX, y1: entry.yLine, y2: entry.yTag }))
    }
    parts.push(h('rect', { key: 'bg', className: 'hl-k-lv-tag-bg', x: tagBoxX, y: top, width: tagBoxW, height: entry.h, rx: 4 }))
    parts.push(h('circle', { key: 'dot', className: 'hl-k-lv-dot', cx: tagBoxX + 6.5, cy: entry.yTag, r: 2.3 }))

    if (!entry.band) {
      // 单价位：宽屏一行「方向 + 名称 …… 数值」；极窄只留数值（色点对照下方卡片）
      var singleText = kFmt(zone.low, digits)
      var singleW = kTextPx(singleText, 10)
      var labelMax = tagBoxW - 12 - singleW - 8
      var labelText = tagWide ? kClip(prefix + zone.label, Math.max(14, labelMax), 9.5) : ''
      parts.push(h('text', { key: 't', className: 'hl-k-lv-tag-t', x: tagBoxX + 12, y: entry.yTag + 3.4 }, labelText))
      parts.push(h('text', { key: 'v', className: 'hl-k-lv-tag-v', x: tagBoxX + tagBoxW - 5, y: entry.yTag + 3.6, textAnchor: 'end' }, singleText))
    } else if (tagWide) {
      // 区间带：第一行「方向 + 密集区/争夺区」，第二行「低价–高价」，两行左对齐
      var rangeText = zone.high - zone.low > 1e-9
        ? kFmt(zone.low, digits) + '–' + kFmt(zone.high, digits)
        : kFmt(zone.low, digits)
      var head = prefix + (zone.kind === 'contested' ? '争夺区' : '密集区')
      parts.push(h('text', { key: 't', className: 'hl-k-lv-tag-t', x: tagBoxX + 12, y: entry.yTag - 3 }, head))
      parts.push(h('text', { key: 'v', className: 'hl-k-lv-tag-v', x: tagBoxX + 12, y: entry.yTag + 9.2 }, rangeText))
    } else {
      // 极窄：区间带改成两行价格阶梯（高在上、低在下），宽度只占一个价位
      parts.push(h('text', { key: 't', className: 'hl-k-lv-tag-v', x: tagBoxX + tagBoxW - 5, y: entry.yTag - 2, textAnchor: 'end' }, kFmt(zone.high, digits)))
      parts.push(h('text', { key: 'v', className: 'hl-k-lv-tag-v', x: tagBoxX + tagBoxW - 5, y: entry.yTag + 9.2, textAnchor: 'end' }, kFmt(zone.low, digits)))
    }
    return h('g', { key: 'z-' + entry.index, className: lvClass }, parts)
  })

  // 日期刻度（首 / 中 / 尾）
  var dateIdx = [0, Math.floor((count - 1) / 2), count - 1].filter(function (v, i, arr) { return arr.indexOf(v) === i })
  var dateY = bottom + 12
  var dateNodes = dateIdx.map(function (idx, n) {
    var anchor = idx === 0 ? 'start' : idx === count - 1 ? 'end' : 'middle'
    var dx = idx === 0 ? plotX0 : idx === count - 1 ? plotX1 : xOf(idx)
    return h('text', { key: 'date-' + n, className: 'hl-k-date', x: dx, y: dateY, textAnchor: anchor },
      String(slice[idx].date || '').slice(5))
  })

  // hover：竖线 + 顶部信息条（开高低收 / 涨跌幅）
  var hoverNodes = []
  if (hover >= 0 && hover < slice.length) {
    var hb = slice[hover]
    var prevBar = hover > 0
      ? slice[hover - 1]
      : (avail - count + hover > 0 ? bars[avail - count + hover - 1] : null)
    var pct = prevBar && prevBar.close > 0 ? (hb.close / prevBar.close - 1) * 100 : null
    var tipX = 4
    var tipY = 3
    var tipW = Math.min(W - 8, 196)
    var tipH = mode === 'ohlc' ? 44 : 30
    hoverNodes.push(h('line', { key: 'hover-x', className: 'hl-k-hover', x1: xOf(hover), x2: xOf(hover), y1: padT, y2: bottom }))
    hoverNodes.push(h('rect', { key: 'tip-bg', className: 'hl-k-tip-bg', x: tipX, y: tipY, width: tipW, height: tipH, rx: 6, opacity: 0.94 }))
    hoverNodes.push(h('text', { key: 'tip-date', className: 'hl-k-tip-t', x: tipX + 8, y: tipY + 12 }, hb.date || ''))
    hoverNodes.push(h('text', {
      key: 'tip-pct',
      className: pct === null ? 'hl-k-tip-m' : pct >= 0 ? 'hl-k-tip-up' : 'hl-k-tip-down',
      x: tipX + 74,
      y: tipY + 12,
    }, pct === null ? '' : fmtPct(pct)))
    if (mode === 'ohlc') {
      hoverNodes.push(h('text', { key: 'tip-1', className: 'hl-k-tip-m', x: tipX + 8, y: tipY + 25 },
        '开 ' + kFmt(hb.open, digits) + '　高 ' + kFmt(hb.high, digits)))
      hoverNodes.push(h('text', { key: 'tip-2', className: 'hl-k-tip-m', x: tipX + 8, y: tipY + 38 },
        '低 ' + kFmt(hb.low, digits) + '　收 ' + kFmt(hb.close, digits)))
    } else {
      hoverNodes.push(h('text', { key: 'tip-1', className: 'hl-k-tip-m', x: tipX + 8, y: tipY + 25 },
        '收 ' + kFmt(hb.close, digits)))
    }
  }

  function onMove(event) {
    if (slice.length === 0) return
    var rect = event.currentTarget.getBoundingClientRect()
    if (!rect || !rect.width) return
    var x = (event.clientX - rect.left) * (W / rect.width)
    var idx = Math.floor((x - plotX0) / step)
    setHover(Math.max(0, Math.min(slice.length - 1, idx)))
  }

  var winButtons = K_WINDOWS.filter(function (w) { return w <= avail })

  return h('div', { className: 'hl-kline', ref: boxRef },
    h('div', { className: 'hl-kline-h' },
      h('span', { className: 'hl-kline-t' }, (mode === 'ohlc' ? '日 K' : '收盘价折线') + ' · 近 ' + count + ' 交易日'),
      kline.note ? h('span', { className: 'hl-kline-note' }, kline.note) : null,
      h('div', { className: 'hl-klegend' },
        mode === 'close'
          ? h('span', { key: 'lg-close', className: 'hl-klegend-item close' }, h('i'), '收盘价')
          : null,
        h('span', { className: 'hl-klegend-item ma5' }, h('i'), 'MA5'),
        h('span', { className: 'hl-klegend-item ma20' }, h('i'), 'MA20'),
        h('span', { className: 'hl-klegend-item ma60' }, h('i'), 'MA60'),
      ),
      winButtons.length > 0
        ? h('div', { className: 'hl-kwin' }, winButtons.map(function (w) {
            return h('button', {
              key: 'win-' + w,
              className: w === win ? 'on' : '',
              onClick: function () { setWin(w) },
            }, w)
          }))
        : null,
    ),
    h('svg', {
      className: 'hl-kline-svg',
      width: W,
      height: H,
      viewBox: '0 0 ' + W + ' ' + H,
      role: 'img',
      'aria-label': '日 K 线图与关键价位',
      onMouseMove: onMove,
      onMouseLeave: function () { setHover(-1) },
    }, [].concat(gridNodes, volNodes, priceNodes, maNodes, liveNodes, levelNodes, dateNodes, hoverNodes)),
  )
}


/**
 * 动量行的底色。
 *
 * 原来只看 RSI 是否 ≥70，于是「MACD 空头动能」这种明显偏空的判断被涂成了中性灰——
 * 规则卡自己给了个误导色。改成两项一起看：任一偏空就 warn，两项都偏多才 ok。
 */
function momentumTone(m) {
  if (!m) return 'neutral'
  var rsi = m.rsi14
  var macd = String(m.macdLabel || '')
  if (rsi !== null && rsi >= 70) return 'warn'
  if (macd.indexOf('空头') >= 0) return 'warn'
  if (macd.indexOf('多头') >= 0 && (rsi === null || (rsi > 45 && rsi < 70))) return 'ok'
  return 'neutral'
}

function ShortTab(props) {
  var data = props.data
  var busy = props.busy
  var error = props.error
  var onPick = props.onPick
  var onRefresh = props.onRefresh
  var onClear = props.onClear
  var onOpenTasks = props.onOpenTasks
  var code = props.code
  var name = (data && data.name && data.name !== code ? data.name : '') || props.name || ''
  var recent = props.recent || []
  var onRemoveRecent = props.onRemoveRecent
  // 图表窗口与下方价位列表共用一个窗口：振幅变了，区间带的合并阈值跟着变
  var winPair = useState(60)
  var win = winPair[0]
  var setWin = winPair[1]
  var bars = (data && data.kline && data.kline.bars) || []
  var shown = Math.max(1, Math.min(win, bars.length))
  var picked = data ? zonePick(data, shown) : { zones: [], meta: null }
  var zones = picked.zones
  var zoneMeta = picked.meta

  return h('div', null,
    h('div', { className: 'hl-card' },
      h('div', { className: 'hl-card-h' },
        h('h3', { className: 'hl-card-t' }, '短线诊股'),
        h('p', { className: 'hl-card-sub' }, '按固定技术规则算趋势、位置、动量、量能与关键价位，先出事实，再让模型写话'),
      ),
      h(SymbolSearch, {
        onPick: function (hit) { onPick(hit) },
      }),
      // 「当前：000786」原来是一行灰字贴在按钮左边，看着像输入框里漏出来的内容。
      // 做成带 × 的 chip：一眼看得出这是「已选中的标的」，想换就点搜框、想清就点 ×。
      h('div', { className: 'hl-pick-row' },
        code
          ? h('span', { className: 'hl-codechip' },
              h('b', null, code),
              name !== '' ? h('em', null, name) : null,
              h('button', {
                className: 'hl-chip-x',
                title: '清除当前标的',
                onClick: function () { onClear && onClear() },
              }, '×'),
            )
          : h('span', { className: 'hl-codechip-empty' }, '还没选标的'),
        h('div', { style: { marginLeft: 'auto', display: 'flex', gap: 8, alignItems: 'center' } },
          h('button', {
            className: 'hl-btn sm primary',
            disabled: !code || busy,
            onClick: function () { onRefresh(true) },
          }, busy
            ? h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: 6 } },
                h('span', { className: 'hl-spinner' }), '分析中')
            : (data ? '重新分析' : '分析（含 AI 解读）')),
          h('button', {
            className: 'hl-btn sm',
            disabled: !code || busy,
            onClick: function () { onRefresh(false) },
          }, '只看规则'),
        ),
      ),
      error ? h('div', { className: 'hl-err' }, error) : null,
      h('p', { className: 'hl-card-sub', style: { marginTop: 10 } },
        '只给观察条件，不构成买卖建议；带 AI 的每次分析都会存一份，可在「任务 → 短线」回看。'),
    ),

    // 搜索卡下面单独一张小卡：点一下直接按那只票重跑（含 AI），省掉「输代码 → 回车」。
    // 列表为空时整张卡不出现——新用户不该先看到一个空盒子。
    recent.length > 0
      ? h('div', { className: 'hl-card', style: { padding: '10px 14px' } },
          h(RecentStocks, {
            items: recent,
            onUse: function (item) { onPick({ code: item.code, name: item.name }) },
            onRemove: onRemoveRecent,
          }),
        )
      : null,

    data
      ? h('div', { className: 'hl-card' },
          h('div', { className: 'hl-card-h' },
            h('h3', { className: 'hl-card-t' }, data.name + ' ' + data.code),
            h('span', { className: 'hl-badge ' + (data.changePct === null ? '' : data.changePct >= 0 ? 'up' : 'down') },
              data.price === null ? '价格缺失' : fmtNum(data.price) + '　' + (data.changePct === null ? '—' : fmtPct(data.changePct))),
            data.savedAt ? h('span', { className: 'hl-badge' }, '历史 · ' + fmtTime(data.savedAt)) : null,
            h('span', { className: 'hl-mut', style: { marginLeft: 'auto', fontSize: 11.5 } }, '日线截至 ' + (data.asOf || '—')),
          ),
          data.priceNote ? h('div', { className: 'hl-warn-line' }, data.priceNote) : null,

          // 结论条：规则卡的四行 badge 是并列的，互相矛盾时不会告诉用户该信谁。
          // 把裁决过的那一句提到这里，第一屏先给判断，再给证据。
          data.ai ? h(AiLead, { ai: data.ai }) : null,

          h('div', { className: 'hl-sig' },
            [['趋势', data.trend.label, data.trend.detail, data.trend.tone],
              ['位置', data.stage.label, data.stage.detail, data.stage.tone],
              ['动量', data.momentum.rsiLabel + ' / ' + data.momentum.macdLabel, data.momentum.detail, momentumTone(data.momentum)],
              ['量能', data.volume.label, data.volume.note, data.volume.available ? 'neutral' : 'warn']].map(function (row) {
              return h('div', { key: 'sig-' + row[0], className: 'hl-sig-row' },
                h('span', { className: 'hl-sig-k' }, row[0]),
                h('span', { className: 'hl-badge ' + (TONE_CLASS[row[3]] || '') }, row[1]),
                h('span', { className: 'hl-sig-v' }, row[2]),
              )
            }),
          ),

          data.kline && data.kline.bars && data.kline.bars.length > 1
            ? h(KlineChart, {
                kline: data.kline, zones: zones, price: data.price, code: data.code,
                win: win, onWinChange: setWin,
              })
            : null,

          zones.length > 0
            ? h('div', null,
                h('div', { className: 'hl-divider' }),
                h('div', { className: 'hl-levels-head' },
                  h('span', { className: 'hl-label' }, '关键价位'),
                  zoneMeta
                    ? h('span', { className: 'hl-levels-hint' },
                        '近 ' + zoneMeta.window + ' 日振幅 ' + fmtNum(zoneMeta.amplitudePct) + '% · 相邻间距 ≤ ' +
                        fmtNum(zoneMeta.gapPct) + '%（振幅 5%）收为区间带')
                    : null,
                ),
                h('div', { className: 'hl-levels' }, zones.map(function (zone, index) {
                  var band = zoneIsBand(zone)
                  var ranged = band && zone.high - zone.low > 1e-9
                  var gap = zoneGap(zone, data.price)
                  var gapText = gap === null ? null : gap.inside ? (band ? '区间内' : '现价') : fmtPct(gap.pct)
                  var valueText = ranged ? fmtNum(zone.low) + '–' + fmtNum(zone.high) : fmtNum(zone.low)
                  return h('div', {
                    key: 'lv-' + index,
                    className: 'hl-level ' + zone.kind + (band ? ' band' : '') + ' lv-' + (index % LV_COLORS),
                  },
                    h('span', { className: 'hl-level-kind' }, ZONE_KIND_TEXT[zone.kind] || '参考'),
                    h('span', { className: 'hl-level-name' }, zone.label),
                    h('span', { className: 'hl-level-val hl-mono' }, valueText),
                    gapText === null ? null : h('span', { className: 'hl-level-gap' }, gapText),
                    band && zone.note ? h('span', { className: 'hl-level-note' }, zone.note) : null,
                  )
                })),
              )
            : null,

          data.plan.length > 0
            ? h('div', null,
                h('div', { className: 'hl-divider' }),
                h('span', { className: 'hl-label' }, '观察计划（条件 → 看什么）'),
                h('div', { className: 'hl-plans' }, data.plan.map(function (item, index) {
                  return h('div', { key: 'plan-' + index, className: 'hl-plan ' + item.tone },
                    h('div', { className: 'hl-plan-when' }, item.when),
                    h('div', { className: 'hl-plan-then' }, item.then))
                })),
              )
            : null,

          data.warnings.length > 0
            ? h('div', { className: 'hl-warn-line', style: { marginTop: 12 } }, data.warnings.join('；'))
            : null,

          h('div', { className: 'hl-mut', style: { fontSize: 11.5, marginTop: 10 } },
            '数据源 ' + Object.keys(data.sources || {}).map(function (key) { return key + '=' + data.sources[key] }).join('　') +
            '；生成于 ' + fmtTime(data.generatedAt)),
          data.runId && !data.savedAt
            ? h('div', { style: { marginTop: 8, display: 'flex', alignItems: 'center', gap: 8 } },
                h('span', { className: 'hl-mut', style: { fontSize: 11.5 } }, '这份已存进任务'),
                h('button', {
                  className: 'hl-btn sm',
                  onClick: function () { onOpenTasks && onOpenTasks() },
                }, '在任务里回看 →'),
              )
            : null,
        )
      : busy
        ? h(ShortPending, { code: code })
        : h('div', { className: 'hl-empty' }, '上面搜一只票，结果会按趋势、位置、动量、量能、关键价位分层展示。'),

    data && data.ai ? h(AiCard, { ai: data.ai }) : null,
  )
}

/**
 * 分析中的占位卡。
 *
 * 原来这里只有一句居中灰字，下面一整个白屏——用户的判断是「卡住了」。
 * 现在给三步说明 + 真实秒表：规则那步几秒就过，慢的是模型写解读，说清楚才不会让人以为死了。
 */
function ShortPending(props) {
  var elapsed = useState(0)
  var seconds = elapsed[0]
  var setSeconds = elapsed[1]

  useEffect(function () {
    var startedAt = Date.now()
    var timer = setInterval(function () {
      setSeconds(Math.round((Date.now() - startedAt) / 1000))
    }, 500)
    return function () { clearInterval(timer) }
  }, [props.code])

  return h('div', { className: 'hl-card' },
    h('div', { className: 'hl-pending-h' },
      h('span', { className: 'hl-spinner' }),
      h('h3', null, '正在分析 ' + props.code),
      h('span', { className: 'hl-mut', style: { marginLeft: 'auto', fontSize: 11.5, fontVariantNumeric: 'tabular-nums' } },
        seconds + ' 秒'),
    ),
    h('div', { className: 'hl-pending-bar' }, h('i')),
    h('div', { className: 'hl-pending-steps' },
      h('div', { className: 'hl-pending-step' }, h('i'), h('span', null, '取日线（近 320 根，够算 MA120 和 120 日区间）')),
      h('div', { className: 'hl-pending-step' }, h('i'), h('span', null, '按规则算趋势 / 位置 / 动量 / 量能 / 关键价位')),
      h('div', { className: 'hl-pending-step' }, h('i'), h('span', null, '交给模型写解读——这一步最慢，通常 20–40 秒')),
    ),
    h('p', { className: 'hl-card-sub', style: { marginTop: 12 } },
      '切到别的页面不会中断；出结果后会自动存进「任务 → 短线」。'),
  )
}


/* ── 大师 tab ─────────────────────────────────────────────────────────── */

/**
 * 加载失败要说话。
 *
 * 之前这里 `.catch(function () {})` 把错误吞了，接口一挂就永远停在「加载中…」——
 * 用户只能看到转圈，分不清是慢、是空、还是根本没通。这类沉默失败最难排查。
 */
function LoadFail(props) {
  return h('div', { className: 'hl-fail' },
    h('div', { className: 'hl-fail-title' }, props.what + '没加载出来'),
    h('div', { className: 'hl-fail-body' }, props.error || '接口没有返回'),
    props.hint ? h('div', { className: 'hl-fail-hint' }, props.hint) : null,
    props.onRetry
      ? h('button', { className: 'hl-btn sm', onClick: props.onRetry }, '重试')
      : null,
  )
}

function MastersTab(props) {
  var masters = props.masters || []
  var reload = props.onRetry
  var formState = useState(null)
  var form = formState[0]
  var setForm = formState[1]
  var msgState = useState('')
  var msg = msgState[0]
  var setMsg = msgState[1]
  var busyState = useState(false)
  var busy = busyState[0]
  var setBusy = busyState[1]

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

  function blank() {
    return {
      slug: '', name: '', tagline: '', aliases: '', keywords: '',
      methodology: '', checkpoints: '', persona: '', schoolLabel: '',
    }
  }

  function toForm(master) {
    var detail = master.customDetail || {}
    function join(list) { return (list || []).join('，') }
    return {
      slug: master.slug,
      name: master.name || '',
      tagline: detail.tagline || '',
      aliases: join((detail.aliases || []).filter(function (item) { return item !== master.name })),
      keywords: join(detail.keywords),
      methodology: detail.methodology || '',
      checkpoints: (detail.checkpoints || []).join('\n'),
      persona: detail.persona || '',
      schoolLabel: detail.schoolLabel || '',
    }
  }

  function split(text) {
    return String(text || '').split(/[,，、\s]+/).map(function (item) { return item.trim() }).filter(Boolean)
  }

  function submit() {
    if (form.name.trim() === '') { setMsg('先填个名字'); return }
    if (form.methodology.trim() === '' && form.persona.trim() === '') {
      setMsg('方法论和人格描述至少填一个，否则上台只能讲套话')
      return
    }
    setBusy(true)
    setMsg('')
    var payload = {
      slug: form.slug || undefined,
      name: form.name.trim(),
      tagline: form.tagline.trim(),
      aliases: split(form.aliases),
      keywords: split(form.keywords),
      methodology: form.methodology.trim(),
      persona: form.persona.trim(),
      checkpoints: String(form.checkpoints || '').split('\n').map(function (line) { return line.trim() }).filter(Boolean),
      schoolLabel: form.schoolLabel.trim(),
    }
    api('/masters', { method: 'POST', body: payload })
      .then(function () {
        setBusy(false)
        setForm(null)
        setMsg('已保存')
        if (reload) reload()
      })
      .catch(function (error) {
        setBusy(false)
        setMsg(error.message || '保存失败')
      })
  }

  function remove(slug) {
    setBusy(true)
    api('/masters?slug=' + encodeURIComponent(slug), { method: 'DELETE' })
      .then(function () { setBusy(false); setMsg('已删除'); if (reload) reload() })
      .catch(function (error) { setBusy(false); setMsg(error.message || '删除失败') })
  }

  if (masters.length === 0 && props.error) {
    return h(LoadFail, {
      what: '大师名录',
      error: props.error,
      hint: '名单是插件自带的静态数据，取不到说明面板接口没挂上。切一下「设置」再回来，或重启客户端。',
      onRetry: props.onRetry,
    })
  }

  var editor = form
    ? h('div', { className: 'hl-card' },
        h('div', { className: 'hl-card-h' },
          h('h3', { className: 'hl-card-t' }, form.slug ? '编辑自定义大师' : '新建自定义大师'),
          h('span', { className: 'hl-mut', style: { fontSize: 11.5, marginLeft: 'auto' } },
            '它与内置 16 位同台辩论，内容进 system prompt'),
        ),
        h('div', { className: 'hl-grid2' },
          h('div', { className: 'hl-col' },
            h('span', { className: 'hl-label' }, '名称（必填）'),
            h('input', { className: 'hl-input', value: form.name, placeholder: '例：我的老师', onChange: function (event) { setForm(Object.assign({}, form, { name: event.target.value })) } }),
          ),
          h('div', { className: 'hl-col' },
            h('span', { className: 'hl-label' }, '一句话定位'),
            h('input', { className: 'hl-input', value: form.tagline, placeholder: '例：只看现金流与分红的老派选手', onChange: function (event) { setForm(Object.assign({}, form, { tagline: event.target.value })) } }),
          ),
          h('div', { className: 'hl-col' },
            h('span', { className: 'hl-label' }, '别称（逗号分隔）'),
            h('input', { className: 'hl-input', value: form.aliases, placeholder: '例：老王，王老师', onChange: function (event) { setForm(Object.assign({}, form, { aliases: event.target.value })) } }),
          ),
          h('div', { className: 'hl-col' },
            h('span', { className: 'hl-label' }, '关键术语（逗号分隔，最多 8 个）'),
            h('input', { className: 'hl-input', value: form.keywords, placeholder: '例：自由现金流，分红率', onChange: function (event) { setForm(Object.assign({}, form, { keywords: event.target.value })) } }),
          ),
        ),
        h('span', { className: 'hl-label' }, '核心方法论（辩论时它必须忠于这段）'),
        h('textarea', {
          className: 'hl-area',
          rows: 5,
          style: { resize: 'vertical' },
          value: form.methodology,
          placeholder: '例：只买经营现金流常年为正、分红连续五年不低于净利润 30% 的公司；不看故事，只看账。',
          onChange: function (event) { setForm(Object.assign({}, form, { methodology: event.target.value })) },
        }),
        h('span', { className: 'hl-label' }, '分析必查（每行一条，最多 10 条）'),
        h('textarea', {
          className: 'hl-area',
          rows: 4,
          style: { resize: 'vertical' },
          value: form.checkpoints,
          placeholder: '经营现金流是否覆盖净利润\n分红是否连续五年\n有息负债是否在下降',
          onChange: function (event) { setForm(Object.assign({}, form, { checkpoints: event.target.value })) },
        }),
        h('span', { className: 'hl-label' }, '人格 / 输出风格（可选，补充语气与立场）'),
        h('textarea', {
          className: 'hl-area',
          rows: 3,
          style: { resize: 'vertical' },
          value: form.persona,
          placeholder: '例：讲话慢、爱举例子，讨厌概念炒作，遇到高估值会直接说「这不是我的菜」。',
          onChange: function (event) { setForm(Object.assign({}, form, { persona: event.target.value })) },
        }),
        h('div', { style: { display: 'flex', gap: 8, marginTop: 10, alignItems: 'center', flexWrap: 'wrap' } },
          h('button', { className: 'hl-btn primary', disabled: busy, onClick: submit }, busy ? '保存中…' : '保存'),
          h('button', { className: 'hl-btn', onClick: function () { setForm(null); setMsg('') } }, '取消'),
          msg ? h('span', { className: 'hl-mut', style: { fontSize: 12 } }, msg) : null,
        ),
      )
    : null

  return h('div', null,
    h('div', { style: { display: 'flex', alignItems: 'center', gap: 10, marginBottom: 10, flexWrap: 'wrap' } },
      h('p', { className: 'hl-card-sub', style: { margin: 0, flex: '1 1 320px' } },
        '内置 16 位的方法论、术语与必查要点都来自项目内的 masters.md 原文，不做改写；自定义大师按同一结构上台。'),
      h('button', { className: 'hl-btn sm primary', onClick: function () { setForm(blank()); setMsg('') } }, '+ 新建大师'),
      msg && !form ? h('span', { className: 'hl-mut', style: { fontSize: 12 } }, msg) : null,
    ),

    editor,

    masters.length === 0 && !props.error
      ? h('div', { className: 'hl-empty' }, '大师名录加载中…')
      : null,

    bySchool.order.map(function (school) {
      return h('div', { key: 'm-school-' + school, style: { marginBottom: 14 } },
        h('div', { className: 'hl-school' }, school),
        h('div', { className: 'hl-grid2' }, bySchool.map[school].map(function (master) {
          return h('div', { key: 'm-' + master.slug, className: 'hl-card tight' },
            h('div', { style: { display: 'flex', alignItems: 'baseline', gap: 6 } },
              h('span', { style: { fontWeight: 600, fontSize: 13 } }, master.name),
              h('span', { className: 'hl-mono hl-mut' }, master.slug),
              master.custom
                ? h('span', { className: 'hl-badge', style: { marginLeft: 'auto' } }, '自定义')
                : null,
            ),
            master.tagline ? h('div', { className: 'hl-mut', style: { fontSize: 12, marginTop: 2 } }, master.tagline) : null,
            (master.keywords || []).length > 0
              ? h('div', { style: { display: 'flex', gap: 4, flexWrap: 'wrap', marginTop: 6 } },
                  master.keywords.map(function (keyword) {
                    return h('span', { key: master.slug + '-' + keyword, className: 'hl-badge' }, keyword)
                  }))
              : null,
            master.custom
              ? h('div', { style: { display: 'flex', gap: 6, marginTop: 8 } },
                  h('button', { className: 'hl-btn sm', onClick: function () { setForm(toForm(master)); setMsg('') } }, '编辑'),
                  h('button', { className: 'hl-btn sm danger', disabled: busy, onClick: function () { remove(master.slug) } }, '删除'),
                )
              : null,
          )
        })),
      )
    }),
  )
}


/* ── 设置 tab ─────────────────────────────────────────────────────────── */

var SOURCE_TEXT = {
  mcp: { label: 'MCP 工具', hint: '你配的 MCP 服务（行情 / 日线 / 财务 / 新闻 / 搜索）' },
  cx: { label: '财信网关', hint: '财信 HTTP 网关：四张财报 + 研报公告 + 资金分档（日线不含成交量）' },
  em: { label: '东财直连', hint: 'push2 / F10 / 千股千评 / 站内搜索（内置兜底）' },
}

/**
 * 把 sourceOrder 折成「展示用的组」。
 *
 * 判明 MCP 与财信网关同源时合并成一条：它们是同一个后端的两条接入路径，
 * 并排两行会让人以为多了一路兜底。合并只影响展示与拖动，底层 sourceOrder
 * 仍保留两项，取数照旧按顺序问——真有一天其中一个不通，另一条还在。
 */
function groupSources(order, merged) {
  var out = []
  ;(order || []).forEach(function (id) {
    if (merged && (id === 'mcp' || id === 'cx')) {
      var hit = null
      out.forEach(function (group) { if (group.key === 'cxg') hit = group })
      if (hit) { hit.ids.push(id); return }
      out.push({ key: 'cxg', ids: [id] })
      return
    }
    out.push({ key: id, ids: [id] })
  })
  return out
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

  /**
   * 同源检测：MCP 与财信网关很可能是同一个后端的两套接入，并排两行会让人
   * 误以为有两路兜底。两边都开着才去问后端，拿回结论再决定合并与否。
   * 判不了就不合并——宁可多显示一行，也不要替用户抹掉一条可能还活着的通道。
   */
  var overlapState = useState(null)
  var overlap = overlapState[0]
  var setOverlap = overlapState[1]

  var bothOn = !!(draft && draft.mcpEnabled && draft.cxEnabled)
  useEffect(function () {
    if (!bothOn) return undefined
    var alive = true
    api('/overlap')
      .then(function (value) { if (alive) setOverlap(value) })
      .catch(function () { if (alive) setOverlap({ same: null, evidence: '请求失败' }) })
    return function () { alive = false }
  }, [bothOn])

  if (!settings) {
    if (props.error) {
      return h(LoadFail, {
        what: '设置',
        error: props.error,
        hint: '面板接口按 /api/dsh-huashan-lungu/* 取数（备用 /hl/api/*）。两条都失败通常是插件这次没激活，重启客户端即可；若仍失败，把这段错误发出来。',
        onRetry: props.onRetry,
      })
    }
    return h('div', { className: 'hl-empty' }, '设置加载中…')
  }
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

  /**
   * 同源时按「组」移动：合并成一条的 MCP + 财信网关要一起动。
   * 组内顺序保持不变（MCP 在前，它是首选接法），只换组与组之间的位置。
   */
  function moveGroup(groups, index, delta) {
    var target = index + delta
    if (target < 0 || target >= groups.length) return
    var next = groups.slice()
    var tmp = next[index]
    next[index] = next[target]
    next[target] = tmp
    var flat = []
    next.forEach(function (group) { flat = flat.concat(group.ids) })
    update({ sourceOrder: flat })
  }

  var merged = !!(overlap && overlap.same === true)
  var sourceGroups = groupSources(draft.sourceOrder, merged)

  var overlapNote = merged
    ? '同源检测：' + overlap.evidence + '。已合并成一条——同一后端不必占两行，取数时仍按这个顺序问，谁先有数据谁赢。'
    : overlap && overlap.same === false
      ? '同源检测：' + overlap.evidence + '。两个源确实不同，保留两条按顺序降级。'
      : !bothOn
        ? '三项说的是「怎么接」，不是「哪家公司」。只开了一边，不存在重复展示的问题。'
        : '三项说的是「怎么接」，不是「哪家公司」。' +
          (overlap && overlap.evidence
            ? '同源检测未完成（' + overlap.evidence + '），先按两个源展示。'
            : '正在比对 MCP 与财信网关是否指向同一后端…')

  return h('div', null,
    h('div', { className: 'hl-card' },
      h('div', { className: 'hl-card-h' },
        h('h3', { className: 'hl-card-t' }, '数据源优先级'),
        h('p', { className: 'hl-card-sub' }, '靠前的先用，取不到自动降级到下一个。东财直连是内置兜底，不会被关掉。'),
      ),
      h('div', { className: 'hl-list' }, sourceGroups.map(function (group, index) {
        var ids = group.ids
        var merged = ids.length > 1
        var active = ids.some(function (id) {
          var info = (status && status.sources || []).filter(function (item) { return item.id === id })[0]
          return !!(info && info.active)
        })
        return h('div', { key: 'src-' + group.key, className: 'hl-item', style: { cursor: 'default' } },
          h('span', { className: 'hl-dot', style: { background: active ? '#4C8C5A' : '#C3CCD4' } }),
          h('span', { style: { fontWeight: 500, minWidth: 90 } },
            merged ? '财信网关' : SOURCE_TEXT[ids[0]].label),
          h('span', {
            className: 'hl-mut',
            style: { fontSize: 12, flex: '1 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
            title: merged
              ? 'MCP 与 HTTP 网关指向同一后端：' + ids.map(function (id) { return SOURCE_TEXT[id].label }).join(' + ')
              : SOURCE_TEXT[ids[0]].hint,
          }, merged
            ? '同一后端，' + ids.map(function (id) { return SOURCE_TEXT[id].label }).join(' + ') + ' 两条接入，已合并'
            : SOURCE_TEXT[ids[0]].hint),
          merged ? h('span', { className: 'hl-badge ok' }, '同源') : null,
          h('span', { className: 'hl-badge ' + (active ? 'ok' : ''), style: { marginLeft: merged ? 0 : 'auto' } },
            active ? '在用' : '未启用'),
          h('button', { className: 'hl-btn sm', onClick: function () { moveGroup(sourceGroups, index, -1) }, disabled: index === 0 }, '↑'),
          h('button', { className: 'hl-btn sm', onClick: function () { moveGroup(sourceGroups, index, 1) }, disabled: index === sourceGroups.length - 1 }, '↓'),
        )
      })),
      h('p', { className: 'hl-card-sub', style: { marginTop: 10 } }, overlapNote),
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
              // 密钥入口始终显示：之前只在填了「密钥引用名」时才出现，
              // 从别的客户端整段粘进来的配置常常没这个字段，用户就找不到填 key 的地方。
              h('div', { style: { display: 'flex', gap: 8, marginTop: 8, alignItems: 'center', flexWrap: 'wrap' } },
                h('input', {
                  className: 'hl-input hl-mono',
                  style: { flex: '1 1 260px' },
                  type: 'password',
                  placeholder: server.apiKeyRef
                    ? '填密钥后点「保存密钥」（写入凭证库，不进配置文件）'
                    : '先在上面填「密钥引用名」，再回来填密钥',
                  disabled: !server.apiKeyRef,
                  onKeyDown: function (event) {
                    if (event.key === 'Enter' && server.apiKeyRef) saveKey(server.apiKeyRef, event.target.value, event.target)
                  },
                }),
                h('button', {
                  className: 'hl-btn sm',
                  disabled: !server.apiKeyRef,
                  onClick: function (event) {
                    var input = event.currentTarget.parentNode.querySelector('input')
                    saveKey(server.apiKeyRef, input.value, input)
                  },
                }, '保存密钥'),
                probe && probe.hasHeaders
                  ? h('span', { className: 'hl-badge ok' }, '鉴权头已随配置带入')
                  : null,
              ),
            )
          }),

      (status && status.mcp && status.mcp.keys || []).length > 0
        ? h('div', { className: 'hl-note' },
            h('span', { className: 'hl-label', style: { marginRight: 6 } }, '密钥来源'),
            (status.mcp.keys || []).map(function (item) {
              return h('span', { key: 'key-' + item.ref, className: 'hl-badge ' + (item.configured ? 'ok' : 'warn'), style: { marginRight: 6 } },
                item.ref + ' · ' + item.source)
            }),
            h('span', { className: 'hl-mut', style: { fontSize: 11.5 } },
              '「随配置头注入」表示 key 直接写在服务的 headers 里，插件不再单独存一份。'))
        : null,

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

  var settingsErrState = useState('')
  var settingsErr = settingsErrState[0]
  var setSettingsErr = settingsErrState[1]

  var mastersErrState = useState('')
  var mastersErr = mastersErrState[0]
  var setMastersErr = mastersErrState[1]

  var savingState = useState(false)
  var saving = savingState[0]
  var setSaving = savingState[1]

  var mcpTestState = useState('')
  var mcpTest = mcpTestState[0]
  var setMcpTest = mcpTestState[1]

  // 短线诊股：独立于论股链路，选票即算，结果不进任务列表。
  var shortCodeState = useState('')
  var shortCode = shortCodeState[0]
  var setShortCode = shortCodeState[1]
  // 名字单独记一份：分析中时结果还没回来，chip 上照样要能显示「600519 贵州茅台」，
  // 而不是一个光秃秃的代码。
  var shortNameState = useState('')
  var shortName = shortNameState[0]
  var setShortName = shortNameState[1]
  var shortDataState = useState(null)
  var shortData = shortDataState[0]
  var setShortData = shortDataState[1]
  var shortBusyState = useState(false)
  var shortBusy = shortBusyState[0]
  var setShortBusy = shortBusyState[1]
  var shortErrState = useState('')
  var shortErr = shortErrState[0]
  var setShortErr = shortErrState[1]

  // 最近诊股：两个 tab 共一份，切 tab 不重取。内容只有代码与上次的状态，很轻。
  var recentState = useState([])
  var recent = recentState[0]
  var setRecent = recentState[1]

  var tasksState = useState({ loading: false })
  var tasksLoading = tasksState[0].loading
  var setTasksLoading = tasksState[1]

  // 从「任务」页点开某条记录时记一笔 { id, at }：论股页据此把报告滚进视野。
  // at 用时间戳而不是 id，是为了「再点同一条」也能再滚一次。
  var focusState = useState(null)
  var focus = focusState[0]
  var setFocus = focusState[1]

  var timerRef = useRef(null)

  var loadStatus = useCallback(function () {
    api('/status').then(setStatus).catch(function (err) { setError(err.message) })
  }, [])

  var loadSettings = useCallback(function () {
    setSettingsErr('')
    api('/settings')
      .then(function (value) { setSettings(value); setSettingsErr('') })
      .catch(function (err) { setSettingsErr(err && err.message ? err.message : String(err)) })
  }, [])

  var loadMasters = useCallback(function () {
    setMastersErr('')
    api('/masters')
      .then(function (value) { setMasters(value || []); setMastersErr('') })
      .catch(function (err) { setMastersErr(err && err.message ? err.message : String(err)) })
  }, [])

  /**
   * silent === true 时不切「加载中」：轮询每 3 秒静默刷一次，
   * 每次都闪一下空列表，比不刷新还难受。
   */
  var loadRuns = useCallback(function (silent) {
    if (silent !== true) setTasksLoading({ loading: true })
    api('/runs')
      .then(function (value) { setRuns(value || []) })
      .catch(function () {})
      .then(function () { setTasksLoading({ loading: false }) })
  }, [])

  /** 最近诊股列表。失败就静默降级——少一张卡，不该打断当前页面。 */
  var loadRecent = useCallback(function () {
    api('/recent')
      .then(function (value) { setRecent(value && Array.isArray(value.items) ? value.items : []) })
      .catch(function () {})
  }, [])

  /** 从列表里删一条：先本地摘掉再发请求，点下去立刻有反馈；失败就回滚。 */
  function removeRecent(code) {
    setRecent(function (prev) { return prev.filter(function (item) { return item.code !== code }) })
    api('/recent', { method: 'POST', body: { remove: code } })
      .then(function (value) { if (value && Array.isArray(value.items)) setRecent(value.items) })
      .catch(function () { loadRecent() })
  }

  useEffect(function () {
    injectStyles()
    watchTheme()
    loadStatus()
    loadSettings()
    loadMasters()
    loadRuns()
    loadRecent()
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

  /**
   * 任务列表也要自己刷。
   *
   * 上面那段只跟当前打开的那一条；用户切到「任务」页看进度时，
   * activeRun 可能还是上一单甚至为空，列表就会一动不动停在「进行中」。
   * 这里有活单子才轮询，全部跑完自动停。
   */
  var hasLiveRun = (runs || []).some(function (run) {
    return run.status === 'running' || run.status === 'pending'
  })
  useEffect(function () {
    if (!hasLiveRun) return undefined
    var timer = setInterval(function () { loadRuns(true) }, 3000)
    return function () { clearInterval(timer) }
  }, [hasLiveRun])

  /**
   * withAi === false 时只跑规则（秒出），AI 解读那十几秒可以跳过。
   * 默认带 AI：用户要的就是"给个判断"，规则卡只是依据。
   */
  function loadShort(code, withAi, name) {
    if (!code) return
    setShortErr('')
    setShortBusy(true)
    setShortCode(code)
    if (name) setShortName(name)
    // 先把上一张卡收起来：否则重新分析时旧结果还占着位置，看不出「正在跑」。
    setShortData(null)
    var query = '/short?code=' + encodeURIComponent(code) + (withAi === false ? '&ai=0' : '')
    api(query)
      .then(function (value) {
        setShortBusy(false)
        setShortData(value)
        // 带 AI 的才算一份成果，服务端会落一条短线记录；列表跟着刷新一下。
        if (value && value.runId) loadRuns(true)
        // 服务端刚刚记了一笔「最近诊股」，取回来让卡片立即可见（不用等下次进页面）。
        loadRecent()
      })
      .catch(function (err) { setShortBusy(false); setShortErr(err && err.message ? err.message : String(err)) })
  }

  /** 从任务里点开一条短线记录：直接读当时存下的报告，不重新取数、不再问模型。 */
  function openShortRun(id) {
    setShortErr('')
    api('/run?id=' + encodeURIComponent(id))
      .then(function (record) {
        var report = record && record.short ? record.short : null
        if (report === null) throw new Error('这条记录里没有短线报告')
        setTab('short')
        setShortBusy(false)
        setShortCode(record.code || (record.codes || [])[0] || '')
        setShortName(record.name || (record.names || [])[0] || '')
        setShortData(Object.assign({}, report, {
          ai: record.ai || null,
          runId: record.id,
          savedAt: record.createdAt,
        }))
      })
      .catch(function (err) { setError(err && err.message ? err.message : String(err)) })
  }

  function start() {
    setError('')
    setSubmitting(true)
    setFocus(null)
    api('/analyze', { method: 'POST', body: { input: form.input, masters: form.masters } })
      .then(function (value) {
        setSubmitting(false)
        if (value.warnings && value.warnings.length > 0) setError(value.warnings.join('；'))
        setTab('debate')
        loadRuns(true)
        // 论股也在「最近诊股」里留了入口，刷新一下让 ShortTab 那边立刻能看到。
        loadRecent()
        return api('/run?id=' + encodeURIComponent(value.runId))
      })
      .then(function (run) { setActiveRun(run) })
      .catch(function (err) {
        setSubmitting(false)
        setError(err.message)
      })
  }

  /**
   * 打开一条任务：切到论股页 + 记住这条 id 让页面滚到报告。
   *
   * 任务列表点进来的都是「想看结果」的人，所以不留在列表里展开详情，
   * 直接落到成果页——列表只是索引，报告才是内容。
   */
  function openRun(id) {
    // 短线与圆桌的成果形态不同：短线有独立视图（随身带着那份报告），
    // 圆桌报告在「论股」页，所以一个切到短线页、一个切到论股页。
    var picked = (runs || []).filter(function (item) { return item.id === id })[0]
    if (picked && runKind(picked) === 'short') {
      openShortRun(id)
      return
    }
    setTab('debate')
    setFocus({ id: id, at: Date.now() })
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
    // 顶栏的刷新要覆盖「任务」页：只刷状态不刷列表，用户点了会觉得没反应。
    loadRuns(true)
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
        ['short', '短线'],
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
            focus: focus,
            recent: recent,
            onRemoveRecent: removeRecent,
          })
        : null,

      tab === 'short'
        ? h(ShortTab, {
            data: shortData,
            busy: shortBusy,
            error: shortErr,
            code: shortCode,
            name: shortName,
            onPick: function (hit) { loadShort(hit.code, true, hit.name) },
            onRefresh: function (withAi) { loadShort(shortCode, withAi !== false, shortName) },
            onClear: function () { setShortCode(''); setShortName(''); setShortData(null); setShortErr('') },
            onOpenTasks: function () { setTab('tasks') },
            recent: recent,
            onRemoveRecent: removeRecent,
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

      tab === 'masters' ? h(MastersTab, { masters: masters, error: mastersErr, onRetry: loadMasters }) : null,

      tab === 'settings'
        ? h(SettingsTab, {
            status: status,
            settings: settings,
            saving: saving,
            error: settingsErr,
            onRetry: loadSettings,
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
// 纯函数导出给测试用：面板本身不依赖这些导出。
module.exports.groupSources = groupSources
module.exports.A50 = A50
// 预览/自查用：独立的 K 线图组件、短线展示组件与样式表
module.exports.CSS = CSS
module.exports.ShortTab = ShortTab
module.exports.KlineChart = KlineChart
module.exports.zoneList = zoneList
module.exports.zoneGap = zoneGap
module.exports.zonePick = zonePick
