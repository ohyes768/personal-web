#!/usr/bin/env node
/**
 * 大浪淘基研究室 · 9:16 正式周报出图 + 3平台合规文案生成器
 *
 * 用法：
 *   node scripts/fund-weekly-report/render.mjs --input report.json --out-dir output/ep01
 *   node scripts/fund-weekly-report/render.mjs --input report.json --out-dir output/ep01 --p5-mode checkup
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const require = createRequire(import.meta.url);

// 合规红线违禁词正则（拦截任何荐基/承诺收益/买卖引导字眼）
const FORBIDDEN_RE = /(买入|加仓|抄底|推荐购买|必涨|稳赚|保本|目标价|赶紧上车|闭眼买|无脑买|重仓买|带单|实盘跟投)/g;

function parseArgs(argv) {
  const args = {};
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const k = a.slice(2);
      const v = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true;
      args[k] = v;
    }
  }
  return args;
}

function loadPlaywright() {
  const candidates = [
    path.resolve(__dirname, '../../apps/dividend/node_modules/.pnpm/playwright-core@1.63.0/node_modules/playwright-core'),
    path.resolve(__dirname, '../../apps/dividend/node_modules/playwright-core'),
    'playwright-core',
    'playwright',
  ];
  for (const cand of candidates) {
    try {
      return require(cand);
    } catch {
      // try next
    }
  }
  throw new Error('未找到 playwright-core，请先安装或确认 apps/dividend/node_modules 存在');
}

function buildCopyPack(d) {
  const ep = d.meta.episode_no;
  const epStr = String(ep).padStart(2, '0');
  const poolCnt = d.pool_stats.count;
  const elim = Number(d.funnel.elimination_rate_pct).toFixed(1);
  const top3 = (d.top10 || []).slice(0, 3);
  const top3Lines = top3
    .map((f, i) => `${i + 1}. ${f.name}（${f.code}）｜3年夏普 ${Number(f.sharpe).toFixed(2)}｜3年收益 +${Number(f.ret_3y).toFixed(1)}%｜最大回撤 ${Number(f.dd_3y).toFixed(1)}%`)
    .join('\n');
  const bm = d.benchmarks?.csi_equity_fund || {};
  const bmRet = bm.ret_3y_pct != null ? `+${Number(bm.ret_3y_pct).toFixed(1)}%` : '+15.9%';
  const bmDd = bm.dd_3y_pct != null ? `${Number(bm.dd_3y_pct).toFixed(1)}%` : '-33.3%';
  const alerts = d.risk_radar?.alerts || [];
  const alertSummary = alerts.length > 0
    ? `本期池内共 ${alerts.length} 条客观风险信号触发（3年长期仍在池，短期异动提前预警，详见 P5）。`
    : `本期全池 ${poolCnt} 只均未触发跑输或换将风险信号，P5 顺带用同款 8 道筛子体检了 2 只高热度基金。`;

  const md = `# 大浪淘基研究室 · 第 ${epStr} 期三平台合规文案包（${d.meta.as_of_date}）

> **口径说明**：全市场主动权益基 ${d.funnel.universe_active_equity} 只 → 8 道量化硬门槛 + A/C 去重 + 剔除固收+与指数基 → 最终严选池 **${poolCnt} 只**（淘汰率 ${elim}%）。

---

## 一、抖音图文 / 竖屏视频文案

**封面标题备选（三选一）**：
1. 全市场挑出 ${poolCnt} 只抗跌能赚的主动股基，今天起 1.000 公开记账！
2. 淘汰 ${elim}% 主动股基后，这 ${poolCnt} 只靠 8 道硬红线留了下来（第 ${ep} 期）
3. 不猜大盘不吹牛，第 ${ep} 期严选股基周报：TOP10 + 风险雷达公开验真

**正文文案**：
大浪淘基研究室｜严选主动股基周报 #${epStr}（数据截止 ${d.meta.as_of_date}）

用同一套 8 道量化硬门槛（3年最大回撤≤30%、3年夏普≥0.8、经理年限≥5年、近3年至少2年同类前25%等）筛完主动权益基金，A/C 份额合并去重并剔除低波固收+后，全池最终留下来 ${poolCnt} 只。

📊 本期核心数据：
- 严选池 3 年收益中位数：+${Number(d.pool_stats.median_ret_3y).toFixed(1)}%（对比中证偏股基金指数 ${bmRet}）
- 严选池 3 年最大回撤中位数：${Number(d.pool_stats.median_dd_3y).toFixed(1)}%（对比中证偏股基金指数 ${bmDd}）
- ${alertSummary}

📌 记账纪律：${d.meta.is_episode_1 ? '本期从净值 1.000 正式建档，下期起每期只用上期已公开名单算等权涨跌，绝不马后炮！' : `已公开等权追踪第 ${d.tracking.weeks_tracked} 周，池子净值 ${Number(d.tracking.pool_nav).toFixed(3)}。`}

⚠️ 风险提示：全部内容为公开历史净值与公告数据的客观统计，仅作筛选方法交流，不构成任何基金投资建议。历史业绩不代表未来表现，投资须谨慎。

#基金筛选 #主动权益基金 #基金周报 #量化选基 #大浪淘基研究室

**置顶首评（互动钩子）**：
你手里哪只基金拿得最纠结？评论区直接留【6位基金代码】，下期挑点赞最高的基金，用同款 8 道筛子 + 风险雷达公开出体检卡！👇

---

## 二、小红书图文文案

**标题**：淘汰 ${elim}%！用 8 道红线筛出 ${poolCnt} 只抗跌能赚的主动股基（公开记账 #${epStr}）

**正文**：
做个长期公开数据实验：每周用同一套量化规则跑一遍全市场主动权益基金，把筛出来的池子从 1.000 开始公开记账，看长期能不能跑赢中证偏股基金指数（930950）。

✅ 这套筛子卡 4 个核心维度：
1. 抗跌底线：近 3 年最大回撤 ≤ 30%，3 年收益 ≥ 20%
2. 性价比：3 年夏普 ≥ 0.8，超额稳定性达标
3. 稳健门槛：基金经理从业 ≥ 5 年，规模 ≥ 5 亿且成立满 3 年
4. 防网红基：近 3 个完整自然年至少 2 年同类前 25%

🏆 本期夏普 TOP3 速览（完整 TOP10 见图 3-4）：
${top3Lines}

🔍 ${alertSummary}

💬 评论区留你手里最纠结的【6位基金代码】，下期挑高赞基金免费跑一遍同款体检！

（注：纯公开历史数据统计与筛选方法分享，不构成任何投资建议，基金有风险，投资须谨慎。）

#基金干货 #基金筛选 #养基日常 #理财笔记 #大浪淘基研究室

---

## 三、微信公众号正文摘要（完整 ${poolCnt} 只池子承接版）

**标题**：大浪淘基周报 #${epStr}｜全市场淘汰 ${elim}%，这 ${poolCnt} 只主动股基通过 8 道红线（含完整名单）

**导语**：
本期数据截止 ${d.meta.as_of_date}。我们在全市场主动权益基金中剔除指数基金与低波固收+，合并 A/C 份额后，共有 **${poolCnt} 只**主动股基通过全部 8 道硬门槛。${d.meta.is_episode_1 ? '本期作为创刊第 1 期，严选池净值从 1.000 正式公开建档，后续每期严格按上期已公开名单计算等权周涨跌，与中证偏股基金指数（930950）长期公开对比。' : ''}

**本期完整 ${poolCnt} 只严选池名单（按 3 年夏普降序）**：

| 排名 | 代码 | 基金名称 | 3年夏普 | 近3年收益 | 3年最大回撤 | 规模(亿) | 基金经理 | 近52周达标 |
| :---: | :---: | :--- | :---: | :---: | :---: | :---: | :--- | :---: |
${(d.pool || []).map(f => `| ${f.rank} | ${f.code} | ${f.name} | ${Number(f.sharpe).toFixed(2)} | +${Number(f.ret_3y).toFixed(1)}% | ${Number(f.dd_3y).toFixed(1)}% | ${f.size_yi ?? '-'} | ${f.mgr_name ?? '-'} | ${f.qualified_weeks}/${f.evaluable_weeks}周 |`).join('\n')}

> 免责声明：本文全部数据来源于公开历史净值及基金公告的程序化统计，仅作筛选方法研究与记录，不构成任何基金推荐或投资建议。市场有风险，投资须谨慎。
`;

  const hits = md.match(FORBIDDEN_RE);
  if (hits && hits.length > 0) {
    throw new Error(`合规红线拦截！文案中出现禁止词: ${[...new Set(hits)].join(', ')}`);
  }
  return md;
}

async function main() {
  const args = parseArgs(process.argv);
  if (!args.input || !args['out-dir']) {
    console.error('用法: node render.mjs --input <weekly_report.json> --out-dir <dir> [--p5-mode alert|checkup]');
    process.exit(1);
  }
  const inputPath = path.resolve(args.input);
  const outDir = path.resolve(args['out-dir']);
  fs.mkdirSync(outDir, { recursive: true });

  const data = JSON.parse(fs.readFileSync(inputPath, 'utf-8'));
  if (args['p5-mode'] === 'checkup') {
    data.risk_radar.alerts = [];
    data.risk_radar.counts = { sustained_lag: 0, short_weak: 0, manager_change: 0, dd_near_limit: 0, total: 0 };
  }

  const { chromium } = loadPlaywright();
  const browser = await chromium.launch({ channel: 'msedge', headless: true });
  const page = await browser.newPage({ viewport: { width: 1080, height: 1920 } });
  const tplUrl = pathToFileURL(path.join(__dirname, 'template.html')).href;
  await page.goto(tplUrl, { waitUntil: 'load' });

  const slides = [
    ['p1', 'p1_cover.png'],
    ['p2', 'p2_tracking.png'],
    ['p3', 'p3_top1_5.png'],
    ['p4', 'p4_top6_10.png'],
    ['p5', 'p5_radar.png'],
    ['p6', 'p6_ending.png'],
  ];

  const report = [];
  for (const [key, filename] of slides) {
    await page.evaluate(({ k, d }) => window.renderSlide(k, d), { k: key, d: data });
    await page.waitForTimeout(120);
    const metrics = await page.evaluate((k) => {
      const el = document.getElementById('slide-' + k);
      const note = el?.querySelector('.v-bottom-note');
      const r = note ? note.getBoundingClientRect() : null;
      return {
        scrollHeight: el ? el.scrollHeight : null,
        bottomNoteBottom: r ? Math.round(r.bottom) : null,
      };
    }, key);
    const outPath = path.join(outDir, filename);
    await page.screenshot({ path: outPath });
    report.push({ slide: key, file: filename, ...metrics });
    if (metrics.scrollHeight > 1920 || (metrics.bottomNoteBottom && metrics.bottomNoteBottom > 1570)) {
      console.warn(`[WARN] ${filename} 布局接近或超出安全区:`, metrics);
    }
  }
  await browser.close();

  const copyMd = buildCopyPack(data);
  fs.writeFileSync(path.join(outDir, 'copy_pack.md'), copyMd, 'utf-8');
  fs.writeFileSync(path.join(outDir, 'report_data.json'), JSON.stringify(data, null, 2), 'utf-8');

  console.log(JSON.stringify({ outDir, slides: report, copyPack: 'copy_pack.md', compliance: 'PASS' }, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
