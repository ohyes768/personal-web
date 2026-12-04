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

const { SecondHandOverviewView, filterOverviewRows, trendPath } = require('../src/components/community/SecondHandOverview.tsx');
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
  assert.match(dual, /环比 ▲ \+20%/);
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
  assert.match(html, /环比 ▲ \+2\.5%/);
  const unpriced = renderToStaticMarkup(React.createElement(SecondHandOverviewView, { data: {
    ...data,
    streets: data.streets.map(s => s.name === '西兴' ? { ...s, current: { ...s.current, avg_price: null }, mom_percent: 2.5 } : s),
  } }));
  // 卡片上不出现环比，但说明文案里保留口径描述。
  assert.doesNotMatch(unpriced, /<span[^>]*>环比 \+2\.5%<\/span>/);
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
  // 图例: 有足够点的街道才出现, 带最新均价/月份/参与数。
  assert.match(withCharts, /西兴 36,000 元\/㎡ · 2026-11 · 1 个小区/);
  // 长河只有 1 个点(不足画线)不进图例; 也不渲染 NaN 路径。
  assert.doesNotMatch(withCharts, /长河 60,000/);
  assert.doesNotMatch(withCharts, /NaN/);
  // 单点 price_trend: sparkline 列显示 —; street_trends 全空显示空态。
  const noTrend = renderToStaticMarkup(React.createElement(SecondHandOverviewView, { data: {
    ...data,
    street_trends: [{ name: '西兴', points: [] }],
    rows: [{ ...rows[0], price_trend: [{ month: '2026-11', avg_price: 36000 }] }],
  } }));
  assert.match(noTrend, /暂无区域月度均价数据/);
});

test('latest signings section renders the newest snapshot only, or empty state', () => {
  const withSignings = renderToStaticMarkup(React.createElement(SecondHandOverviewView, { data: {
    ...data,
    latest_signings: { month: '2026-12', total: 164, mom_percent: null, captured_date: '2026-12-03' },
  } }));
  assert.match(withSignings, /区域近30日签约/);
  assert.match(withSignings, /164/);
  assert.match(withSignings, /采集于 2026-12-03/);
  // 签约行内联在卡片区下方, 不再是占高度的卡片; 只渲染最新截面, 不列历史月份。
  const signingsLine = withSignings.slice(withSignings.indexOf('signingsLine'), withSignings.indexOf('区域月度均价走势'));
  assert.match(signingsLine, /164/);
  assert.doesNotMatch(signingsLine, /2026-09/);
  const withMom = renderToStaticMarkup(React.createElement(SecondHandOverviewView, { data: {
    ...data,
    latest_signings: { month: '2026-12', total: 164, mom_percent: 133.33, captured_date: '2026-12-03' },
  } }));
  assert.match(withMom, /环比 ▲ \+133\.33%/);
  // 缺采集日期时兜底展示观测月份。
  const fallbackMonth = renderToStaticMarkup(React.createElement(SecondHandOverviewView, { data: {
    ...data,
    latest_signings: { month: '2026-12', total: 164, mom_percent: null, captured_date: null },
  } }));
  assert.match(fallbackMonth, /2026-12/);
  // 无签约数据: 整行不渲染(顶部卡片区只有 4 张街道卡)。
  const empty = renderToStaticMarkup(React.createElement(SecondHandOverviewView, { data }));
  assert.doesNotMatch(empty, /signingsLine/);
  assert.equal((empty.match(/aria-pressed/g) ?? []).length, 3);
});
