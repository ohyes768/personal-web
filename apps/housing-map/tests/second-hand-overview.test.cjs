/* eslint-disable @typescript-eslint/no-require-imports */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const ts = require('typescript');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
for (const ext of ['.ts', '.tsx']) require.extensions[ext] = (module, filename) => module._compile(ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
  // target 必须显式给 ES2019+: 默认 ES5 的 __spreadArray polyfill 对 Set 返回 []（Set 无 length）,
  // 会让 [...new Set(...)] 变空数组, 走势图月份轴全 NaN。生产构建不受影响。
  compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2019 },
}).outputText, filename);
// CSS module mock: 类名原样返回(生产构建时 Next 会做同样的类名透传), 断言可直接匹配语义类名。
require.extensions['.css'] = module => { module.exports = { default: new Proxy({}, { get: (t, key) => String(key) }) }; };

const { SecondHandOverviewView, filterOverviewRows, trendPath, nearestIndex, axisTicks } = require('../src/components/community/SecondHandOverview.tsx');
const rows = [
  { community_id: 'a', community_name: '风雅花园', street: '西兴', deal_avg_price: 30000, deal_month: '2026-10', mom_percent: 1.2, deal_count: 0, counts_captured_at: '2026-11-29T16:00:00+00:00', rent_to_sale_ratio: 450, rent_sample_count: 4, rent_captured_at: '2026-11-01' },
  { community_id: 'b', community_name: '滨江花园', street: null, deal_avg_price: null, deal_month: null, mom_percent: null, deal_count: null, counts_captured_at: null, rent_to_sale_ratio: null, rent_sample_count: null, rent_captured_at: null },
];
const data = {
  month: '2026-10',
  streets: ['西兴', '长河', '浦沿'].map((name, i) => ({
    name, month: '2026-10', previous_month: '2026-09',
    current: { avg_price: i ? null : 30000, community_count: i ? 0 : 1, deal_count: i ? null : 3, captured_date: i ? null : '2026-12-03' },
    previous: { avg_price: null, community_count: 0, deal_count: null, captured_date: null },
    mom_percent: i ? null : 2.5,
  })),
  rows,
};

test('district selection exposes the active scope and distinguishes the same name across districts', () => {
  const render = district => renderToStaticMarkup(React.createElement(SecondHandOverviewView, {
    data: { ...data, rows: [{ ...rows[0], district: '萧山', street: '北干' }, { ...rows[0], community_id: 'c', district: '滨江' }] },
    district, onDistrictChange: () => {},
  }));
  assert.match(render('萧山'), /aria-pressed="true">萧山/);
  const html = render('all');
  assert.match(html, /二手房统计区域/);
  assert.match(html, /萧山仅统计与滨江接壤的街道/);
  assert.match(html, /萧山 · 北干/);
  assert.match(html, /滨江 · 西兴/);
});

test('street cards render dual-month comparison with prices, counts, signings and mom', () => {
  const empty = { avg_price: null, community_count: 0, deal_count: null, captured_date: null };
  const dual = renderToStaticMarkup(React.createElement(SecondHandOverviewView, { data: {
    ...data,
    streets: [{ name: '西兴', month: '2026-11', previous_month: '2026-10',
      current: { avg_price: 62000, community_count: 3, deal_count: 102, captured_date: '2026-11-29' },
      previous: { avg_price: 40000, community_count: 2, deal_count: 88, captured_date: '2026-10-26' },
      mom_percent: 20.0 }],
  } }));
  assert.match(dual, /当月 2026-11/);
  assert.match(dual, /上月 2026-10/);
  assert.match(dual, /62,000/);
  assert.match(dual, /40,000/);
  assert.match(dual, /3 个小区/);
  assert.match(dual, /2 个小区/);
  assert.match(dual, /签约 102 套/);
  assert.match(dual, /签约 88 套/);
  assert.match(dual, /环比 ▲ 20%/);
  assert.match(dual, /momUp/);
  // 套数缺失显示「套数 —」而不是 0。
  const noCounts = renderToStaticMarkup(React.createElement(SecondHandOverviewView, { data: {
    ...data,
    streets: [{ name: '西兴', month: '2026-11', previous_month: '2026-10',
      current: { ...empty, avg_price: 62000, community_count: 3 },
      previous: empty, mom_percent: null }],
  } }));
  assert.match(noCounts, /套数 —/);
  assert.doesNotMatch(noCounts, /环比 \+/);
});

test('all three streets and both priced and unpriced communities render', () => {
  const html = renderToStaticMarkup(React.createElement(SecondHandOverviewView, { data }));
  assert.match(html, /西兴/);
  assert.match(html, /长河/);
  assert.match(html, /浦沿/);
  assert.match(html, /风雅花园/);
  assert.match(html, /滨江花园/);
  assert.match(html, /待确认/);
  assert.match(html, /1:450/);
  assert.match(html, /采集于 2026-11-30/);
  assert.match(html, /4 个整租样本 · 2026-11-01/);
});

