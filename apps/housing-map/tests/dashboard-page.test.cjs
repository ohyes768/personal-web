/* eslint-disable @typescript-eslint/no-require-imports -- Node runner uses a local TypeScript transform. */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const ts = require('typescript');
for (const ext of ['.ts', '.tsx']) require.extensions[ext] = (module, filename) => module._compile(ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
  compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX }
}).outputText, filename);
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const path = require('node:path');
const Module = require('node:module');
// '@/x' 是 Next 的路径别名, node 直跑时要自己映射回 src/
const originalResolve = Module._resolveFilename;
Module._resolveFilename = function (request, ...args) {
  if (request.startsWith('@/')) request = path.join(__dirname, '..', 'src', request.slice(2));
  return originalResolve.call(this, request, ...args);
};
require.extensions['.css'] = module => { module.exports = { default: {} }; };
const { DashboardPage } = require('../src/app/page.tsx');

function makeCommunity(id, overrides = {}) {
  return {
    community_id: id,
    community_name: `小区${id}`,
    district: '滨江',
    subdistrict: '浦沿',
    address: '测试地址',
    latitude: 30.2,
    longitude: 120.2,
    market_state: 'second_hand',
    price: {
      listing_avg_price: 40000,
      deal_avg_price: 38000,
      snapshot_date: '2026-11-01',
      counts: { deal_count: 3, listing_count: 10 },
    },
    pois: [],
    score: { total_score: 80, location_score: 70, amenity_score: 75, product_score: 72, market_score: 68 },
    ...overrides,
  };
}

const communities = [
  makeCommunity('二手甲'),
  makeCommunity('二手乙', { market_state: 'second_hand', price: { listing_avg_price: null, deal_avg_price: null, snapshot_date: '2026-11-01', counts: { deal_count: 0 } } }),
  makeCommunity('新房丙', { market_state: 'new_house', price: {}, score: {} }),
  makeCommunity('待核实丁', { market_state: 'unknown' }),
];

function render(props = {}) {
  return renderToStaticMarkup(React.createElement(DashboardPage, {
    communities,
    onView() {},
    searchQuery: '',
    onClearSearch() {},
    page: 1, setPage() {},
    districtFilter: 'all', subdistrictFilter: '', onAreaChange() {},
    priceFilter: '', setPriceFilter() {},
    scoreFilter: '', setScoreFilter() {},
    marketFilter: 'all', setMarketFilter() {},
    sortKey: 'total_score', setSortKey() {},
    sortOrder: 'desc', setSortOrder() {},
    ...props,
  }));
}

test('the dashboard offers a housing-type filter with all four buckets', () => {
  const html = render();
  // F3: 筛选器改用可见短标签（与收录审核一致），不再只靠隐藏 aria-label
  assert.match(html, /<label[^>]*><span>房源类型<\/span>/);
  assert.match(html, /<span>区域<\/span>/);
  assert.match(html, /<span>街道 \/ 板块<\/span>/);
  assert.match(html, /<span>价格区间<\/span>/);
  assert.match(html, /<span>评分区间<\/span>/);
  for (const label of ['全部', '二手房', '新房项目', '房源类型待核实']) {
    assert.match(html, new RegExp(`<option[^>]*>${label}</option>`));
  }
  // N8: 价格/评分是二次细化, 收进 details 折叠组
  assert.match(html, /<details class="filter-more"><summary>价格 \/ 评分/);
  const detailsOpen = html.indexOf('<details class="filter-more">');
  assert.ok(html.indexOf('<span>价格区间</span>') > detailsOpen, '价格区间应在折叠组内');
  assert.ok(html.indexOf('<span>评分区间</span>') > detailsOpen, '评分区间应在折叠组内');
});

test('萧山只列覆盖街道，统计和明细按行政街道过滤', () => {
  const html = render({
    communities: [
      ...communities,
      makeCommunity('甲', { district: '萧山', subdistrict: '开发区', coverage_street: '北干' }),
      makeCommunity('乙', { district: '萧山', subdistrict: '北干', coverage_street: '城厢' }),
    ],
    districtFilter: '萧山', subdistrictFilter: '北干',
  });
  assert.match(html, /<span>街道<\/span>/);
  for (const street of ['盈丰', '北干', '城厢', '闻堰']) {
    assert.ok(html.includes(`value="${street}"`));
  }
  assert.doesNotMatch(html, /宁围|开发区|浦沿|小区乙|小区二手甲/);
  assert.match(html, /小区甲/);
  assert.match(html, /<div class="stat-value">1<\/div><div class="stat-label">小区总数<\/div>/);
});

test('the statistics split second-hand, new houses and unverified entries', () => {
  const html = render();
  // 4 个小区 = 2 二手 + 1 新房 + 1 待核实; F3 后规模卡归入「规模（当前筛选）」分组
  assert.match(html, /规模（当前筛选）/);
  assert.match(html, /<div class="stat-value">4<\/div><div class="stat-label">小区总数<\/div>/);
  assert.match(html, /<div class="stat-value">2<\/div><div class="stat-label">其中二手房<\/div>/);
  assert.match(html, /<div class="stat-value">1<\/div><div class="stat-label">其中新房项目<\/div>/);
  // 均价只对有价的二手房取平均 (38000), 无价二手房不按 0 拉低
  assert.match(html, /<div class="stat-value">38,000<\/div><div class="stat-label">二手房均价 \(元\/㎡\)<\/div>/);
  assert.match(html, /<div class="stat-value">3<\/div><div class="stat-label">二手房近30日签约 \(套\)<\/div>/);
  assert.match(html, /<div class="stat-value">1<\/div><div class="stat-label">二手房有价小区<\/div>/);
});

test('choosing new houses leaves only new-house rows and blanks the second-hand metrics', () => {
  const html = render({ marketFilter: 'new_house' });
  assert.match(html, /小区新房丙/);
  assert.doesNotMatch(html, /小区二手甲/);
  assert.doesNotMatch(html, /小区待核实丁/);
  // 二手专属指标显示「—」, 不显示 0
  assert.match(html, /<div class="stat-value">—<\/div><div class="stat-label">二手房均价 \(元\/㎡\)<\/div>/);
  assert.match(html, /<div class="stat-value">—<\/div><div class="stat-label">二手房近30日签约 \(套\)<\/div>/);
});

test('choosing second-hand keeps only second-hand rows', () => {
  const html = render({ marketFilter: 'second_hand' });
  assert.match(html, /小区二手甲/);
  assert.match(html, /小区二手乙/);
  assert.doesNotMatch(html, /小区新房丙/);
  assert.doesNotMatch(html, /小区待核实丁/);
});
