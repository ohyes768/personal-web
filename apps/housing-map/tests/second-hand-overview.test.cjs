/* eslint-disable @typescript-eslint/no-require-imports */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const ts = require('typescript');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
for (const ext of ['.ts', '.tsx']) require.extensions[ext] = (module, filename) => module._compile(ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
}).outputText, filename);
require.extensions['.css'] = module => { module.exports = { default: {} }; };

const { SecondHandOverviewView, filterOverviewRows } = require('../src/components/community/SecondHandOverview.tsx');
const rows = [
  { community_id: 'a', community_name: '风雅花园', street: '西兴', deal_avg_price: 30000, deal_month: '2026-10', mom_percent: 1.2, deal_count: 0, counts_captured_at: '2026-11-29T16:00:00+00:00', rent_to_sale_ratio: 450, rent_sample_count: 4, rent_captured_at: '2026-11-01' },
  { community_id: 'b', community_name: '滨江花园', street: null, deal_avg_price: null, deal_month: null, mom_percent: null, deal_count: null, counts_captured_at: null, rent_to_sale_ratio: null, rent_sample_count: null, rent_captured_at: null },
];
const data = { month: '2026-10', streets: ['西兴', '长河', '浦沿'].map((name, i) => ({ name, avg_price: i ? null : 30000, community_count: i ? 0 : 1, mom_percent: i ? null : 2.5 })), rows };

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
  assert.match(html, /环比 \+2\.5%/);
  const unpriced = renderToStaticMarkup(React.createElement(SecondHandOverviewView, { data: {
    ...data,
    streets: data.streets.map(s => s.name === '西兴' ? { ...s, avg_price: null, mom_percent: 2.5 } : s),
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

test('monthly totals section renders totals and mom, or empty state', () => {
  const withMonthly = renderToStaticMarkup(React.createElement(SecondHandOverviewView, { data: {
    ...data,
    monthly_totals: [
      { month: '2026-09', total: 141, mom_percent: null, captured_date: '2026-09-20' },
      { month: '2026-10', total: 431, mom_percent: 205.7, captured_date: '2026-10-18' },
    ],
  } }));
  assert.match(withMonthly, /区域近30日签约/);
  assert.match(withMonthly, /141/);
  assert.match(withMonthly, /采集于 2026-09-20/);
  assert.match(withMonthly, /431/);
  assert.match(withMonthly, /采集于 2026-10-18/);
  assert.match(withMonthly, /环比 \+205\.7%/);
  // 卡片突出「套数 + 采集日期」, 月份仅作无日期时的回退展示。
  const noMom = renderToStaticMarkup(React.createElement(SecondHandOverviewView, { data: {
    ...data,
    monthly_totals: [{ month: '2026-09', total: 141, mom_percent: null, captured_date: null }],
  } }));
  const monthlySection = noMom.slice(noMom.indexOf('区域近30日签约'), noMom.indexOf('二手房小区列表'));
  assert.match(monthlySection, /141/);
  assert.match(monthlySection, /2026-09/);
  assert.doesNotMatch(monthlySection, /环比 \+/);
  // 缺字段或空列表: 整块显示空态文案。
  const empty = renderToStaticMarkup(React.createElement(SecondHandOverviewView, { data }));
  assert.match(empty, /暂无签约采集数据/);
});