test('street card shows fixed-sample mom only when priced', () => {
  const html = renderToStaticMarkup(React.createElement(SecondHandOverviewView, { data }));
  assert.match(html, /环比 ▲ 2\.5%/);
  const unpriced = renderToStaticMarkup(React.createElement(SecondHandOverviewView, { data: {
    ...data,
    streets: data.streets.map(s => s.name === '西兴' ? { ...s, current: { ...s.current, avg_price: null }, mom_percent: 2.5 } : s),
  } }));
  // 卡片上不出现环比，但说明文案里保留口径描述。
  assert.doesNotMatch(unpriced, /<span[^>]*>环比 \+2\.5%<\/span>/);
});

test('all-dead streets collapse to one line instead of a row of empty cards', () => {
  const html = renderToStaticMarkup(React.createElement(SecondHandOverviewView, { data: {
    ...data,
    streets: data.streets.map(s => ({
      ...s,
      current: { avg_price: null, community_count: 0, deal_count: null, captured_date: null },
      previous: { avg_price: null, community_count: 0, deal_count: null, captured_date: null },
      mom_percent: null,
    })),
  } }));
  // F6: 没有街道有价时不渲染一排灰卡, 给一句说明; 明细表仍在
  assert.match(html, /各街道本月都还没有成交价与签约套数数据/);
  assert.doesNotMatch(html, /暂无成交价/);
  assert.match(html, /风雅花园/);
});

test('street and search compose; missing values always sort last', () => {
  assert.deepEqual(filterOverviewRows(rows, '花园', '西兴', 'deal_count', 'asc').map(r => r.community_id), ['a']);
  for (const direction of ['asc', 'desc']) {
    assert.deepEqual(filterOverviewRows([...rows].reverse(), '', null, 'deal_count', direction).map(r => r.community_id), ['a', 'b']);
  }
});

test('multi-street trend chart renders four lines with legend; sparkline per row', () => {
  // 折线几何: 两点归一化到 [0,height], 高点在上(y 小)。
  assert.equal(trendPath([10, 20], 100, 50), 'M0.0,50.0 L100.0,0.0');
  assert.equal(trendPath([7], 100, 50), '');
  const streetTrends = [
    { name: '西兴', points: [{ month: '2026-10', avg_price: 30000, community_count: 1 }, { month: '2026-11', avg_price: 36000, community_count: 1 }] },
    { name: '长河', points: [{ month: '2026-11', avg_price: 60000, community_count: 1 }] },
    { name: '浦沿', points: [] },
  ];
  const withCharts = renderToStaticMarkup(React.createElement(SecondHandOverviewView, { data: {
    ...data,
    street_trends: streetTrends,
    rows: [{ ...rows[0], price_trend: [
      { month: '2026-10', avg_price: 30000 },
      { month: '2026-11', avg_price: 36000 },
    ] }],
  } }));
  assert.match(withCharts, /区域月度均价走势/);
  assert.match(withCharts, /均价走势/);
  // 图例: 紧凑 chips(名称+最新价), 月份/小区数移到 title。
  assert.match(withCharts, /西兴 <strong>36,000<\/strong>/);
  assert.match(withCharts, /title="2026-11 · 1 个小区参与"/);
  // 长河只有 1 个点(不足画线)不进图例; 也不渲染 NaN 路径。
  assert.doesNotMatch(withCharts, /长河 60,000/);
  assert.doesNotMatch(withCharts, /NaN/);
  // sparkline 下方标注区间涨跌(涨红+箭头)与月数; 30000→36000 为 +20%。
  assert.match(withCharts, /sparkMeta/);
  assert.match(withCharts, /▲ 20%/);
  assert.match(withCharts, /2 个月/);
  // 单点 price_trend: sparkline 列显示 —; street_trends 全空显示空态。
  const noTrend = renderToStaticMarkup(React.createElement(SecondHandOverviewView, { data: {
    ...data,
    street_trends: [{ name: '西兴', points: [] }],
    rows: [{ ...rows[0], price_trend: [{ month: '2026-11', avg_price: 36000 }] }],
  } }));
  assert.match(noTrend, /暂无区域月度均价数据/);
});

test('trend chart draws Y price ticks, X month ticks and hover helpers map position to point', () => {
  // 悬停定位: 比例 → 最近数据点下标, 越界钳制。
  assert.equal(nearestIndex(0, 7), 0);
  assert.equal(nearestIndex(1, 7), 6);
  assert.equal(nearestIndex(0.5, 7), 3);
  assert.equal(nearestIndex(-3, 7), 0);
  assert.equal(nearestIndex(9, 7), 6);
  assert.equal(nearestIndex(0.4, 1), 0);
  // X 轴刻度: 点少时逐点标, 多时取首末 + 均匀中间点。
  assert.deepEqual(axisTicks(3, 6), [0, 1, 2]);
  assert.deepEqual(axisTicks(7, 6), [0, 1, 2, 4, 5, 6]);
  const months = ['2026-06', '2026-07', '2026-08', '2026-09', '2026-10', '2026-11', '2026-12'];
  const chart = renderToStaticMarkup(React.createElement(SecondHandOverviewView, { data: {
    ...data,
    street_trends: [{ name: '西兴', points: months.map((month, i) => ({ month, avg_price: 30000 + i * 1000, community_count: 5 })) }],
    rows: [],
  } }));
  // Y 轴 4 档价格刻度(取整到百) + 网格线; X 轴月份刻度(首末贴边)。
  assert.match(chart, /chartYAxis/);
  assert.match(chart, /30,000/);
  assert.match(chart, /36,000/);
  assert.match(chart, /chartXAxis/);
  assert.match(chart, /data-side="left"[^>]*>2026-06</);
  assert.match(chart, /data-side="right"[^>]*>2026-12</);
  assert.equal((chart.match(/chartGrid/g) ?? []).length, 4);
  // 无悬停时不渲染十字线与提示框。
  assert.doesNotMatch(chart, /chartCrosshair/);
  assert.doesNotMatch(chart, /chartTooltip/);
});

test('latest signings section renders the newest snapshot only, or empty state', () => {
  const withSignings = renderToStaticMarkup(React.createElement(SecondHandOverviewView, { data: {
    ...data,
    latest_signings: { month: '2026-12', total: 164, mom_percent: null, captured_date: '2026-12-03' },
  } }));
  // 签约现在是页头右上角的徽章(signingsChip); 只渲染最新截面, 不列历史月份。
  // 取到下一个 section 的 aria-label 为止（'各街道成交概览'），徽章内只含最新截面日期
  const chip = withSignings.slice(withSignings.indexOf('signingsChip'), withSignings.indexOf('各街道成交概览'));
  assert.match(chip, /164/);
  assert.match(chip, /近30日签约 · 2026-12-03/);
  assert.doesNotMatch(chip, /2026-09/);
  const withMom = renderToStaticMarkup(React.createElement(SecondHandOverviewView, { data: {
    ...data,
    latest_signings: { month: '2026-12', total: 164, mom_percent: 133.33, captured_date: '2026-12-03' },
  } }));
  // 徽章内环比带箭头(prefix 为空, 「环比」二字由语义位置体现)。
  assert.match(withMom, /▲ 133.33%/);
  // 缺采集日期时兜底展示观测月份。
  const fallbackMonth = renderToStaticMarkup(React.createElement(SecondHandOverviewView, { data: {
    ...data,
    latest_signings: { month: '2026-12', total: 164, mom_percent: null, captured_date: null },
  } }));
  assert.match(fallbackMonth, /2026-12/);
  // 无签约数据: 页头不出现签约徽章; 卡片区 = fixture 的 3 张街道卡。
  const empty = renderToStaticMarkup(React.createElement(SecondHandOverviewView, { data }));
  assert.doesNotMatch(empty, /signingsChip/);
  assert.equal((empty.match(/class="card"/g) ?? []).length, 3);
});

test('trend sparkline links to the price detail with month highlight', () => {
  const { SecondHandOverviewView } = require('../src/components/community/SecondHandOverview.tsx');
  const rows = [
    { community_id: 'a', community_name: '风雅花园', street: '西兴', deal_avg_price: 30000, deal_month: '2026-10',
      mom_percent: null, deal_count: null, counts_captured_at: null, rent_to_sale_ratio: null,
      rent_sample_count: null, rent_captured_at: null,
      price_trend: [{ month: '2026-09', avg_price: 29000 }, { month: '2026-10', avg_price: 30000 }] },
    { community_id: 'b', community_name: '滨江花园', street: null, deal_avg_price: null, deal_month: null,
      mom_percent: null, deal_count: null, counts_captured_at: null, rent_to_sale_ratio: null,
      rent_sample_count: null, rent_captured_at: null },
  ];
  const html = renderToStaticMarkup(React.createElement(SecondHandOverviewView, { data: { month: '2026-10', streets: [], rows } }));
  // 有走势: 渲染为指向价格详情的链接, 带当前月份用于高亮
  assert.match(html, /href="\/map\/prices\?community=a&amp;source=signed&amp;month=2026-10"/);
  assert.match(html, /详情 ›/);
  assert.match(html, /aria-label="风雅花园 月度均价走势，查看价格详情"/);
  // 无走势(不足 2 个月): 保持 '—', 不可点（窄屏卡片化后 td 带 data-label）
  assert.match(html, /<td[^>]*>—<\/td>/);
  assert.doesNotMatch(html, /community=b&source=signed/);
});
